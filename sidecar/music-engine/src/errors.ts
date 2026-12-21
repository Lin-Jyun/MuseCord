/** Error type shared by engine internals and the NDJSON protocol layer. */
export class EngineError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
  }
}

export interface SerializedEngineError {
  code: string;
  message: string;
}

/**
 * Normalize any thrown value into the wire error shape. Unknown errors become a generic
 * message so that internals (paths, URLs, tokens) never leak to Discord/UI callers.
 */
export function toEngineError(err: unknown): EngineError {
  if (err instanceof EngineError) return err;
  if (isAbortError(err)) return new EngineError('CANCELLED', '操作已取消。');
  return new EngineError('INTERNAL', '音樂引擎發生未預期的錯誤。');
}

export function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError');
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
