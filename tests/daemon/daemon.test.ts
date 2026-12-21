import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from '../../sidecar/daemon/src/config.ts';
import { Daemon } from '../../sidecar/daemon/src/daemon.ts';
import { Store } from '../../sidecar/daemon/src/db.ts';
import { FileLogger } from '../../sidecar/daemon/src/logger.ts';
import {
  BOT_ID, CHANNEL_ID, FAKE_API_TOKEN, FAKE_BOT_TOKEN, FAKE_MUSE_KEY, GUILD_ID, OTHER_GUILD_ID, OWNER_ID, STRANGER_ID,
  fakeFetch, json, message, scanDir, socketFactory, tmpDir,
} from './helpers.ts';

const HELLO = { op: 10, d: { heartbeat_interval: 40_000 } };

async function setup(dir = tmpDir()) {
  const logger = new FileLogger({ dir: path.join(dir, 'logs'), minLevel: 'debug' });
  const store = new Store(path.join(dir, 'musecord.db'));
  const config = new ConfigStore(dir);
  config.set({ allowed_guild_id: GUILD_ID, trusted_sender_ids: [OWNER_ID], progress: { discord_placeholder: false } });
  const events: Array<{ event: string; data: any }> = [];
  let mid = 950000000000000000n;
  const f = fakeFetch(({ url }) => {
    if (url.endsWith('/gateway/bot')) return json(200, { url: 'wss://gateway.discord.gg' });
    if (url.endsWith('/users/@me')) return json(200, { id: BOT_ID, username: 'muse' });
    if (url.endsWith('/users/@me/guilds')) return json(200, [{ id: GUILD_ID }]);
    if (url.endsWith('/typing')) return new Response(null, { status: 204 });
    if (url.endsWith('/messages')) return json(200, { id: String(mid++) });
    return json(404, {});
  });
  const sf = socketFactory();
  const daemon = new Daemon({
    dataDir: dir, logger, store, config, emit: (event, data) => events.push({ event, data }),
    fetchImpl: f.fn, createSocket: sf.create, statusThrottleMs: 0,
  });
  return { dir, store, config, daemon, f, sf, events };
}

async function connect(s: Awaited<ReturnType<typeof setup>>) {
  await s.daemon.bootstrap({ secrets: { discord_bot_token: FAKE_BOT_TOKEN, local_api_token: FAKE_API_TOKEN, muse_api_key: FAKE_MUSE_KEY } });
  await s.daemon.starting;
  const ws = s.sf.last();
  ws.push(HELLO);
  ws.push({ op: 0, t: 'READY', s: 1, d: { session_id: 'x', resume_gateway_url: 'wss://r.discord.gg', user: { id: BOT_ID, username: 'muse' }, guilds: [{ id: GUILD_ID, unavailable: true }] } });
  ws.push({ op: 0, t: 'GUILD_CREATE', s: 2, d: { id: GUILD_ID } });
  return ws;
}

const posts = (s: Awaited<ReturnType<typeof setup>>) => s.f.calls.filter((c) => c.url.endsWith('/messages'));

test('daemon e2e: trusted @mention and trusted DM → Muse (mock) → exactly one reply each', async () => {
  const s = await setup();
  const ws = await connect(s);
  const st = s.daemon.status();
  assert.equal(st.bot, 'ready');
  assert.equal(st.target_guild_ready, true);
  assert.equal(s.daemon.health().gateway_ready, true);

  ws.push({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: message({ id: '710000000000000001', content: `<@${BOT_ID}> 早安` }) });
  ws.push({ op: 0, t: 'MESSAGE_CREATE', s: 4, d: message({ id: '710000000000000002', guild_id: undefined, mentions: [], content: '私訊' }) });
  await s.daemon.idle();
  const p = posts(s);
  assert.equal(p.length, 2);
  assert.match(p[0].body.content, /早安/);
  assert.equal(p[0].url, `https://discord.com/api/v10/channels/${CHANNEL_ID}/messages`);
  assert.equal(s.daemon.status().counters.replies_sent, 2);
  await s.daemon.shutdown();
});

test('daemon e2e: untrusted / other guild / unmentioned / self → dropped before storage, Muse never called, no content in logs', async () => {
  const s = await setup();
  const ws = await connect(s);
  const SECRET_TEXT = '陌生人的秘密訊息-should-never-be-logged';
  const drops = [
    message({ author: { id: STRANGER_ID }, content: `<@${BOT_ID}> ${SECRET_TEXT}` }),
    message({ guild_id: OTHER_GUILD_ID, content: `<@${BOT_ID}> ${SECRET_TEXT}` }),
    message({ mentions: [], content: SECRET_TEXT }),
    message({ author: { id: BOT_ID }, content: `<@${BOT_ID}> ${SECRET_TEXT}` }),
    message({ guild_id: undefined, mentions: [], author: { id: STRANGER_ID }, content: SECRET_TEXT }),
  ];
  drops.forEach((d, i) => ws.push({ op: 0, t: 'MESSAGE_CREATE', s: 10 + i, d }));
  await s.daemon.idle();
  assert.equal(posts(s).length, 0);
  assert.equal(s.f.calls.filter((c) => c.url.endsWith('/typing')).length, 0);
  const n = s.store.db.prepare('SELECT COUNT(*) AS n FROM inbound_messages').get() as { n: number };
  assert.equal(Number(n.n), 0, 'dropped messages never reach SQLite');
  assert.equal(s.daemon.status().counters.dropped, 5);
  assert.equal(s.daemon.status().counters.accepted, 0);
  await s.daemon.shutdown();
  const logs = scanDir(path.join(s.dir, 'logs'));
  assert.ok(!logs.includes(SECRET_TEXT), 'no untrusted content in logs');
});

test('daemon e2e: RESUME replay of the same MESSAGE_CREATE → one Muse call, one reply', async () => {
  const s = await setup();
  const ws = await connect(s);
  const d = message({ id: '720000000000000001' });
  ws.push({ op: 0, t: 'MESSAGE_CREATE', s: 3, d });
  ws.push({ op: 0, t: 'MESSAGE_CREATE', s: 3, d });
  await s.daemon.idle();
  assert.equal(posts(s).length, 1);
  await s.daemon.shutdown();
});

test('daemon e2e: Single-Guild lock — other guild GUILD_CREATE does not mark target ready', async () => {
  const s = await setup();
  await s.daemon.bootstrap({ secrets: { discord_bot_token: FAKE_BOT_TOKEN, local_api_token: FAKE_API_TOKEN, muse_api_key: null } });
  await s.daemon.starting;
  const ws = s.sf.last();
  ws.push(HELLO);
  ws.push({ op: 0, t: 'READY', s: 1, d: { session_id: 'x', resume_gateway_url: 'wss://r', user: { id: BOT_ID, username: 'm' }, guilds: [] } });
  ws.push({ op: 0, t: 'GUILD_CREATE', s: 2, d: { id: OTHER_GUILD_ID } });
  assert.equal(s.daemon.status().target_guild_ready, false);
  assert.ok(s.events.some((e) => e.event === 'notify' && /其他伺服器/.test(e.data.title)));
  ws.push({ op: 0, t: 'GUILD_CREATE', s: 3, d: { id: GUILD_ID } });
  assert.equal(s.daemon.status().target_guild_ready, true);
  ws.push({ op: 0, t: 'GUILD_DELETE', s: 4, d: { id: GUILD_ID, unavailable: true } });
  assert.equal(s.daemon.status().target_guild_ready, false, 'outage marks not ready but keeps guild');
  assert.equal(s.daemon.status().guild_count, 2);
  await s.daemon.shutdown();
});

test('daemon: invalid token at preflight (401 /gateway/bot) → fatal 4004 without connecting', async () => {
  const s = await setup();
  const f = fakeFetch(() => json(401, { message: '401: Unauthorized' }));
  const dir = tmpDir();
  const config = new ConfigStore(dir);
  config.set({ allowed_guild_id: GUILD_ID, trusted_sender_ids: [OWNER_ID] });
  const events: any[] = [];
  const sf = socketFactory();
  const d = new Daemon({
    dataDir: dir, logger: new FileLogger({ dir: path.join(dir, 'logs') }), store: new Store(path.join(dir, 'db')), config,
    emit: (event, data) => events.push({ event, data }), fetchImpl: f.fn, createSocket: sf.create, statusThrottleMs: 0,
  });
  await d.bootstrap({ secrets: { discord_bot_token: FAKE_BOT_TOKEN, local_api_token: FAKE_API_TOKEN, muse_api_key: null } });
  await d.starting;
  assert.equal(d.status().bot, 'fatal');
  assert.equal(d.status().fatal?.code, 4004);
  assert.equal(sf.sockets.length, 0);
  assert.ok(events.some((e) => e.event === 'notify' && e.data.level === 'error'));
  await d.shutdown();
  await s.daemon.shutdown();
});

test('daemon: bot.start refuses with not_configured when setup is incomplete', async () => {
  const dir = tmpDir();
  const d = new Daemon({
    dataDir: dir, logger: new FileLogger({ dir: path.join(dir, 'logs') }), store: new Store(path.join(dir, 'db')),
    config: new ConfigStore(dir), emit: () => {}, createSocket: socketFactory().create,
  });
  await d.bootstrap({ secrets: { discord_bot_token: null, local_api_token: FAKE_API_TOKEN, muse_api_key: null } });
  assert.throws(() => d.startBot(), (e: any) => e.code === 'not_configured' && /Bot Token/.test(e.message));
  assert.deepEqual(d.status().configured, { has_token: false, has_guild: false, has_trusted_sender: false });
  await d.shutdown();
});

// ---------------------------------------------------------------- real process over stdio IPC
const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../sidecar/daemon/src/main.ts');

function spawnDaemon(dataDir: string) {
  const child = spawn(process.execPath, [MAIN, '--data-dir', dataDir], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines: any[] = [];
  const waiters: Array<() => void> = [];
  readline.createInterface({ input: child.stdout }).on('line', (l) => {
    lines.push(JSON.parse(l)); // stdout must be pure NDJSON — a non-JSON line throws here
    waiters.splice(0).forEach((w) => w());
  });
  let nextId = 1;
  const call = (method: string, params: unknown = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = nextId++;
      const check = () => {
        const hit = lines.find((x) => x.id === id);
        if (hit) resolve(hit);
        else waiters.push(check);
      };
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n', (err) => (err ? reject(err) : check()));
    });
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  return { child, call, lines, exited };
}

test('ipc process: not_bootstrapped → bootstrap → status/config → shutdown exits 0, no secrets on disk', async () => {
  const dir = tmpDir();
  const d = spawnDaemon(dir);
  const early = await d.call('config.set', { config: { allowed_guild_id: GUILD_ID } });
  assert.equal((await d.call('muse.test')).error.code, 'not_bootstrapped', 'muse.test needs secrets');
  assert.ok(early.result, 'config.set works before bootstrap (no secrets needed)');
  assert.equal((await d.call('bot.start')).error.code, 'not_bootstrapped');
  assert.equal((await d.call('nope')).error.code, 'unknown_method');
  const boot = await d.call('bootstrap', { secrets: { discord_bot_token: FAKE_BOT_TOKEN, local_api_token: FAKE_API_TOKEN, muse_api_key: FAKE_MUSE_KEY } });
  assert.equal(boot.result.ok, true);
  const status = (await d.call('status.get')).result;
  assert.equal(status.bot, 'stopped', 'no trusted sender yet → autostart skipped');
  assert.ok(status.api.port > 0);
  const runtime = JSON.parse(fs.readFileSync(path.join(dir, 'runtime.json'), 'utf8'));
  assert.equal(runtime.api_port, status.api.port);
  const bad = await d.call('config.set', { config: { muse: { kind: 'http_api', endpoint: 'http://evil.example' } } });
  assert.equal(bad.error.code, 'invalid_params');
  assert.equal((await d.call('audit.list', { limit: 10 })).result.records.length, 0);
  assert.equal((await d.call('shutdown')).result.ok, true);
  assert.equal(await d.exited, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'runtime.json')));
  const disk = scanDir(dir) + scanDir(path.join(dir, 'logs'));
  for (const secret of [FAKE_BOT_TOKEN, FAKE_API_TOKEN, FAKE_MUSE_KEY]) assert.ok(!disk.includes(secret), 'secret written to disk');
});

test('ipc process: parent closing stdin → daemon exits (no orphan)', async () => {
  const d = spawnDaemon(tmpDir());
  await d.call('status.get');
  d.child.stdin.end();
  const code = await Promise.race([d.exited, new Promise((r) => setTimeout(() => r('timeout'), 8000))]);
  assert.equal(code, 0);
});

test('daemon: bootstrap and bot.start return immediately even when Discord is unreachable', async () => {
  const dir = tmpDir();
  const config = new ConfigStore(dir);
  config.set({ allowed_guild_id: GUILD_ID, trusted_sender_ids: [OWNER_ID] });
  const hang = fakeFetch(() => new Promise<Response>(() => {})); // network black hole
  const sf = socketFactory();
  const d = new Daemon({
    dataDir: dir, logger: new FileLogger({ dir: path.join(dir, 'logs') }), store: new Store(path.join(dir, 'db')), config,
    emit: () => {}, fetchImpl: hang.fn, createSocket: sf.create, statusThrottleMs: 0,
  });
  const t0 = Date.now();
  await d.bootstrap({ secrets: { discord_bot_token: FAKE_BOT_TOKEN, local_api_token: FAKE_API_TOKEN, muse_api_key: null } });
  assert.ok(Date.now() - t0 < 1000, 'bootstrap must not wait on the network');
  assert.equal(d.status().bot, 'connecting');
  d.stopBot();
  assert.equal(d.status().bot, 'stopped');
  await d.shutdown();
  assert.equal(sf.sockets.length, 0, 'stop during preflight never opens a gateway socket');
});

// ---------------------------------------------------------------- regressions from Antigravity's review
test('regression #1: connected daemon receiving fatal close 4014 → fatal status + notify, no stack overflow', async () => {
  const s = await setup();
  const ws = await connect(s);
  ws.serverClose(4014);
  const st = s.daemon.status();
  assert.equal(st.bot, 'fatal');
  assert.equal(st.fatal?.code, 4014);
  assert.equal(s.events.filter((e) => e.event === 'notify' && e.data.level === 'error').length, 1);
  await s.daemon.shutdown();
});

test('regression #2: restart with persisted session → RESUME; replayed messages before RESUMED are answered', async () => {
  const dir = tmpDir();
  // Leftover from a crashed previous process.
  const seed = new Store(path.join(dir, 'musecord.db'));
  seed.saveGatewayState({ session_id: 'sess-old', resume_gateway_url: 'wss://resume.discord.gg', last_seq: 41 });
  seed.close();
  const s = await setup(dir);
  await s.daemon.bootstrap({ secrets: { discord_bot_token: FAKE_BOT_TOKEN, local_api_token: FAKE_API_TOKEN, muse_api_key: null } });
  await s.daemon.starting;
  const ws = s.sf.last();
  assert.match(ws.url, /^wss:\/\/resume\.discord\.gg/);
  ws.push(HELLO);
  assert.deepEqual(ws.sent.find((p) => p.op === 6)?.d, { token: FAKE_BOT_TOKEN, session_id: 'sess-old', seq: 41 });
  // Discord replays missed events first, then RESUMED; READY / GUILD_CREATE never come.
  ws.push({ op: 0, t: 'MESSAGE_CREATE', s: 42, d: message({ id: '730000000000000001', content: `<@${BOT_ID}> 你還在嗎` }) });
  ws.push({ op: 0, t: 'RESUMED', s: 43, d: {} });
  await s.daemon.idle();
  assert.equal(posts(s).length, 1, 'replayed trusted message answered');
  const st = s.daemon.status();
  assert.equal(st.bot, 'ready');
  assert.equal(st.target_guild_ready, true);
  assert.deepEqual(st.bot_user, { id: BOT_ID, username: 'muse' });
  await s.daemon.shutdown();
});

test('regression #2b: cannot learn guilds before resume → session dropped, fresh IDENTIFY', async () => {
  const dir = tmpDir();
  const seed = new Store(path.join(dir, 'musecord.db'));
  seed.saveGatewayState({ session_id: 'sess-old', resume_gateway_url: 'wss://resume.discord.gg', last_seq: 41 });
  seed.close();
  const logger = new FileLogger({ dir: path.join(dir, 'logs') });
  const store = new Store(path.join(dir, 'musecord.db'));
  const config = new ConfigStore(dir);
  config.set({ allowed_guild_id: GUILD_ID, trusted_sender_ids: [OWNER_ID] });
  const f = fakeFetch(({ url }) => (url.endsWith('/users/@me') ? json(200, { id: BOT_ID, username: 'm' }) : json(403, {})));
  const sf = socketFactory();
  const d = new Daemon({ dataDir: dir, logger, store, config, emit: () => {}, fetchImpl: f.fn, createSocket: sf.create, statusThrottleMs: 0 });
  await d.bootstrap({ secrets: { discord_bot_token: FAKE_BOT_TOKEN, local_api_token: FAKE_API_TOKEN, muse_api_key: null } });
  await d.starting;
  assert.match(sf.last().url, /gateway\.discord\.gg/);
  assert.equal(store.getGatewayState().session_id, null);
  sf.last().push(HELLO);
  assert.ok(sf.last().ops().includes(2), 'IDENTIFY');
  await d.shutdown();
});

test('regression #3: bot.stop during slow preflight, then bot.start → connects (no stuck starting flag)', async () => {
  const dir = tmpDir();
  const config = new ConfigStore(dir);
  config.set({ allowed_guild_id: GUILD_ID, trusted_sender_ids: [OWNER_ID] });
  let releaseFirst!: () => void;
  let first = true;
  const f = fakeFetch(({ url }) => {
    if (first && url.endsWith('/users/@me')) {
      first = false;
      return new Promise<Response>((r) => { releaseFirst = () => r(json(200, { id: BOT_ID, username: 'm' })); });
    }
    if (url.endsWith('/users/@me')) return json(200, { id: BOT_ID, username: 'm' });
    return json(200, { url: 'wss://gateway.discord.gg' });
  });
  const sf = socketFactory();
  const d = new Daemon({
    dataDir: dir, logger: new FileLogger({ dir: path.join(dir, 'logs') }), store: new Store(path.join(dir, 'db')), config,
    emit: () => {}, fetchImpl: f.fn, createSocket: sf.create, statusThrottleMs: 0,
  });
  await d.bootstrap({ secrets: { discord_bot_token: FAKE_BOT_TOKEN, local_api_token: FAKE_API_TOKEN, muse_api_key: null } });
  d.stopBot();
  d.startBot();
  await d.starting;
  assert.equal(sf.sockets.length, 1, 'second start connected');
  releaseFirst();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sf.sockets.length, 1, 'stale first preflight does not open a second gateway');
  d.restartBot();
  await d.starting;
  assert.equal(sf.sockets.length, 2);
  await d.shutdown();
});

test('regression #5: shutdown waits for an in-flight Discord POST to be recorded', async () => {
  const dir = tmpDir();
  const s = await setup(dir);
  const ws = await connect(s);
  // Slow down message POSTs.
  const origFetch = s.f.fn;
  void origFetch;
  s.f.calls.length = 0;
  const slow = message({ id: '740000000000000001' });
  (s.daemon as any).rest.o.fetchImpl = async (u: string, init: RequestInit) => {
    if (String(u).endsWith('/messages')) {
      await new Promise((r) => setTimeout(r, 150));
      return json(200, { id: '999999999999999999' });
    }
    return new Response(null, { status: 204 });
  };
  ws.push({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: slow });
  await new Promise((r) => setTimeout(r, 40)); // POST now in flight
  assert.equal(s.store.getReply(slow.id, 0)?.status, 'sending');
  await s.daemon.shutdown();
  assert.equal(s.store.getReply(slow.id, 0)?.status, 'sent');
});

test('coverage: bot kicked from target guild (GUILD_DELETE without unavailable) → removed + notify', async () => {
  const s = await setup();
  const ws = await connect(s);
  ws.push({ op: 0, t: 'GUILD_DELETE', s: 9, d: { id: GUILD_ID } });
  assert.equal(s.daemon.status().target_guild_ready, false);
  assert.equal(s.daemon.status().guild_count, 0);
  assert.ok(s.events.some((e) => e.event === 'notify' && /離開目標伺服器/.test(e.data.title)));
  await s.daemon.shutdown();
});

test('coverage: Muse failure → warning reply to owner; http_web captcha → notify', async () => {
  const s = await setup();
  await s.daemon.setConfig({ config: { muse: { kind: 'http_web', endpoint: 'http://127.0.0.1:9/bridge', auth_scheme: 'none' } } });
  (s.daemon as any).adapter = {
    kind: 'http_web',
    healthCheck: async () => ({ ok: true }),
    send: async () => {
      const { MuseError } = await import('../../sidecar/daemon/src/muse-http.ts');
      throw new MuseError('Muse 網頁橋接需要你手動處理（登入失效或驗證碼）', 'captcha', null, true);
    },
  };
  const ws = await connect(s);
  ws.push({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: message({ id: '750000000000000001' }) });
  await s.daemon.idle();
  assert.match(posts(s)[0].body.content, /Muse 暫時無法回應/);
  assert.ok(s.events.some((e) => e.event === 'notify' && e.data.title === 'Muse 需要你處理'));
  await s.daemon.shutdown();
});

test('coverage: secrets.update with a new token restarts a running bot; null clears it', async () => {
  const s = await setup();
  await connect(s);
  const before = s.sf.sockets.length;
  await s.daemon.updateSecrets({ secrets: { discord_bot_token: FAKE_BOT_TOKEN + 'X' } });
  await s.daemon.starting;
  assert.equal(s.sf.sockets.length, before + 1);
  assert.equal(s.sf.sockets[before - 1].closedWith, 1000);
  await s.daemon.updateSecrets({ secrets: { discord_bot_token: null } });
  assert.equal(s.daemon.status().configured.has_token, false);
  assert.equal(s.daemon.status().bot, 'stopped');
  await s.daemon.shutdown();
});

test('coverage: audit.resolve over the daemon never exposes content or nonce', async () => {
  const s = await setup();
  (s.daemon as any).rest.o.fetchImpl = async () => json(500, {});
  const ws = await connect(s);
  ws.push({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: message({ id: '760000000000000001' }) });
  await s.daemon.idle();
  const list = s.daemon.auditList({ status: 'unknown' }).records;
  assert.equal(list.length, 1);
  assert.ok(!('content' in list[0]) && !('nonce' in list[0]));
  const r = await s.daemon.auditResolve({ source_message_id: '760000000000000001', chunk_index: 0, action: 'mark_handled' });
  assert.ok(!('content' in r.record) && !('nonce' in r.record));
  assert.equal(r.record.error_code, 'manually_resolved');
  await s.daemon.shutdown();
});
