import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { Logger } from './logger.ts';

export type IpcErrorCode = 'not_bootstrapped' | 'invalid_params' | 'unknown_method' | 'not_configured' | 'internal';

export class IpcError extends Error {
  readonly code: IpcErrorCode;
  constructor(code: IpcErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type Handler = (params: Record<string, unknown>) => Promise<unknown> | unknown;

const MAX_LINE = 1024 * 1024;

/**
 * NDJSON request/response + events over the daemon's stdin/stdout (anonymous pipes owned by the
 * parent shell process). stdout carries nothing but protocol lines.
 */
export class IpcServer {
  private handlers = new Map<string, Handler>();
  private rl: readline.Interface | null = null;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly logger: Logger;
  private readonly onClose: () => void;

  constructor(input: Readable, output: Writable, logger: Logger, onClose: () => void) {
    this.input = input;
    this.output = output;
    this.logger = logger;
    this.onClose = onClose;
  }

  on(method: string, handler: Handler): void {
    this.handlers.set(method, handler);
  }

  start(): void {
    this.rl = readline.createInterface({ input: this.input, crlfDelay: Infinity });
    this.rl.on('line', (line) => void this.handleLine(line));
    this.rl.on('close', () => this.onClose());
  }

  stop(): void {
    this.rl?.close();
  }

  private write(obj: unknown): void {
    try {
      this.output.write(JSON.stringify(obj) + '\n');
    } catch (err) {
      this.logger.error('IPC 寫入失敗', err);
    }
  }

  emitEvent(event: string, data: unknown): void {
    this.write({ event, data });
  }

  private async handleLine(line: string): Promise<void> {
    if (!line.trim()) return;
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE) {
      this.logger.warn('IPC 訊息過長，已忽略');
      return;
    }
    let msg: { id?: unknown; method?: unknown; params?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      this.logger.warn('IPC 收到無法解析的 JSON');
      return;
    }
    const id = msg.id;
    if (typeof id !== 'number' && typeof id !== 'string') return;
    if (typeof msg.method !== 'string') {
      this.write({ id, error: { code: 'invalid_params', message: '缺少 method' } });
      return;
    }
    const handler = this.handlers.get(msg.method);
    if (!handler) {
      this.write({ id, error: { code: 'unknown_method', message: `未知的方法：${msg.method}` } });
      return;
    }
    const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? (msg.params as Record<string, unknown>) : {};
    try {
      const result = await handler(params);
      this.write({ id, result: result ?? null });
    } catch (err) {
      if (err instanceof IpcError) {
        this.write({ id, error: { code: err.code, message: err.message } });
      } else {
        this.logger.error(`IPC 方法 ${msg.method} 發生錯誤`, err);
        this.write({ id, error: { code: 'internal', message: '內部錯誤，詳見 daemon 日誌' } });
      }
    }
  }
}
