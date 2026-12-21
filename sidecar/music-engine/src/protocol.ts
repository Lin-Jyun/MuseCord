import { EngineError, toEngineError } from './errors.ts';
import type { LogFn } from './types.ts';

/**
 * Bidirectional NDJSON peer used by the music engine's stdin/stdout protocol.
 *
 * Inbound (daemon -> engine):
 *   { id, method, params }   request, answered with { id, result } | { id, error }
 *   { id, result | error }   response to an engine -> daemon request (ids "engine:<n>")
 *   { event, data }          event (voice.state / voice.server / voice.snapshot)
 * Outbound (engine -> daemon):
 *   { id, result } | { id, error: { code, message } }
 *   { id: "engine:<n>", method, params }
 *   { event, data }
 *
 * The parser never throws on malformed input: bad JSON yields { id: null, error: PARSE_ERROR }.
 * The peer never logs raw inbound lines (they can contain bot_token in `configure`).
 */
export interface RpcPeerOptions {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  onRequest: (method: string, params: unknown) => unknown | Promise<unknown>;
  onEvent?: (event: string, data: unknown) => void;
  onClose?: (reason: string) => void;
  log?: LogFn;
  requestTimeoutMs?: number;
  maxLineChars?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 8000;
const DEFAULT_MAX_LINE_CHARS = 8 * 1024 * 1024;

export class RpcPeer {
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly onRequest: (method: string, params: unknown) => unknown | Promise<unknown>;
  private readonly onEvent?: (event: string, data: unknown) => void;
  private readonly onClose?: (reason: string) => void;
  private readonly log: LogFn;
  private readonly requestTimeoutMs: number;
  private readonly maxLineChars: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly dataListener = (chunk: string | Buffer): void => {
    this.onData(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  };
  private readonly endListener = (): void => {
    this.markClosed('input_end');
  };
  private readonly inputErrorListener = (err: Error): void => {
    this.log('warn', `stdin 錯誤：${err.message}`);
    this.markClosed('input_error');
  };
  private readonly outputErrorListener = (err: Error): void => {
    this.log('warn', `stdout 錯誤：${(err as NodeJS.ErrnoException).code ?? err.message}`);
    this.markClosed('output_error');
  };
  private buffer = '';
  private droppingOversized = false;
  private seq = 0;
  private closed = false;
  private started = false;
  private closeNotified = false;

  constructor(options: RpcPeerOptions) {
    this.input = options.input;
    this.output = options.output;
    this.onRequest = options.onRequest;
    this.onEvent = options.onEvent;
    this.onClose = options.onClose;
    this.log = options.log ?? (() => {});
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxLineChars = options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
  }

  /** True while outbound writes are still accepted (used by the voice adapter's sync sendPayload). */
  get writable(): boolean {
    if (this.closed) return false;
    const out = this.output as { destroyed?: boolean; writable?: boolean; writableEnded?: boolean };
    return out.destroyed !== true && out.writableEnded !== true && out.writable !== false;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    (this.input as { setEncoding?: (encoding: BufferEncoding) => unknown }).setEncoding?.('utf8');
    this.input.on('data', this.dataListener);
    this.input.on('end', this.endListener);
    this.input.on('close', this.endListener);
    this.input.on('error', this.inputErrorListener);
    this.output.on('error', this.outputErrorListener);
  }

  private onData(text: string): void {
    if (this.closed) return;
    let chunk = text;
    while (chunk.length > 0) {
      if (this.droppingOversized) {
        const newline = chunk.indexOf('\n');
        if (newline === -1) return;
        this.droppingOversized = false;
        chunk = chunk.slice(newline + 1);
        continue;
      }
      this.buffer += chunk;
      chunk = '';
      let newline = this.buffer.indexOf('\n');
      while (newline !== -1) {
        let line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line.length > this.maxLineChars) {
          this.sendError(null, 'PARSE_ERROR', '訊息過長，已忽略。');
        } else {
          this.handleLine(line);
        }
        newline = this.buffer.indexOf('\n');
      }
      if (this.buffer.length > this.maxLineChars) {
        this.buffer = '';
        this.droppingOversized = true;
        this.sendError(null, 'PARSE_ERROR', '訊息過長，已忽略。');
      }
    }
  }

  /** Parse and handle one line (without trailing newline). Never throws. */
  handleLine(line: string): void {
    if (this.closed) return;
    // Tolerate a UTF-8 BOM (some shells prepend it when piping) and CRLF line endings.
    const text = line.replace(/^\uFEFF/, '').replace(/\r$/, '');
    if (text.trim() === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.log('warn', '收到無效的 JSON 訊息（內容不記錄）');
      this.sendError(null, 'PARSE_ERROR', '無法解析 JSON 訊息。');
      return;
    }
    try {
      this.handleMessage(parsed);
    } catch (err) {
      this.log('warn', `處理訊息時發生錯誤：${err instanceof Error ? err.message : 'unknown'}`);
      this.sendError(null, 'INTERNAL', '音樂引擎發生未預期的錯誤。');
    }
  }

  private handleMessage(msg: unknown): void {
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
      this.sendError(null, 'INVALID_REQUEST', '訊息必須是 JSON 物件。');
      return;
    }
    const rec = msg as Record<string, unknown>;
    const rawId = rec.id;
    const hasId = typeof rawId === 'string' || typeof rawId === 'number';

    if (typeof rec.method === 'string') {
      const method = rec.method;
      if (!hasId) {
        // Notification (no id): execute, never respond; failures are only logged.
        void this.dispatch(method, rec.params).catch((err: unknown) => {
          this.log('warn', `通知 ${method} 執行失敗：${toEngineError(err).message}`);
        });
        return;
      }
      const id = rawId as string | number;
      void this.dispatch(method, rec.params).then(
        (result) => {
          this.sendResult(id, result);
        },
        (err: unknown) => {
          const error = toEngineError(err);
          if (error.code === 'INTERNAL') {
            this.log('error', `處理 ${method} 時發生未預期錯誤：${err instanceof Error ? err.message : 'unknown'}`);
          }
          this.sendError(id, error.code, error.message);
        },
      );
      return;
    }

    if (hasId && ('result' in rec || 'error' in rec)) {
      this.settlePending(String(rawId), rec);
      return;
    }
    if (typeof rec.event === 'string') {
      try {
        this.onEvent?.(rec.event, rec.data);
      } catch (err) {
        this.log('warn', `事件 ${rec.event} 處理失敗：${err instanceof Error ? err.message : 'unknown'}`);
      }
      return;
    }
    if (hasId) {
      this.sendError(rawId as string | number, 'INVALID_REQUEST', '訊息缺少 method 欄位。');
      return;
    }
    this.sendError(null, 'INVALID_REQUEST', '無法辨識的訊息格式。');
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    return await this.onRequest(method, params);
  }

  private settlePending(id: string, rec: Record<string, unknown>): void {
    const pending = this.pending.get(id);
    if (!pending) {
      this.log('debug', `收到未知 id 的回應（${id}），已忽略。`);
      return;
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);
    const errorValue = rec.error;
    if (errorValue !== undefined && errorValue !== null) {
      if (typeof errorValue === 'object') {
        const errObject = errorValue as { code?: unknown; message?: unknown };
        const code = typeof errObject.code === 'string' && errObject.code !== '' ? errObject.code : 'REMOTE_ERROR';
        const message = typeof errObject.message === 'string' && errObject.message !== '' ? errObject.message : 'daemon 回報錯誤。';
        pending.reject(new EngineError(code, message));
      } else {
        pending.reject(new EngineError('REMOTE_ERROR', typeof errorValue === 'string' && errorValue !== '' ? errorValue : 'daemon 回報錯誤。'));
      }
      return;
    }
    pending.resolve(rec.result);
  }

  private writeLine(message: Record<string, unknown>): boolean {
    if (this.closed) return false;
    let line: string;
    try {
      line = JSON.stringify(message);
    } catch {
      const id = typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null;
      line = JSON.stringify({ id, error: { code: 'INTERNAL', message: '訊息序列化失敗。' } });
    }
    try {
      this.output.write(`${line}\n`);
      return true;
    } catch (err) {
      this.log('warn', `寫入 stdout 失敗：${err instanceof Error ? err.message : 'unknown'}`);
      this.markClosed('write_error');
      return false;
    }
  }

  sendResult(id: string | number, result: unknown): void {
    this.writeLine({ id, result: result === undefined ? null : result });
  }

  sendError(id: string | number | null, code: string, message: string): void {
    this.writeLine({ id, error: { code, message } });
  }

  notify(event: string, data?: unknown): boolean {
    return this.writeLine({ event, data: data === undefined ? null : data });
  }

  /**
   * Send a request to the daemon. Engine request ids are strings `engine:<n>` so they can never
   * collide with daemon-chosen request ids (which are typically numbers).
   */
  request(method: string, params?: unknown, timeoutMs: number = this.requestTimeoutMs): Promise<unknown> {
    if (this.closed) return Promise.reject(new EngineError('CHANNEL_CLOSED', '音樂引擎通道已關閉。'));
    const id = `engine:${++this.seq}`;
    return new Promise<unknown>((resolve, reject) => {
      const ms = Math.max(1, timeoutMs);
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        reject(new EngineError('TIMEOUT', `等待 daemon 回應逾時（${method}）。`));
      }, ms);
      (timer as { unref?: () => void }).unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      const written = this.writeLine({ id, method, params: params === undefined ? null : params });
      if (!written) {
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
          reject(new EngineError('CHANNEL_CLOSED', '音樂引擎通道已關閉，無法送出請求。'));
        }
      }
    });
  }

  private markClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer = '';
    this.rejectAllPending();
    if (!this.closeNotified) {
      this.closeNotified = true;
      try {
        this.onClose?.(reason);
      } catch (err) {
        this.log('warn', `onClose 處理失敗：${err instanceof Error ? err.message : 'unknown'}`);
      }
    }
  }

  private rejectAllPending(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new EngineError('CHANNEL_CLOSED', '音樂引擎通道已關閉。'));
    }
    this.pending.clear();
  }

  /** Close the peer locally (called by main during shutdown). Does not fire onClose. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer = '';
    this.closeNotified = true;
    this.rejectAllPending();
    this.input.removeListener('data', this.dataListener);
    this.input.removeListener('end', this.endListener);
    this.input.removeListener('close', this.endListener);
    this.input.removeListener('error', this.inputErrorListener);
    this.output.removeListener('error', this.outputErrorListener);
  }
}
