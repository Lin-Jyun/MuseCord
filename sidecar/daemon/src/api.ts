import http from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Logger } from './logger.ts';
import { UnknownSourceError, type ChunkResult } from './idempotency.ts';

export interface ApiDeps {
  getApiToken: () => string | null;
  health: () => Record<string, unknown>;
  reply: (sourceId: string, content: string) => Promise<{ results: ChunkResult[] }>;
  /** Returns false when the source message is unknown. */
  typing: (sourceId: string) => Promise<boolean>;
  /** POST /music/{action} bridge to the independent music engine. */
  music?: (action: string, body: Record<string, unknown>) => Promise<unknown>;
  logger: Logger;
  rateLimit?: { capacity: number; refillPerSec: number };
}

const MAX_BODY = 256 * 1024;
const MAX_CONTENT = 20_000;
const SNOWFLAKE = /^\d{17,20}$/;

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function digest(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

/** Constant-time bearer comparison (hash first so lengths always match). */
export function checkBearer(header: string | undefined, expected: string | null): boolean {
  if (!expected || !header) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return false;
  return timingSafeEqual(digest(m[1]), digest(expected));
}

function send(res: http.ServerResponse, status: number, body?: unknown): void {
  res.statusCode = status;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (body === undefined) {
    res.end();
    return;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function readJson(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const ct = req.headers['content-type'] ?? '';
    if (!/^application\/json\b/i.test(ct)) {
      reject(new HttpError(415, 'content_type_must_be_json'));
      req.resume();
      return;
    }
    let size = 0;
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      if (size > MAX_BODY) return; // already rejected; drain the rest
      size += c.length;
      if (size > MAX_BODY) {
        parts.length = 0;
        reject(new HttpError(413, 'body_too_large'));
        return;
      }
      parts.push(c);
    });
    req.on('end', () => {
      if (size > MAX_BODY) return;
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

/** Simple global token bucket. */
class Bucket {
  private tokens: number;
  private last = Date.now();
  private readonly capacity: number;
  private readonly refillPerSec: number;
  constructor(capacity: number, refillPerSec: number) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.tokens = capacity;
  }
  take(): boolean {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.refillPerSec);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export class LocalApi {
  private server: http.Server | null = null;
  private port: number | null = null;
  /** Unauthenticated traffic (/health and failed auth) cannot starve authenticated /reply. */
  private readonly publicBucket: Bucket;
  private readonly authedBucket: Bucket;
  private readonly deps: ApiDeps;

  constructor(deps: ApiDeps) {
    this.deps = deps;
    const rl = deps.rateLimit ?? { capacity: 30, refillPerSec: 3 };
    this.publicBucket = new Bucket(rl.capacity, rl.refillPerSec);
    this.authedBucket = new Bucket(rl.capacity, rl.refillPerSec);
  }

  get boundPort(): number | null {
    return this.port;
  }

  /** Bind to 127.0.0.1 only. `port` 0 = random. */
  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handle(req, res).catch((err) => {
          if (err instanceof HttpError) return send(res, err.status, { error: err.code });
          this.deps.logger.error('本機 API 內部錯誤', err);
          send(res, 500, { error: 'internal' });
        });
      });
      server.headersTimeout = 10_000;
      server.requestTimeout = 120_000;
      server.on('error', reject);
      server.listen({ host: '127.0.0.1', port }, () => {
        this.server = server;
        this.port = (server.address() as AddressInfo).port;
        resolve(this.port);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
      this.server = null;
      this.port = null;
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // DNS rebinding / browser CSRF defence: exact Host, and no Origin header at all.
    const host = (req.headers.host ?? '').toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) throw new HttpError(403, 'forbidden_host');
    if (req.headers.origin !== undefined) throw new HttpError(403, 'origin_not_allowed');
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${host}`);
    } catch {
      throw new HttpError(400, 'invalid_url');
    }
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /health') {
      if (!this.publicBucket.take()) throw new HttpError(429, 'rate_limited');
      return send(res, 200, this.deps.health());
    }

    if (!checkBearer(req.headers.authorization, this.deps.getApiToken())) {
      if (!this.publicBucket.take()) throw new HttpError(429, 'rate_limited');
      throw new HttpError(401, 'unauthorized');
    }
    if (!this.authedBucket.take()) throw new HttpError(429, 'rate_limited');

    if (route === 'POST /reply') {
      const body = await readJson(req);
      const sourceId = body?.source_message_id;
      const content = body?.content;
      if (typeof sourceId !== 'string' || !SNOWFLAKE.test(sourceId)) throw new HttpError(400, 'invalid_source_message_id');
      if (typeof content !== 'string' || content.trim().length === 0) throw new HttpError(400, 'invalid_content');
      if (content.length > MAX_CONTENT) throw new HttpError(413, 'content_too_long');
      try {
        return send(res, 200, await this.deps.reply(sourceId, content));
      } catch (err) {
        if (err instanceof UnknownSourceError) throw new HttpError(404, 'unknown_source_message');
        throw err;
      }
    }
    if (route === 'POST /typing') {
      const body = await readJson(req);
      const sourceId = body?.source_message_id;
      if (typeof sourceId !== 'string' || !SNOWFLAKE.test(sourceId)) throw new HttpError(400, 'invalid_source_message_id');
      if (!(await this.deps.typing(sourceId))) throw new HttpError(404, 'unknown_source_message');
      return send(res, 204);
    }
    if (url.pathname.startsWith('/music/')) {
      if (!this.deps.music) throw new HttpError(503, 'music_disabled');
      const action = url.pathname.slice('/music/'.length);
      if (!['state', 'play', 'pause', 'resume', 'skip', 'stop', 'volume', 'remove', 'clear'].includes(action)) {
        throw new HttpError(404, 'unknown_music_action');
      }
      const body = await readJson(req);
      const params = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
      return send(res, 200, await this.deps.music(action, params));
    }
    throw new HttpError(404, 'not_found');
  }
}
