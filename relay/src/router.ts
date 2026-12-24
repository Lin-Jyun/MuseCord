// HTTP layer (auth, routing, body limits, error mapping). Kept free of Workers-only imports so it can be tested in Node.
import { exactLength, proxyAttachment } from './attachment.ts';
import type { FileStore } from './files.ts';
import { HubError, LIMITS } from './hub.ts';
import { proxyImage, type FetchLike } from './image.ts';

export interface RouterEnv {
  DAEMON_TOKEN?: string;
  MUSE_TOKEN?: string;
  /** Optional: lets a friend's Muse answer messages the Owner's Muse left unanswered. */
  FRIEND_TOKEN?: string;
}
export type HubCall = (op: string, body: unknown, limit: number) => Promise<unknown>;

export const MAX_BODY = 1_000_000;

const ROUTES: Record<string, { role: 'daemon' | 'muse' | 'friend'; op: string }> = {
  'POST /daemon/inbox': { role: 'daemon', op: 'daemon.inbox' },
  'GET /daemon/outbox': { role: 'daemon', op: 'daemon.outbox' },
  'POST /daemon/outbox/ack': { role: 'daemon', op: 'daemon.ack' },
  'GET /daemon/health': { role: 'daemon', op: 'health' },
  'GET /daemon/file': { role: 'daemon', op: 'daemon.file' },
  'POST /daemon/files/done': { role: 'daemon', op: 'daemon.filesDone' },
  'POST /daemon/admin': { role: 'daemon', op: 'daemon.admin' },
  'POST /muse/claim': { role: 'muse', op: 'muse.claim' },
  'POST /muse/reply': { role: 'muse', op: 'muse.reply' },
  'POST /muse/files': { role: 'muse', op: 'muse.files' },
  'POST /muse/typing': { role: 'muse', op: 'muse.typing' },
  'POST /muse/progress': { role: 'muse', op: 'muse.progress' },
  'POST /muse/admin/claim': { role: 'muse', op: 'muse.adminClaim' },
  'POST /muse/admin/result': { role: 'muse', op: 'muse.adminResult' },
  'GET /muse/image': { role: 'muse', op: 'muse.image' },
  'GET /muse/attachment': { role: 'muse', op: 'muse.attachment' },
  'POST /muse/ack': { role: 'muse', op: 'muse.ack' },
  'GET /muse/health': { role: 'muse', op: 'health' },
  'POST /friend/claim': { role: 'friend', op: 'friend.claim' },
  'POST /friend/reply': { role: 'friend', op: 'friend.reply' },
  'POST /friend/ack': { role: 'friend', op: 'friend.ack' },
  'GET /friend/health': { role: 'friend', op: 'friend.health' },
};

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}

/** Constant-time compare of SHA-256 digests (always equal length). */
function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function authorized(req: Request, expected: string | undefined): Promise<boolean> {
  if (!expected || expected.length < 32) return false;
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '');
  if (!m) return false;
  return equalBytes(await sha256(m[1]), await sha256(expected));
}

/** Unguessable poll path derived from a Muse's token: reveals nothing about it and stops working with it. */
async function wakePath(role: 'muse' | 'friend', token: string): Promise<string> {
  const hex = [...(await sha256(`musecord-wake:${token}`))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `/${role}/wake/${hex.slice(0, 32)}`;
}

/** Read at most `max` bytes regardless of Content-Length / chunked encoding. */
export async function readLimited(req: Request, max = MAX_BODY): Promise<string | null> {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let off = 0;
  for (const p of parts) {
    all.set(p, off);
    off += p.byteLength;
  }
  return new TextDecoder().decode(all);
}

export async function handle(
  req: Request, env: RouterEnv, call: HubCall, fetchImpl: FetchLike = (u, i) => fetch(u, i), files?: FileStore, exactly = exactLength,
): Promise<Response> {
  const url = new URL(req.url);
  const waker = req.method === 'GET' ? /^\/(muse|friend)\/wake\//.exec(url.pathname)?.[1] as 'muse' | 'friend' | undefined : undefined;
  if (waker) {
    const token = (waker === 'muse' ? env.MUSE_TOKEN : env.FRIEND_TOKEN) ?? '';
    if (token.length < 32 || !equalBytes(await sha256(url.pathname), await sha256(await wakePath(waker, token)))) return json(401, { error: 'unauthorized' });
    const { signal } = (await call(`${waker}.wake`, undefined, 0)) as { signal: string | null };
    return signal ? json(200, { signal }) : new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  }
  const route = ROUTES[`${req.method} ${url.pathname}`];
  const transfer = route?.op === 'muse.files' || route?.op === 'daemon.file';
  if (!route || (transfer && !files)) return json(404, { error: 'not_found' });
  if (env.DAEMON_TOKEN && env.DAEMON_TOKEN === env.MUSE_TOKEN) return json(500, { error: 'misconfigured: DAEMON_TOKEN and MUSE_TOKEN must differ' });
  if (env.FRIEND_TOKEN && (env.FRIEND_TOKEN === env.DAEMON_TOKEN || env.FRIEND_TOKEN === env.MUSE_TOKEN)) {
    return json(500, { error: 'misconfigured: FRIEND_TOKEN must differ from the other tokens' });
  }
  const expected = { daemon: env.DAEMON_TOKEN, muse: env.MUSE_TOKEN, friend: env.FRIEND_TOKEN }[route.role];
  if (!(await authorized(req, expected))) return json(401, { error: 'unauthorized' });

  let body: unknown = undefined;
  if (req.method === 'POST' && !transfer) {
    const text = await readLimited(req);
    if (text === null) return json(413, { error: 'too_large' });
    if (text.trim() === '') body = {};
    else {
      try {
        body = JSON.parse(text);
      } catch {
        return json(400, { error: 'invalid_json' });
      }
    }
  }
  try {
    if (route.op === 'muse.files') {
      if (Number(req.headers.get('content-length') ?? 0) > LIMITS.fileTotalBytes) return json(413, { error: `files exceed ${LIMITS.fileTotalBytes} bytes in total` });
      return json(200, await files!.put(url.searchParams.get('id') ?? '', url.searchParams.get('name') ?? '', req.body));
    }
    if (route.op === 'daemon.file') {
      const file = await files!.get(url.searchParams.get('id') ?? '');
      return new Response(file.body as BodyInit, {
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(file.size),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    if (route.op === 'muse.image' || route.op === 'muse.attachment') {
      // The hub decides which stored link (if any) may be opened; callers can only name a message and an index.
      const n = url.searchParams.get('n') ?? '';
      const grant = (await call(route.op, { source_message_id: url.searchParams.get('id'), index: /^\d$/.test(n) ? Number(n) : null }, 0)) as { url: string; size: number };
      return route.op === 'muse.image' ? await proxyImage(grant.url, fetchImpl) : await proxyAttachment(grant.url, grant.size, fetchImpl, exactly);
    }
    const result = await call(route.op, body, Number(url.searchParams.get('limit') ?? 20));
    if (route.role === 'daemon' && route.op === 'health') {
      return json(200, { ...(result as object), friend_token_set: (env.FRIEND_TOKEN?.length ?? 0) >= 32 });
    }
    if (route.op === 'friend.health') return json(200, { ...(result as object), wake_path: await wakePath('friend', env.FRIEND_TOKEN!) });
    if (route.role === 'muse' && route.op === 'health') return json(200, { ...(result as object), wake_path: await wakePath('muse', env.MUSE_TOKEN!) });
    return json(200, result);
  } catch (err) {
    if (err instanceof HubError) return json(err.status, { error: err.message });
    const m = /^(\d{3})\|(.*)$/.exec(String((err as Error)?.message ?? ''));
    const code = m ? Number(m[1]) : 0;
    if (code >= 400 && code <= 599) return json(code, { error: m![2] });
    return json(500, { error: 'internal' });
  }
}
