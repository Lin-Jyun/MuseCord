// Fetches one Discord attachment on behalf of Muse. Kept free of Workers-only imports so it can be tested in Node.
import { HubError } from './hub.ts';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/** Whatever came from Discord is data: never cached, sniffed, or run by a browser. */
export const LOCKED_DOWN = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
};

/** The only upstream this Worker will ever contact: https message attachments on Discord's CDN. */
export function isDiscordAttachmentUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && HOSTS.has(u.hostname) && !u.port && !u.username && !u.password && /^\/(ephemeral-)?attachments\//.test(u.pathname);
  } catch {
    return false;
  }
}

/** Identify the format from the bytes; the sender controls the declared type and file name. */
function sniff(b: Uint8Array): string | null {
  const at = (off: number, sig: number[]) => sig.every((x, i) => b[off + i] === x);
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (at(0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (at(0, [0x47, 0x49, 0x46, 0x38]) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'image/gif';
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp';
  return null;
}

async function readCapped(res: Response): Promise<Uint8Array> {
  const tooLarge = () => new HubError(413, 'image too large');
  if (Number(res.headers.get('content-length') ?? 0) > MAX_IMAGE_BYTES) {
    await res.body?.cancel();
    throw tooLarge();
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_IMAGE_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let off = 0;
  for (const p of parts) {
    all.set(p, off);
    off += p.byteLength;
  }
  return all;
}

/** Errors never mention the upstream URL: it is a signed link that anyone could open. */
export async function proxyImage(url: string, fetchImpl: FetchLike): Promise<Response> {
  if (!isDiscordAttachmentUrl(url)) throw new HubError(404, 'no such image');
  let bytes: Uint8Array;
  try {
    // No inbound header is forwarded, so MUSE_TOKEN can never reach Discord.
    const res = await fetchImpl(url, { method: 'GET', headers: { accept: 'image/*' }, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new HubError(502, 'image unavailable');
    }
    bytes = await readCapped(res);
  } catch (err) {
    if (err instanceof HubError) throw err;
    throw new HubError(502, 'image unavailable');
  }
  const type = sniff(bytes);
  if (!type) throw new HubError(415, 'not a supported image');
  return new Response(bytes as BodyInit, {
    headers: {
      ...LOCKED_DOWN,
      'content-type': type,
      'content-length': String(bytes.byteLength),
      'content-disposition': `attachment; filename="image.${EXT[type]}"`,
    },
  });
}
