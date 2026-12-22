import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, mergeConfig } from '../../sidecar/daemon/src/config.ts';
import type { SocketLike } from '../../sidecar/daemon/src/gateway.ts';
import type { MusicState } from '../../sidecar/daemon/src/music.ts';
import { TheaterClient, type TheaterNow } from '../../sidecar/daemon/src/theater.ts';

const APP = '123456789012345678';
const T1 = '1'.repeat(32);
const TOKEN = 't'.repeat(64);
const VIDEO = 'https://rr1.googlevideo.com/v?sig=secret';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, label: string) {
  for (let i = 0; i < 400 && !cond(); i++) await sleep(5);
  assert.ok(cond(), label);
}

class Sock implements SocketLike {
  msgs: any[] = [];
  frames: Uint8Array[] = [];
  closed = false;
  private fns: Record<string, Array<(e: any) => void>> = {};
  readonly url: string;
  readonly token: string;
  constructor(url: string, token: string) {
    this.url = url;
    this.token = token;
  }
  send(d: any) {
    if (typeof d === 'string') this.msgs.push(JSON.parse(d));
    else this.frames.push(d);
  }
  close() {
    this.closed = true;
  }
  addEventListener(t: string, fn: (e: any) => void) {
    (this.fns[t] ??= []).push(fn);
  }
  fire(t: string, e: any = {}) {
    for (const fn of this.fns[t] ?? []) fn(e);
  }
  push(m: unknown) {
    this.fire('message', { data: JSON.stringify(m) });
  }
  states() {
    return this.msgs.filter((m) => m.t === 'state');
  }
}

const music = (over: Partial<MusicState> = {}): MusicState => ({
  status: 'playing', music_status: 'playing', current: null, guild_id: '1', guild_name: null, channel_id: '2', voice_channel_name: null, volume: 50,
  queue: [{ index: 0, title: 'Next', duration_seconds: 100, requested_by: '999999999999999999', requester_name: 'Alice' }], error: null, ...over,
});

function setup(opts: { fetch?: (url: string, init: any) => Response; token?: string | null; enabled?: boolean } = {}) {
  const socks: Sock[] = [];
  const logs: string[] = [];
  const log = (m: string, x?: unknown) => void logs.push(m + JSON.stringify(x ?? ''));
  const s = { now: { track: { id: T1, title: 'Song', duration_seconds: 200, thumbnail_url: null, formats: ['mp4', 'webm'] }, position_ms: 1000, paused: true } as TheaterNow | null, sources: 0 };
  const client = new TheaterClient({
    logger: { debug: log, info: log, warn: log, error: log },
    getConfig: () => ({ enabled: opts.enabled ?? true, url: 'https://theater.example/', app_id: APP }),
    getToken: () => (opts.token === undefined ? TOKEN : opts.token),
    now: async () => s.now,
    source: async () => (s.sources++, { url: VIDEO, user_agent: 'UA/1' }),
    onChange: () => {},
    fetchImpl: (async (u: any, i: any) => (opts.fetch ?? (() => new Response('x', { status: 500 })))(String(u), i)) as typeof fetch,
    createSocket: (u, t) => {
      const w = new Sock(u, t);
      socks.push(w);
      return w;
    },
    tickMs: 10, idleCloseMs: 20, retryMs: 5,
  });
  const start = async () => {
    client.onMusicState(music());
    socks[0].fire('open');
    await until(() => socks[0].states().length > 0, 'first state');
    return socks[0];
  };
  return { client, socks, logs, s, start };
}

test('connects only while music is in a voice channel, with the token in a header and never in the URL or link', async () => {
  const h = setup();
  assert.equal(h.client.link(), null);
  const ws = await h.start();
  assert.equal(ws.url, 'wss://theater.example/daemon');
  assert.equal(ws.token, TOKEN);
  const link = h.client.link()!;
  assert.match(link, new RegExp(`^https://discord\\.com/activities/${APP}\\?custom_id=[a-f0-9]{32}$`));
  assert.ok(link.endsWith(ws.states()[0].key));
  h.client.onMusicState(music({ guild_id: null, channel_id: null, queue: [] }));
  assert.equal(h.client.link(), null);
  await until(() => ws.closed, 'closes after the idle delay');
  h.client.onMusicState(music());
  assert.equal(h.client.link(), link, 'same channel keeps its link');
  h.client.onMusicState(music({ channel_id: '3' }));
  assert.notEqual(h.client.link(), link, 'another channel gets another link');
  h.client.stop();
});

test('stays silent when off or without a token', () => {
  for (const o of [{ enabled: false }, { token: null }]) {
    const h = setup(o);
    h.client.onMusicState(music());
    assert.equal(h.socks.length, 0);
    assert.equal(h.client.link(), null);
  }
});

test('viewers see titles but not who requested them; steady playback sends nothing new, a jump does', async () => {
  const h = setup();
  const ws = await h.start();
  assert.deepEqual(ws.states()[0].state.queue, [{ title: 'Next', duration: 100 }]);
  assert.ok(!JSON.stringify(ws.msgs).includes('Alice') && !JSON.stringify(ws.msgs).includes('999999999999999999'));
  ws.push({ t: 'viewers', n: 1 });
  await sleep(60);
  assert.equal(ws.states().length, 1);
  h.s.now = { ...h.s.now!, position_ms: 9000 };
  await until(() => ws.states().length === 2, 'position jump is sent');
  assert.equal(h.client.status().viewers, 1);
  h.client.stop();
});

test('serves a block: warm-up 403 is retried, frames carry the request id, the source is looked up once', async () => {
  let n = 0;
  const total = 700_000;
  const h = setup({
    fetch: (url, init) => {
      assert.equal(url, VIDEO);
      assert.equal(init.headers.range, 'bytes=0-1048575');
      assert.equal(init.headers['user-agent'], 'UA/1');
      return ++n < 3 ? new Response('', { status: 403 }) : new Response(new Uint8Array(total).fill(7), { status: 206, headers: { 'content-range': `bytes 0-${total - 1}/${total}` } });
    },
  });
  const ws = await h.start();
  ws.push({ t: 'get', id: 300, track: T1, format: 'mp4', start: 0, end: 1048575 });
  await until(() => ws.msgs.some((m) => m.t === 'end'), 'block served');
  assert.deepEqual(ws.msgs.find((m) => m.t === 'end'), { t: 'end', id: 300, total });
  assert.equal(ws.frames.reduce((a, f) => a + f.length - 4, 0), total);
  assert.ok(ws.frames.every((f) => new DataView(f.buffer, f.byteOffset).getUint32(0) === 300));
  ws.push({ t: 'get', id: 301, track: T1, format: 'mp4', start: 0, end: 1048575 });
  await until(() => ws.msgs.filter((m) => m.t === 'end').length === 2, 'second block');
  assert.equal(h.s.sources, 1);
  assert.ok(!h.logs.join().includes('sig=secret'));
  h.client.stop();
});

test('an expired link is withdrawn; bad requests and foreign redirects are refused', async () => {
  let mode = 'ok';
  const h = setup({
    fetch: () =>
      mode === 'ok' ? new Response('abc', { status: 206, headers: { 'content-range': 'bytes 0-2/3' } })
      : mode === 'redirect' ? new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })
      : new Response('', { status: 403 }),
  });
  const ws = await h.start();
  const errs = () => ws.msgs.filter((m) => m.t === 'err').map((m) => m.id);
  ws.push({ t: 'get', id: 1, track: T1, format: 'mp4', start: 0, end: 5_000_000 });
  ws.push({ t: 'get', id: 2, track: T1, format: 'mp4', start: -1, end: 5 });
  ws.push({ t: 'get', id: 3, track: 5, format: 'mp4', start: 0, end: 5 });
  assert.deepEqual(errs(), [1, 2, 3]);
  mode = 'redirect';
  ws.push({ t: 'get', id: 4, track: T1, format: 'mp4', start: 0, end: 5 });
  await until(() => errs().includes(4), 'redirect refused');
  mode = 'ok';
  ws.push({ t: 'get', id: 5, track: T1, format: 'mp4', start: 0, end: 5 });
  await until(() => ws.msgs.some((m) => m.t === 'end' && m.id === 5), 'ok');
  mode = 'gone';
  ws.push({ t: 'get', id: 6, track: T1, format: 'mp4', start: 0, end: 5 });
  await until(() => ws.states().at(-1).state.track.formats.join() === 'webm', 'viewers told to use the other format');
  h.client.stop();
});

test('reconnects after a drop; repeated failures hide the link and are reported', async () => {
  const h = setup();
  const ws = await h.start();
  ws.fire('close', { code: 1006 });
  await until(() => h.socks.length === 2, 'reconnects');
  for (let i = 1; i < 4; i++) {
    h.socks[i].fire('close', { code: 1006 });
    if (h.client.status().error) break;
    await until(() => h.socks.length === i + 2, 'retries');
  }
  assert.match(h.client.status().error ?? '', /THEATER_TOKEN/);
  assert.equal(h.client.link(), null);
  h.client.reconfigure();
  assert.equal(h.client.status().error, null);
  h.client.stop();
});

test('config: off by default, needs https + app id, unknown keys are dropped', () => {
  assert.deepEqual(DEFAULT_CONFIG.theater, { enabled: false, url: null, app_id: null });
  const ok = mergeConfig(DEFAULT_CONFIG, { theater: { enabled: true, url: 'https://t.example', app_id: APP, token: 'x' } });
  assert.deepEqual(ok.theater, { enabled: true, url: 'https://t.example', app_id: APP });
  for (const theater of [{ enabled: true }, { url: 'http://t.example' }, { url: 'https://u:p@t.example' }, { url: 5 }, { app_id: 'abc' }, { enabled: 'yes' }]) {
    assert.throws(() => mergeConfig(DEFAULT_CONFIG, { theater }), JSON.stringify(theater));
  }
});
