import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLOCK, CLOSE_DENIED, Hub, MediaError, type Room, type Sock } from '../../theater/src/hub.ts';
import { authorized, isCoverUrl, route } from '../../theater/src/router.ts';

const KEY = 'a'.repeat(32);
const T1 = '1'.repeat(32);
const T2 = '2'.repeat(32);
const INST = 'i-123456-gc-1-2';

class FakeSock implements Sock {
  out: any[] = [];
  closed: number | null = null;
  send(d: string | ArrayBuffer | Uint8Array) {
    this.out.push(typeof d === 'string' ? JSON.parse(d) : d);
  }
  close(code?: number) {
    this.closed = code ?? 1000;
  }
}

function setup(room: Room | null = null) {
  const daemon = new FakeSock();
  const viewers: FakeSock[] = [];
  const s = { now: 1000, online: true, saved: null as Room | null };
  const hub = new Hub({ daemon: () => (s.online ? daemon : null), viewers: () => viewers, save: (r) => (s.saved = r), now: () => s.now }, room);
  const state = (id: string | null = T1, over: object = {}, key = KEY) =>
    hub.onDaemonMessage(JSON.stringify({ t: 'state', key, state: { track: id && { id, title: 'Song', duration: 200, formats: ['mp4', 'webm'], thumb: 'https://i.ytimg.com/vi/a/b.jpg' }, position_ms: 5000, paused: false, queue: [], ...over } }));
  const gets = () => daemon.out.filter((m) => m.t === 'get');
  /** Answer a block request in several frames, as MuseCord does. */
  const answer = (g: any, total: number) => {
    const n = Math.min(total, g.end + 1) - g.start;
    for (let off = 0; off < n; off += 300_000) {
      const len = Math.min(300_000, n - off);
      const f = new Uint8Array(len + 4);
      new DataView(f.buffer).setUint32(0, g.id);
      f.fill((g.start / BLOCK) + 1, 4);
      hub.onDaemonMessage(f.buffer);
    }
    hub.onDaemonMessage(JSON.stringify({ t: 'end', id: g.id, total }));
  };
  return { hub, daemon, viewers, s, state, gets, answer };
}
const status = (n: number) => (e: unknown) => e instanceof MediaError && e.status === n;

test('only the bot link, or an Activity opened with it, gets in', () => {
  const h = setup();
  assert.equal(h.hub.admit(KEY, INST), false, 'nothing playing yet');
  h.state();
  assert.equal(h.hub.admit(null, INST), false);
  assert.equal(h.hub.admit('b'.repeat(32), INST), false);
  assert.equal(h.hub.admit(KEY, INST), true);
  assert.equal(h.hub.admit(null, INST), true, 'friends joining the same Activity');
  assert.equal(h.hub.admit(null, 'i-999999-gc-1-2'), false);
  assert.deepEqual(h.s.saved?.instances, [INST], 'survives hibernation');
});

test('a different voice channel (new key) drops old viewers and old instances', () => {
  const h = setup();
  h.state();
  h.hub.admit(KEY, INST);
  const v = new FakeSock();
  h.viewers.push(v);
  h.state(T1, {}, 'c'.repeat(32));
  assert.equal(v.closed, CLOSE_DENIED);
  assert.equal(h.hub.admit(null, INST), false);
  assert.equal(h.hub.admit(KEY, null), false);
});

test('late joiners get the advanced position; a paused song stands still; the cover URL stays private', () => {
  const h = setup();
  h.state();
  h.s.now += 3000;
  const snap = JSON.parse(h.hub.snapshot());
  assert.equal(snap.position_ms, 8000);
  assert.equal(snap.track.thumb, true);
  h.state(T1, { paused: true });
  h.s.now += 3000;
  assert.equal(JSON.parse(h.hub.snapshot()).position_ms, 5000);
});

test('a range is served from one shared block: many viewers, one upload', async () => {
  const h = setup();
  h.state();
  const total = BLOCK * 3 + 500;
  const a = h.hub.media(T1, 'mp4', 'bytes=0-');
  const b = h.hub.media(T1, 'mp4', 'bytes=100-199');
  assert.equal(h.gets().length, 1);
  h.answer(h.gets()[0], total);
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.status, 206);
  assert.equal(ra.headers['content-range'], `bytes 0-${BLOCK - 1}/${total}`);
  assert.equal(ra.body?.length, BLOCK);
  assert.equal(rb.headers['content-range'], `bytes 100-199/${total}`);
  assert.equal(rb.body?.length, 100);
  await h.hub.media(T1, 'mp4', 'bytes=5-9');
  assert.equal(h.gets().length, 1, 'cached');

  const tail = h.hub.media(T1, 'mp4', `bytes=${BLOCK * 3 + 10}-`);
  h.answer(h.gets()[1], total);
  const rt = await tail;
  assert.equal(rt.headers['content-range'], `bytes ${BLOCK * 3 + 10}-${total - 1}/${total}`);
  assert.equal(rt.body?.[0], 4);
  assert.equal((await h.hub.media(T1, 'mp4', `bytes=${total}-`)).status, 416);
  assert.equal((await h.hub.media(T1, 'mp4', 'bytes=-100')).status, 206);
});

test('playback reads one block ahead', async () => {
  const h = setup();
  h.state();
  const p = h.hub.media(T1, 'mp4', `bytes=${BLOCK}-`);
  h.answer(h.gets()[0], BLOCK * 5);
  await p;
  assert.deepEqual(h.gets().map((g) => g.start), [BLOCK, BLOCK * 2]);
});

test('media needs the current track id and a sane range', async () => {
  const h = setup();
  await assert.rejects(h.hub.media(T1, 'mp4', 'bytes=0-'), status(404));
  h.state();
  await assert.rejects(h.hub.media(T2, 'mp4', 'bytes=0-'), status(404));
  for (const r of [null, 'bytes=-', 'bytes=9-1', 'bytes=0-1,5-6', 'items=0-1']) await assert.rejects(h.hub.media(T1, 'mp4', r), status(400), String(r));
  h.state(T1, { track: { id: T1, title: 'x', duration: 1, formats: [], thumb: null } });
  await assert.rejects(h.hub.media(T1, 'mp4', 'bytes=0-'), status(404));
});

test('MuseCord errors, oversized blocks and disconnects fail the request instead of hanging it', async () => {
  const h = setup();
  h.state();
  const a = h.hub.media(T1, 'mp4', 'bytes=0-');
  h.hub.onDaemonMessage(JSON.stringify({ t: 'err', id: h.gets()[0].id }));
  await assert.rejects(a, status(502));

  const b = h.hub.media(T1, 'mp4', 'bytes=0-');
  const big = new Uint8Array(BLOCK + 5);
  new DataView(big.buffer).setUint32(0, h.gets()[1].id);
  h.hub.onDaemonMessage(big.buffer);
  await assert.rejects(b, status(502));

  const v = new FakeSock();
  h.viewers.push(v);
  const c = h.hub.media(T1, 'mp4', 'bytes=0-');
  h.s.online = false;
  h.hub.onDaemonClose();
  await assert.rejects(c, status(503));
  assert.equal(v.out.at(-1).online, false);
  assert.equal(h.s.saved?.key, KEY, 'the link works again once MuseCord returns');
  h.hub.onDaemonMessage('not json');
  h.hub.onDaemonMessage(new Uint8Array(2).buffer);
});

test('router: fixed routes, constant-time token check, covers only from YouTube', async () => {
  const u = (p: string) => new URL('https://t.example' + p);
  assert.deepEqual(route('GET', u(`/video/${T1}.webm`)), { kind: 'video', track: T1, format: 'webm' });
  assert.deepEqual(route('GET', u(`/ws?key=${KEY}`)), { kind: 'ws', key: KEY, instance: null });
  for (const p of ['/video/x', `/video/${T1}`, `/video/${T1}.avi`, `/video/${T1}.mp4/x`, '/thumb/', '/nope']) assert.equal(route('GET', u(p)), null, p);
  assert.equal(route('POST', u('/daemon')), null);
  const tok = 't'.repeat(64);
  assert.equal(await authorized(`Bearer ${tok}`, tok), true);
  for (const [h, e] of [[`Bearer ${tok}x`, tok], [null, tok], [`Bearer ${tok}`, undefined], ['Bearer short', 'short']] as const) assert.equal(await authorized(h, e), false);
  assert.equal(isCoverUrl('https://i.ytimg.com/vi/a/b.jpg'), true);
  for (const bad of ['http://i.ytimg.com/a', 'https://i.ytimg.com.evil.example/a', 'https://evil.example/', 'https://x@i.ytimg.com/a', null]) assert.equal(isCoverUrl(bad), false);
});

test('each format has its own blocks; a MuseCord without format support still gets MP4', async () => {
  const h = setup();
  h.state();
  const a = h.hub.media(T1, 'mp4', 'bytes=0-');
  const b = h.hub.media(T1, 'webm', 'bytes=0-');
  assert.deepEqual(h.gets().map((g) => g.format), ['mp4', 'webm']);
  h.answer(h.gets()[0], 1000);
  h.answer(h.gets()[1], 2000);
  assert.equal((await a).headers['content-type'], 'video/mp4');
  assert.equal((await b).headers['content-range'], 'bytes 0-1999/2000');
  h.state(T1, { track: { id: T1, title: 'x', duration: 1, video: true, thumb: null } });
  assert.deepEqual(JSON.parse(h.hub.snapshot()).track.formats, ['mp4']);
  await assert.rejects(h.hub.media(T1, 'webm', 'bytes=0-'), status(404));
});
