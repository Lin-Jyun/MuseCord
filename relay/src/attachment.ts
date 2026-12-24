// Passes one of the Owner's Discord attachments on to Muse without storing it. Kept free of Workers-only imports so it can be tested in Node.
import { HubError, LIMITS } from './hub.ts';
import { isDiscordAttachmentUrl, LOCKED_DOWN, type FetchLike } from './image.ts';

/** A pipe that breaks off with an error unless exactly `size` bytes pass through it. */
export type ExactLength = (size: number) => { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };

const HEADERS_MS = 60_000;
const BODY_MS = 240_000;
const PIECE_BYTES = 262_144;
/** `min` waits until that much is there or the body ends; TypeScript does not know it yet. */
interface MinReader { read(view: Uint8Array, options: { min: number }): Promise<{ done: boolean; value?: Uint8Array }>; cancel(reason?: unknown): Promise<void> }

/** For Node. The Worker uses the runtime's own FixedLengthStream, which needs no JavaScript per chunk. */
export const exactLength: ExactLength = (size) => {
  let left = size;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, c) {
      left -= chunk.byteLength;
      if (left < 0) throw new Error('body too long');
      c.enqueue(chunk);
    },
    flush() {
      if (left > 0) throw new Error('body too short');
    },
  });
};

/**
 * For a body that does not say how long it is. Muse was told `size`, so once that many bytes are out the file
 * looks complete; the last piece therefore waits until the end shows that nothing follows. Large reads keep
 * the CPU time low: the free plan allows 10 ms per request.
 */
async function pumpChecked(body: ReadableStream<Uint8Array>, writable: WritableStream<Uint8Array>, size: number, signal: AbortSignal): Promise<void> {
  const writer = writable.getWriter();
  let reader: MinReader | undefined;
  const stop = () => {
    void writer.abort(signal.reason).catch(() => {}); // first: a cancelled read ends like a finished one
    void reader?.cancel(signal.reason).catch(() => {});
  };
  try {
    reader = body.getReader({ mode: 'byob' }) as unknown as MinReader;
    signal.addEventListener('abort', stop);
    let left = size;
    let held: Uint8Array | undefined;
    for (;;) {
      const { done, value } = await reader.read(new Uint8Array(PIECE_BYTES), { min: PIECE_BYTES });
      if (value?.byteLength) {
        left -= value.byteLength;
        if (left < 0) throw new Error('body too long');
        if (held) await writer.write(held);
        held = value;
      }
      if (done) break;
    }
    if (left > 0) throw new Error('body too short');
    if (held) await writer.write(held);
    await writer.close();
  } catch (err) {
    void reader?.cancel(err).catch(() => {});
    await writer.abort(err);
    throw err;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/**
 * The announced size is that of the original file, so it alone decides whether the answer is complete:
 * a CDN may compress text or leave out the length, and `fetch` decodes the body.
 * Errors never mention the upstream URL: it is a signed link that anyone could open.
 */
export async function proxyAttachment(url: string, size: number, fetchImpl: FetchLike, exactly: ExactLength): Promise<Response> {
  if (!isDiscordAttachmentUrl(url)) throw new HubError(404, 'no such file');
  const unavailable = () => new HubError(502, 'file unavailable');
  const abort = new AbortController();
  let timer = setTimeout(() => abort.abort(), HEADERS_MS);
  let res: Response;
  try {
    // No inbound header is forwarded, so MUSE_TOKEN can never reach Discord.
    res = await fetchImpl(url, { method: 'GET', headers: { accept: '*/*', 'accept-encoding': 'identity' }, redirect: 'manual', cache: 'no-store', signal: abort.signal });
  } catch {
    throw unavailable();
  } finally {
    clearTimeout(timer);
  }
  // The length of a compressed answer says nothing about the file.
  const length = res.headers.has('content-encoding') ? null : res.headers.get('content-length');
  if (res.status !== 200 || !res.body || size < 1 || size > LIMITS.attachmentBytes || (length !== null && length !== String(size))) {
    void res.body?.cancel().catch(() => {});
    throw unavailable();
  }
  const { readable, writable } = exactly(size);
  timer = setTimeout(() => abort.abort(), BODY_MS); // a silent CDN must not hold the connection open for ever
  // Whatever goes wrong here reaches Muse as a broken body.
  const sent = length === null ? pumpChecked(res.body, writable, size, abort.signal) : res.body.pipeTo(writable, { signal: abort.signal });
  void sent.catch(() => {}).finally(() => clearTimeout(timer));
  return new Response(readable as BodyInit, {
    headers: {
      ...LOCKED_DOWN,
      'content-type': 'application/octet-stream',
      'content-length': String(size),
      'content-disposition': 'attachment; filename="attachment"',
    },
  });
}
