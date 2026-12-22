import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../../relay/src/router.ts';
import { Hub, HubError, LIMITS } from '../../relay/src/hub.ts';
import { isDiscordAttachmentUrl, MAX_IMAGE_BYTES } from '../../relay/src/image.ts';
import { memSql } from './helpers.ts';

const D = 'd'.repeat(64);
const M = 'm'.repeat(64);
const env = { DAEMON_TOKEN: D, MUSE_TOKEN: M };
const ID = '800000000000000001';
const SIGNED = 'https://cdn.discordapp.com/attachments/1/2/a.png?ex=aa&is=bb&hm=SIGNATURE';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const att = (over: Record<string, unknown> = {}) => ({ id: '9', filename: 'a.png', contentType: 'image/png', size: 12, width: 1, height: 1, url: SIGNED, ...over });

function setup(attachments: unknown = [att()], upstream: () => Response | Promise<Response> = () => new Response(PNG, { headers: { 'content-type': 'image/png', 'set-cookie': 'x=1' } })) {
  let t = 1_800_000_000_000;
  const hub = new Hub(memSql(), () => t);
  hub.daemonInbox({ messages: [{ messageId: ID, content: 'hi', attachments }] });
  const fetches: Array<{ url: string; init: RequestInit }> = [];
  const call = async (op: string, body: unknown) => {
    if (op === 'muse.image') return hub.museImage(body);
    throw new HubError(404, 'not found');
  };
  const get = (path = `/muse/image?id=${ID}&n=0`, token: string | null = M, method = 'GET') =>
    handle(new Request('https://relay.example' + path, { method, headers: token ? { authorization: `Bearer ${token}` } : {} }), env, call, async (url, init) => {
      fetches.push({ url: String(url), init: init ?? {} });
      return upstream();
    });
  return { hub, get, fetches, tick: (ms: number) => { t += ms; } };
}

test('image: claim hides the Discord link and offers a relay path instead', () => {
  const { hub } = setup([att(), att({ url: 'https://evil.example/a.png' })]);
  const [m] = hub.museClaim({}).messages as any[];
  assert.ok(!JSON.stringify(m).includes('SIGNATURE') && !JSON.stringify(m).includes('evil.example'));
  assert.deepEqual(m.attachments, [{ id: '9', filename: 'a.png', contentType: 'image/png', size: 12, width: 1, height: 1, imagePath: `/muse/image?id=${ID}&n=0` }]);
});

test('image: text-only messages are unchanged by claim', () => {
  const hub = new Hub(memSql());
  hub.daemonInbox({ messages: [{ messageId: ID, content: 'hi' }] });
  assert.equal('attachments' in (hub.museClaim({}).messages[0] as object), false);
});

test('image: claimed message → bytes with locked-down headers; no credentials or cookies cross over', async () => {
  const s = setup();
  s.hub.museClaim({});
  const r = await s.get();
  assert.equal(r.status, 200);
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), PNG);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.match(r.headers.get('content-security-policy')!, /default-src 'none'; sandbox/);
  assert.equal(r.headers.get('content-disposition'), 'attachment; filename="image.png"');
  assert.equal(r.headers.get('set-cookie'), null);
  assert.equal(s.fetches[0].url, SIGNED);
  assert.equal(s.fetches[0].init.redirect, 'manual');
  assert.equal(new Headers(s.fetches[0].init.headers).get('authorization'), null);
});

test('image: only MUSE_TOKEN and GET; nothing is fetched otherwise', async () => {
  const s = setup();
  s.hub.museClaim({});
  assert.equal((await s.get(undefined, D)).status, 401);
  assert.equal((await s.get(undefined, null)).status, 401);
  assert.equal((await s.get(undefined, M, 'POST')).status, 404);
  assert.equal(s.fetches.length, 0);
});

test('image: refused before claim, after the lease, after reply, and for unknown or malformed ids', async () => {
  const s = setup();
  assert.equal((await s.get()).status, 409, 'not claimed yet');
  s.hub.museClaim({ lease_seconds: 60 });
  s.tick(61_000);
  assert.equal((await s.get()).status, 409, 'lease over');
  s.hub.museClaim({});
  assert.equal((await s.get()).status, 200);
  for (const n of ['1', '4', '-1', '1.5', 'x', '']) assert.ok([400, 404].includes((await s.get(`/muse/image?id=${ID}&n=${n}`)).status), n);
  assert.equal((await s.get('/muse/image?id=800000000000000009&n=0')).status, 404);
  assert.equal((await s.get('/muse/image?id=abc&n=0')).status, 400);
  assert.equal((await s.get('/muse/image')).status, 400);
  s.hub.museReply({ source_message_id: ID, content: 'ok' });
  assert.equal((await s.get()).status, 410, 'gone after reply');
  assert.equal(s.fetches.length, 1);
});

test('image: a url parameter is ignored and non-Discord stored links are never fetched (SSRF)', async () => {
  const s = setup([att({ url: 'https://169.254.169.254/attachments/x.png' })]);
  s.hub.museClaim({});
  assert.equal((await s.get(`/muse/image?id=${ID}&n=0&url=${encodeURIComponent(SIGNED)}`)).status, 404);
  assert.equal(s.fetches.length, 0);
  for (const bad of [
    'http://cdn.discordapp.com/attachments/1/2/a.png', 'https://cdn.discordapp.com.evil.example/attachments/a.png', 'https://cdn.discordapp.com:8443/attachments/a.png',
    'https://u:p@cdn.discordapp.com/attachments/a.png', 'https://cdn.discordapp.com/avatars/1/a.png', 'https://cdn.discordapp.com/attachments/../avatars/a.png', 'x', null,
  ]) assert.equal(isDiscordAttachmentUrl(bad), false, String(bad));
  assert.equal(isDiscordAttachmentUrl(SIGNED), true);
});

test('image: redirects, errors, fake types and oversized bodies are rejected without leaking the link', async () => {
  const png = { 'content-type': 'image/png' };
  const cases: Array<[number, () => Response | Promise<Response>]> = [
    [502, () => new Response(null, { status: 302, headers: { location: 'https://evil.example' } })],
    [502, () => new Response('no', { status: 404 })],
    [502, () => { throw new Error('failed ' + SIGNED); }],
    [415, () => new Response('<html><script>1</script></html>', { headers: png })],
    [415, () => new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { headers: { 'content-type': 'image/svg+xml' } })],
    [415, () => new Response(new Uint8Array(0), { headers: png })],
    [413, () => new Response(PNG, { headers: { ...png, 'content-length': String(MAX_IMAGE_BYTES + 1) } })],
    [413, () => new Response(new ReadableStream({ start(c) { for (let i = 0; i < 11; i++) c.enqueue(new Uint8Array(1024 * 1024)); c.close(); } }), { headers: png })],
  ];
  for (const [status, upstream] of cases) {
    const s = setup([att()], upstream);
    s.hub.museClaim({});
    const r = await s.get();
    const text = await r.text();
    assert.equal(r.status, status, text);
    assert.doesNotMatch(text, /SIGNATURE|discordapp|evil/);
  }
});

test('image: all four formats are recognised by content', async () => {
  const b = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  for (const [type, bytes] of [
    ['image/png', PNG], ['image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0])], ['image/gif', b('GIF89a....')], ['image/webp', b('RIFF\x01\x02\x03\x04WEBPVP8 ')],
  ] as Array<[string, Uint8Array]>) {
    const s = setup([att()], () => new Response(bytes as BodyInit));
    s.hub.museClaim({});
    assert.equal((await s.get()).headers.get('content-type'), type);
  }
});

test('image: per-image and overall download limits → 429; the overall window recovers', () => {
  const s = setup(Array.from({ length: 4 }, () => att()));
  s.hub.museClaim({ lease_seconds: 600 });
  const take = (id: string, n: number) => s.hub.museImage({ source_message_id: id, index: n });
  for (let i = 0; i < LIMITS.imageFetchesPerImage; i++) take(ID, 0);
  assert.throws(() => take(ID, 0), (e: HubError) => e.status === 429);
  take(ID, 1);
  let used = LIMITS.imageFetchesPerImage + 1;
  const ids = Array.from({ length: 10 }, (_, i) => `8100000000000000${10 + i}`);
  s.hub.daemonInbox({ messages: ids.map((messageId) => ({ messageId, content: 'x', attachments: Array.from({ length: 4 }, () => att()) })) });
  s.hub.museClaim({ max: 10, lease_seconds: 600 });
  assert.throws(() => {
    for (const id of ids) for (let n = 0; n < 4; n++) for (let i = 0; i < LIMITS.imageFetchesPerImage; i++) { take(id, n); used++; }
  }, (e: HubError) => e.status === 429);
  assert.equal(used, LIMITS.imageFetchesPerWindow);
  s.tick(LIMITS.imageWindowMs + 1);
  s.hub.museClaim({ max: 10 });
  assert.ok(take(ids[5], 3).url);
});
