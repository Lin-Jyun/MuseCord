import type { Logger } from './logger.ts';

export const DISCORD_API = 'https://discord.com/api/v10';
const USER_AGENT = 'DiscordBot (https://github.com/musecord/musecord, 0.1.0)';

export type SendOutcome =
  | { kind: 'sent'; id: string; status: number }
  | { kind: 'failed'; status: number | null; code: string }
  | { kind: 'unknown'; status: number | null; code: string };

export type OpenDmOutcome =
  | { kind: 'ok'; channelId: string }
  | { kind: 'failed' | 'unknown'; status: number | null; code: string };

export type DeleteOutcome =
  | { ok: true; status: number; notFound: boolean }
  | { ok: false; status: number | null; code: string };

export interface RestOptions {
  getToken: () => string | null;
  logger: Logger;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  /** Uploads carry up to 20 MB. */
  fileTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  max429Waits?: number;
}

export class TokenRejectedError extends Error {}
class NonRetryableError extends Error {}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function readRetryAfter(res: Response): Promise<number> {
  let seconds = Number(res.headers.get('retry-after') ?? NaN);
  try {
    const body = (await res.json()) as { retry_after?: number };
    if (typeof body.retry_after === 'number') seconds = body.retry_after;
  } catch { /* header only */ }
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 1;
  return Math.min(seconds, 60) * 1000;
}

export class DiscordRest {
  private readonly o: Required<Omit<RestOptions, 'fetchImpl'>> & { fetchImpl: typeof fetch };

  constructor(opts: RestOptions) {
    this.o = {
      fetchImpl: opts.fetchImpl ?? fetch,
      baseUrl: opts.baseUrl ?? DISCORD_API,
      timeoutMs: opts.timeoutMs ?? 15_000,
      fileTimeoutMs: opts.fileTimeoutMs ?? 120_000,
      sleep: opts.sleep ?? defaultSleep,
      max429Waits: opts.max429Waits ?? 5,
      getToken: opts.getToken,
      logger: opts.logger,
    };
  }

  private headers(contentType: string | null = 'application/json'): Record<string, string> {
    const token = this.o.getToken();
    if (!token) throw new TokenRejectedError('missing token');
    return { Authorization: `Bot ${token}`, 'User-Agent': USER_AGENT, ...(contentType ? { 'Content-Type': contentType } : {}) };
  }

  /**
   * POST a message. Never retries on ambiguity: timeouts, connection drops, truncated bodies and 5xx
   * all yield `unknown`. Only 429 (which guarantees the message was not created) is waited out;
   * `stillWanted` is asked again after every such wait, false ends in `failed` / `cancelled`.
   */
  async createMessage(
    channelId: string,
    msg: { content: string; nonce: string; replyToMessageId?: string; mentionRepliedUser?: boolean },
    stillWanted?: () => boolean,
  ): Promise<SendOutcome> {
    const body = JSON.stringify({
      content: msg.content,
      nonce: msg.nonce,
      enforce_nonce: true,
      allowed_mentions: { parse: [], replied_user: msg.mentionRepliedUser ?? true },
      ...(msg.replyToMessageId ? { message_reference: { message_id: msg.replyToMessageId, fail_if_not_exists: false } } : {}),
    });
    return this.post(`/channels/${channelId}/messages`, body, stillWanted);
  }

  /**
   * POST one message with files, under the same no-retry rule: all of them arrive, or none.
   * `stillWanted` is asked again after every 429 wait; false ends in `failed` / `cancelled`.
   * `extra` adds embeds and buttons.
   */
  async createFileMessage(
    channelId: string,
    msg: { content: string; nonce: string; replyToMessageId?: string; files: Array<{ name: string; data: Uint8Array }>; extra?: { embeds: unknown[]; components: unknown[] } },
    stillWanted?: () => boolean,
  ): Promise<SendOutcome> {
    const form = new FormData();
    form.set('payload_json', JSON.stringify({
      content: msg.content,
      nonce: msg.nonce,
      enforce_nonce: true,
      allowed_mentions: { parse: [], ...(msg.replyToMessageId ? { replied_user: true } : {}) },
      ...(msg.replyToMessageId ? { message_reference: { message_id: msg.replyToMessageId, fail_if_not_exists: false } } : {}),
      ...msg.extra,
      attachments: msg.files.map((f, id) => ({ id, filename: f.name })),
    }));
    msg.files.forEach((f, n) => form.set(`files[${n}]`, new Blob([f.data as BlobPart]), f.name));
    return this.post(`/channels/${channelId}/messages`, form, stillWanted);
  }

  /** The DM channel with this user. Opening one sends nothing, so callers may try again. */
  async openDm(userId: string): Promise<OpenDmOutcome> {
    const r = await this.post('/users/@me/channels', JSON.stringify({ recipient_id: userId }));
    return r.kind === 'sent' ? { kind: 'ok', channelId: r.id } : r;
  }

  /**
   * Tell Discord a button press arrived (type 6: nothing to show yet). It allows 3 seconds, so there is one try.
   * The token in the address is a credential: neither it nor an error text that may quote it is ever logged.
   */
  async acknowledgePress(interactionId: string, token: string): Promise<void> {
    try {
      const res = await this.o.fetchImpl(`${this.o.baseUrl}/interactions/${interactionId}/${token}/callback`, {
        method: 'POST',
        headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 6 }),
        signal: AbortSignal.timeout(this.o.timeoutMs),
        redirect: 'error',
      });
      await res.body?.cancel();
      if (!res.ok) this.o.logger.warn('回應按鈕失敗', { status: res.status });
    } catch (err) {
      this.o.logger.warn('回應按鈕失敗', { reason: (err as Error).name });
    }
  }

  /** POST that creates something with an `id`. FormData gets its content type (boundary) from fetch. */
  private async post(path: string, body: string | FormData, stillWanted?: () => boolean): Promise<SendOutcome> {
    const upload = typeof body !== 'string';
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.o.fetchImpl(`${this.o.baseUrl}${path}`, {
          method: 'POST',
          headers: this.headers(upload ? null : undefined),
          body,
          signal: AbortSignal.timeout(upload ? this.o.fileTimeoutMs : this.o.timeoutMs),
          redirect: 'error',
        });
      } catch (err) {
        if (err instanceof TokenRejectedError) return { kind: 'failed', status: null, code: 'missing_token' };
        const name = (err as Error).name;
        return { kind: 'unknown', status: null, code: name === 'TimeoutError' ? 'timeout' : 'network_error' };
      }

      if (res.status === 429) {
        if (attempt >= this.o.max429Waits) return { kind: 'failed', status: 429, code: 'rate_limited' };
        const wait = await readRetryAfter(res);
        this.o.logger.warn(`Discord 429，等待 ${wait}ms 後繼續`, { path });
        await this.o.sleep(wait);
        if (stillWanted && !stillWanted()) return { kind: 'failed', status: 429, code: 'cancelled' };
        continue;
      }
      if (res.status >= 200 && res.status < 300) {
        try {
          const json = (await res.json()) as { id?: string };
          if (typeof json.id !== 'string') return { kind: 'unknown', status: res.status, code: 'malformed_response' };
          return { kind: 'sent', id: json.id, status: res.status };
        } catch {
          return { kind: 'unknown', status: res.status, code: 'truncated_response' };
        }
      }
      if (res.status >= 400 && res.status < 500) {
        let code = `http_${res.status}`;
        try {
          const j = (await res.json()) as { code?: number };
          if (typeof j.code === 'number') code = `discord_${j.code}`;
        } catch { /* ignore */ }
        return { kind: 'failed', status: res.status, code };
      }
      return { kind: 'unknown', status: res.status, code: `http_${res.status}` };
    }
  }

  /**
   * PATCH an existing message (progress placeholders and their final replacement). 429 waits
   * retry_after; 404 is surfaced so callers can fall back to a fresh POST when a placeholder
   * was manually deleted. Never retried after ambiguous network/5xx outcomes.
   */
  async editMessage(
    channelId: string,
    messageId: string,
    msg: { content: string; mentionRepliedUser?: boolean; components?: unknown[] },
  ): Promise<SendOutcome> {
    const body = JSON.stringify({
      content: msg.content,
      allowed_mentions: { parse: [], replied_user: msg.mentionRepliedUser ?? false },
      ...(msg.components ? { components: msg.components } : {}),
    });
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.o.fetchImpl(`${this.o.baseUrl}/channels/${channelId}/messages/${messageId}`, {
          method: 'PATCH',
          headers: this.headers(),
          body,
          signal: AbortSignal.timeout(this.o.timeoutMs),
          redirect: 'error',
        });
      } catch (err) {
        if (err instanceof TokenRejectedError) return { kind: 'failed', status: null, code: 'missing_token' };
        const name = (err as Error).name;
        return { kind: 'unknown', status: null, code: name === 'TimeoutError' ? 'timeout' : 'network_error' };
      }
      if (res.status === 429) {
        if (attempt >= this.o.max429Waits) return { kind: 'failed', status: 429, code: 'rate_limited' };
        const wait = await readRetryAfter(res);
        this.o.logger.warn(`Discord 429（編輯訊息），等待 ${wait}ms 後繼續`, { channelId, messageId });
        await this.o.sleep(wait);
        continue;
      }
      if (res.status >= 200 && res.status < 300) {
        try {
          const json = (await res.json()) as { id?: string };
          return { kind: 'sent', id: typeof json.id === 'string' ? json.id : messageId, status: res.status };
        } catch {
          return { kind: 'unknown', status: res.status, code: 'truncated_response' };
        }
      }
      if (res.status >= 400 && res.status < 500) {
        let code = `http_${res.status}`;
        try {
          const j = (await res.json()) as { code?: number };
          if (typeof j.code === 'number') code = `discord_${j.code}`;
        } catch { /* ignore */ }
        return { kind: 'failed', status: res.status, code };
      }
      return { kind: 'unknown', status: res.status, code: `http_${res.status}` };
    }
  }

  async deleteMessage(channelId: string, messageId: string): Promise<DeleteOutcome> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.o.fetchImpl(`${this.o.baseUrl}/channels/${channelId}/messages/${messageId}`, {
          method: 'DELETE',
          headers: this.headers(),
          signal: AbortSignal.timeout(this.o.timeoutMs),
          redirect: 'error',
        });
      } catch (err) {
        if (err instanceof TokenRejectedError) return { ok: false, status: null, code: 'missing_token' };
        return { ok: false, status: null, code: (err as Error).name === 'TimeoutError' ? 'timeout' : 'network_error' };
      }
      if (res.status === 429) {
        if (attempt >= this.o.max429Waits) return { ok: false, status: 429, code: 'rate_limited' };
        await this.o.sleep(await readRetryAfter(res));
        continue;
      }
      if (res.status === 404) return { ok: true, status: 404, notFound: true };
      if (res.status >= 200 && res.status < 300) {
        // Drain body so sockets can be reused; DELETE may be 204.
        try { await res.arrayBuffer(); } catch { /* ignore */ }
        return { ok: true, status: res.status, notFound: false };
      }
      try { await res.arrayBuffer(); } catch { /* ignore */ }
      return { ok: false, status: res.status, code: `http_${res.status}` };
    }
  }

  async triggerTyping(channelId: string): Promise<void> {
    try {
      await this.o.fetchImpl(`${this.o.baseUrl}/channels/${channelId}/typing`, {
        method: 'POST',
        headers: this.headers(),
        signal: AbortSignal.timeout(this.o.timeoutMs),
      });
    } catch (err) {
      this.o.logger.debug('typing 失敗', err);
    }
  }

  /** GET with bounded exponential backoff. 401 → TokenRejectedError. */
  async get<T>(path: string, retries = 3): Promise<T> {
    let lastErr: unknown;
    for (let i = 0; i <= retries; i++) {
      try {
        const res = await this.o.fetchImpl(`${this.o.baseUrl}${path}`, {
          headers: this.headers(),
          signal: AbortSignal.timeout(this.o.timeoutMs),
        });
        if (res.status === 401) throw new TokenRejectedError('401');
        if (res.status === 429) {
          lastErr = new Error('HTTP 429');
          if (i < retries) await this.o.sleep(await readRetryAfter(res));
          continue;
        }
        if (res.ok) return (await res.json()) as T;
        if (res.status < 500) throw new NonRetryableError(`HTTP ${res.status}`);
        lastErr = new Error(`HTTP ${res.status}`);
      } catch (err) {
        if (err instanceof TokenRejectedError || err instanceof NonRetryableError) throw err;
        lastErr = err;
      }
      if (i < retries) await this.o.sleep(500 * 2 ** i);
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}
