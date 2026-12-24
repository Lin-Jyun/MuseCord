import sea from 'node:sea';
import { fileURLToPath } from 'node:url';
import { runScanProcess } from './scan-process.ts';

export type FileFinding =
  | 'pii_secret' | 'pii_card' | 'pii_tw_id' | 'custom_keyword' | 'gps' // hard
  | 'pii_email' | 'pii_phone' // soft
  | 'media' | 'images_inside' | 'unreadable'; // could not be fully checked

/** Counts, summed over files. Only these numbers ever leave the scan process. */
export interface FileScan { findings: Partial<Record<FileFinding, number>> }

export const HARD_FINDINGS: readonly FileFinding[] = ['pii_secret', 'pii_card', 'pii_tw_id', 'custom_keyword', 'gps'];

const FILE_TIMEOUT_MS = 20_000;
const TOTAL_TIMEOUT_MS = 60_000;

/** This program again: the packaged executable, the bundle, or main.ts when running from source. */
function scanCommand(): string[] {
  if (sea.isSea()) return [process.execPath, '--scan-files'];
  const entry = typeof __filename === 'string' ? __filename : fileURLToPath(new URL('./main.ts', import.meta.url));
  return [process.execPath, entry, '--scan-files'];
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Look for private data in files. Each file gets its own process, one at a time, so a file that
 * hangs or crashes its parser takes nothing else with it. Never throws: whatever goes wrong adds
 * `unreadable` for the files not finished yet, to what was found in them until then. Time spent waiting for other calls does not count.
 */
export function scanFiles(
  files: Array<{ name: string; data: Uint8Array }>,
  keywords: readonly string[],
  opts: { totalTimeoutMs?: number; signal?: AbortSignal } = {},
): Promise<FileScan> {
  const { signal } = opts;
  let started = false;
  const turn = queue.then(() => {
    started = true;
    return scanAll(files, keywords, opts.totalTimeoutMs ?? TOTAL_TIMEOUT_MS, signal);
  });
  queue = turn;
  if (!signal) return turn;
  // Aborting ends the wait at once; a scan already running resolves when its process is gone.
  return new Promise((resolve) => {
    const giveUp = () => {
      if (!started) resolve({ findings: files.length ? { unreadable: files.length } : {} });
    };
    if (signal.aborted) giveUp();
    else signal.addEventListener('abort', giveUp, { once: true });
    void turn.then((result) => {
      signal.removeEventListener('abort', giveUp);
      resolve(result);
    });
  });
}

async function scanAll(files: Array<{ name: string; data: Uint8Array }>, keywords: readonly string[], totalMs: number, signal?: AbortSignal): Promise<FileScan> {
  const findings: FileScan['findings'] = {};
  const deadline = Date.now() + totalMs;
  for (const file of files) {
    const left = Math.min(FILE_TIMEOUT_MS, deadline - Date.now());
    const counts: FileScan['findings'] = left > 0 && !signal?.aborted ? await scanOne(file, keywords, left, signal) : { unreadable: 1 };
    for (const [k, n] of Object.entries(counts) as Array<[FileFinding, number]>) findings[k] = (findings[k] ?? 0) + n;
  }
  return { findings };
}

/** The process gets the type, the size and the content; not the name. */
function scanOne(file: { name: string; data: Uint8Array }, keywords: readonly string[], timeoutMs: number, signal?: AbortSignal) {
  const type = /\.([^.]+)$/.exec(file.name)?.[1] ?? '';
  const header = Buffer.from(`${JSON.stringify({ type, size: file.data.length, keywords })}\n`);
  return runScanProcess(scanCommand(), Buffer.concat([header, file.data]), timeoutMs, signal);
}
