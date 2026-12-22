// HTTP helpers. Kept free of Workers-only imports so they can be tested in Node.

export type Route =
  | { kind: 'daemon' }
  | { kind: 'ws'; key: string | null; instance: string | null }
  | { kind: 'video'; track: string }
  | { kind: 'thumb'; track: string }
  | null;

export function route(method: string, url: URL): Route {
  if (method !== 'GET') return null;
  if (url.pathname === '/daemon') return { kind: 'daemon' };
  if (url.pathname === '/ws') return { kind: 'ws', key: url.searchParams.get('key'), instance: url.searchParams.get('instance') };
  const m = /^\/(video|thumb)\/([a-f0-9]{32})$/.exec(url.pathname);
  return m ? { kind: m[1] as 'video' | 'thumb', track: m[2] } : null;
}

const sha256 = async (s: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));

export async function authorized(header: string | null, expected: string | undefined): Promise<boolean> {
  if (!expected || expected.length < 32) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  if (!m) return false;
  const [a, b] = [await sha256(m[1]), await sha256(expected)];
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Discord blocks YouTube's image host inside Activities, so covers are passed on; nothing else is ever fetched. */
export function isCoverUrl(raw: string | null): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && /^i\d?\.ytimg\.com$/.test(u.hostname) && !u.port && !u.username && !u.password;
  } catch {
    return false;
  }
}

export const plain = (status: number, body: string) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
