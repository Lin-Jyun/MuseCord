import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { GatewayClient, FATAL_CLOSE_CODES, DEFAULT_INTENTS } from '../../sidecar/daemon/src/gateway.ts';
import type { GatewayState } from '../../sidecar/daemon/src/db.ts';
import { MemoryLogger } from '../../sidecar/daemon/src/logger.ts';
import { FAKE_BOT_TOKEN, scanDir, socketFactory } from './helpers.ts';

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 }));
afterEach(() => mock.timers.reset());

function memStore(initial: GatewayState = { session_id: null, resume_gateway_url: null, last_seq: null }) {
  const box = { state: { ...initial }, saves: 0 };
  return { box, store: { load: () => ({ ...box.state }), save: (s: GatewayState) => { box.state = { ...s }; box.saves++; } } };
}

function setup(initial?: GatewayState) {
  const sf = socketFactory();
  const { box, store } = memStore(initial);
  const logger = new MemoryLogger();
  const gw = new GatewayClient({ token: FAKE_BOT_TOKEN, logger, store, createSocket: sf.create, random: () => 0.5 });
  const statuses: string[] = [];
  const fatals: any[] = [];
  gw.on('status', (s) => statuses.push(s));
  gw.on('fatal', (f) => fatals.push(f));
  return { gw, sf, box, logger, statuses, fatals };
}

const HELLO = { op: 10, d: { heartbeat_interval: 40_000 } };
const READY = (seq = 1) => ({
  op: 0, t: 'READY', s: seq,
  d: { session_id: 'sess-1', resume_gateway_url: 'wss://resume.discord.gg', user: { id: '1', username: 'bot' }, guilds: [{ id: '4', unavailable: true }] },
});

test('gateway: HELLO → IDENTIFY with token, intents (no MESSAGE_CONTENT), v10 url', () => {
  const { gw, sf } = setup();
  gw.start();
  const ws = sf.last();
  assert.match(ws.url, /^wss:\/\/gateway\.discord\.gg\/\?v=10&encoding=json$/);
  ws.push(HELLO);
  const identify = ws.sent.find((p) => p.op === 2);
  assert.ok(identify);
  assert.equal(identify.d.token, FAKE_BOT_TOKEN);
  assert.equal(identify.d.intents, DEFAULT_INTENTS);
  assert.equal(identify.d.intents & (1 << 15), 0, 'MESSAGE_CONTENT intent not requested');
});

test('gateway: first heartbeat is jittered; ACK keeps connection; missing ACK → zombie reconnect + RESUME', () => {
  const { gw, sf, box } = setup();
  gw.start();
  const ws = sf.last();
  ws.push(HELLO);
  ws.push(READY(5));
  assert.equal(gw.state, 'ready');
  assert.deepEqual(box.state, { session_id: 'sess-1', resume_gateway_url: 'wss://resume.discord.gg', last_seq: 5 });

  mock.timers.tick(19_999);
  assert.ok(!ws.ops().includes(1), 'no heartbeat before jitter (0.5 × interval)');
  mock.timers.tick(1);
  assert.deepEqual(ws.sent.filter((p) => p.op === 1), [{ op: 1, d: 5 }]);
  ws.push({ op: 11 });
  mock.timers.tick(40_000);
  assert.equal(ws.sent.filter((p) => p.op === 1).length, 2);
  // no ACK this time
  mock.timers.tick(40_000);
  assert.equal(ws.closedWith, 4000, 'zombie closed with non-1000 code to keep session');
  assert.equal(gw.state, 'reconnecting');
  mock.timers.tick(2_000);
  const ws2 = sf.last();
  assert.notEqual(ws2, ws);
  assert.match(ws2.url, /^wss:\/\/resume\.discord\.gg/);
  ws2.push(HELLO);
  const resume = ws2.sent.find((p) => p.op === 6);
  assert.deepEqual(resume, { op: 6, d: { token: FAKE_BOT_TOKEN, session_id: 'sess-1', seq: 5 } });
  ws2.push({ op: 0, t: 'RESUMED', s: 6, d: {} });
  assert.equal(gw.state, 'ready');
});

test('gateway: op 1 heartbeat request is answered immediately; op 11 reports latency', () => {
  const { gw, sf } = setup();
  const lat: number[] = [];
  gw.on('latency', (ms) => lat.push(ms));
  gw.start();
  const ws = sf.last();
  ws.push(HELLO);
  ws.push({ op: 1 });
  assert.ok(ws.ops().includes(1));
  mock.timers.tick(42);
  ws.push({ op: 11 });
  assert.deepEqual(lat, [42]);
});

test('gateway: Invalid Session d=true → RESUME; d=false → forget session, IDENTIFY', () => {
  const resumable = setup({ session_id: 's', resume_gateway_url: 'wss://r.discord.gg', last_seq: 9 });
  resumable.gw.start();
  let ws = resumable.sf.last();
  ws.push(HELLO);
  assert.ok(ws.ops().includes(6));
  ws.push({ op: 9, d: true });
  mock.timers.tick(5_000);
  ws = resumable.sf.last();
  ws.push(HELLO);
  assert.equal(ws.sent.at(-1).op, 6, 'd=true resumes');

  const fresh = setup({ session_id: 's', resume_gateway_url: 'wss://r.discord.gg', last_seq: 9 });
  fresh.gw.start();
  ws = fresh.sf.last();
  ws.push(HELLO);
  ws.push({ op: 9, d: false });
  assert.equal(fresh.box.state.session_id, null);
  mock.timers.tick(10_000);
  ws = fresh.sf.last();
  assert.match(ws.url, /gateway\.discord\.gg/);
  ws.push(HELLO);
  mock.timers.tick(6_000); // identify spacing
  assert.ok(ws.ops().includes(2), 'd=false re-identifies');
  assert.ok(!ws.ops().includes(6));
});

test('gateway: op 7 RECONNECT → resume on new socket', () => {
  const { gw, sf } = setup();
  gw.start();
  const ws = sf.last();
  ws.push(HELLO);
  ws.push(READY(3));
  ws.push({ op: 7 });
  assert.equal(ws.closedWith, 4000);
  mock.timers.tick(2_000);
  sf.last().push(HELLO);
  assert.equal(sf.last().sent.at(-1).op, 6);
});

for (const code of [4004, 4010, 4011, 4012, 4013, 4014]) {
  test(`gateway: fatal close ${code} → stop reconnecting, fatal status with zh message`, () => {
    const { gw, sf, fatals } = setup();
    gw.start();
    sf.last().push(HELLO);
    const before = sf.sockets.length;
    sf.last().serverClose(code);
    mock.timers.tick(120_000);
    assert.equal(sf.sockets.length, before, 'no reconnect');
    assert.equal(gw.state, 'fatal');
    assert.deepEqual(fatals, [{ code, message: FATAL_CLOSE_CODES[code] }]);
  });
}

test('gateway: non-fatal close → exponential backoff with jitter; 4009 forgets session', () => {
  const { gw, sf, box } = setup();
  gw.start();
  sf.last().push(HELLO);
  sf.last().push(READY(1));
  sf.last().serverClose(1006);
  assert.equal(gw.state, 'reconnecting');
  mock.timers.tick(1_499);
  assert.equal(sf.sockets.length, 1);
  mock.timers.tick(1);
  assert.equal(sf.sockets.length, 2, '1000ms × 2^0 + 500 jitter');
  sf.last().serverClose(1006);
  mock.timers.tick(2_499);
  assert.equal(sf.sockets.length, 2);
  mock.timers.tick(1);
  assert.equal(sf.sockets.length, 3, 'second attempt doubles');
  sf.last().serverClose(4009);
  assert.equal(box.state.session_id, null);
});

test('gateway: stop() closes 1000, clears session, no reconnect', () => {
  const { gw, sf, box } = setup();
  gw.start();
  sf.last().push(HELLO);
  sf.last().push(READY(2));
  gw.stop();
  assert.equal(sf.last().closedWith, 1000);
  assert.equal(gw.state, 'stopped');
  assert.equal(box.state.session_id, null);
  mock.timers.tick(120_000);
  assert.equal(sf.sockets.length, 1);
});

test('gateway: seq persisted (coalesced) and dispatch events forwarded', () => {
  const { gw, sf, box } = setup();
  const seen: string[] = [];
  gw.on('dispatch', (t) => seen.push(t));
  gw.start();
  const ws = sf.last();
  ws.push(HELLO);
  ws.push(READY(1));
  ws.push({ op: 0, t: 'GUILD_CREATE', s: 2, d: { id: '4' } });
  ws.push({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { id: 'm' } });
  assert.deepEqual(seen, ['GUILD_CREATE', 'MESSAGE_CREATE']);
  mock.timers.tick(1000);
  assert.equal(box.state.last_seq, 3);
});

test('gateway: logs never contain the token (IDENTIFY payload not logged)', () => {
  const { gw, sf, logger } = setup();
  gw.start();
  sf.last().push(HELLO);
  sf.last().serverClose(4004);
  const all = logger.lines.join('\n');
  assert.ok(!all.includes(FAKE_BOT_TOKEN));
  void scanDir;
});

test('regression #4: op 1 just before a scheduled beat does not cause a false zombie disconnect', () => {
  const { gw, sf } = setup();
  gw.start();
  const ws = sf.last();
  ws.push(HELLO);
  ws.push(READY(1));
  mock.timers.tick(19_990);
  ws.push({ op: 1 }); // server asks for a beat 10ms before our jittered beat
  mock.timers.tick(10); // old code: tick fires here with awaitingAck=true → close 4000
  assert.equal(ws.closedWith, null);
  mock.timers.tick(100);
  ws.push({ op: 11 });
  mock.timers.tick(40_000);
  assert.equal(ws.closedWith, null);
  assert.equal(gw.state, 'ready');
});

test('gateway: IDENTIFY rate limit — a second IDENTIFY waits out the 5.5s spacing', () => {
  const { gw, sf } = setup();
  gw.start();
  sf.last().push(HELLO);
  assert.equal(sf.last().ops().filter((o) => o === 2).length, 1);
  sf.last().push({ op: 9, d: false });
  mock.timers.tick(3_000); // reconnect delay (1000 + 0.5*4000)
  const ws2 = sf.last();
  ws2.push(HELLO);
  assert.ok(!ws2.ops().includes(2), 'not yet: within 5.5s of the first IDENTIFY');
  mock.timers.tick(2_500);
  assert.ok(ws2.ops().includes(2));
});

test('gateway: no HELLO within 15s → reconnect', () => {
  const { gw, sf } = setup();
  gw.start();
  mock.timers.tick(15_000);
  assert.equal(sf.sockets[0].closedWith, 4000);
  assert.equal(gw.state, 'reconnecting');
});

test('gateway: explicit undefined gatewayUrl falls back to the default (REST /gateway/bot failure path)', () => {
  const sf = socketFactory();
  const gw = new GatewayClient({ token: FAKE_BOT_TOKEN, logger: new MemoryLogger(), store: memStore().store, createSocket: sf.create, gatewayUrl: undefined });
  gw.start();
  assert.match(sf.last().url, /^wss:\/\/gateway\.discord\.gg\//);
  gw.stop();
});
