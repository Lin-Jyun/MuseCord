import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Hub, HubError } from '../../relay/src/hub.ts';
import { cleanFileName, openStored, storeUpload, type FileStore, type Hasher } from '../../relay/src/files.ts';
import { handle } from '../../relay/src/router.ts';
import { memSql } from './helpers.ts';

const D = 'd'.repeat(64);
const M = 'm'.repeat(64);
const F = 'f'.repeat(64);
const env = { DAEMON_TOKEN: D, MUSE_TOKEN: M, FRIEND_TOKEN: F };
const ID = '800000000000000001';
const ID2 = '800000000000000002';
const MIN = 60_000;
const HOUR = 60 * MIN;
const MAX = 20_971_520;
const terms = { max_files: 5, max_total_bytes: MAX, extensions: null, work_minutes: 30 };
const msg = (id: string, extra: Record<string, unknown> = {}) => ({
  messageId: id, content: '做一份行程表', authorDisplayName: '主人', trustScope: 'owner', fileDelivery: terms, ...extra,
});
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const nodeHasher = (): Hasher => {
  const h = createHash('sha256');
  return { update: (c) => void h.update(c), hex: async () => h.digest('hex') };
};
type Body = Uint8Array | ReadableStream<Uint8Array> | string | undefined;

function setup(sql = memSql()) {
  let t = 1_000_000_000;
  const hub = new Hub(sql, () => t);
  const files: FileStore = {
    put: (id, name, body) => storeUpload(hub, id, name, body, nodeHasher()),
    get: async (id) => openStored(hub, id),
  };
  const call = async (op: string, body: unknown, limit: number) => {
    switch (op) {
      case 'daemon.inbox': return hub.daemonInbox(body);
      case 'daemon.outbox': return hub.daemonOutbox(limit);
      case 'daemon.ack': return hub.daemonAck(body);
      case 'daemon.filesDone': return hub.daemonFilesDone(body);
      case 'health': return hub.health();
      case 'muse.wake': return hub.museWake();
      case 'muse.claim': return hub.museClaim(body);
      case 'muse.reply': return hub.museReply(body);
      case 'muse.progress': return hub.museProgress(body);
      case 'muse.ack': return hub.museAck(body);
      case 'friend.claim': return hub.friendClaim(body);
      case 'friend.reply': return hub.friendReply(body);
      default: throw new HubError(404, 'not found');
    }
  };
  const http = (method: string, path: string, token: string | undefined, body?: Body, headers: Record<string, string> = {}) =>
    handle(
      new Request(`https://relay.example.workers.dev${path}`, {
        method, body, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, duplex: 'half',
      } as RequestInit),
      env, call, undefined, files,
    );
  const post = async (path: string, token: string, body: unknown) => {
    const r = await http('POST', path, token, JSON.stringify(body));
    return { status: r.status, body: (await r.json()) as any };
  };
  const upload = async (id: string, name: string, body: Body, headers: Record<string, string> = {}) => {
    const r = await http('POST', `/muse/files?id=${id}&name=${encodeURIComponent(name)}`, M, body, headers);
    return { status: r.status, body: (await r.json()) as any };
  };
  const count = (q: string) => Number(sql.exec(`SELECT COUNT(*) AS n FROM ${q}`).toArray()[0].n);
  return {
    hub, sql, http, post, upload,
    tick: (ms: number) => (t += ms),
    now: () => t,
    /** Deliver a message to the relay and let Muse claim it. */
    ask: (id = ID, extra: Record<string, unknown> = {}) => {
      hub.daemonInbox({ messages: [msg(id, extra)] });
      return hub.museClaim({ max: 10, lease_seconds: 120 }).messages as any[];
    },
    making: (id = ID) => post('/muse/progress', M, { source_message_id: id, stage: 'making_file' }),
    reply: (body: Record<string, unknown>, id = ID) => post('/muse/reply', M, { source_message_id: id, ...body }),
    items: (type?: string) => hub.daemonOutbox(50).items.filter((i) => !type || i.type === type),
    download: async (id: string) => {
      const r = await http('GET', `/daemon/file?id=${id}`, D);
      return { status: r.status, headers: r.headers, bytes: new Uint8Array(await r.arrayBuffer()) };
    },
    stored: () => ({ files: count('files'), chunks: count('file_chunks') }),
  };
}
const NOTHING = { files: 0, chunks: 0 };
const text = (s: string) => new TextEncoder().encode(s);

/** A body the test feeds by hand. */
function manual() {
  let c!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (x) => { c = x; } });
  return { body, send: (b: Uint8Array) => c.enqueue(b), end: () => c.close(), cut: () => c.error(new Error('connection lost')) };
}
/** `size` bytes in 64 KB pieces, counting how many were really taken. */
function flow(size: number) {
  const state = { sent: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      const n = Math.min(65_536, size - state.sent);
      if (n > 0) c.enqueue(new Uint8Array(n).fill(7));
      else c.close();
      state.sent += n;
    },
  });
  return { body, state };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

test('files: upload → reply → outbox → download → done', async () => {
  const s = setup();
  assert.ok(s.hub.health().features.includes('file_delivery'));
  const [claimed] = s.ask();
  assert.deepEqual(claimed.fileDelivery, terms, 'Muse sees what it may send');
  const big = new Uint8Array(randomBytes(2_500_000));
  const small = text('第二份');
  const a = await s.upload(ID, 'a.pdf', big);
  assert.equal(a.status, 200);
  assert.deepEqual(Object.keys(a.body).sort(), ['file_id', 'ok', 'size']);
  assert.match(a.body.file_id, /^f_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.equal(a.body.size, 2_500_000);
  assert.deepEqual(s.sql.exec('SELECT LENGTH(data) AS n FROM file_chunks ORDER BY idx').toArray().map((r) => Number(r.n)), [1_000_000, 1_000_000, 500_000]);
  const b = await s.upload(ID, 'b.txt', small);
  assert.deepEqual(await s.reply({ content: '做好了', files: [b.body.file_id, a.body.file_id] }), { status: 200, body: { ok: true } });

  const [item] = s.items('reply');
  assert.equal(item.content, '做好了');
  assert.deepEqual(item.files, [
    { id: b.body.file_id, name: 'b.txt', size: small.length, sha256: sha(small) },
    { id: a.body.file_id, name: 'a.pdf', size: big.length, sha256: sha(big) },
  ], 'in the order Muse listed');

  const got = await s.download(a.body.file_id);
  assert.equal(got.status, 200);
  assert.equal(sha(got.bytes), sha(big));
  assert.deepEqual(
    ['content-type', 'content-length', 'cache-control', 'x-content-type-options'].map((h) => got.headers.get(h)),
    ['application/octet-stream', '2500000', 'no-store', 'nosniff'],
  );
  s.hub.daemonAck({ ids: [item.id] });
  assert.equal((await s.download(b.body.file_id)).status, 200, 'acknowledging the reply does not delete its files');

  assert.deepEqual(await s.post('/daemon/files/done', D, { source_message_id: ID }), { status: 200, body: { ok: true, deleted: 2 } });
  assert.equal((await s.download(a.body.file_id)).status, 404);
  assert.deepEqual((await s.post('/daemon/files/done', D, { source_message_id: ID })).body, { ok: true, deleted: 0 });
  assert.equal((await s.post('/daemon/files/done', D, { source_message_id: 'x' })).status, 400);
  assert.equal((await s.download('nope')).status, 404);
  assert.deepEqual(s.stored(), NOTHING);
});

test('files: a reply without files looks exactly as before', async () => {
  const s = setup();
  s.ask(ID, { fileDelivery: undefined });
  assert.equal((await s.reply({ content: 'hi' })).status, 200);
  assert.deepEqual(Object.keys(s.items('reply')[0]).sort(), ['content', 'id', 'source_message_id', 'type']);
});

test('files: names survive percent-encoding', async () => {
  const s = setup();
  s.ask();
  const name = '行程表 🗾 #1&2%.pdf';
  const up = await s.upload(ID, name, text('x'));
  await s.reply({ files: [up.body.file_id] });
  assert.equal(s.items('reply')[0].files![0].name, name);

  assert.equal(cleanFileName('..\\..\\a/b.txt'), 'b.txt');
  assert.equal(cleanFileName('a\u202Efdp.exe'), 'afdp.exe');
  assert.equal(cleanFileName('a\u0000\n\u200B\u200D\u2066\uFEFFb.txt'), 'ab.txt');
  assert.equal(cleanFileName('家庭 👨‍👩‍👧.pdf'), '家庭 👨‍👩‍👧.pdf', 'the joiner inside an emoji is part of the name');
  assert.equal(cleanFileName('  報告.pdf. . '), '報告.pdf');
  assert.equal(cleanFileName('.gitignore'), '.gitignore');
  for (const empty of ['...', '', '   ', 'a/', '\u202E']) assert.equal(cleanFileName(empty), 'file');
  const long = cleanFileName(`${'🗾'.repeat(150)}.tar.pdf`);
  assert.equal([...long].length, 100);
  assert.ok(long.startsWith('🗾') && long.endsWith('🗾.pdf'));
  assert.equal([...cleanFileName('a'.repeat(150))].length, 100);
  assert.equal([...cleanFileName(`a.${'b'.repeat(150)}`)].length, 100);
});

test('files: only for messages that allow them', async () => {
  const s = setup();
  const both = async (id: string) => [(await s.making(id)).status, (await s.upload(id, 'a.txt', text('x'))).status];

  s.ask(ID, { fileDelivery: undefined });
  assert.deepEqual(await both(ID), [403, 403]);
  let n = 10;
  for (const bad of [null, 'yes', [], {}, { ...terms, max_files: '5' }, { ...terms, max_total_bytes: 0 }, { ...terms, work_minutes: 1.5 }, { ...terms, extensions: ['pdf'] }]) {
    const id = `8000000000000000${n++}`;
    const claimed = s.ask(id, { fileDelivery: bad }).find((m) => m.messageId === id);
    assert.equal('fileDelivery' in claimed, false, `malformed: ${JSON.stringify(bad)}`);
    assert.deepEqual(await both(id), [403, 403]);
  }

  s.hub.daemonInbox({ messages: [msg(ID2)] });
  assert.deepEqual(await both(ID2), [409, 409], 'not claimed yet');
  s.hub.museClaim({ max: 10, lease_seconds: 120 });
  s.tick(121_000);
  assert.deepEqual(await both(ID2), [409, 409], 'lease lapsed');
  s.hub.museClaim({ max: 10, lease_seconds: 120 });
  assert.deepEqual(await both(ID2), [200, 200]);
  await s.reply({ content: 'ok', files: [] }, ID2);
  assert.deepEqual(await both(ID2), [410, 410], 'replied');
  assert.deepEqual(await both('800000000000000099'), [404, 404]);
  assert.equal((await s.upload('x', 'a.txt', text('x'))).status, 400);

  s.ask('800000000000000003');
  const id = (await s.upload('800000000000000003', 'a.txt', text('x'))).body.file_id;
  const before = s.stored();
  for (const token of [D, F, undefined]) assert.equal((await s.http('POST', '/muse/files?id=800000000000000003&name=b.txt', token, text('x'))).status, 401);
  for (const token of [M, F, undefined]) {
    assert.equal((await s.http('GET', `/daemon/file?id=${id}`, token)).status, 401);
    assert.equal((await s.http('POST', '/daemon/files/done', token, '{}')).status, 401);
  }
  assert.deepEqual(s.stored(), before);
});

test('files: the limits in a message are clamped', () => {
  const s = setup();
  const seen = (fileDelivery: object, id: string) => s.ask(id, { fileDelivery }).find((m) => m.messageId === id).fileDelivery;
  assert.deepEqual(seen({ max_files: 99, max_total_bytes: 10 ** 9, extensions: null, work_minutes: 600 }, ID), terms);
  assert.deepEqual(seen({ max_files: -1, max_total_bytes: 1000, extensions: null, work_minutes: 1 }, ID2), { max_files: 1, max_total_bytes: 1000, extensions: null, work_minutes: 5 });
});

test('files: without a file store the file routes do not exist', async () => {
  const call = async () => assert.fail('must not reach the hub');
  const req = (method: string, path: string, token: string) =>
    new Request(`https://relay.example.workers.dev${path}`, { method, headers: { authorization: `Bearer ${token}` }, ...(method === 'POST' ? { body: 'x' } : {}) });
  assert.equal((await handle(req('POST', `/muse/files?id=${ID}&name=a`, M), env, call)).status, 404);
  assert.equal((await handle(req('GET', '/daemon/file?id=f_x', D), env, call)).status, 404);
});

test('files: limits hold while streaming', async () => {
  const s = setup();
  s.ask();
  for (const body of [undefined, new Uint8Array(0), flow(0).body]) assert.equal((await s.upload(ID, 'empty.txt', body)).status, 400);
  assert.deepEqual(s.stored(), NOTHING);

  // Declared too large: refused without reading a byte.
  const declared = flow(MAX + 1);
  const pulled = declared.state.sent;
  assert.equal((await s.upload(ID, 'big.bin', declared.body, { 'content-length': String(MAX + 1) })).status, 413);
  assert.ok(declared.state.sent <= pulled + 65_536, 'at most what the stream had queued by itself');
  // Not declared, or a lie: stopped on the way.
  for (const headers of [{}, { 'content-length': '10' }]) {
    const endless = flow(10 * MAX);
    assert.equal((await s.upload(ID, 'big.bin', endless.body, headers as Record<string, string>)).status, 413);
    assert.ok(endless.state.sent < MAX + 2_000_000, 'stops reading soon after the limit');
    assert.deepEqual(s.stored(), NOTHING);
  }
  assert.equal((await s.upload(ID, 'big.bin', flow(MAX + 1).body)).status, 413);
  assert.deepEqual(s.stored(), NOTHING);

  assert.equal((await s.upload(ID, 'exact.bin', flow(MAX).body)).body.size, MAX);
  const full = s.stored();
  assert.equal((await s.upload(ID, 'more.txt', text('x'))).status, 413, 'the total counts, not each file');
  assert.deepEqual(s.stored(), full);

  const c = setup();
  c.ask();
  for (let i = 1; i <= 5; i++) assert.equal((await c.upload(ID, `${i}.txt`, text('x'))).status, 200);
  assert.equal((await c.upload(ID, '6.txt', text('x'))).status, 413);
  assert.equal((await c.upload(ID, '5.txt', text('new'))).status, 200, 'replacing one is not a sixth');
  assert.deepEqual(c.stored(), { files: 5, chunks: 5 });
});

test('files: the relay as a whole keeps at most 200 MB', async () => {
  const s = setup();
  const ids = Array.from({ length: 10 }, (_, i) => `81000000000000000${i}`);
  for (const id of ids) s.ask(id);
  for (const id of ids.slice(0, 9)) assert.equal((await s.upload(id, 'a.bin', flow(MAX).body)).status, 200);
  const before = s.stored();
  const left = 200_000_000 - 9 * MAX;
  assert.equal((await s.upload(ids[9], 'a.bin', flow(left + 1).body)).status, 507);
  assert.deepEqual(s.stored(), before);
  assert.equal((await s.upload(ids[9], 'a.bin', flow(left).body)).status, 200);
});

test('files: a cut-off upload leaves nothing and keeps the older file', async () => {
  const s = setup();
  s.ask();
  const old = await s.upload(ID, 'a.txt', text('old'));
  for (const name of ['a.txt', 'b.txt']) {
    const m = manual();
    const pending = s.upload(ID, name, m.body);
    m.send(new Uint8Array(1_500_000));
    await settle();
    assert.equal(s.stored().chunks, 2, 'already streaming to storage');
    m.cut();
    assert.ok((await pending).status >= 400);
    assert.deepEqual(s.stored(), { files: 1, chunks: 1 });
  }
  assert.equal((await s.reply({ files: [old.body.file_id] })).status, 200);
  assert.deepEqual(s.items('reply')[0].files!.map((f) => f.name), ['a.txt']);
  assert.equal(new TextDecoder().decode((await s.download(old.body.file_id)).bytes), 'old');
});

test('files: an unfinished upload is never a file, and does not outlive its message', async () => {
  const s = setup();
  s.ask();
  const m = manual();
  const pending = s.upload(ID, 'a.bin', m.body);
  m.send(new Uint8Array(1_000_000));
  await settle();
  const partial = String(s.sql.exec('SELECT id FROM files').toArray()[0].id);
  assert.equal((await s.download(partial)).status, 404);
  assert.equal((await s.reply({ files: [partial] })).status, 400);
  assert.equal((await s.reply({ content: '先用文字回答' })).status, 200, 'it does not count as an upload either');
  assert.deepEqual(s.stored(), NOTHING);
  m.send(new Uint8Array(1_000_000));
  m.end();
  assert.equal((await pending).status, 410);
  assert.deepEqual(s.stored(), NOTHING);

  // The relay itself stopped half-way: nobody is left to clean up but the next request.
  s.ask(ID2);
  s.hub.fileBegin(ID2, 'b.bin');
  s.tick(14 * MIN);
  s.hub.health();
  assert.equal(s.stored().files, 1);
  s.tick(2 * MIN);
  s.hub.health();
  assert.deepEqual(s.stored(), NOTHING);
});

test('files: overlapping uploads of one name end as one complete file', async () => {
  for (const firstEndsFirst of [true, false]) {
    const s = setup();
    s.ask();
    const [a, b] = [manual(), manual()];
    const first = s.upload(ID, 'a.txt', a.body);
    await settle();
    const second = s.upload(ID, 'A.txt', b.body);
    await settle();
    a.send(text('first'));
    b.send(text('second'));
    const finish = async (m: typeof a, p: typeof first) => { m.end(); return p; };
    const results = firstEndsFirst
      ? [await finish(a, first), await finish(b, second)]
      : [await finish(b, second), await finish(a, first)].reverse();
    assert.deepEqual(results.map((r) => r.status), firstEndsFirst ? [200, 200] : [409, 200], 'a retry is never undone by the attempt it replaces');
    assert.deepEqual(s.stored(), { files: 1, chunks: 1 });
    assert.equal((await s.reply({ files: [results[1].body.file_id] })).status, 200);
    const [file] = s.items('reply')[0].files!;
    assert.equal(new TextDecoder().decode((await s.download(file.id)).bytes), 'second');
  }
});

test('files: overlapping uploads cannot slip past the limits together', async () => {
  const s = setup();
  s.ask();
  for (let i = 1; i <= 4; i++) await s.upload(ID, `${i}.txt`, text('x'));
  const parts = [manual(), manual()];
  const pending = parts.map((m, i) => s.upload(ID, `late${i}.txt`, m.body));
  await settle();
  for (const m of parts) { m.send(text('x')); m.end(); }
  assert.deepEqual((await Promise.all(pending)).map((r) => r.status).sort(), [200, 413]);
  assert.deepEqual(s.stored(), { files: 5, chunks: 5 });

  s.ask(ID2);
  const halves = [manual(), manual()];
  const big = halves.map((m, i) => s.upload(ID2, `half${i}.bin`, m.body));
  await settle();
  for (const m of halves) { m.send(new Uint8Array(MAX / 2 + 1)); m.end(); }
  assert.deepEqual((await Promise.all(big)).map((r) => r.status).sort(), [200, 413]);
});

test('files: same name replaces, ignoring case', async () => {
  const s = setup();
  s.ask();
  const old = await s.upload(ID, 'Été 報告.PDF', flow(MAX).body);
  const other = await s.upload(ID2, 'x', text('x'));
  assert.equal(other.status, 404);
  const now = await s.upload(ID, 'été 報告.pdf', text('new'));
  assert.equal(now.status, 200, 'the replaced file does not count against the limit');
  assert.deepEqual(s.stored(), { files: 1, chunks: 1 });
  assert.equal((await s.download(old.body.file_id)).status, 404);
  assert.equal((await s.reply({ files: [old.body.file_id] })).status, 400);
  assert.equal((await s.reply({ files: [now.body.file_id] })).status, 200);
});

test('files: making_file renews the lease up to 30 minutes, then expires once', async () => {
  const s = setup();
  s.ask();
  const start = s.now();
  const until = async () => Date.parse((await s.making()).body.lease_until) - start;
  assert.equal(await until(), 10 * MIN);
  assert.deepEqual(s.items('progress').map((i) => i.stage), ['making_file']);
  s.tick(9 * MIN);
  assert.equal(await until(), 19 * MIN);
  s.tick(9 * MIN);
  const up = await s.upload(ID, 'a.txt', text('x'));
  assert.equal(up.status, 200);
  assert.deepEqual(s.items('progress').map((i) => i.stage), ['making_file']);
  s.tick(9 * MIN);
  assert.equal(await until(), 30 * MIN, 'the upload renewed it, and the end does not move');
  s.tick(3 * MIN);
  assert.equal(s.items('expired').length, 0);
  assert.equal((await s.download(up.body.file_id)).status, 200);
  s.tick(1);
  // Muse is gone: only MuseCord polls.
  assert.deepEqual(s.items('expired').map((i) => i.source_message_id), [ID]);
  assert.deepEqual(s.stored(), NOTHING);
  s.hub.daemonAck({ ids: s.items().map((i) => i.id) });
  s.tick(MIN);
  assert.equal(s.items().length, 0, 'said once');
  assert.equal((await s.making()).status, 410);
  assert.equal((await s.upload(ID, 'a.txt', text('x'))).status, 410);
  assert.equal((await s.reply({ content: '太晚了' })).status, 410);
  assert.equal(s.hub.museClaim({}).messages.length, 0, 'not queued again');
});

test('files: a message that waited long still answers 410 after its work time', async () => {
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID)] });
  s.tick(50 * MIN);
  s.hub.museClaim({});
  await s.making();
  s.tick(31 * MIN);
  s.hub.health();
  s.hub.health();
  assert.equal((await s.upload(ID, 'a.txt', text('x'))).status, 410);
});

test('files: an upload alone starts the clock and does not change the shown stage', async () => {
  const s = setup();
  s.ask();
  await s.post('/muse/progress', M, { source_message_id: ID, stage: 'drafting' });
  await s.upload(ID, 'a.txt', text('x'));
  assert.deepEqual(s.items('progress').map((i) => i.stage), ['drafting']);
  s.tick(9 * MIN);
  assert.equal((await s.making()).status, 200, 'the first lease of 2 minutes was renewed');
  s.tick(9 * MIN);
  await s.making();
  s.tick(9 * MIN);
  await s.making();
  s.tick(3 * MIN + 1);
  assert.equal(s.items('expired').length, 1);
});

test('files: a lapsed lease requeues and drops earlier uploads', async () => {
  const s = setup();
  s.ask();
  await s.making();
  const up = await s.upload(ID, 'a.txt', text('x'));
  const m = manual();
  const pending = s.upload(ID, 'b.txt', m.body);
  await settle();
  s.tick(10 * MIN + 1);
  assert.match(s.hub.museWake().signal!, new RegExp(`^${ID}-1-`));
  assert.deepEqual(s.stored(), NOTHING);
  const [again] = s.hub.museClaim({ lease_seconds: 600 }).messages as any[];
  assert.equal(again.claim.attempt, 2);
  assert.deepEqual(again.fileDelivery, terms);
  m.send(text('from the first attempt'));
  m.end();
  assert.equal((await pending).status, 409, 'the first attempt cannot add to the second');
  assert.equal((await s.reply({ files: [up.body.file_id] })).status, 400);
  assert.equal(s.items('expired').length, 0);
  s.tick(20 * MIN);
  assert.equal(s.items('expired').length, 1, 'the clock did not start over');

  // Fifth and last attempt.
  s.hub.daemonInbox({ messages: [msg(ID2)] });
  for (let i = 1; i <= 5; i++) {
    s.hub.museClaim({ lease_seconds: 15 });
    if (i < 5) s.tick(16_000);
  }
  await s.upload(ID2, 'a.txt', text('x'));
  s.tick(10 * MIN + 1);
  s.hub.museWake();
  assert.deepEqual(s.stored(), NOTHING);
  assert.equal(s.items('expired').filter((i) => i.source_message_id === ID2).length, 1);
});

test('files: a late reply about dropped uploads is refused, and the message is done again', async () => {
  for (const late of [(id: string) => ({ content: '做好了', files: [id] }), () => ({ content: '做好了' })]) {
    const s = setup();
    s.ask();
    const up = await s.upload(ID, 'a.txt', text('x'));
    s.tick(10 * MIN + 1);
    s.hub.museWake();
    assert.equal((await s.reply(late(up.body.file_id))).status, 409);
    assert.equal(s.items('reply').length, 0);
    const [again] = s.hub.museClaim({ lease_seconds: 600 }).messages as any[];
    assert.equal(again.messageId, ID, 'still queued');
    assert.equal((await s.reply({ files: ['f_00000000-0000-4000-8000-000000000000'] })).status, 400, 'a wrong id on a live lease is Muse’s mistake');
    const redone = await s.upload(ID, 'a.txt', text('y'));
    assert.equal((await s.reply({ files: [redone.body.file_id] })).status, 200);
  }

  // Lapsed, but nobody has polled since: the uploads are still there, so the reply is as good as ever.
  const s = setup();
  s.ask();
  const up = await s.upload(ID, 'a.txt', text('x'));
  s.tick(10 * MIN + 1);
  assert.equal((await s.reply({ files: ['f_00000000-0000-4000-8000-000000000000'] })).status, 409);
  assert.equal((await s.reply({ files: [up.body.file_id] })).status, 200);
});

test('files: a late text reply still counts when it cannot be about a dropped file', async () => {
  const lapse = async (extra: Record<string, unknown>, before: (s: ReturnType<typeof setup>) => Promise<unknown>) => {
    const s = setup();
    s.ask(ID, extra);
    await before(s);
    s.tick(10 * MIN + 1);
    s.hub.museWake();
    return s;
  };
  const plain = await lapse({ fileDelivery: undefined }, async () => {});
  assert.equal((await plain.reply({ content: 'hi' })).status, 200, 'no files allowed');
  const unused = await lapse({}, async () => {});
  assert.equal((await unused.reply({ content: 'hi' })).status, 200, 'files allowed, none made');
  const started = await lapse({}, (s) => s.making());
  assert.equal((await started.reply({ content: '做不出來' })).status, 200, 'started, nothing uploaded');
  const discarded = await lapse({}, (s) => s.upload(ID, 'a.txt', text('x')));
  assert.equal((await discarded.reply({ content: '做不出來', files: [] })).status, 200, 'says itself that there is no file');

  // The next attempt is judged by its own uploads.
  const second = await lapse({}, (s) => s.upload(ID, 'a.txt', text('x')));
  second.hub.museClaim({ lease_seconds: 15 });
  second.tick(16_000);
  second.hub.museWake();
  assert.equal((await second.reply({ content: '做不出來' })).status, 200);
});

test('files: no piece outlives the upload it belongs to', async () => {
  const s = setup();
  s.ask();
  const m = manual();
  const pending = s.upload(ID, 'slow.bin', m.body);
  await settle();
  for (let i = 0; i < 3; i++) {
    s.tick(5 * MIN);
    if (i < 2) assert.equal((await s.making()).status, 200);
  }
  s.tick(1);
  m.send(new Uint8Array(1_000_000)); // the first request after the upload's 15 minutes
  m.end();
  assert.equal((await pending).status, 409);
  assert.deepEqual(s.stored(), NOTHING);

  s.sql.exec('INSERT INTO file_chunks (file_id, idx, data) VALUES (?, 0, ?)', 'f_gone', new Uint8Array(1));
  const kept = await s.upload(ID, 'a.txt', text('x'));
  assert.deepEqual(s.stored(), { files: 1, chunks: 1 }, 'a stray piece is removed, a file is not');
  assert.equal((await s.download(kept.body.file_id)).status, 200);
});

test('files: making_file takes the message away from the friend’s Muse', async () => {
  const fallback = { wait_seconds: 60, daily_limit: 20 };
  for (const first of ['making', 'upload'] as const) {
    const start = (s: ReturnType<typeof setup>) => (first === 'making' ? s.making() : s.upload(ID, 'a.txt', text('x')));

    const waiting = setup();
    waiting.ask(ID, { fallback });
    assert.equal((await start(waiting)).status, 200);
    waiting.tick(9 * MIN);
    assert.equal(waiting.hub.friendClaim({}).messages.length, 0);
    assert.equal((await waiting.post('/friend/reply', F, { source_message_id: ID, content: '代答' })).status, 409);

    const taken = setup();
    taken.ask(ID, { fallback });
    taken.tick(61_000);
    const [handed] = taken.hub.friendClaim({}).messages as any[];
    assert.equal(handed.messageId, ID);
    assert.equal('fileDelivery' in handed, false);
    assert.equal((await start(taken)).status, 200);
    assert.equal((await taken.post('/friend/reply', F, { source_message_id: ID, content: '代答' })).status, 409);
    assert.equal(taken.items('reply').length, 0);
    if (first === 'making') assert.deepEqual(taken.items('progress').map((i) => i.stage), ['making_file'], 'Discord shows the Owner’s Muse again');
    taken.tick(31 * MIN);
    assert.equal(taken.items('expired').length, 1);
  }
});

test('files: reply rules', async () => {
  const s = setup();
  s.ask();
  s.ask(ID2);
  const a = (await s.upload(ID, 'a.txt', text('a'))).body.file_id;
  const b = (await s.upload(ID, 'b.txt', text('b'))).body.file_id;
  const other = (await s.upload(ID2, 'c.txt', text('c'))).body.file_id;
  const refused = async (body: Record<string, unknown>, status: number) => {
    const r = await s.reply(body);
    assert.equal(r.status, status, JSON.stringify(body).slice(0, 100));
    assert.equal(s.items('reply').length, 0);
    assert.equal(s.stored().files, 3);
    return r.body.error as string;
  };
  assert.match(await refused({ content: '做好了' }, 400), /files/, 'says what is missing');
  await refused({ files: 'a' }, 400);
  await refused({ files: [1] }, 400);
  await refused({ files: [a, 'f_00000000-0000-4000-8000-000000000000'] }, 400);
  await refused({ files: [a, a] }, 400);
  await refused({ files: [a, other] }, 400);
  await refused({ files: [a], tool_calls: [{ name: 'music.stop', args: {} }] }, 400);
  await refused({ files: [a], content: 'x'.repeat(1801) }, 413);
  await refused({ files: [] }, 400);
  await refused({ files: [], content: ' ', memory_proposals: [{ content: '喜歡旅行' }] }, 400);

  assert.equal((await s.reply({ files: [a], content: 'x'.repeat(1800), memory_proposals: [{ content: '喜歡旅行' }] })).status, 200, 'still answerable');
  const [item] = s.items('reply');
  assert.deepEqual(item.files!.map((f) => f.id), [a]);
  assert.deepEqual(item.memory_proposals, [{ content: '喜歡旅行' }]);
  assert.equal((await s.download(b)).status, 404, 'not listed, so deleted');
  assert.equal((await s.reply({ files: [a] })).status, 409);
  assert.equal((await s.reply({ content: 'again' })).status, 409);
  s.hub.daemonFilesDone({ source_message_id: ID });
  assert.equal((await s.reply({ files: [a] })).status, 409, 'a repeated reply is told so, not that its files are unknown');

  assert.equal((await s.reply({ files: [], content: '做不出來' }, ID2)).status, 200);
  assert.deepEqual(s.stored(), NOTHING);
  assert.equal('files' in s.items('reply')[1], false);

  s.ask('800000000000000003');
  const only = (await s.upload('800000000000000003', 'a.txt', text('a'))).body.file_id;
  assert.equal((await s.reply({ files: [only] }, '800000000000000003')).status, 200, 'content is optional');
});

test('files: collab messages lose fileDelivery', async () => {
  for (const collab of [{ wait_seconds: 180, daily_limit: 20 }, 'malformed']) {
    for (const online of [true, false]) {
      const s = setup();
      if (online) s.hub.friendWake();
      s.hub.daemonInbox({ messages: [msg(ID, { collab })] });
      const asked = s.hub.friendClaim({}).messages;
      if (asked.length > 0) s.hub.friendReply({ source_message_id: ID, content: '答案' });
      const [m] = s.hub.museClaim({}).messages as any[];
      assert.equal('fileDelivery' in m, false);
      assert.equal((await s.making()).status, 403);
      assert.equal((await s.upload(ID, 'a.txt', text('x'))).status, 403);
    }
  }
});

test('files: ack, expiry and 24 hours delete files', async () => {
  const s = setup();
  s.ask();
  await s.upload(ID, 'a.txt', text('x'));
  assert.equal((await s.post('/muse/ack', M, { source_message_id: ID })).status, 200);
  assert.deepEqual(s.stored(), NOTHING);

  s.ask(ID2);
  await s.upload(ID2, 'a.txt', text('x'));
  s.tick(30 * MIN + 1);
  s.hub.health();
  assert.deepEqual(s.stored(), NOTHING);

  const ID3 = '800000000000000003';
  s.ask(ID3);
  const up = await s.upload(ID3, 'a.txt', text('x'));
  await s.reply({ files: [up.body.file_id] }, ID3);
  assert.equal((await s.post('/muse/ack', M, { source_message_id: ID3 })).status, 200);
  s.tick(23 * HOUR);
  assert.equal((await s.download(up.body.file_id)).status, 200, 'kept while MuseCord is closed, even after a late ack');
  assert.equal(s.items('reply')[0].files!.length, 1);
  s.tick(HOUR + 1);
  assert.equal((await s.download(up.body.file_id)).status, 404);
  assert.deepEqual(s.stored(), NOTHING);
});

test('files: old Durable Object databases gain the new columns', async () => {
  const sql = memSql();
  new Hub(sql);
  for (const q of ['ALTER TABLE outbox DROP COLUMN files', 'ALTER TABLE inbox DROP COLUMN file_started_at', 'ALTER TABLE inbox DROP COLUMN files_dropped', 'DROP TABLE files', 'DROP TABLE file_chunks']) sql.exec(q);
  sql.exec(`INSERT INTO inbox (source_message_id, payload, status, attempts, created_at) VALUES (?, ?, 'pending', 0, ?)`, ID, JSON.stringify(msg(ID)), 1_000_000_000);
  const s = setup(sql);
  s.hub.museClaim({});
  const up = await s.upload(ID, 'a.txt', text('x'));
  assert.equal((await s.reply({ files: [up.body.file_id] })).status, 200);
  assert.equal(s.items('reply')[0].files!.length, 1);
  new Hub(sql); // starting again changes nothing
  assert.equal((await s.download(up.body.file_id)).status, 200);
});
