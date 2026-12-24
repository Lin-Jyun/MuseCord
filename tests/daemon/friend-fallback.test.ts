import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ConfigError, ConfigStore, DEFAULT_CONFIG, mergeConfig } from '../../sidecar/daemon/src/config.ts';
import { Daemon } from '../../sidecar/daemon/src/daemon.ts';
import { Store } from '../../sidecar/daemon/src/db.ts';
import { FileLogger } from '../../sidecar/daemon/src/logger.ts';
import { Hub } from '../../relay/src/hub.ts';
import { handle } from '../../relay/src/router.ts';
import { memSql } from '../relay/helpers.ts';
import { BOT_ID, CHANNEL_ID, FAKE_API_TOKEN, FAKE_BOT_TOKEN, fakeFetch, GUILD_ID, json, message, OWNER_ID, socketFactory, STRANGER_ID, tmpDir } from './helpers.ts';

const URL_ = 'https://musecord-relay.example.test';
const D = 'd'.repeat(64), M = 'm'.repeat(64), F = 'f'.repeat(64);
const ID = '774000000000000001';
const ON = { enabled: true, friend_name: '小明' };

// ---------------------------------------------------------------- config
test('fallback config: off by default; partial updates keep the rest; saving only the url does not reset it', () => {
  assert.deepEqual(DEFAULT_CONFIG.relay.fallback, { enabled: false, friend_name: '朋友', allow_dm: false, wait_seconds: 180, daily_limit: 20 });
  let c = mergeConfig(DEFAULT_CONFIG, { relay: { url: URL_, fallback: { enabled: true, friend_name: ' 小明 ' } } });
  assert.deepEqual(c.relay.fallback, { enabled: true, friend_name: '小明', allow_dm: false, wait_seconds: 180, daily_limit: 20 });
  c = mergeConfig(c, { relay: { url: URL_, poll_interval_ms: 5000 } });
  assert.equal(c.relay.fallback.friend_name, '小明');
  const old = mergeConfig(DEFAULT_CONFIG, { relay: { url: URL_, poll_interval_ms: 3000 } });
  assert.equal(old.relay.fallback.enabled, false, 'v0.3.6 files load unchanged');
});

test('fallback config: rejects out-of-range numbers and names that could break the label', () => {
  const bad = [
    { wait_seconds: 59 }, { wait_seconds: 481 }, { wait_seconds: '180' }, { daily_limit: 0 }, { daily_limit: 101 }, { enabled: 'yes' }, { allow_dm: 1 },
    { friend_name: '' }, { friend_name: '   ' }, { friend_name: 'x'.repeat(21) }, { friend_name: 'a\nb' }, { friend_name: '**x**' }, { friend_name: '<@1>' }, { friend_name: 5 },
  ];
  for (const f of bad) assert.throws(() => mergeConfig(DEFAULT_CONFIG, { relay: { fallback: f } }), ConfigError, JSON.stringify(f));
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { relay: { fallback: [] } }), ConfigError);
});

// ---------------------------------------------------------------- end to end (daemon + real router + real hub)
async function setup(fallback: Record<string, unknown>, opts: { oldWorker?: boolean; keywords?: string[]; placeholder?: boolean; config?: Record<string, unknown> } = {}) {
  let t = Date.now();
  const hub = new Hub(memSql(), () => t);
  const env = { DAEMON_TOKEN: D, MUSE_TOKEN: M, FRIEND_TOKEN: F };
  const inbox: any[] = [];
  const call = async (op: string, body: any, limit: number): Promise<unknown> => {
    if (op === 'daemon.inbox') inbox.push(...body.messages);
    const ops: Record<string, () => unknown> = {
      'daemon.inbox': () => hub.daemonInbox(body), 'daemon.outbox': () => hub.daemonOutbox(limit), 'daemon.ack': () => hub.daemonAck(body),
      health: () => (opts.oldWorker ? { ...hub.health(), features: ['progress'] } : hub.health()),
    };
    return ops[op]!();
  };
  const dir = tmpDir();
  const store = new Store(path.join(dir, 'musecord.db'));
  const config = new ConfigStore(dir);
  config.set({
    allowed_guild_id: GUILD_ID, trusted_sender_ids: [OWNER_ID], progress: { discord_placeholder: opts.placeholder ?? false },
    muse: { kind: 'relay' }, relay: { url: URL_, poll_interval_ms: 1000, fallback }, ...opts.config,
  });
  let mid = 960000000000000000n;
  const f = fakeFetch((c) => {
    if (c.url.startsWith(URL_)) {
      return handle(new Request(c.url, { method: c.init.method, headers: c.init.headers as Record<string, string>, ...(typeof c.init.body === 'string' ? { body: c.init.body } : {}) }), env, call);
    }
    if (c.url.endsWith('/users/@me')) return json(200, { id: BOT_ID, username: 'muse' });
    if (c.url.endsWith('/gateway/bot')) return json(200, { url: 'wss://gateway.discord.gg' });
    if (c.url.endsWith('/typing')) return new Response(null, { status: 204 });
    if (/\/messages(\/\d+)?$/.test(c.url)) return json(200, { id: String(mid++) });
    return json(404, {});
  });
  const sf = socketFactory();
  const daemon = new Daemon({
    dataDir: dir, logger: new FileLogger({ dir: path.join(dir, 'logs'), minLevel: 'debug' }), store, config,
    emit: () => undefined, fetchImpl: f.fn, createSocket: sf.create, statusThrottleMs: 0,
  });
  await daemon.bootstrap({ secrets: { discord_bot_token: FAKE_BOT_TOKEN, local_api_token: FAKE_API_TOKEN, muse_api_key: null, relay_daemon_token: D, privacy_keywords: opts.keywords ?? [] } });
  await daemon.starting;
  const ws = sf.last();
  ws.push({ op: 10, d: { heartbeat_interval: 60_000 } });
  ws.push({ op: 0, t: 'READY', s: 1, d: { session_id: 'x', resume_gateway_url: 'wss://r.discord.gg', user: { id: BOT_ID, username: 'muse' }, guilds: [{ id: GUILD_ID }] } });
  ws.push({ op: 0, t: 'GUILD_CREATE', s: 2, d: { id: GUILD_ID } });
  let seq = 3;
  const until = async (ok: () => boolean, what: string) => {
    for (let i = 0; i < 150; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)); }
    assert.fail(`timed out: ${what}`);
  };
  return {
    hub, daemon, inbox, until, tick: (ms: number) => (t += ms),
    send: async (d: any) => { const n = inbox.length; ws.push({ op: 0, t: 'MESSAGE_CREATE', s: seq++, d }); await until(() => inbox.length > n, 'pushed to the Worker'); },
    kick: () => (daemon as any).relay.kick(),
    said: () => f.calls.filter((c) => /discord\.com.*\/messages(\/\d+)?$/.test(c.url) && c.body?.content).map((c) => String(c.body.content)),
    [Symbol.asyncDispose]: () => daemon.shutdown(),
  };
}

test('fallback e2e: silent Muse → friend answers → Discord shows who answered, exactly once', async () => {
  await using s = await setup(ON, { placeholder: true });
  await s.send(message({ id: ID, content: `<@${BOT_ID}> 什麼是 CORS` }));
  assert.deepEqual(s.inbox[0].fallback, { wait_seconds: 180, daily_limit: 20 });
  s.tick(180_000);
  const got = s.hub.friendClaim({}).messages as any[];
  assert.equal(got[0].content, '什麼是 CORS');
  s.kick();
  await s.until(() => s.said().some((c) => c.includes('已交給小明的 Muse')), 'handover shown');
  assert.equal(s.daemon.status().active_tasks[0]?.stage, 'handover');
  s.hub.friendReply({ source_message_id: ID, content: '瀏覽器的規則' });
  s.kick();
  await s.until(() => s.said().some((c) => c.includes('瀏覽器的規則')), 'answer shown');
  assert.deepEqual(s.said().filter((c) => c.includes('瀏覽器的規則')), ['（由小明的 Muse 代答）\n瀏覽器的規則']);
});

test('fallback e2e: the Owner’s own Muse is not labelled', async () => {
  await using s = await setup(ON);
  await s.send(message({ id: ID }));
  s.hub.museClaim({});
  s.hub.museReply({ source_message_id: ID, content: '我在' });
  s.kick();
  await s.until(() => s.said().includes('我在'), 'plain reply');
});

test('fallback e2e: guests, attachments and DMs stay home; DMs go only when allowed; off means off', async () => {
  const guest = { access: { public_channels: { enabled: true, channel_ids: [CHANNEL_ID] } } };
  const file = [{ id: '910000000000000001', filename: 'a.png', content_type: 'image/png', size: 1000, width: 8, height: 8, url: 'https://cdn.discordapp.com/attachments/1/2/a.png?ex=a&is=b&hm=c' }];
  const dm = { id: '774000000000000004', guild_id: undefined, mentions: [], content: '私訊' };
  {
    await using s = await setup(ON, { config: guest });
    await s.send(message({ id: '774000000000000002', author: { id: STRANGER_ID, username: 'x' } }));
    await s.send(message({ id: '774000000000000003', attachments: file }));
    await s.send(message(dm));
    assert.deepEqual(s.inbox.map((m) => m.fallback), [undefined, undefined, undefined]);
  }
  {
    await using s = await setup({ ...ON, allow_dm: true });
    await s.send(message(dm));
    assert.ok(s.inbox[0].fallback);
  }
  {
    await using s = await setup({ ...ON, enabled: false });
    await s.send(message({ id: ID }));
    assert.equal(s.inbox[0].fallback, undefined);
  }
});

test('fallback e2e: a friend’s answer still passes the privacy gate', async () => {
  await using s = await setup(ON, { keywords: ['機密代號'] });
  await s.send(message({ id: ID }));
  s.tick(180_000);
  s.hub.friendClaim({});
  s.hub.friendReply({ source_message_id: ID, content: '這是機密代號喔' });
  s.kick();
  await s.until(() => s.said().some((c) => c.includes('已自動攔截')), 'blocked notice');
  assert.ok(!s.said().some((c) => c.includes('機密代號')));
});

test('fallback: tool calls or memory proposals smuggled into a friend’s answer are ignored', async () => {
  await using s = await setup(ON);
  await s.send(message({ id: ID }));
  let ran = 0;
  (s.daemon as any).executeMusicTools = async () => { ran++; return { details: [], notices: [] }; };
  await (s.daemon as any).relay.o.onReply(ID, '好', [{ name: 'music.stop', args: {} }], [{ content: '記住我' }], 'friend');
  assert.equal(ran, 0);
  assert.equal(s.daemon.status().memory.pending_count, 0);
  assert.deepEqual(s.said().slice(-1), ['（由小明的 Muse 代答）\n好']);
});

test('fallback status: reports the friend’s Muse; an old Worker is reported and gets no handover settings', async () => {
  {
    await using s = await setup(ON);
    await s.until(() => s.daemon.status().relay.friend.supported === true, 'supported');
    assert.deepEqual(s.daemon.status().relay.friend, { supported: true, token_set: true, last_seen_at: null });
  }
  await using s = await setup(ON, { oldWorker: true });
  await s.until(() => s.daemon.status().relay.friend.supported === false, 'old Worker');
  await s.send(message({ id: ID }));
  assert.equal(s.inbox[0].fallback, undefined);
  s.hub.museClaim({});
  s.hub.museReply({ source_message_id: ID, content: '照常' });
  s.kick();
  await s.until(() => s.said().includes('照常'), 'normal replies are unaffected');
});
