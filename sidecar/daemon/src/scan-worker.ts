import fs from 'node:fs';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import type { FileFinding } from './file-scan.ts';
import { countPrivacy } from './privacy.ts';
import { countBareMobiles } from './scan-csv.ts';
import { mediaType, scanMedia } from './scan-media.ts';
import { scanOffice } from './scan-office.ts';
import { scanPdf } from './scan-pdf.ts';
import { decodeText, type Collected } from './scan-text.ts';
import { countWrapped, textParagraphs } from './scan-wrap.ts';

const MAX_MEMORY_BYTES = 1024 * 1024 * 1024;
/** Only matters when MuseCord dies while a scan is running; normally it ends the process earlier. */
const MAX_LIFETIME_MS = 30_000;

const OFFICE = new Set(['docx', 'xlsx', 'pptx']);
const MEDIA = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp3', 'wav', 'mp4', 'tif', 'tiff']);

type Counts = Partial<Record<FileFinding, number>>;

function addTo(total: Counts, more: Counts): void {
  for (const [k, n] of Object.entries(more) as Array<[FileFinding, number]>) total[k] = (total[k] ?? 0) + n;
}

function countReadings(readings: readonly string[], keywords: readonly string[]): Counts {
  const most: Counts = {};
  for (const text of readings) {
    for (const [k, n] of Object.entries(countPrivacy(text, keywords)) as Array<[FileFinding, number]>) most[k] = Math.max(most[k] ?? 0, n);
  }
  return most;
}

/**
 * Check one file in this process. Never throws; what was found before an error still counts.
 * `onFound` gets the counts so far whenever a new kind of finding turns up.
 */
export async function scanBytes(name: string, data: Uint8Array, keywords: readonly string[], onFound: (soFar: Counts) => void = () => {}): Promise<Counts> {
  const ext = /\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? '';
  const soFar: Counts = {};
  const done = { text: 0, attributes: 0, readings: [] as number[], wrapped: 0, phones: 0 };
  const found: Collected = {
    text: [], attributes: [], readings: [], wrapped: [], phones: 0, flags: new Set(),
    checkpoint() {
      const known = Object.keys(soFar).length;
      addTo(soFar, countPrivacy(found.text.slice(done.text).join('\n'), keywords));
      addTo(soFar, countPrivacy(found.attributes.slice(done.attributes).join('\n'), keywords, { wholeWords: true }));
      addTo(soFar, countReadings(found.readings.map((r, i) => r.slice(done.readings[i] ?? 0).join('\n')), keywords));
      addTo(soFar, countWrapped(found.wrapped.slice(done.wrapped)));
      if (found.phones > done.phones) addTo(soFar, { pii_phone: found.phones - done.phones });
      done.text = found.text.length;
      done.attributes = found.attributes.length;
      done.readings = found.readings.map((r) => r.length);
      done.wrapped = found.wrapped.length;
      done.phones = found.phones;
      for (const flag of found.flags) soFar[flag] = 1;
      if (Object.keys(soFar).length > known) onFound(soFar);
    },
  };
  try {
    if (OFFICE.has(ext)) scanOffice(ext, data, found);
    else if (ext === 'pdf') await scanPdf(data, found);
    else if (MEDIA.has(ext)) scanMedia(ext, data, found);
    else scanText(ext, data, found);
  } catch {
    found.flags.add('unreadable');
  }
  // Once more over everything: a keyword may be spread over two parts.
  const counts: Counts = {};
  try {
    addTo(counts, countPrivacy(found.text.join('\n'), keywords));
    addTo(counts, countPrivacy(found.attributes.join('\n'), keywords, { wholeWords: true }));
    addTo(counts, countReadings(found.readings.map((r) => r.join('\n')), keywords));
    addTo(counts, countWrapped(found.wrapped));
    if (found.phones) addTo(counts, { pii_phone: found.phones });
  } catch {
    addTo(counts, soFar);
    found.flags.add('unreadable');
  }
  for (const flag of found.flags) counts[flag] = 1;
  return counts;
}

function scanText(ext: string, data: Uint8Array, out: Collected): void {
  const head = Buffer.from(data.subarray(0, 12));
  const text = decodeText(data);
  if (text === null || mediaType(head) || /^(?:%PDF-|\{\\rtf)/.test(head.toString('latin1'))) throw new Error('not plain text');
  const prose = ext === 'txt' || ext === 'md';
  // "> " in front of quoted lines would keep a keyword apart that goes on in the next line.
  const plain = prose ? text.replace(/^[ \t]*(?:>[ \t]?)+/gm, '') : text;
  out.text.push(plain);
  if (prose) out.wrapped.push(...textParagraphs(plain));
  if (ext === 'csv') out.phones += countBareMobiles(text);
}

/**
 * Entry point of `--scan-files`: one file on stdin; on stdout one line of JSON counts for each new
 * kind of finding, one with the final counts, and "end".
 */
export async function scanMain(): Promise<void> {
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch { /* only a courtesy to the rest of the PC */ }
  // Parsers run without a break, so another thread has to watch them.
  new Worker(
    `const end = Date.now() + ${MAX_LIFETIME_MS};
     setInterval(() => { if (Date.now() > end || process.memoryUsage.rss() > ${MAX_MEMORY_BYTES}) process.kill(process.pid, 'SIGKILL'); }, 25);`,
    { eval: true },
  );
  for (const key of ['log', 'info', 'debug', 'warn', 'error'] as const) console[key] = () => {};
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const input = Buffer.concat(chunks);
    const split = input.indexOf('\n');
    const { type, size, keywords } = JSON.parse(input.toString('utf8', 0, split)) as { type: string; size: number; keywords: string[] };
    const data = input.subarray(split + 1);
    if (data.length !== size) process.exit(1);
    // Written at once: the process may not live long enough to come back to its event loop.
    const print = (counts: Counts) => fs.writeSync(1, `${JSON.stringify(counts)}\n`);
    print(await scanBytes(`.${type}`, data, keywords, print));
    fs.writeSync(1, 'end\n');
    process.exit(0);
  } catch {
    process.exit(1);
  }
}
