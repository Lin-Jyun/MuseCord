/**
 * YouTube stream URLs from yt-dlp's TV clients are not usable immediately: when the video has a
 * pre-roll ad (yt-dlp logs "Detected a 6s ad for tv_samsung"), googlevideo answers 403 until the
 * ad window has passed. Starting ffmpeg right after resolving therefore fails every time.
 *
 * Before spawning ffmpeg we poll the URL with a 1-byte range request and wait while it answers 403.
 * Any other outcome (206/200, other HTTP errors, network failures) returns right away so ffmpeg
 * can play or report the real error itself.
 */
export interface StreamReadyOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Give up waiting after this long and let ffmpeg try anyway. */
  deadlineMs?: number;
  intervalMs?: number;
}

export const STREAM_READY_DEADLINE_MS = 20_000;
const STREAM_READY_INTERVAL_MS = 1_000;
const REQUEST_TIMEOUT_MS = 5_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Resolves true when the URL is ready (or not worth waiting for), false on deadline/abort. */
export async function waitForStreamReady(url: string, options: StreamReadyOptions = {}): Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const deadline = now() + (options.deadlineMs ?? STREAM_READY_DEADLINE_MS);
  const interval = options.intervalMs ?? STREAM_READY_INTERVAL_MS;

  for (;;) {
    if (options.signal?.aborted) return false;
    let status: number;
    try {
      const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS)];
      if (options.signal) signals.push(options.signal);
      const res = await fetchImpl(url, { headers: { Range: 'bytes=0-0' }, signal: AbortSignal.any(signals) });
      status = res.status;
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
    } catch {
      return !options.signal?.aborted; // network trouble: let ffmpeg surface it
    }
    if (status !== 403) return true;
    if (now() + interval > deadline) return false;
    await sleep(interval);
  }
}
