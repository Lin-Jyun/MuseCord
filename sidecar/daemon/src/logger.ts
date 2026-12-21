import fs from 'node:fs';
import path from 'node:path';

/** Patterns that must never reach a log file. Order matters: specific before generic. */
const PATTERNS: Array<[RegExp, string]> = [
  // Discord bot token: base64(user id).timestamp.hmac
  [/[A-Za-z\d_-]{20,30}\.[A-Za-z\d_-]{5,7}\.[A-Za-z\d_-]{25,}/g, '[REDACTED_DISCORD_TOKEN]'],
  // Authorization header values
  [/\b(Bearer|Bot|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  // OpenAI-style keys
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '[REDACTED_KEY]'],
  // key=value / "key": "value" style secrets
  [
    /(["']?(?:token|secret|api[_-]?key|authorization|password|cookie|session)["']?\s*[:=]\s*["']?)[^"'\s,}&]+/gi,
    '$1[REDACTED]',
  ],
  // 256-bit hex (local API bearer token format)
  [/\b[a-f0-9]{64}\b/gi, '[REDACTED_HEX]'],
];

const knownSecrets = new Set<string>();
let privacyKeywordRegex: RegExp | null = null;

/** Register an exact secret value so it is redacted even if it matches no pattern. */
export function registerSecret(value: string | null | undefined): void {
  if (value && value.length >= 6) knownSecrets.add(value);
}

/**
 * Register owner-curated privacy keywords in memory only so no log line can ever contain one.
 * Keywords may be as short as two characters (SPEC §2.2/§2.3), unlike ordinary secrets.
 */
export function setPrivacyKeywords(keywords: readonly string[]): void {
  const cleaned = [...new Set(keywords.map((k) => k.trim()).filter((k) => k.length >= 2))].sort((a, b) => b.length - a.length);
  if (cleaned.length === 0) {
    privacyKeywordRegex = null;
    return;
  }
  const escaped = cleaned.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  privacyKeywordRegex = new RegExp(escaped.join('|'), 'giu');
}

export function redact(input: string): string {
  let out = input;
  for (const secret of knownSecrets) {
    if (out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  }
  if (privacyKeywordRegex) out = out.replace(privacyKeywordRegex, '[REDACTED_KEYWORD]');
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(msg: string, meta?: unknown): void;
  info(msg: string, meta?: unknown): void;
  warn(msg: string, meta?: unknown): void;
  error(msg: string, meta?: unknown): void;
}

export interface FileLoggerOptions {
  dir: string;
  fileName?: string;
  maxBytes?: number;
  maxFiles?: number;
  minLevel?: LogLevel;
}

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function formatMeta(meta: unknown): string {
  if (meta === undefined) return '';
  if (meta instanceof Error) return ` ${meta.name}: ${meta.message}`;
  try {
    return ' ' + JSON.stringify(meta);
  } catch {
    return ' [unserializable]';
  }
}

/** Size-rotated file logger: daemon.log, daemon.log.1 … daemon.log.{maxFiles-1}. Every line is redacted. */
export class FileLogger implements Logger {
  private readonly file: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly minLevel: number;
  private size: number;

  constructor(opts: FileLoggerOptions) {
    fs.mkdirSync(opts.dir, { recursive: true });
    this.file = path.join(opts.dir, opts.fileName ?? 'daemon.log');
    this.maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
    this.maxFiles = opts.maxFiles ?? 5;
    this.minLevel = LEVELS[opts.minLevel ?? 'info'];
    try {
      this.size = fs.statSync(this.file).size;
    } catch {
      this.size = 0;
    }
  }

  private rotate(): void {
    for (let i = this.maxFiles - 1; i >= 1; i--) {
      const src = i === 1 ? this.file : `${this.file}.${i - 1}`;
      const dst = `${this.file}.${i}`;
      try {
        if (fs.existsSync(src)) fs.renameSync(src, dst);
      } catch {
        /* best effort */
      }
    }
    this.size = 0;
  }

  private write(level: LogLevel, msg: string, meta?: unknown): void {
    if (LEVELS[level] < this.minLevel) return;
    const line = redact(`${new Date().toISOString()} [${level.toUpperCase()}] ${msg}${formatMeta(meta)}`) + '\n';
    const bytes = Buffer.byteLength(line);
    if (this.size + bytes > this.maxBytes) this.rotate();
    try {
      fs.appendFileSync(this.file, line);
      this.size += bytes;
    } catch {
      /* logging must never crash the daemon */
    }
  }

  debug(msg: string, meta?: unknown) { this.write('debug', msg, meta); }
  info(msg: string, meta?: unknown) { this.write('info', msg, meta); }
  warn(msg: string, meta?: unknown) { this.write('warn', msg, meta); }
  error(msg: string, meta?: unknown) { this.write('error', msg, meta); }
}

/** In-memory logger for tests. Lines are redacted exactly like the file logger. */
export class MemoryLogger implements Logger {
  readonly lines: string[] = [];
  private push(level: string, msg: string, meta?: unknown) {
    this.lines.push(redact(`[${level}] ${msg}${formatMeta(meta)}`));
  }
  debug(msg: string, meta?: unknown) { this.push('debug', msg, meta); }
  info(msg: string, meta?: unknown) { this.push('info', msg, meta); }
  warn(msg: string, meta?: unknown) { this.push('warn', msg, meta); }
  error(msg: string, meta?: unknown) { this.push('error', msg, meta); }
}
