import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { FileFinding } from './file-scan.ts';

const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_HEAP_MB = 768;
const KNOWN: ReadonlySet<string> = new Set<FileFinding>([
  'pii_secret', 'pii_card', 'pii_tw_id', 'custom_keyword', 'gps', 'pii_email', 'pii_phone', 'media', 'images_inside', 'unreadable',
]);

type Counts = Partial<Record<FileFinding, number>>;

function parseCounts(line: string): Counts | null {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    return Object.entries(value).every(([k, n]) => KNOWN.has(k) && Number.isSafeInteger(n) && n > 0) ? value : null;
  } catch {
    return null;
  }
}

/** The last line before "end". Without a proper end: everything reported so far, plus `unreadable`. */
function readCounts(output: string, endedWell: boolean): Counts {
  const lines = output.split('\n');
  const atEnd = lines.length > 1 && lines.at(-1) === '' && lines.at(-2) === 'end';
  const parsed = lines.slice(0, atEnd ? -2 : -1).map(parseCounts);
  const complete = endedWell && atEnd && parsed.length > 0 && !parsed.includes(null);
  if (complete) return parsed.at(-1)!;
  // Whatever any line has reported counts, in case the last ones are wrong.
  const counts: Counts = { unreadable: 1 };
  for (const line of parsed) {
    for (const [k, n] of Object.entries(line ?? {}) as Array<[FileFinding, number]>) counts[k] = Math.max(counts[k] ?? 0, n);
  }
  return counts;
}

/**
 * Run a scan process to its end and return its counts. Whatever goes wrong adds `unreadable` to what
 * it had found until then. Resolves only once the process is gone. Never throws.
 */
export function runScanProcess(command: readonly string[], input: Buffer, timeoutMs: number, signal?: AbortSignal): Promise<Counts> {
  if (signal?.aborted) return Promise.resolve({ unreadable: 1 });
  return new Promise((resolve) => {
    // Nothing from our own environment: Windows itself needs only the system folder.
    const env: NodeJS.ProcessEnv = { NODE_OPTIONS: `--max-old-space-size=${MAX_HEAP_MB}`, NODE_NO_WARNINGS: '1' };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      child = spawn(command[0], command.slice(1), { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      return resolve({ unreadable: 1 });
    }
    const output: Buffer[] = [];
    let size = 0;
    let failed = false;
    const stop = () => {
      failed = true;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(stop, Math.max(0, timeoutMs));
    signal?.addEventListener('abort', stop, { once: true });
    const finish = (code: number | null) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve(readCounts(Buffer.concat(output).toString('utf8'), !failed && code === 0));
    };
    child.on('close', finish);
    child.on('error', () => {
      failed = true;
      if (child.pid === undefined) finish(null); // it never started, so it will not close either
    });
    child.stdin.on('error', () => { /* it ended before reading everything */ });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) stop();
      else output.push(chunk);
    });
    child.stdin.end(input);
  });
}
