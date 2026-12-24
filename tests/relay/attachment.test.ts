import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { handle } from '../../relay/src/router.ts';
import { Hub, HubError, LIMITS } from '../../relay/src/hub.ts';
import { memSql } from './helpers.ts';

const D = 'd'.repeat(64);
const M = 'm'.repeat(64);
const F = 'f'.repeat(64);
const env = { DAEMON_TOKEN: D, MUSE_TOKEN: M, FRIEND_TOKEN: F };
const ID = '800000000000000001';
const ID2 = '800000000000000002';
const MAX = 20_971_520;
const SIGNED = 'https://cdn.discordapp.com/attachments/1/2/secret-name.pdf?ex=aa&is=bb&hm=SIGNATURE';
const BYTES = new TextEncoder().encode('%PDF-1.7 hello');
const doc = (over: Record<string, unknown> = {}) => ({ id: '9', filename: '保單.pdf', contentType: 'application/pdf', size: BYTES.length, url: SIGNED, ...over });
const image = (over: Record<string, unknown> = {}) => ({ id: '8', filename: 'a.png', contentType: 'image/png', size: 12, width: 1, height: 1, url: SIGNED, ...over });
const msg = (id: string, extra: Record<string, unknown> = {}) => ({ messageId: id, content: '幫我看', authorDisplayName: '主人', trustScope: 'owner', ...extra });
const ok = (body: BodyInit | null = BYTES, headers: Record<string, string> = {}) =>
  new Response(body, { headers: { 'content-type': 'text/html', 'content-length': String(BYTES.length), 'set-cookie': 'x=1', 'content-disposition': 'attachment; filename="secret-name.pdf"', ...headers } });

/** Status after reading to the end: an unread download stays open, as it should. */
const finished = async (r: Response) => { await r.arrayBuffer(); return r.status; };
/** What a client has in hand when the body ends or breaks off. */
const received = async (r: Response) => {
  const reader = r.body!.getReader();
  let bytes = 0;
  try {
    for (;;) { const { done, value } = await reader.read(); if (done) return { bytes, broken: false }; bytes += value.byteLength; }
  } catch { return { bytes, broken: true }; }
};
const plain = (h: Headers) => { const all: Record<string, string> = {}; h.forEach((v, k) => { all[k] = v; }); return all; };

function setup(extra: Record<string, unknown> = { fileAttachments: [doc()] }, upstream: (init: RequestInit) => Response | Promise<Response> = () => ok()) {
  let t = 1_800_000_000_000;
  const sql = memSql();
  const hub = new Hub(sql, () => t);
  hub.friendWake();
  hub.daemonInbox({ messages: [msg(ID, extra)] });
  const fetches: Array<{ url: string; init: RequestInit }> = [];
  const call = async (op: string, body: unknown) => {
    if (op === 'muse.attachment') return hub.museAttachment(body);
    if (op === 'muse.image') return hub.museImage(body);
    throw new HubError(404, 'not found');
  };
  const get = (path = `/muse/attachment?id=${ID}&n=0`, token: string | null = M, method = 'GET') =>
    handle(new Request('https://relay.example' + path, { method, headers: token ? { authorization: `Bearer ${token}`, cookie: 'c=1' } : {} }), env, call, async (url, init) => {
      fetches.push({ url: String(url), init: init ?? {} });
      return upstream(init ?? {});
    });
  return { hub, sql, get, fetches, tick: (ms: number) => { t += ms; }, claim: (b: unknown = {}) => hub.museClaim(b).messages as any[] };
}

test('attachment: claim hides the Discord link and offers a relay path instead', () => {
  const s = setup({ fileAttachments: [doc({ proxy: SIGNED }), doc({ id: '10', filename: 'b.zip' })] });
  assert.ok(s.hub.health().features.includes('file_receive'));
  const [m] = s.claim();
  assert.ok(!/SIGNATURE|discordapp/.test(JSON.stringify(m)));
  assert.deepEqual(m.fileAttachments, [
    { id: '9', filename: '保單.pdf', contentType: 'application/pdf', size: BYTES.length, filePath: `/muse/attachment?id=${ID}&n=0` },
    { id: '10', filename: 'b.zip', contentType: 'application/pdf', size: BYTES.length, filePath: `/muse/attachment?id=${ID}&n=1` },
  ]);
});

test('attachment: messages without files are unchanged by claim', () => {
  const [m] = setup({}).claim();
  assert.equal('fileAttachments' in m, false);
  const [withImage] = setup({ attachments: [image()] }).claim();
  assert.equal('fileAttachments' in withImage, false);
  assert.equal(withImage.attachments.length, 1);
});

test('attachment: only the Owner’s, only outside !協作, only usable entries', async () => {
  const collab = { wait_seconds: 180, daily_limit: 20 };
  for (const extra of [{ trustScope: 'friend' }, { trustScope: 'public' }, { trustScope: undefined }, { collab }, { collab: 'malformed' }]) {
    const s = setup({ fileAttachments: [doc()], ...extra });
    const what = JSON.stringify(extra);
    const [m] = s.claim();
    assert.equal('fileAttachments' in m, false, what);
    assert.equal((await s.get()).status, 404, what);
    assert.equal(s.fetches.length, 0);
    assert.ok(!JSON.stringify(s.sql.exec('SELECT * FROM inbox').toArray()).includes('SIGNATURE'), 'not even stored');
  }
  for (const list of ['x', {}, null, [], [null], ['x'], [doc({ size: 0 })], [doc({ size: MAX + 1 })], [doc({ size: 1.5 })], [doc({ size: '9' })], [doc({ url: 'https://evil.example/attachments/a' })],
    [doc({ url: undefined })], [doc({ filename: 1 })], [doc({ id: 9 })], [doc({ contentType: null })]]) {
    const [m] = setup({ fileAttachments: list }).claim();
    assert.equal('fileAttachments' in m, false, JSON.stringify(list));
    assert.equal(m.content, '幫我看', 'the message itself still arrives');
  }
  const mixed = setup({ fileAttachments: [doc({ size: 0 }), doc({ id: 'good', size: MAX })] }, () => ok(BYTES, { 'content-length': '5' }));
  assert.deepEqual(mixed.claim()[0].fileAttachments.map((f: any) => [f.id, f.filePath]), [['good', `/muse/attachment?id=${ID}&n=0`]], 'numbered after sorting out');
  assert.equal((await mixed.get()).status, 502, 'n=0 is the usable one');
  assert.equal(mixed.fetches.length, 1);
});

test('attachment: at most four together with images', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => doc({ id: String(i) }));
  const count = (extra: Record<string, unknown>) => { const [m] = setup(extra).claim(); return [m.attachments?.length ?? 0, m.fileAttachments?.length ?? 0]; };
  assert.deepEqual(count({ fileAttachments: many(6) }), [0, 4]);
  assert.deepEqual(count({ fileAttachments: many(6), attachments: [image(), image()] }), [2, 2]);
  assert.deepEqual(count({ fileAttachments: many(2), attachments: [image(), image(), image(), image()] }), [4, 0]);
  assert.deepEqual(count({ fileAttachments: many(6), attachments: [image({ url: 'x' }), image()] }), [1, 3]);
});

test('attachment: never handed to the friend’s Muse, whatever the message says', () => {
  for (const extra of [{ fallback: { wait_seconds: 60, daily_limit: 20 } }, { collab: { wait_seconds: 180, daily_limit: 20 } }, { fallback: { wait_seconds: 60, daily_limit: 20 }, attachments: [image()] }]) {
    for (const fileAttachments of [[doc()], []]) {
      const s = setup({ fileAttachments, ...extra });
      for (let i = 0; i < 6; i++) {
        s.tick(100_000);
        assert.equal(s.hub.friendClaim({ max: 5 }).messages.length, 0);
        assert.equal(s.hub.friendWake().signal, null);
      }
      assert.equal(s.claim().length, 1, 'the Owner’s Muse gets it');
    }
  }
});

test('attachment: claimed message → bytes with locked-down headers; no credentials, cookies or names cross over', async () => {
  const s = setup();
  s.claim();
  const r = await s.get();
  assert.equal(r.status, 200);
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), BYTES);
  assert.deepEqual(plain(r.headers), {
    'content-type': 'application/octet-stream',
    'content-length': String(BYTES.length),
    'content-disposition': 'attachment; filename="attachment"',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
  });
  assert.equal(s.fetches[0].url, SIGNED);
  assert.equal(s.fetches[0].init.redirect, 'manual');
  assert.deepEqual(plain(new Headers(s.fetches[0].init.headers)), { accept: '*/*', 'accept-encoding': 'identity' }, 'compressed bytes would have another length');
});

test('attachment: only MUSE_TOKEN and GET; nothing is fetched otherwise', async () => {
  const s = setup();
  s.claim();
  for (const token of [D, F, null]) assert.equal((await s.get(undefined, token)).status, 401);
  assert.equal((await s.get(undefined, M, 'POST')).status, 404);
  assert.equal(s.fetches.length, 0);
});

test('attachment: refused before claim, after the lease, after reply, and for unknown or malformed ids', async () => {
  const s = setup({ fileAttachments: [doc()], attachments: [image()] });
  assert.equal((await s.get()).status, 409, 'not claimed yet');
  s.claim({ lease_seconds: 60 });
  s.tick(61_000);
  assert.equal((await s.get()).status, 409, 'lease over');
  s.claim();
  assert.equal(await finished(await s.get()), 200);
  for (const n of ['1', '3']) assert.equal((await s.get(`/muse/attachment?id=${ID}&n=${n}`)).status, 404, n);
  for (const n of ['4', '-1', '1.5', 'x', '']) assert.equal((await s.get(`/muse/attachment?id=${ID}&n=${n}`)).status, 400, n);
  assert.equal((await s.get('/muse/attachment?id=800000000000000009&n=0')).status, 404);
  assert.equal((await s.get('/muse/attachment?id=abc&n=0')).status, 400);
  assert.equal((await s.get(`/muse/attachment?id=${ID}&n=1&url=${encodeURIComponent(SIGNED)}`)).status, 404);
  s.hub.museReply({ source_message_id: ID, content: 'ok' });
  assert.equal((await s.get()).status, 410, 'gone after reply');
  assert.equal(s.fetches.length, 1);
  assert.ok(!JSON.stringify(s.sql.exec('SELECT * FROM inbox').toArray()).includes('SIGNATURE'));
});

test('attachment: each file 5 times, apart from images; both share the overall limit', async () => {
  const s = setup({ fileAttachments: [doc(), doc()], attachments: [image()] });
  s.claim({ lease_seconds: 600 });
  const file = (n: number, id = ID) => s.hub.museAttachment({ source_message_id: id, index: n });
  const picture = (id = ID, n = 0) => s.hub.museImage({ source_message_id: id, index: n });
  const tooMany = (e: unknown) => e instanceof HubError && e.status === 429;
  for (let i = 0; i < LIMITS.imageFetchesPerImage; i++) file(0);
  assert.throws(() => file(0), tooMany);
  assert.equal((await s.get()).status, 429);
  file(1);
  for (let i = 0; i < LIMITS.imageFetchesPerImage; i++) picture();
  assert.throws(() => picture(), tooMany);

  let used = 2 * LIMITS.imageFetchesPerImage + 1;
  const ids = Array.from({ length: 10 }, (_, i) => `8100000000000000${10 + i}`);
  s.hub.daemonInbox({ messages: ids.map((id) => msg(id, { fileAttachments: [doc(), doc()], attachments: [image(), image()] })) });
  s.claim({ max: 10, lease_seconds: 600 });
  assert.throws(() => {
    for (const id of ids) for (let i = 0; i < LIMITS.imageFetchesPerImage; i++) for (const take of [() => file(0, id), () => file(1, id), () => picture(id), () => picture(id, 1)]) { take(); used++; }
  }, tooMany);
  assert.equal(used, LIMITS.imageFetchesPerWindow);
});

test('attachment: redirects, errors and wrong lengths are refused without leaking the link', async () => {
  const cases: Array<[string, () => Response | Promise<Response>]> = [
    ['redirect', () => new Response(null, { status: 302, headers: { location: 'https://evil.example' } })],
    ['expired link', () => new Response('This content is no longer available.', { status: 404 })],
    ['part of a file', () => new Response(BYTES, { status: 206, headers: { 'content-length': String(BYTES.length) } })],
    ['network error', () => { throw new Error('failed ' + SIGNED); }],
    ['longer than announced', () => ok(BYTES, { 'content-length': String(BYTES.length + 1) })],
    ['shorter than announced', () => ok(BYTES, { 'content-length': String(BYTES.length - 1) })],
    ['empty', () => ok(new Uint8Array(0), { 'content-length': '0' })],
    ['nonsense length', () => ok(BYTES, { 'content-length': `${BYTES.length}, ${BYTES.length}` })],
    ['no body', () => ok(null)],
  ];
  for (const [what, upstream] of cases) {
    const s = setup(undefined, upstream);
    s.claim();
    const r = await s.get();
    const text = await r.text();
    assert.equal(r.status, 502, what);
    assert.equal(text, '{"error":"file unavailable"}', what);
  }
  const huge = setup({ fileAttachments: [doc({ size: MAX })] }, () => ok(BYTES, { 'content-length': String(MAX + 1) }));
  huge.claim();
  assert.equal((await huge.get()).status, 502);
});

test('attachment: compressed or without a length, the decoded bytes are what counts', async () => {
  const file = Buffer.from('時間,金額\n2026-12-24,100\n'.repeat(20_000));
  const other = Buffer.concat([file, Buffer.from('x')]);
  const cut = gzipSync(file).subarray(0, -2000);
  const packed = gzipSync(file);
  const round = Buffer.alloc(524_288, 'a'); // a whole number of the relay's reads
  const answers: Record<string, [boolean, (res: ServerResponse) => void, number?]> = {
    gzip: [true, (res) => { res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': packed.length }).end(packed); }],
    br: [true, (res) => { res.writeHead(200, { 'content-encoding': 'br' }).end(brotliCompressSync(file)); }],
    chunked: [true, (res) => { res.writeHead(200); res.write(file.subarray(0, 1000)); res.end(file.subarray(1000)); }],
    'gzip, one byte more': [false, (res) => { res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(other)); }],
    'gzip, one byte less': [false, (res) => { res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(file.subarray(1))); }],
    'gzip, announced with its compressed size': [false, (res) => { res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': packed.length }).end(packed); }, packed.length],
    'gzip cut off': [false, (res) => { res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': cut.length }).end(cut); }],
    'chunked, one byte more': [false, (res) => { res.writeHead(200); res.write(file); res.end('x'); }],
    'chunked, one byte more, later': [false, (res) => { res.writeHead(200); res.write(file); setTimeout(() => res.end('x'), 100); }],
    'chunked, round size, one byte more, later': [false, (res) => { res.writeHead(200); res.write(round); setTimeout(() => res.end('x'), 100); }, round.length],
    'chunked, one byte less': [false, (res) => { res.writeHead(200); res.write(file.subarray(0, 1000)); res.end(file.subarray(1001)); }],
  };
  let answer!: (res: ServerResponse) => void;
  const server = createServer((_req: IncomingMessage, res) => answer(res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    for (const [what, [good, respond, size = file.length]] of Object.entries(answers)) {
      answer = respond;
      const s = setup({ fileAttachments: [doc({ size })] }, (init) => fetch(`http://127.0.0.1:${port}/`, init)); // a real fetch, which decodes
      s.claim();
      const r = await s.get();
      assert.equal(r.status, 200, what);
      assert.equal(r.headers.get('content-length'), String(size), what);
      assert.equal(r.headers.get('content-encoding'), null, what);
      if (good) assert.ok(file.equals(Buffer.from(await r.arrayBuffer())), what);
      else {
        const got = await received(r);
        assert.equal(got.broken, true, what);
        assert.ok(got.bytes < size, `${what}: with ${got.bytes} of ${size} bytes it would look complete to Muse`);
      }
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('attachment: a refused answer is not read further', async () => {
  let cancelled = 0;
  for (const init of [{ status: 404 }, { headers: { 'content-length': '3' } }]) {
    const s = setup(undefined, () => new Response(new ReadableStream({ cancel: () => { cancelled++; } }), init));
    s.claim();
    assert.equal((await s.get()).status, 502);
  }
  assert.equal(cancelled, 2);
});

test('attachment: streamed, and a body that breaks off or runs over never looks complete', async () => {
  const feed = () => {
    let c!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (x) => { c = x; } });
    return { body, c };
  };
  const start = async (size: number) => {
    const { body, c } = feed();
    const s = setup({ fileAttachments: [doc({ size })] }, () => ok(body, { 'content-length': String(size) }));
    s.claim();
    const r = await s.get();
    assert.equal(r.status, 200);
    return { r, c };
  };
  const whole = await start(6);
  const reader = whole.r.body!.getReader();
  whole.c.enqueue(new Uint8Array(3));
  assert.equal((await reader.read()).value!.byteLength, 3, 'passed on before the rest is there');
  whole.c.enqueue(new Uint8Array(3));
  whole.c.close();
  assert.equal((await reader.read()).value!.byteLength, 3);
  assert.equal((await reader.read()).done, true);

  const cut = await start(6);
  cut.c.enqueue(new Uint8Array(3));
  cut.c.error(new Error('lost ' + SIGNED));
  await assert.rejects(cut.r.arrayBuffer());

  const short = await start(6);
  short.c.enqueue(new Uint8Array(3));
  short.c.close();
  await assert.rejects(short.r.arrayBuffer());

  const long = await start(6);
  long.c.enqueue(new Uint8Array(7));
  long.c.close();
  await assert.rejects(long.r.arrayBuffer());
});

test('attachment: 60 seconds until the headers arrive, then 4 minutes for the body', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const flush = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); };
  /** Checking the token takes real time, more of it on a busy machine. */
  const until = async (ready: () => boolean) => { for (const end = Date.now() + 10_000; !ready() && Date.now() < end;) await new Promise((r) => setImmediate(r)); };
  const silent = setup(undefined, (init) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))));
  silent.claim();
  let status = 0;
  void silent.get().then((r) => { status = r.status; });
  await until(() => silent.fetches.length === 1);
  await flush();
  t.mock.timers.tick(59_999);
  await flush();
  assert.equal(status, 0);
  t.mock.timers.tick(1);
  await until(() => status !== 0);
  assert.equal(status, 502);

  let signal!: AbortSignal;
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  const stalled = setup({ fileAttachments: [doc({ size: 6 })] }, async (init) => {
    signal = init.signal!;
    t.mock.timers.tick(50_000);
    return ok(new ReadableStream({ start: (c) => { feed = c; } }), { 'content-length': '6' });
  });
  stalled.claim();
  const reader = (await stalled.get()).body!.getReader();
  feed.enqueue(new Uint8Array(3));
  assert.equal((await reader.read()).value!.byteLength, 3);
  let ended = '';
  void reader.read().then(() => { ended = 'read'; }, () => { ended = 'error'; });
  t.mock.timers.tick(239_999);
  await flush();
  assert.equal(ended, '', 'the time for the headers no longer applies');
  t.mock.timers.tick(1);
  await until(() => ended !== '');
  assert.equal(ended, 'error');
  assert.equal(signal.aborted, true, 'the connection to Discord ends as well');

  for (const [sent, size] of [[3, 6], [6, 6], [262_144, 262_144]]) { // without a length: also when all is there but the answer never ends
    const endless = setup({ fileAttachments: [doc({ size })] }, (init) => {
      signal = init.signal!;
      return new Response(new ReadableStream({ type: 'bytes', start: (c) => c.enqueue(new Uint8Array(sent)) }));
    });
    endless.claim();
    const result = received(await endless.get());
    await flush();
    t.mock.timers.tick(240_000);
    const got = await result;
    assert.equal(got.broken, true);
    assert.ok(got.bytes < size);
    assert.equal(signal.aborted, true);
  }

  const quick = setup(undefined, (init) => { signal = init.signal!; return ok(); });
  quick.claim();
  assert.equal((await (await quick.get()).arrayBuffer()).byteLength, BYTES.length);
  await flush();
  t.mock.timers.tick(600_000);
  assert.equal(signal.aborted, false, 'nothing is left running after a finished download');
});

test('attachment: when Muse hangs up, the connection to Discord ends', async () => {
  for (const headers of [{ 'content-length': '9000000' }, {}]) {
    let gone = false;
    const s = setup({ fileAttachments: [doc({ size: 9_000_000 })] }, () => new Response(new ReadableStream({
      type: 'bytes',
      pull: (c) => c.enqueue(new Uint8Array(100_000)),
      cancel: () => { gone = true; },
    }), { headers: headers as Record<string, string> }));
    s.claim();
    const reader = (await s.get()).body!.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(gone, true, JSON.stringify(headers));
  }
});

const MIN = 60_000;
/** Reports progress; minutes from `start` until the lease ends, or null when it was not renewed. */
const report = (s: ReturnType<typeof setup>, stage: string, start: number, id = ID) => {
  const { lease_until: until, ok } = s.hub.museProgress({ source_message_id: id, stage });
  assert.equal(ok, true);
  return until === undefined ? null : (Date.parse(until) - start) / MIN;
};
const START = 1_800_000_000_000;

test('attachment: progress while reading keeps the message, up to 30 minutes', async () => {
  for (const stage of ['thinking', 'searching', 'drafting']) {
    const s = setup();
    s.claim({ lease_seconds: 300 });
    const ends: Array<number | null> = [];
    for (let minute = 0; minute < 30; minute += 4) {
      ends.push(report(s, stage, START));
      assert.equal(s.hub.museWake().signal, null, `${stage}: nobody is woken for it at minute ${minute}`);
      s.tick(4 * MIN);
    }
    assert.deepEqual(ends, [10, 14, 18, 22, 26, 30, 30, 30], stage);
    s.tick(-2 * MIN); // minute 30
    assert.equal(await finished(await s.get()), 200);
    s.tick(1);
    assert.equal((await s.get()).status, 409, 'the usual rules from here on');
    assert.match(s.hub.museWake().signal!, new RegExp(`^${ID}-1-`), 'queued again');
    const [again] = s.claim({ lease_seconds: 300 });
    assert.equal(again.claim.attempt, 2);
    assert.equal(report(s, stage, START), 35 + 1 / MIN, 'no second half hour, and the new lease is not cut short');
    s.hub.museReply({ source_message_id: ID, content: '看完了' });
    assert.equal(s.hub.daemonOutbox(50).items.filter((i) => i.type === 'reply').length, 1);
  }
});

test('attachment: a lapse before the 30 minutes does not start them over', () => {
  const s = setup();
  s.claim({ lease_seconds: 300 });
  s.tick(6 * MIN);
  assert.equal(report(s, 'searching', START), null, 'too late: another attempt may have it');
  s.hub.museWake();
  s.claim({ lease_seconds: 300 });
  assert.equal(report(s, 'searching', START), 16);
  s.tick(9 * MIN);
  assert.equal(report(s, 'searching', START), 25);
  s.tick(9 * MIN);
  assert.equal(report(s, 'searching', START), 30, 'counted from the first claim');
});

test('attachment: a longer lease is never shortened', () => {
  const s = setup();
  s.claim({ lease_seconds: 600 });
  assert.equal(report(s, 'drafting', START), 10);
  s.tick(9 * MIN);
  report(s, 'drafting', START);
  s.tick(9 * MIN);
  report(s, 'drafting', START);
  s.tick(9 * MIN);
  assert.equal(report(s, 'drafting', START), 30);
});

test('attachment: progress on other messages renews nothing', () => {
  for (const extra of [{}, { attachments: [image()] }, { trustScope: 'friend', fileAttachments: [doc()] }]) {
    const s = setup(extra);
    s.claim({ lease_seconds: 300 });
    for (const stage of ['thinking', 'searching', 'drafting']) assert.deepEqual(s.hub.museProgress({ source_message_id: ID, stage }), { ok: true });
    s.tick(5 * MIN + 1);
    assert.match(s.hub.museWake().signal!, new RegExp(`^${ID}-1-`));
  }
});

test('attachment: reading does not start the clock for making files, nor move its end', () => {
  const fileDelivery = { max_files: 5, max_total_bytes: MAX, extensions: null, work_minutes: 15 };
  const s = setup({ fileAttachments: [doc()], fileDelivery });
  s.claim({ lease_seconds: 300 });
  for (let i = 0; i < 3; i++) { report(s, 'searching', START); s.tick(8 * MIN); }
  assert.equal(s.sql.exec('SELECT file_started_at AS at FROM inbox').toArray()[0].at, null);
  assert.equal(report(s, 'making_file', START), 34, 'minute 24: 10 more, past the 30 for reading');
  s.tick(8 * MIN);
  assert.equal(report(s, 'making_file', START), 39, 'the full 15 minutes of work');
  assert.equal(report(s, 'drafting', START), 39);
  s.tick(7 * MIN);
  s.hub.health();
  assert.equal(s.hub.daemonOutbox(50).items.filter((i) => i.type === 'expired').length, 0);
  s.tick(1);
  assert.equal(s.hub.daemonOutbox(50).items.filter((i) => i.type === 'expired').length, 1);
  assert.equal(report(s, 'searching', START), null);
});

test('attachment: drafting after making_file stays within the work time', () => {
  const fileDelivery = { max_files: 5, max_total_bytes: MAX, extensions: null, work_minutes: 5 };
  const s = setup({ fileAttachments: [doc()], fileDelivery });
  s.claim({ lease_seconds: 120 });
  assert.equal(report(s, 'making_file', START), 5);
  s.tick(MIN);
  assert.equal(report(s, 'drafting', START), 5);
});

test('attachment: a message claimed before the update still counts its 30 minutes', () => {
  const s = setup();
  s.claim({ lease_seconds: 600 });
  s.sql.exec('ALTER TABLE inbox DROP COLUMN first_claimed_at');
  const hub = new Hub(s.sql, () => START + 5 * MIN);
  assert.equal(Date.parse(hub.museProgress({ source_message_id: ID, stage: 'searching' }).lease_until!) - START, 15 * MIN);
  const late = new Hub(s.sql, () => START + 14 * MIN);
  late.museProgress({ source_message_id: ID, stage: 'searching' });
  const later = new Hub(s.sql, () => START + 23 * MIN);
  assert.equal(Date.parse(later.museProgress({ source_message_id: ID, stage: 'searching' }).lease_until!) - START, 30 * MIN, 'counted from its arrival');
});

test('attachment: another message’s files stay out of reach', async () => {
  const s = setup({});
  s.hub.daemonInbox({ messages: [msg(ID2, { fileAttachments: [doc()] })] });
  s.claim({ max: 10 });
  assert.equal((await s.get()).status, 404);
  assert.equal(await finished(await s.get(`/muse/attachment?id=${ID2}&n=0`)), 200);
});
