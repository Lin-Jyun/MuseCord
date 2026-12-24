// Moves files between HTTP streams and the hub's 1 MB chunks. Kept free of Workers-only imports so it can be tested in Node.
import { HubError, LIMITS, type Hub } from './hub.ts';

export interface Hasher { update(chunk: Uint8Array): Promise<void> | void; hex(): Promise<string> }
export interface StoredFile { name: string; size: number; body: ReadableStream<Uint8Array> }
/** What the router needs; index.ts forwards both to the Durable Object without buffering. */
export interface FileStore {
  put(messageId: string, name: string, body: ReadableStream<Uint8Array> | null): Promise<{ ok: true; file_id: string; size: number }>;
  get(fileId: string): Promise<StoredFile>;
}

/** Control characters, line separators, text-direction controls and invisible characters (joiners are handled apart). */
const UNSAFE = /[\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B\u200C\u200E\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g;
/** A zero-width joiner is part of the name only between two emoji (👨‍👩‍👧). */
const STRAY_JOINER = /(?<!\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]?)\u200D|\u200D(?!\p{Extended_Pictographic})/gu;

const trimName = (s: string) => s.replace(/^\s+|[\s.]+$/g, '');

export function cleanFileName(raw: string): string {
  const base = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1);
  const name = trimName(base.replace(UNSAFE, '').replace(STRAY_JOINER, ''));
  const chars = [...name];
  if (chars.length <= LIMITS.fileNameChars) return name || 'file';
  const dot = chars.lastIndexOf('.');
  const ext = dot > 0 && chars.length - dot < LIMITS.fileNameChars ? chars.slice(dot) : [];
  return trimName([...chars.slice(0, LIMITS.fileNameChars - ext.length), ...ext].join(''));
}

const WINDOWS_PROGRAM = [0x4d, 0x5a]; // "MZ"
const LINUX_PROGRAM = [0x7f, 0x45, 0x4c, 0x46];
const HEAD_BYTES = 4;

function refuseProgram(name: string, head: Uint8Array): void {
  const at = (sig: number[]) => head.length >= sig.length && sig.every((b, i) => head[i] === b);
  // Text may well begin with these two letters ("MZ世代…"), and is not run by its name.
  if (at(LINUX_PROGRAM) || (at(WINDOWS_PROGRAM) && !/\.(txt|md|csv)$/i.test(name))) throw new HubError(415, 'programs are not allowed');
}

/** Stream one upload into the hub. Anything but a complete file is removed again. */
export async function storeUpload(
  hub: Hub, messageId: string, name: string, body: ReadableStream<Uint8Array> | null, hasher: Hasher,
): Promise<{ ok: true; file_id: string; size: number }> {
  const reader = body?.getReader();
  let fileId: string | null = null;
  try {
    const cleaned = cleanFileName(name);
    const begun = hub.fileBegin(messageId, cleaned);
    fileId = begun.fileId;
    let headPending = begun.typed;
    const buf = new Uint8Array(LIMITS.fileChunkBytes);
    let used = 0;
    let idx = 0;
    const flush = async (id: string) => {
      const chunk = buf.subarray(0, used);
      hub.fileChunk(messageId, id, idx++, chunk);
      await hasher.update(chunk);
      used = 0;
    };
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let off = 0; off < value.byteLength; ) {
        const n = Math.min(buf.length - used, value.byteLength - off);
        buf.set(value.subarray(off, off + n), used);
        used += n;
        off += n;
        if (headPending && used >= HEAD_BYTES) {
          refuseProgram(cleaned, buf.subarray(0, HEAD_BYTES));
          headPending = false;
        }
        if (used === buf.length) await flush(fileId);
      }
    }
    if (headPending) refuseProgram(cleaned, buf.subarray(0, used)); // the whole file is shorter than that
    if (used > 0) await flush(fileId);
    return { ok: true, file_id: fileId, size: hub.fileCommit(messageId, fileId, await hasher.hex()) };
  } catch (err) {
    if (fileId) hub.fileAbort(fileId);
    void reader?.cancel().catch(() => {}); // the sender may be gone; never wait for it
    throw err;
  }
}

export function openStored(hub: Hub, fileId: string): StoredFile {
  const { name, size } = hub.fileOpen(fileId);
  let idx = 0;
  // A byte stream, because only those can cross the Durable Object boundary.
  const body = new ReadableStream({
    type: 'bytes',
    pull(c) {
      const chunk = hub.fileRead(fileId, idx++);
      if (chunk) c.enqueue(chunk);
      else if (hub.fileExists(fileId)) c.close();
      else c.error(new HubError(404, 'no such file')); // deleted meanwhile: never pass off a part as the whole
    },
  });
  return { name, size, body };
}
