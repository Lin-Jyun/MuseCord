import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, ConfigStore, mergeConfig, validateConfig, DEFAULT_CONFIG } from '../../sidecar/daemon/src/config.ts';
import { Daemon } from '../../sidecar/daemon/src/daemon.ts';
import { Store } from '../../sidecar/daemon/src/db.ts';
import { FileLogger, MemoryLogger } from '../../sidecar/daemon/src/logger.ts';
import { evaluateMessage } from '../../sidecar/daemon/src/filter.ts';
import { ProgressManager } from '../../sidecar/daemon/src/progress.ts';
import { Hub } from '../../relay/src/hub.ts';
import { handle as relayHandle } from '../../relay/src/router.ts';
import { memSql } from '../relay/helpers.ts';
import {
  BOT_ID, CHANNEL_ID, FAKE_API_TOKEN, FAKE_BOT_TOKEN, GUILD_ID, OTHER_GUILD_ID, OWNER_ID, STRANGER_ID,
  fakeFetch, json, message, scanDir, socketFactory, tmpDir,
  type FetchCall,
} from './helpers.ts';

const MUSE_URL = 'https://ai.example.test/v1/chat/completions';
const RELAY_URL = 'https://musecord-relay.example.test';
const RELAY_DAEMON_TOKEN = 'd'.repeat(64);
const RELAY_MUSE_TOKEN = 'm'.repeat(64);
const HELLO = { op: 10, d: { heartbeat_interval: 40_000 } };
const UNALLOWED_GUILD = '900000000000000009';
const NEW_GUILD = '900000000000000010';
const FRIEND_ID = '210000000000000021';

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(cond: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(5);
  }
  assert.ok(cond(), `timeout waiting for: ${label}`);
}

// ---------------------------------------------------------------- multi-guild config / filter (unit)

test('v3 multi-guild config: old allowed_guild_id migrates, legacy patches sync the array, >20/dupes/bad IDs rejected', () => {
  // 1) v0.2.0 config.json with only allowed_guild_id migrates to allowed_guild_ids: [id] and keeps new defaults
  const dir = tmpDir();
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ version: 1, allowed_guild_id: GUILD_ID, trusted_sender_ids: [OWNER_ID], autostart_bot: false }),
    'utf8',
  );
  const store = new ConfigStore(dir);
  let c = store.get();
  assert.deepEqual(c.allowed_guild_ids, [GUILD_ID]);
  assert.equal(c.allowed_guild_id, GUILD_ID);
  assert.equal(c.autostart_bot, false);
  assert.deepEqual(c.trusted_sender_ids, [OWNER_ID]);
  assert.equal('protect_guild_channels' in c.privacy, false, 'guild protection is mandatory: no switch');
  assert.equal(c.memory.locked, false);
  assert.equal(c.progress.final_reply_mode, 'edit');
  assert.equal(c.memory.write_policy, 'owner_dm_only');
  assert.equal(c.progress.discord_placeholder, true);
  assert.equal(c.music.enabled, true);

  // null legacy id → empty allowlist
  const dir2 = tmpDir();
  fs.writeFileSync(path.join(dir2, 'config.json'), JSON.stringify({ version: 1, allowed_guild_id: null }), 'utf8');
  const c2 = new ConfigStore(dir2).get();
  assert.deepEqual(c2.allowed_guild_ids, []);
  assert.equal(c2.allowed_guild_id, null);

  // 2) old client patch allowed_guild_id only adds to allowed_guild_ids (never replaces / wipes it)
  c = store.set({ allowed_guild_id: OTHER_GUILD_ID });
  assert.deepEqual(c.allowed_guild_ids, [GUILD_ID, OTHER_GUILD_ID]);
  assert.equal(c.allowed_guild_id, GUILD_ID);
  c = store.set({ allowed_guild_id: null });
  assert.deepEqual(c.allowed_guild_ids, [GUILD_ID, OTHER_GUILD_ID], 'legacy null must not wipe the allowlist');
  c = store.set({ allowed_guild_id: GUILD_ID });
  assert.deepEqual(c.allowed_guild_ids, [GUILD_ID, OTHER_GUILD_ID], 'already present: no duplicate');
  c = store.set({ allowed_guild_ids: [GUILD_ID] });
  assert.deepEqual(c.allowed_guild_ids, [GUILD_ID]);

  // 3) new patch allowed_guild_ids keeps legacy field synced to first entry
  c = store.set({ allowed_guild_ids: [GUILD_ID, OTHER_GUILD_ID] });
  assert.deepEqual(c.allowed_guild_ids, [GUILD_ID, OTHER_GUILD_ID]);
  assert.equal(c.allowed_guild_id, GUILD_ID);
  c = store.set({ allowed_guild_id: OTHER_GUILD_ID });
  assert.deepEqual(c.allowed_guild_ids, [GUILD_ID, OTHER_GUILD_ID], 'legacy patch never replaces the array');
  c = store.set({ allowed_guild_ids: [OTHER_GUILD_ID] });

  // persisted file is in sync
  let persisted = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.deepEqual(persisted.allowed_guild_ids, [OTHER_GUILD_ID]);
  assert.equal(persisted.allowed_guild_id, OTHER_GUILD_ID);

  // 4) validation: >20, duplicates, bad formats, bad legacy id, non-array
  const ids21 = Array.from({ length: 21 }, (_, i) => String(100000000000000000n + BigInt(i)));
  const badPatches: Array<Record<string, unknown>> = [
    { allowed_guild_ids: ids21 },
    { allowed_guild_ids: [GUILD_ID, GUILD_ID] },
    { allowed_guild_ids: ['abc'] },
    { allowed_guild_ids: [123456789012345678] },
    { allowed_guild_ids: 'x' },
    { allowed_guild_ids: null },
    { allowed_guild_id: 'abc' },
  ];
  for (const patch of badPatches) {
    assert.throws(() => store.set(patch), (e: unknown) => e instanceof ConfigError, `patch should be rejected: ${JSON.stringify(patch)}`);
    assert.deepEqual(store.get().allowed_guild_ids, [OTHER_GUILD_ID], 'rejected patches never change the stored config');
  }
  // 20 distinct are accepted
  c = store.set({ allowed_guild_ids: Array.from({ length: 20 }, (_, i) => String(100000000000000000n + BigInt(i))) });
  assert.equal(c.allowed_guild_ids.length, 20);
  assert.equal(c.allowed_guild_id, c.allowed_guild_ids[0]);
  // direct mismatch is still caught by validateConfig/mergeConfig
  const mismatched = structuredClone(mergeConfig(DEFAULT_CONFIG, {}));
  mismatched.allowed_guild_ids = [GUILD_ID];
  mismatched.allowed_guild_id = OTHER_GUILD_ID;
  assert.throws(() => validateConfig(mismatched), /allowed_guild_id/);

  // 5) filter: multi-guild allowlist + legacy single field
  const ctx = {
    botUserId: BOT_ID,
    allowedGuildIds: new Set([GUILD_ID, OTHER_GUILD_ID]),
    trustedSenderIds: new Set([OWNER_ID]),
  };
  const d1 = evaluateMessage(message({ id: '910000000000000001', guild_id: GUILD_ID }), ctx);
  const d2 = evaluateMessage(message({ id: '910000000000000002', guild_id: OTHER_GUILD_ID }), ctx);
  assert.ok(d1.accept && d1.trustScope === 'owner');
  assert.ok(d2.accept && d2.trustScope === 'owner');
  assert.deepEqual(evaluateMessage(message({ id: '910000000000000003', guild_id: UNALLOWED_GUILD }), ctx), {
    accept: false,
    reason: 'guild_not_allowed',
  });
  // legacy single field still works
  const legacy = { botUserId: BOT_ID, allowedGuildId: GUILD_ID, trustedSenderIds: new Set([OWNER_ID]) };
  assert.ok(evaluateMessage(message({ id: '910000000000000004', guild_id: GUILD_ID }), legacy).accept);
  assert.deepEqual(evaluateMessage(message({ id: '910000000000000005', guild_id: OTHER_GUILD_ID }), legacy), {
    accept: false,
    reason: 'guild_not_allowed',
  });
});

test('v3 multi-guild config: non-string legacy allowed_guild_id patch is rejected instead of silently clearing the allowlist', () => {
  const dir = tmpDir();
  const store = new ConfigStore(dir);
  store.set({ allowed_guild_ids: [GUILD_ID, OTHER_GUILD_ID] });
  for (const bad of [12345, { id: GUILD_ID }, true, ['123']]) {
    assert.throws(
      () => store.set({ allowed_guild_id: bad }),
      ConfigError,
      `legacy allowed_guild_id=${JSON.stringify(bad)} should be rejected as invalid_params`,
    );
  }
  assert.deepEqual(store.get().allowed_guild_ids, [GUILD_ID, OTHER_GUILD_ID], 'a rejected patch must not wipe the allowlist');
});

// ---------------------------------------------------------------- daemon harness

interface MuseSpec {
  text?: string;
  toolCalls?: unknown[];
  memoryProposals?: unknown[];
}

interface HarnessOptions {
  configPatch?: Record<string, unknown>;
  keywords?: string[];
  muse?: (body: any) => MuseSpec | Promise<MuseSpec>;
  fetchExtra?: (call: FetchCall) => Response | Promise<Response> | undefined;
  readyGuilds?: Array<{ id: string; name?: string }>;
  manualReady?: boolean;
  seedGatewayState?: { session_id: string; resume_gateway_url: string; last_seq: number };
  preflightGuilds?: Array<{ id: string; name: string }>;
  onPatch?: (info: { id: string; channel: string; body: any; call: FetchCall }) => Response | Promise<Response> | undefined;
  secrets?: Record<string, unknown>;
}

async function createDaemon(opts: HarnessOptions = {}) {
  const dir = tmpDir('musecord-v3-prog-');
  const store = new Store(path.join(dir, 'musecord.db'));
  if (opts.seedGatewayState) store.saveGatewayState(opts.seedGatewayState);
  const config = new ConfigStore(dir);
  config.set({
    allowed_guild_ids: [GUILD_ID],
    trusted_sender_ids: [OWNER_ID],
    muse: { kind: 'http_api', endpoint: MUSE_URL, request_format: 'openai_chat', auth_scheme: 'none' },
    ...opts.configPatch,
  });
  const logger = new FileLogger({ dir: path.join(dir, 'logs'), minLevel: 'debug' });
  const events: Array<{ event: string; data: any }> = [];
  const museCalls: any[] = [];
  const posted: Array<{ id: string; channel: string; body: any }> = [];
  const patched: Array<{ id: string; channel: string; body: any }> = [];
  const deleted: Array<{ id: string; channel: string }> = [];
  let nextId = 980000000000000000n;
  const f = fakeFetch(async (call) => {
    const extra = await opts.fetchExtra?.(call);
    if (extra) return extra;
    const method = (call.init.method ?? 'GET').toUpperCase();
    const u = new URL(call.url);
    if (call.url === MUSE_URL) {
      museCalls.push(call.body);
      const spec = (await opts.muse?.(call.body)) ?? { text: 'ok' };
      return json(200, { choices: [{ message: { content: spec.text ?? '' } }] });
    }
    if (u.pathname.endsWith('/users/@me')) return json(200, { id: BOT_ID, username: 'muse' });
    if (u.pathname.endsWith('/users/@me/guilds')) return json(200, opts.preflightGuilds ?? []);
    if (u.pathname.endsWith('/gateway/bot')) return json(200, { url: 'wss://gateway.discord.gg' });
    if (u.pathname.endsWith('/typing')) return new Response(null, { status: 204 });
    const m = /\/channels\/(\d+)\/messages(?:\/(\d+))?$/.exec(u.pathname);
    if (m) {
      const channel = m[1]!;
      const msgId = m[2];
      if (method === 'POST' && !msgId) {
        const id = String(nextId++);
        posted.push({ id, channel, body: call.body });
        return json(200, { id });
      }
      if (method === 'PATCH' && msgId) {
        patched.push({ id: msgId, channel, body: call.body });
        const overridden = await opts.onPatch?.({ id: msgId, channel, body: call.body, call });
        if (overridden) return overridden;
        return json(200, { id: msgId });
      }
      if (method === 'DELETE' && msgId) {
        deleted.push({ id: msgId, channel });
        return new Response(null, { status: 204 });
      }
    }
    return json(404, { message: 'not found' });
  });
  const sf = socketFactory();
  const daemon = new Daemon({
    dataDir: dir,
    logger,
    store,
    config,
    emit: (event, data) => events.push({ event, data }),
    fetchImpl: f.fn,
    createSocket: sf.create,
    statusThrottleMs: 0,
    typingIntervalMs: 60_000,
  });
  await daemon.bootstrap({
    secrets: {
      discord_bot_token: FAKE_BOT_TOKEN,
      local_api_token: FAKE_API_TOKEN,
      muse_api_key: null,
      relay_daemon_token: null,
      privacy_keywords: opts.keywords ?? [],
      ...opts.secrets,
    },
  });
  let ws: ReturnType<typeof sf.last> | undefined;
  let seq = 2;
  if (daemon.starting) {
    await daemon.starting;
    ws = sf.last();
    assert.ok(ws, 'gateway socket created');
    if (!opts.manualReady) {
      ws.push(HELLO);
      ws.push({
        op: 0,
        t: 'READY',
        s: 1,
        d: {
          session_id: 'sess-1',
          resume_gateway_url: 'wss://r.discord.gg',
          user: { id: BOT_ID, username: 'muse' },
          guilds: (opts.readyGuilds ?? [{ id: GUILD_ID, name: '主伺服器' }]).map((g) => ({ id: g.id, name: g.name })),
        },
      });
    }
  }
  const pushEvent = (t: string, d: any) => {
    assert.ok(ws, 'gateway socket ready before pushing events');
    ws!.push({ op: 0, t, s: seq++, d });
  };
  const send = (d: any) => pushEvent('MESSAGE_CREATE', d);
  const close = async () => {
    await daemon.shutdown();
    try { store.close(); } catch { /* already closed */ }
  };
  return { dir, store, config, daemon, events, museCalls, posted, patched, deleted, calls: f.calls, sf, ws: () => ws, pushEvent, send, close };
}

// ---------------------------------------------------------------- multi-guild daemon e2e

test('v3 multi-guild daemon: two allowlisted guilds both respond, third unauthorized guild is silently dropped', async () => {
  const d = await createDaemon({
    configPatch: {
      allowed_guild_ids: [GUILD_ID, OTHER_GUILD_ID],
      privacy: { private_guild_ids: [OTHER_GUILD_ID] },
      progress: { discord_placeholder: false },
    },
    readyGuilds: [
      { id: GUILD_ID, name: '甲伺服器' },
      { id: OTHER_GUILD_ID, name: '乙伺服器' },
      { id: UNALLOWED_GUILD, name: '外部伺服器' },
    ],
    muse: (body) => ({ text: `給 ${body.messages.at(-1).content} 的回覆` }),
  });
  try {
    let st = d.daemon.status();
    assert.equal(st.bot, 'ready');
    assert.equal(st.guild_count, 3);
    assert.equal(st.target_guild_ready, true);
    assert.equal(st.joined_guilds.length, 3);
    const byId = (id: string) => d.daemon.status().joined_guilds.find((g: any) => g.id === id)!;
    assert.deepEqual(byId(GUILD_ID), { id: GUILD_ID, name: '甲伺服器', ready: true, allowed: true, is_private: false, member_count: null });
    assert.deepEqual(byId(OTHER_GUILD_ID), { id: OTHER_GUILD_ID, name: '乙伺服器', ready: true, allowed: true, is_private: true, member_count: null });
    assert.deepEqual(byId(UNALLOWED_GUILD), { id: UNALLOWED_GUILD, name: '外部伺服器', ready: true, allowed: false, is_private: false, member_count: null });

    const A_SRC = '920000000000000001';
    const B_SRC = '920000000000000002';
    const C_SRC = '920000000000000003';
    d.send(message({ id: A_SRC, guild_id: GUILD_ID, content: `<@${BOT_ID}> 來自甲` }));
    d.send(message({ id: B_SRC, guild_id: OTHER_GUILD_ID, content: `<@${BOT_ID}> 來自乙` }));
    d.send(message({ id: C_SRC, guild_id: UNALLOWED_GUILD, content: `<@${BOT_ID}> THIRD_GUILD_SECRET` }));
    await d.daemon.idle();
    await waitFor(() => d.store.getReplies(A_SRC)[0]?.status === 'sent' && d.store.getReplies(B_SRC)[0]?.status === 'sent', 'both allowed guilds replied');

    assert.equal(d.museCalls.length, 2, 'unauthorized guild message never reaches Muse');
    assert.deepEqual(d.museCalls.map((c) => c.messages.at(-1).content).sort(), ['來自乙', '來自甲']);
    const replyTexts = d.posted.map((p) => p.body.content);
    assert.ok(replyTexts.includes('給 來自甲 的回覆'));
    assert.ok(replyTexts.includes('給 來自乙 的回覆'));
    assert.equal(replyTexts.length, 2);
    st = d.daemon.status();
    assert.equal(st.counters.accepted, 2);
    assert.equal(st.counters.dropped, 1);
    assert.equal(st.counters.accepted_by_scope.owner, 2);
    assert.equal(d.daemon.dropReasons.guild_not_allowed, 1);
    assert.equal(d.store.getInbound(C_SRC), null, 'unauthorized guild message is not stored');
    // no Discord write for the dropped message
    for (const w of d.calls) assert.ok(!JSON.stringify(w.body ?? '').includes('THIRD_GUILD_SECRET'));
  } finally {
    await d.close();
  }
  const logs = scanDir(path.join(d.dir, 'logs'));
  assert.ok(!logs.includes('THIRD_GUILD_SECRET'), 'dropped guild message content never reaches logs');
});

test('v3 multi-guild daemon: joined_guilds tracks GUILD_CREATE/UPDATE/DELETE, ready/allowed/is_private and target_guild_ready', async () => {
  const d = await createDaemon({
    configPatch: {
      allowed_guild_ids: [GUILD_ID, OTHER_GUILD_ID],
      privacy: { private_guild_ids: [OTHER_GUILD_ID] },
      progress: { discord_placeholder: false },
    },
    readyGuilds: [],
  });
  const joined = () => d.daemon.status().joined_guilds as Array<{ id: string; name: string; ready: boolean; allowed: boolean; is_private: boolean }>;
  const one = (id: string) => joined().find((g) => g.id === id);
  try {
    assert.deepEqual(joined(), []);
    assert.equal(d.daemon.status().target_guild_ready, false);

    d.pushEvent('GUILD_CREATE', { id: GUILD_ID, name: '甲' });
    assert.deepEqual(one(GUILD_ID), { id: GUILD_ID, name: '甲', ready: true, allowed: true, is_private: false, member_count: null });
    assert.equal(d.daemon.status().target_guild_ready, true);
    assert.equal(d.daemon.status().guild_count, 1);

    d.pushEvent('GUILD_CREATE', { id: OTHER_GUILD_ID, name: '乙' });
    assert.deepEqual(one(OTHER_GUILD_ID), { id: OTHER_GUILD_ID, name: '乙', ready: true, allowed: true, is_private: true, member_count: null });

    const beforeNotifies = d.events.filter((e) => e.event === 'notify').length;
    d.pushEvent('GUILD_CREATE', { id: UNALLOWED_GUILD, name: '外部' });
    assert.deepEqual(one(UNALLOWED_GUILD), { id: UNALLOWED_GUILD, name: '外部', ready: true, allowed: false, is_private: false, member_count: null });
    assert.equal(d.daemon.status().guild_count, 3);
    assert.equal(d.events.filter((e) => e.event === 'notify').length, beforeNotifies + 1, 'non-target guild warns once');
    d.pushEvent('GUILD_CREATE', { id: UNALLOWED_GUILD, name: '外部' });
    assert.equal(d.events.filter((e) => e.event === 'notify').length, beforeNotifies + 1, 'warning is not repeated for the same guild');

    // GUILD_UPDATE changes the name of an existing guild and adds unknown named guilds as ready
    d.pushEvent('GUILD_UPDATE', { id: OTHER_GUILD_ID, name: '乙改名' });
    assert.deepEqual(one(OTHER_GUILD_ID), { id: OTHER_GUILD_ID, name: '乙改名', ready: true, allowed: true, is_private: true, member_count: null });
    d.pushEvent('GUILD_UPDATE', { id: NEW_GUILD, name: '新伺服器' });
    assert.deepEqual(one(NEW_GUILD), { id: NEW_GUILD, name: '新伺服器', ready: true, allowed: false, is_private: false, member_count: null });
    assert.equal(d.daemon.status().guild_count, 4);

    // outage (unavailable: true) keeps the guild but marks it not ready
    d.pushEvent('GUILD_DELETE', { id: GUILD_ID, unavailable: true });
    assert.equal(one(GUILD_ID)!.ready, false);
    assert.equal(d.daemon.status().target_guild_ready, true, 'the other allowed guild is still ready');
    assert.equal(d.daemon.status().guild_count, 4);
    d.pushEvent('GUILD_DELETE', { id: OTHER_GUILD_ID, unavailable: true });
    assert.equal(one(OTHER_GUILD_ID)!.ready, false);
    assert.equal(d.daemon.status().target_guild_ready, false, 'all allowed guilds are down');
    d.pushEvent('GUILD_CREATE', { id: GUILD_ID, name: '甲復原' });
    assert.deepEqual(one(GUILD_ID), { id: GUILD_ID, name: '甲復原', ready: true, allowed: true, is_private: false, member_count: null });
    assert.equal(d.daemon.status().target_guild_ready, true);

    // kick/leave: GUILD_DELETE without unavailable removes the guild; only allowed guilds notify
    const beforeLeave = d.events.filter((e) => e.event === 'notify' && /已離開目標伺服器/.test(String(e.data?.title))).length;
    d.pushEvent('GUILD_DELETE', { id: NEW_GUILD });
    assert.equal(one(NEW_GUILD), undefined);
    assert.equal(d.daemon.status().guild_count, 3);
    assert.equal(d.events.filter((e) => e.event === 'notify' && /已離開目標伺服器/.test(String(e.data?.title))).length, beforeLeave);
    d.pushEvent('GUILD_DELETE', { id: OTHER_GUILD_ID });
    assert.equal(one(OTHER_GUILD_ID), undefined);
    assert.equal(d.daemon.status().guild_count, 2);
    assert.equal(
      d.events.filter((e) => e.event === 'notify' && /已離開目標伺服器/.test(String(e.data?.title))).length,
      beforeLeave + 1,
      'leaving an allowed guild warns the owner',
    );
    assert.equal(d.daemon.status().target_guild_ready, true, 'GUILD_ID is still ready');

    // config changes are reflected in the computed joined_guilds flags
    d.pushEvent('GUILD_CREATE', { id: UNALLOWED_GUILD, name: '外部', member_count: 7 });
    assert.equal((one(UNALLOWED_GUILD) as unknown as { member_count: number | null }).member_count, 7, 'member_count feeds the private-guild warning');
    // private_guild_ids must stay a subset of the allowlist (SPEC v3.2 §2.4)
    d.config.set({ privacy: { private_guild_ids: [UNALLOWED_GUILD] } });
    assert.equal(one(UNALLOWED_GUILD)!.is_private, false, 'a non-allowlisted guild can never be private');
    d.config.set({ allowed_guild_ids: [GUILD_ID, UNALLOWED_GUILD], privacy: { private_guild_ids: [UNALLOWED_GUILD] } });
    assert.equal(one(UNALLOWED_GUILD)!.is_private, true);
    d.config.set({ allowed_guild_ids: [GUILD_ID] });
    assert.deepEqual(d.config.get().privacy.private_guild_ids, [], 'removing from the allowlist also removes the private flag');
    assert.equal(one(UNALLOWED_GUILD)!.is_private, false);
    assert.equal(one(UNALLOWED_GUILD)!.allowed, false);
    assert.equal(one(GUILD_ID)!.allowed, true);
  } finally {
    await d.close();
  }
});

test('v3 multi-guild daemon: preflight /users/@me/guilds populates joined_guilds before RESUME and stays updated', async () => {
  const d = await createDaemon({
    configPatch: {
      allowed_guild_ids: [GUILD_ID, OTHER_GUILD_ID],
      privacy: { private_guild_ids: [OTHER_GUILD_ID] },
      progress: { discord_placeholder: false },
    },
    seedGatewayState: { session_id: 'sess-old', resume_gateway_url: 'wss://resume.discord.gg', last_seq: 41 },
    preflightGuilds: [
      { id: GUILD_ID, name: '預檢甲' },
      { id: OTHER_GUILD_ID, name: '預檢乙' },
      { id: UNALLOWED_GUILD, name: '預檢外部' },
    ],
    manualReady: true,
  });
  try {
    const ws = d.ws();
    assert.ok(ws);
    assert.match(ws!.url, /^wss:\/\/resume\.discord\.gg/);
    assert.ok(d.calls.some((c) => c.url.endsWith('/users/@me/guilds')), 'preflight queried the guild list via REST');
    let st = d.daemon.status();
    assert.equal(st.bot, 'connecting');
    assert.equal(st.guild_count, 3);
    assert.equal(st.target_guild_ready, true);
    const byId = (id: string) => d.daemon.status().joined_guilds.find((g: any) => g.id === id)!;
    assert.deepEqual(byId(GUILD_ID), { id: GUILD_ID, name: '預檢甲', ready: true, allowed: true, is_private: false, member_count: null });
    assert.deepEqual(byId(OTHER_GUILD_ID), { id: OTHER_GUILD_ID, name: '預檢乙', ready: true, allowed: true, is_private: true, member_count: null });
    assert.deepEqual(byId(UNALLOWED_GUILD), { id: UNALLOWED_GUILD, name: '預檢外部', ready: true, allowed: false, is_private: false, member_count: null });

    ws!.push(HELLO);
    assert.equal(ws!.sent.find((p: any) => p.op === 6)?.d.session_id, 'sess-old', 'RESUME instead of IDENTIFY');
    d.pushEvent('GUILD_UPDATE', { id: GUILD_ID, name: '預檢甲改名' });
    assert.equal(byId(GUILD_ID).name, '預檢甲改名');
    ws!.push({ op: 0, t: 'RESUMED', s: 43, d: {} });
    st = d.daemon.status();
    assert.equal(st.bot, 'ready');
    assert.equal(st.joined_guilds.length, 3, 'RESUMED does not drop preflight guild info');
    assert.equal(st.target_guild_ready, true);
  } finally {
    await d.close();
  }
});

test('channel categories: tracked from GUILD_CREATE and CHANNEL_* events, ignoring real channels', async () => {
  const d = await createDaemon({ readyGuilds: [] });
  const cats = () => d.daemon.status().channel_categories;
  const CAT_A = '930000000000000001';
  const CAT_B = '930000000000000002';
  try {
    assert.deepEqual(cats(), []);
    d.pushEvent('GUILD_CREATE', {
      id: GUILD_ID,
      name: '甲',
      channels: [
        { id: CAT_A, type: 4, name: '文字頻道' },
        { id: CHANNEL_ID, type: 0, name: '一般' },
        { id: '930000000000000003', type: 2, name: '語音' },
      ],
    });
    assert.deepEqual(cats(), [{ id: CAT_A, guild_id: GUILD_ID, name: '文字頻道' }]);
    d.pushEvent('CHANNEL_CREATE', { id: CAT_B, guild_id: GUILD_ID, type: 4, name: '新類別' });
    d.pushEvent('CHANNEL_CREATE', { id: '930000000000000004', guild_id: GUILD_ID, type: 0, name: '新頻道' });
    d.pushEvent('CHANNEL_UPDATE', { id: CAT_A, guild_id: GUILD_ID, type: 4, name: '改名' });
    assert.deepEqual(cats().map((c) => [c.id, c.name]), [[CAT_A, '改名'], [CAT_B, '新類別']]);
    d.pushEvent('CHANNEL_DELETE', { id: CAT_B, guild_id: GUILD_ID, type: 4, name: '新類別' });
    assert.deepEqual(cats().map((c) => c.id), [CAT_A]);
    d.pushEvent('GUILD_DELETE', { id: GUILD_ID, unavailable: true });
    assert.equal(cats().length, 1, 'an outage keeps the categories');
    d.pushEvent('GUILD_DELETE', { id: GUILD_ID });
    assert.deepEqual(cats(), [], 'leaving the server drops them');
  } finally {
    await d.close();
  }
});

test('channel categories: learned over REST when resuming; a failed lookup never blocks the connection', async () => {
  const CAT = '930000000000000001';
  const d = await createDaemon({
    configPatch: { allowed_guild_ids: [GUILD_ID, OTHER_GUILD_ID] },
    seedGatewayState: { session_id: 'sess-old', resume_gateway_url: 'wss://resume.discord.gg', last_seq: 41 },
    preflightGuilds: [
      { id: GUILD_ID, name: '甲' },
      { id: OTHER_GUILD_ID, name: '乙' },
      { id: UNALLOWED_GUILD, name: '外部' },
    ],
    manualReady: true,
    fetchExtra: (call) =>
      call.url.endsWith(`/guilds/${GUILD_ID}/channels`)
        ? json(200, [{ id: CAT, type: 4, name: '文字頻道' }, { id: CHANNEL_ID, type: 0, name: '一般' }])
        : undefined, // the other server answers 404
  });
  try {
    await waitFor(() => d.daemon.status().channel_categories.length === 1, 'categories from REST');
    assert.deepEqual(d.daemon.status().channel_categories, [{ id: CAT, guild_id: GUILD_ID, name: '文字頻道' }]);
    assert.ok(!d.calls.some((c) => c.url.includes(`/guilds/${UNALLOWED_GUILD}/`)), 'non-allowlisted servers are not queried');
    d.ws()!.push(HELLO);
    d.ws()!.push({ op: 0, t: 'RESUMED', s: 43, d: {} });
    assert.equal(d.daemon.status().bot, 'ready');
  } finally {
    await d.close();
  }
});

// ---------------------------------------------------------------- progress unit (deterministic clock)

function makeProgressUnit(opts: { configPatch?: Record<string, unknown>; keywords?: string[] } = {}) {
  const dir = tmpDir('musecord-v3-progress-unit-');
  const store = new Store(path.join(dir, 'musecord.db'));
  const config = new ConfigStore(dir);
  config.set({ allowed_guild_ids: [GUILD_ID, OTHER_GUILD_ID], trusted_sender_ids: [OWNER_ID], ...opts.configPatch });
  let nowMs = 1_000_000;
  let mid = 990000000000000000n;
  const created: Array<{ channelId: string; msg: any; id: string }> = [];
  const edited: Array<{ channelId: string; messageId: string; msg: any }> = [];
  const deleted: Array<{ channelId: string; messageId: string }> = [];
  const rest = {
    async createMessage(channelId: string, msg: any) {
      const id = String(mid++);
      created.push({ channelId, msg, id });
      return { kind: 'sent' as const, id, status: 200 };
    },
    async editMessage(channelId: string, messageId: string, msg: any) {
      edited.push({ channelId, messageId, msg });
      return { kind: 'sent' as const, id: messageId, status: 200 };
    },
    async deleteMessage(channelId: string, messageId: string) {
      deleted.push({ channelId, messageId });
      return { ok: true as const, status: 200, notFound: false };
    },
  };
  const pm = new ProgressManager({
    store,
    rest,
    logger: new MemoryLogger(),
    getConfig: () => config.get(),
    getPrivacyKeywords: () => opts.keywords ?? [],
    getGuildName: (guildId) => (guildId === GUILD_ID ? '甲伺服器' : guildId === OTHER_GUILD_ID ? '乙伺服器' : null),
    isDiscordReady: () => true,
    scheduleStatus: () => {},
    now: () => nowMs,
  });
  const lastEditFor = (messageId: string) => edited.filter((e) => e.messageId === messageId).at(-1);
  const inbound = (
    id: string,
    o: { guildId?: string | null; isDm?: boolean; scope?: 'owner' | 'friend' | 'public'; authorId?: string } = {},
  ) => {
    store.insertInbound({
      source_message_id: id,
      channel_id: CHANNEL_ID,
      guild_id: o.guildId === undefined ? GUILD_ID : o.guildId,
      author_id: o.authorId ?? OWNER_ID,
      is_dm: o.isDm ?? false,
      trust_scope: o.scope ?? 'owner',
      received_at: new Date().toISOString(),
    });
  };
  return {
    dir,
    store,
    config,
    pm,
    created,
    edited,
    deleted,
    initialNow: nowMs,
    advance: (ms: number) => { nowMs += ms; },
    lastEditFor,
    inbound,
    settle: async () => { await sleep(15); },
  };
}

test('v3 progress unit: queued → relayed → claimed → thinking → searching → drafting, elapsed timer via tick, slow threshold and safe labels', async () => {
  const u = makeProgressUnit({ keywords: ['秘密花園'] });
  try {
    const ID = '930000000000000001';
    u.inbound(ID);
    u.pm.start({
      sourceId: ID,
      channelId: CHANNEL_ID,
      guildId: GUILD_ID,
      trustScope: 'owner',
      visibility: 'guild_channel',
      persona: { name: 'Claude 娘', emoji: '🧡' },
    });
    let tasks = u.pm.activeTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.stage, 'queued');
    assert.equal(tasks[0]!.guild_name, '甲伺服器');
    assert.equal(tasks[0]!.trust_scope, 'owner');
    assert.equal(tasks[0]!.visibility, 'guild_channel');
    assert.equal(tasks[0]!.label, null);
    assert.equal(tasks[0]!.persona_name, 'Claude 娘');
    assert.equal(tasks[0]!.persona_emoji, '🧡');
    assert.equal(tasks[0]!.started_at, new Date(u.initialNow).toISOString());
    assert.equal(tasks[0]!.updated_at, tasks[0]!.started_at);
    // duplicate start for the same source is ignored
    u.pm.start({ sourceId: ID, channelId: CHANNEL_ID, guildId: GUILD_ID, trustScope: 'owner', visibility: 'guild_channel', persona: null });
    assert.equal(u.pm.activeTasks().length, 1);
    assert.equal(u.created.length, 1);

    await u.pm.waitReady(ID);
    await u.settle();
    const ph = u.created[0]!;
    assert.equal(u.store.getPlaceholder(ID), ph.id);
    assert.equal(ph.channelId, CHANNEL_ID);
    assert.equal(ph.msg.content, '⏳ 已收到訊息，正在排隊送往 Muse…');
    assert.equal(ph.msg.replyToMessageId, ID);
    assert.equal(ph.msg.mentionRepliedUser, false);
    assert.equal(typeof ph.msg.nonce, 'string');
    assert.ok(ph.msg.nonce.length > 0 && ph.msg.nonce.length <= 25);

    u.advance(4000);
    u.pm.setStage(ID, 'relayed');
    await u.settle();
    assert.equal(u.pm.activeTasks()[0]!.stage, 'relayed');
    assert.equal(u.lastEditFor(ph.id)!.msg.content, '📡 已送達中繼，等待 Muse 領取…（4 秒）');
    assert.equal(u.lastEditFor(ph.id)!.msg.mentionRepliedUser, false);

    u.advance(4000);
    u.pm.setStage(ID, 'claimed');
    await u.settle();
    assert.equal(u.lastEditFor(ph.id)!.msg.content, '🧠 Muse（🧡 Claude 娘）已領取訊息，準備思考中…（8 秒）');

    u.advance(2000);
    u.pm.setStage(ID, 'thinking');
    await u.settle();
    assert.equal(u.pm.activeTasks()[0]!.stage, 'thinking');
    assert.equal(u.lastEditFor(ph.id)!.msg.content, '🧠 Muse（🧡 Claude 娘）正在思考中…（10 秒）');

    u.advance(5000);
    u.pm.setStage(ID, 'searching');
    await u.settle();
    assert.equal(u.lastEditFor(ph.id)!.msg.content, '🔍 Muse（🧡 Claude 娘）正在查資料…（15 秒）');

    u.advance(5000);
    u.pm.setStage(ID, 'drafting');
    await u.settle();
    assert.equal(u.lastEditFor(ph.id)!.msg.content, '✍️ Muse（🧡 Claude 娘）正在整理回覆…（20 秒）');

    // tick refreshes elapsed time deterministically
    u.advance(1000);
    u.pm.tick();
    await u.settle();
    assert.equal(u.lastEditFor(ph.id)!.msg.content, '✍️ Muse（🧡 Claude 娘）正在整理回覆…（21 秒）');

    // slow threshold (default 60s) overrides the stage text for non queued/relayed stages
    u.advance(39_000); // elapsed 60s
    u.pm.tick();
    await u.settle();
    assert.equal(u.lastEditFor(ph.id)!.msg.content, '⏳ Muse（🧡 Claude 娘）處理較久，仍在等待中…（60 秒）');

    // safe labels are appended, unsafe labels are dropped in protected guild channels
    u.pm.setStage(ID, 'thinking', '查詢 API 文件');
    await u.settle();
    let tasksNow = u.pm.activeTasks();
    assert.equal(tasksNow[0]!.stage, 'thinking');
    assert.equal(tasksNow[0]!.label, '查詢 API 文件');
    assert.equal(
      u.lastEditFor(ph.id)!.msg.content,
      '⏳ Muse（🧡 Claude 娘）處理較久，仍在等待中…（60 秒）\n🔎 查詢 API 文件',
    );
    u.pm.setStage(ID, 'searching', '寄到 muse@example.com');
    await u.settle();
    assert.equal(u.pm.activeTasks()[0]!.label, null);
    assert.ok(!u.lastEditFor(ph.id)!.msg.content.includes('muse@example.com'));
    assert.ok(!u.lastEditFor(ph.id)!.msg.content.includes('🔎'));
    u.pm.setStage(ID, 'drafting', '秘密 花\u200B園 的摘要');
    await u.settle();
    assert.equal(u.pm.activeTasks()[0]!.label, null, 'obfuscated custom keyword label is blocked');
    assert.ok(!u.lastEditFor(ph.id)!.msg.content.includes('秘密'));

    // non-owner in a private guild is protected too (fresh task with friend scope)
    u.pm.setStage(ID, 'thinking');
    await u.settle();
    u.pm.complete(ID);
    assert.equal(u.pm.activeTasks().length, 0);
    assert.equal(u.store.getPlaceholder(ID), null);

    // owner DM: PII label is allowed and the slow text is not used for 'queued'
    const DM_ID = '930000000000000002';
    u.inbound(DM_ID, { guildId: null, isDm: true });
    u.pm.start({ sourceId: DM_ID, channelId: CHANNEL_ID, guildId: null, trustScope: 'owner', visibility: 'dm', persona: null });
    await u.pm.waitReady(DM_ID);
    await u.settle();
    const dmPh = u.created.at(-1)!;
    assert.equal(u.pm.activeTasks()[0]!.guild_name, null);
    assert.equal(u.pm.activeTasks()[0]!.visibility, 'dm');
    u.pm.setStage(DM_ID, 'thinking', '寄到 muse@example.com');
    await u.settle();
    assert.equal(u.pm.activeTasks()[0]!.label, '寄到 muse@example.com');
    assert.equal(
      u.lastEditFor(dmPh.id)!.msg.content,
      '🧠 Muse（Muse）正在思考中…（0 秒）\n🔎 寄到 muse@example.com',
    );
    u.pm.complete(DM_ID);

    // protected guild label: non-owner friend in a private guild is treated as protected
    u.config.set({ privacy: { private_guild_ids: [OTHER_GUILD_ID] } });
    const F_ID = '930000000000000003';
    u.inbound(F_ID, { guildId: OTHER_GUILD_ID, scope: 'friend', authorId: FRIEND_ID });
    u.pm.start({ sourceId: F_ID, channelId: CHANNEL_ID, guildId: OTHER_GUILD_ID, trustScope: 'friend', visibility: 'guild_channel', persona: null });
    await u.pm.waitReady(F_ID);
    await u.settle();
    const fPh = u.created.at(-1)!;
    u.pm.setStage(F_ID, 'thinking', '寄到 friend@example.com');
    await u.settle();
    assert.equal(u.pm.activeTasks()[0]!.label, null, 'non-owner label in a private guild is sanitized');
    assert.ok(!u.lastEditFor(fPh.id)!.msg.content.includes('friend@example.com'));
    u.pm.complete(F_ID);
  } finally {
    u.pm.dispose();
    u.store.close();
  }
});

test('v3 progress unit: ack deletes placeholder, block/expire/replyFailed edit it, block without placeholder POSTs safe text', async () => {
  const u = makeProgressUnit();
  try {
    // ack without a reply → DELETE placeholder + task removed + DB cleared
    const A = '931000000000000001';
    u.inbound(A);
    u.pm.start({ sourceId: A, channelId: CHANNEL_ID, guildId: GUILD_ID, trustScope: 'owner', visibility: 'guild_channel', persona: null });
    await u.pm.waitReady(A);
    const aPh = u.created.at(-1)!.id;
    assert.equal(u.store.getPlaceholder(A), aPh);
    await u.pm.ack(A);
    assert.deepEqual(u.deleted, [{ channelId: CHANNEL_ID, messageId: aPh }]);
    assert.equal(u.pm.hasTask(A), false);
    assert.equal(u.store.getPlaceholder(A), null);

    // ack after a reply row exists → never delete the final reply message
    const B = '931000000000000002';
    u.inbound(B);
    u.pm.start({ sourceId: B, channelId: CHANNEL_ID, guildId: GUILD_ID, trustScope: 'owner', visibility: 'guild_channel', persona: null });
    await u.pm.waitReady(B);
    const bPh = u.created.at(-1)!.id;
    u.store.enqueueChunks(B, CHANNEL_ID, [{ content: 'final', nonce: 'n' }]);
    await u.pm.ack(B);
    assert.equal(u.deleted.some((x) => x.messageId === bPh), false, 'ack must not delete the reply placeholder');
    assert.equal(u.pm.hasTask(B), false);
    assert.equal(u.store.getPlaceholder(B), null);

    // block with placeholder → PATCH safe text, no new POST, task removed
    const C = '931000000000000003';
    u.inbound(C);
    u.pm.start({ sourceId: C, channelId: CHANNEL_ID, guildId: GUILD_ID, trustScope: 'owner', visibility: 'guild_channel', persona: null });
    await u.pm.waitReady(C);
    const cPh = u.created.at(-1)!.id;
    const createdBefore = u.created.length;
    const blocked = await u.pm.block(C, 'SAFE BLOCK TEXT');
    assert.deepEqual(blocked, { replyMessageId: cPh, httpStatus: 200 });
    assert.equal(u.lastEditFor(cPh)!.msg.content, 'SAFE BLOCK TEXT');
    assert.equal(u.created.length, createdBefore, 'block reused the placeholder instead of POSTing');
    assert.equal(u.pm.hasTask(C), false);
    assert.equal(u.store.getPlaceholder(C), null);

    // expire → PATCH timeout error, task removed
    const E = '931000000000000004';
    u.inbound(E);
    u.pm.start({ sourceId: E, channelId: CHANNEL_ID, guildId: GUILD_ID, trustScope: 'owner', visibility: 'guild_channel', persona: null });
    await u.pm.waitReady(E);
    const ePh = u.created.at(-1)!.id;
    await u.pm.expire(E);
    assert.match(u.lastEditFor(ePh)!.msg.content, /等待 Muse 處理逾時/);
    assert.equal(u.pm.hasTask(E), false);
    assert.equal(u.store.getPlaceholder(E), null);

    // replyFailed('unknown'/'failed') → PATCH error text, task removed
    const F = '931000000000000005';
    u.inbound(F);
    u.pm.start({ sourceId: F, channelId: CHANNEL_ID, guildId: GUILD_ID, trustScope: 'owner', visibility: 'guild_channel', persona: null });
    await u.pm.waitReady(F);
    const fPh = u.created.at(-1)!.id;
    await u.pm.replyFailed(F, 'unknown');
    assert.match(u.lastEditFor(fPh)!.msg.content, /回覆送出結果不明/);
    assert.equal(u.pm.hasTask(F), false);
    const G = '931000000000000006';
    u.inbound(G);
    u.pm.start({ sourceId: G, channelId: CHANNEL_ID, guildId: GUILD_ID, trustScope: 'owner', visibility: 'guild_channel', persona: null });
    await u.pm.waitReady(G);
    const gPh = u.created.at(-1)!.id;
    await u.pm.replyFailed(G, 'failed');
    assert.match(u.lastEditFor(gPh)!.msg.content, /回覆送出失敗/);
    assert.equal(u.pm.hasTask(G), false);

    // block without a placeholder (discord_placeholder=false) → safe POST, never the original
    u.config.set({ progress: { discord_placeholder: false } });
    const D = '931000000000000007';
    u.inbound(D);
    const createdBeforeD = u.created.length;
    u.pm.start({ sourceId: D, channelId: CHANNEL_ID, guildId: GUILD_ID, trustScope: 'owner', visibility: 'guild_channel', persona: null });
    await u.pm.waitReady(D);
    await u.settle();
    assert.equal(u.created.length, createdBeforeD, 'no placeholder when discord_placeholder=false');
    assert.equal(u.store.getPlaceholder(D), null);
    const blockedD = await u.pm.block(D, 'SAFE D TEXT');
    assert.equal(u.created.length, createdBeforeD + 1);
    const dPost = u.created.at(-1)!;
    assert.equal(blockedD.replyMessageId, dPost.id);
    assert.equal(blockedD.httpStatus, 200);
    assert.equal(dPost.msg.content, 'SAFE D TEXT');
    assert.equal(dPost.msg.replyToMessageId, D);
    assert.equal(dPost.msg.mentionRepliedUser, false);
    assert.equal(u.pm.hasTask(D), false);

    // beforeFinalReply flips the task to 'sending' and ignores further stage updates; complete() removes it
    u.config.set({ progress: { discord_placeholder: true } });
    const H = '931000000000000008';
    u.inbound(H);
    u.pm.start({ sourceId: H, channelId: CHANNEL_ID, guildId: GUILD_ID, trustScope: 'owner', visibility: 'guild_channel', persona: null });
    await u.pm.waitReady(H);
    const hPh = u.created.at(-1)!.id;
    await u.pm.beforeFinalReply(H);
    assert.equal(u.pm.activeTasks()[0]!.stage, 'sending');
    const editsBefore = u.edited.length;
    u.pm.setStage(H, 'searching', 'should be ignored');
    await u.settle();
    assert.equal(u.edited.length, editsBefore, 'no progress edits after finalization started');
    u.pm.complete(H);
    assert.equal(u.pm.hasTask(H), false);
    assert.equal(u.store.getPlaceholder(H), null);
    assert.ok(hPh);

    // reset() drops tasks/placeholders without deleting messages
    const I = '931000000000000009';
    u.inbound(I);
    u.pm.start({ sourceId: I, channelId: CHANNEL_ID, guildId: GUILD_ID, trustScope: 'owner', visibility: 'guild_channel', persona: null });
    await u.pm.waitReady(I);
    assert.equal(u.store.getPlaceholder(I) !== null, true);
    const deletedBefore = u.deleted.length;
    u.pm.reset();
    assert.equal(u.pm.activeTasks().length, 0);
    assert.equal(u.store.getPlaceholder(I), null);
    assert.equal(u.deleted.length, deletedBefore, 'reset does not issue Discord DELETEs');
  } finally {
    u.pm.dispose();
    u.store.close();
  }
});

// ---------------------------------------------------------------- progress daemon e2e (HTTP Muse)

test('v3 progress e2e: placeholder POST with allowed_mentions, stage PATCHes, final reply PATCHes same id (no extra POST)', async () => {
  let releaseMuse!: () => void;
  const gate = new Promise<void>((r) => (releaseMuse = r));
  const d = await createDaemon({
    readyGuilds: [{ id: GUILD_ID, name: '主伺服器' }],
    muse: async () => {
      await gate;
      return { text: '最終回覆內容 FINAL' };
    },
  });
  const SRC = '932000000000000001';
  try {
    d.send(message({ id: SRC, content: `<@${BOT_ID}> 請回覆我` }));
    // immediately after MESSAGE_CREATE the task is tracked and Muse is still in flight
    let st = d.daemon.status();
    assert.equal(st.active_tasks.length, 1);
    let task = st.active_tasks[0]!;
    assert.equal(task.source_message_id, SRC);
    assert.equal(task.guild_name, '主伺服器');
    assert.equal(task.trust_scope, 'owner');
    assert.equal(task.visibility, 'guild_channel');
    assert.equal(task.stage, 'thinking');
    assert.equal(task.label, null);
    assert.equal(task.persona_name, null);
    assert.equal(task.persona_emoji, null);
    assert.ok(!Number.isNaN(Date.parse(task.started_at)));
    assert.ok(!Number.isNaN(Date.parse(task.updated_at)));

    await waitFor(() => d.posted.length === 1, 'placeholder POSTed within start');
    const ph = d.posted[0]!;
    assert.equal(ph.channel, CHANNEL_ID);
    assert.equal(ph.body.message_reference.message_id, SRC);
    assert.deepEqual(ph.body.allowed_mentions, { parse: [], replied_user: false });
    assert.equal(ph.body.enforce_nonce, true);
    assert.equal(typeof ph.body.nonce, 'string');
    assert.ok(ph.body.nonce.length > 0 && ph.body.nonce.length <= 25);
    assert.match(ph.body.content, /已收到訊息.*排隊/);
    await waitFor(() => d.store.getPlaceholder(SRC) === ph.id, 'placeholder id stored in SQLite');
    await waitFor(
      () => d.patched.some((p) => p.id === ph.id && /正在思考中/.test(String(p.body.content))),
      'thinking stage PATCHed to placeholder',
    );

    // status events carried the live active task before completion
    await waitFor(
      () => d.events.some((e) => e.event === 'status' && Array.isArray(e.data?.active_tasks) && e.data.active_tasks.some((t: any) => t.source_message_id === SRC && t.stage === 'thinking')),
      'status event with active_tasks',
    );

    releaseMuse();
    await d.daemon.idle();
    await waitFor(
      () => d.store.getReplies(SRC)[0]?.status === 'sent' && d.daemon.status().active_tasks.length === 0,
      'final reply delivered through placeholder',
    );

    assert.equal(d.posted.length, 1, 'no extra POST for the final reply');
    const phPatches = d.patched.filter((p) => p.id === ph.id);
    assert.ok(phPatches.length >= 2, 'at least one stage edit plus the final edit');
    const last = phPatches.at(-1)!;
    assert.equal(last.body.content, '最終回覆內容 FINAL');
    assert.deepEqual(last.body.allowed_mentions, { parse: [], replied_user: false });
    for (const p of phPatches.slice(0, -1)) {
      assert.ok(!String(p.body.content).includes('FINAL'), 'intermediate edits never carry the final reply');
    }
    const rows = d.store.getReplies(SRC);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, 'sent');
    assert.equal(rows[0]!.chunk_index, 0);
    assert.equal(rows[0]!.reply_message_id, ph.id);
    assert.equal(rows[0]!.content, null);
    assert.equal(d.store.getPlaceholder(SRC), null);
    st = d.daemon.status();
    assert.equal(st.active_tasks.length, 0);
    assert.equal(st.counters.replies_sent, 1);
    assert.equal(st.busy, false);
    assert.ok(
      d.events.some((e) => e.event === 'status' && e.data.active_tasks.length === 0),
      'status event emitted after task removal',
    );
  } finally {
    releaseMuse();
    await d.close();
  }
});

test('v3 progress e2e: PATCH 404 on the final reply degrades to a POST reply and still records sent', async () => {
  const FINAL = '最終回覆-404-降級';
  const d = await createDaemon({
    muse: () => ({ text: FINAL }),
    onPatch: ({ body }) => (body.content === FINAL ? json(404, { message: 'Unknown Message', code: 10008 }) : undefined),
  });
  const SRC = '932000000000000002';
  try {
    d.send(message({ id: SRC, content: `<@${BOT_ID}> 測試 404 降級` }));
    await d.daemon.idle();
    await waitFor(() => d.store.getReplies(SRC)[0]?.status === 'sent', 'fallback POST recorded as sent');

    const ph = d.posted[0]!;
    const finalPatchAttempts = d.patched.filter((p) => p.body.content === FINAL);
    assert.equal(finalPatchAttempts.length, 1, 'final reply first attempted via PATCH of the placeholder');
    assert.equal(finalPatchAttempts[0]!.id, ph.id);

    assert.equal(d.posted.length, 2, 'placeholder POST + fallback POST');
    const fallback = d.posted[1]!;
    assert.notEqual(fallback.id, ph.id);
    assert.equal(fallback.channel, CHANNEL_ID);
    assert.equal(fallback.body.content, FINAL);
    assert.equal(fallback.body.message_reference.message_id, SRC);
    assert.deepEqual(fallback.body.allowed_mentions, { parse: [], replied_user: true });
    assert.equal(fallback.body.enforce_nonce, true);
    assert.equal(typeof fallback.body.nonce, 'string');

    // order: the failed PATCH happens before the fallback POST
    const patchIdx = d.calls.findIndex((c) => (c.init.method ?? '').toUpperCase() === 'PATCH' && c.body?.content === FINAL);
    const postIdx = d.calls.findIndex((c) => (c.init.method ?? '').toUpperCase() === 'POST' && c.body?.content === FINAL);
    assert.ok(patchIdx >= 0 && postIdx > patchIdx, 'fallback POST follows the 404 PATCH');

    const row = d.store.getReplies(SRC)[0]!;
    assert.equal(row.status, 'sent');
    assert.equal(row.reply_message_id, fallback.id);
    assert.equal(row.content, null);
    assert.equal(d.store.getPlaceholder(SRC), null);
    assert.equal(d.daemon.status().active_tasks.length, 0);
    assert.equal(d.daemon.status().counters.replies_sent, 1);
  } finally {
    await d.close();
  }
});

test('v3 progress e2e: multi-chunk reply PATCHes the placeholder for chunk 0 and POSTs chunk 1+ without a message reference', async () => {
  const CHUNK0 = 'A'.repeat(1500);
  const CHUNK1 = 'B'.repeat(1500);
  const d = await createDaemon({ muse: () => ({ text: `${CHUNK0}\n\n${CHUNK1}` }) });
  const SRC = '932000000000000003';
  try {
    d.send(message({ id: SRC, content: `<@${BOT_ID}> 給我長回覆` }));
    await d.daemon.idle();
    await waitFor(() => d.store.getReplies(SRC).filter((r) => r.status === 'sent').length === 2, 'both chunks sent');
    await waitFor(() => d.daemon.status().active_tasks.length === 0, 'task removed after chunks');

    const ph = d.posted[0]!;
    const chunks = d.posted.slice(1);
    assert.equal(chunks.length, 1, 'one additional POST for chunk 1');
    const [c0, c1] = d.store.getReplies(SRC);
    assert.equal(c0!.chunk_index, 0);
    assert.equal(c0!.reply_message_id, ph.id);
    assert.equal(c1!.chunk_index, 1);
    assert.equal(c1!.reply_message_id, chunks[0]!.id);
    assert.equal(c0!.status, 'sent');
    assert.equal(c1!.status, 'sent');
    assert.equal(c0!.content, null);
    assert.equal(c1!.content, null);

    const finalPatch = d.patched.filter((p) => p.id === ph.id && p.body.content === CHUNK0);
    assert.equal(finalPatch.length >= 1, true, 'chunk 0 was PATCHed into the placeholder');
    assert.equal(finalPatch.at(-1)!.body.content, CHUNK0);
    assert.deepEqual(finalPatch.at(-1)!.body.allowed_mentions, { parse: [], replied_user: false });

    const second = chunks[0]!;
    assert.equal(second.body.content, CHUNK1);
    assert.equal(second.body.message_reference, undefined, 'later chunk has no reply reference');
    assert.equal(second.channel, CHANNEL_ID);
    assert.equal(second.body.enforce_nonce, true);
    assert.deepEqual(second.body.allowed_mentions.parse, []);

    // order: chunk 0's PATCH precedes chunk 1's POST
    const patchIdx = d.calls.findIndex((c) => (c.init.method ?? '').toUpperCase() === 'PATCH' && c.body?.content === CHUNK0);
    const postIdx = d.calls.findIndex((c) => (c.init.method ?? '').toUpperCase() === 'POST' && c.body?.content === CHUNK1);
    assert.ok(patchIdx >= 0 && postIdx > patchIdx, 'chunk 0 overwrite happens before chunk 1 POST');

    assert.equal(d.store.getPlaceholder(SRC), null);
    assert.equal(d.daemon.status().counters.replies_sent, 2);
  } finally {
    await d.close();
  }
});

test('v3 progress e2e: privacy-blocked reply PATCHes the placeholder to safe text, removes the task and increments the counter', async () => {
  const d = await createDaemon({
    keywords: ['祕密詞'],
    configPatch: { privacy: { blocked_placeholder_text: '🛡️ 已保護' } },
    muse: () => ({ text: '這是含有 祕密詞 的原始回覆' }),
  });
  const SRC = '932000000000000004';
  try {
    d.send(message({ id: SRC, content: `<@${BOT_ID}> 說點什麼` }));
    await d.daemon.idle();
    await waitFor(() => d.store.getReplies(SRC)[0]?.status === 'blocked_privacy' && d.daemon.status().active_tasks.length === 0, 'blocked reply settled');
    const ph = d.posted[0]!;
    assert.equal(d.posted.length, 1, 'no new POST for a blocked reply when a placeholder exists');
    assert.equal(d.patched.at(-1)!.id, ph.id);
    assert.equal(d.patched.at(-1)!.body.content, '🛡️ 已保護');
    for (const c of d.calls) assert.ok(!JSON.stringify(c.body ?? '').includes('原始回覆'), 'original reply never reaches Discord');
    const row = d.store.getReplies(SRC)[0]!;
    assert.equal(row.status, 'blocked_privacy');
    assert.equal(row.content, null);
    assert.equal(row.reply_message_id, ph.id);
    assert.equal(d.daemon.status().counters.privacy_blocked, 1);
    assert.equal(d.store.getPlaceholder(SRC), null);
  } finally {
    await d.close();
  }
});

// ---------------------------------------------------------------- relay harness (Hub + real router)

function makeRelayHarness(now?: () => number) {
  const hub = new Hub(memSql(), now);
  const env = { DAEMON_TOKEN: RELAY_DAEMON_TOKEN, MUSE_TOKEN: RELAY_MUSE_TOKEN };
  const callHub = async (op: string, body: unknown, limit: number): Promise<unknown> => {
    switch (op) {
      case 'daemon.inbox': return hub.daemonInbox(body);
      case 'daemon.outbox': return hub.daemonOutbox(limit);
      case 'daemon.ack': return hub.daemonAck(body);
      case 'health': return hub.health();
      case 'muse.claim': return hub.museClaim(body);
      case 'muse.reply': return hub.museReply(body);
      case 'muse.typing': return hub.museTyping(body);
      case 'muse.progress': return hub.museProgress(body);
      case 'muse.adminResult': return hub.museAdminResult(body);
      case 'muse.ack': return hub.museAck(body);
      default: throw new Error(`unknown relay op: ${op}`);
    }
  };
  const fetchHandler = (call: FetchCall): Response | Promise<Response> | undefined => {
    if (!call.url.startsWith(RELAY_URL)) return undefined;
    const method = String(call.init.method ?? 'GET');
    const req = new Request(call.url, {
      method,
      headers: (call.init.headers as Record<string, string>) ?? {},
      ...(typeof call.init.body === 'string' ? { body: call.init.body } : {}),
    });
    return relayHandle(req, env, callHub);
  };
  const muse = async (path: string, body?: unknown) => {
    const res = await relayHandle(
      new Request(`${RELAY_URL}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${RELAY_MUSE_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      }),
      env,
      callHub,
    );
    let parsed: any = null;
    try { parsed = await res.json(); } catch { /* ignore */ }
    return { status: res.status, body: parsed };
  };
  return { hub, env, fetchHandler, muse, callHub };
}

function relayDaemonOptions(relay: ReturnType<typeof makeRelayHarness>, configPatch: Record<string, unknown> = {}): HarnessOptions {
  return {
    configPatch: {
      muse: { kind: 'relay' },
      relay: { url: RELAY_URL, poll_interval_ms: 1000 },
      active_persona_id: 'claude-chan',
      ...configPatch,
    },
    secrets: { relay_daemon_token: RELAY_DAEMON_TOKEN },
    fetchExtra: relay.fetchHandler,
  };
}

test('v3 progress relay e2e (real Hub + router): pushed → relayed → Hub claim auto-progress claimed → /muse/progress → /muse/reply PATCH placeholder final', async () => {
  const relay = makeRelayHarness();
  const d = await createDaemon(relayDaemonOptions(relay));
  const SRC = '933000000000000001';
  const FINAL = 'Muse 查到了：最終回覆';
  const placeholderId = () => d.store.getPlaceholder(SRC);
  try {
    d.send(message({ id: SRC, content: `<@${BOT_ID}> 幫我查一下天氣` }));
    // immediately after receipt, before the relay push timer runs: queued + placeholder POST in flight
    let st = d.daemon.status();
    assert.equal(st.active_tasks.length, 1);
    assert.equal(st.active_tasks[0]!.stage, 'queued');
    assert.equal(st.active_tasks[0]!.persona_name, 'Claude 娘');
    assert.equal(st.active_tasks[0]!.persona_emoji, '🧡');

    await waitFor(() => placeholderId() !== null, 'placeholder created');
    const ph = { id: placeholderId()!, channel: CHANNEL_ID };
    assert.equal(d.posted[0]!.body.message_reference.message_id, SRC);
    assert.deepEqual(d.posted[0]!.body.allowed_mentions, { parse: [], replied_user: false });
    await waitFor(() => d.store.relayPendingCount() === 0, 'message pushed to relay');
    await waitFor(() => d.daemon.status().active_tasks[0]?.stage === 'relayed', 'stage relayed after push');
    await waitFor(() => d.patched.some((p) => p.id === ph.id && /已送達中繼/.test(String(p.body.content))), 'relayed placeholder PATCH');

    // Hub/Muse side: claim → progress item is created automatically by Hub
    const claim = await relay.muse('/muse/claim', { max: 5 });
    assert.equal(claim.status, 200);
    assert.equal(claim.body.messages.length, 1);
    const claimedMsg = claim.body.messages[0];
    assert.equal(claimedMsg.messageId, SRC);
    assert.equal(claimedMsg.visibility, 'guild_channel');
    assert.equal(claimedMsg.privacyContext.redactPersonalInfo, true);
    assert.equal(claimedMsg.memoryPolicy.allowWrite, false);
    assert.equal(claimedMsg.persona.id, 'claude-chan');
    assert.equal(claimedMsg.claim.attempt, 1);
    const claimedOutbox = relay.hub.daemonOutbox(20).items;
    assert.ok(claimedOutbox.some((i: any) => i.type === 'progress' && i.source_message_id === SRC && i.stage === 'claimed'));
    assert.ok(!claimedOutbox.some((i: any) => i.type === 'reply'), 'claim must not create a reply');

    // daemon pull consumes the Hub progress item → stage claimed, placeholder shows persona
    (d.daemon as any).relay.kick();
    await waitFor(() => d.daemon.status().active_tasks[0]?.stage === 'claimed', 'daemon pull sets stage claimed');
    await waitFor(
      () => d.patched.some((p) => p.id === ph.id && /已領取訊息/.test(String(p.body.content)) && /Claude 娘/.test(String(p.body.content))),
      'claimed placeholder PATCH',
    );

    // /muse/progress thinking with safe label
    let r = await relay.muse('/muse/progress', { source_message_id: SRC, stage: 'thinking', label: '整理問題重點' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true });
    (d.daemon as any).relay.kick();
    await waitFor(() => d.daemon.status().active_tasks[0]?.stage === 'thinking', 'stage thinking');
    let task = d.daemon.status().active_tasks[0]!;
    assert.equal(task.label, '整理問題重點');
    await waitFor(
      () => d.patched.filter((p) => p.id === ph.id).at(-1)?.body.content.includes('整理問題重點'),
      'thinking label PATCHed',
    );
    assert.match(d.patched.filter((p) => p.id === ph.id).at(-1)!.body.content, /正在思考中/);

    // /muse/progress searching + drafting clears the label
    r = await relay.muse('/muse/progress', { source_message_id: SRC, stage: 'searching', label: '查詢中央氣象署' });
    assert.equal(r.status, 200);
    (d.daemon as any).relay.kick();
    await waitFor(() => d.daemon.status().active_tasks[0]?.stage === 'searching', 'stage searching');
    await waitFor(() => d.patched.filter((p) => p.id === ph.id).at(-1)?.body.content.includes('正在查資料'), 'searching PATCH');
    assert.match(d.patched.filter((p) => p.id === ph.id).at(-1)!.body.content, /查詢中央氣象署/);

    r = await relay.muse('/muse/progress', { source_message_id: SRC, stage: 'drafting' });
    assert.equal(r.status, 200);
    (d.daemon as any).relay.kick();
    await waitFor(() => d.daemon.status().active_tasks[0]?.stage === 'drafting', 'stage drafting');
    await waitFor(() => d.patched.filter((p) => p.id === ph.id).at(-1)?.body.content.includes('正在整理回覆'), 'drafting PATCH');
    task = d.daemon.status().active_tasks[0]!;
    assert.equal(task.label, null, 'label cleared when omitted');
    assert.ok(!d.patched.filter((p) => p.id === ph.id).at(-1)!.body.content.includes('🔎'));

    // /muse/reply → daemon PATCHes the placeholder with the final answer
    r = await relay.muse('/muse/reply', { source_message_id: SRC, content: FINAL });
    assert.equal(r.status, 200);
    (d.daemon as any).relay.kick();
    await waitFor(
      () => d.patched.some((p) => p.id === ph.id && p.body.content === FINAL),
      'final reply PATCHed into placeholder',
    );
    await waitFor(() => d.daemon.status().active_tasks.length === 0, 'task removed after final reply');
    await waitFor(() => relay.hub.daemonOutbox(50).items.length === 0, 'outbox acked');
    assert.equal(d.posted.length, 1, 'final reply did not create a new Discord message');
    assert.equal(placeholderId(), null);
    const rows = d.store.getReplies(SRC);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, 'sent');
    assert.equal(rows[0]!.reply_message_id, ph.id);
    assert.equal(rows[0]!.content, null);
    assert.equal(d.daemon.status().counters.replies_sent, 1);
    assert.equal(d.store.relayPendingCount(), 0);
  } finally {
    await d.close();
  }
});

test('v3 progress relay e2e: /muse/ack makes the daemon DELETE the placeholder and drop the task (no ghost message)', async () => {
  const relay = makeRelayHarness();
  const d = await createDaemon(relayDaemonOptions(relay));
  const SRC = '933000000000000002';
  try {
    d.send(message({ id: SRC, content: `<@${BOT_ID}> 這則不用回` }));
    await waitFor(() => d.store.getPlaceholder(SRC) !== null, 'placeholder created');
    const ph = d.store.getPlaceholder(SRC)!;
    await waitFor(() => d.store.relayPendingCount() === 0, 'pushed');
    const claim = await relay.muse('/muse/claim', { max: 5 });
    assert.equal(claim.status, 200);
    (d.daemon as any).relay.kick();
    await waitFor(() => d.daemon.status().active_tasks[0]?.stage === 'claimed', 'claimed');

    const ack = await relay.muse('/muse/ack', { source_message_id: SRC });
    assert.equal(ack.status, 200);
    (d.daemon as any).relay.kick();
    await waitFor(() => d.deleted.some((x) => x.id === ph && x.channel === CHANNEL_ID), 'placeholder DELETE issued');
    await waitFor(() => d.daemon.status().active_tasks.length === 0, 'task removed after ack');
    await waitFor(() => relay.hub.daemonOutbox(50).items.length === 0, 'ack outbox acked');

    assert.equal(d.store.getPlaceholder(SRC), null);
    assert.equal(d.posted.length, 1, 'only the original placeholder POST');
    assert.equal(d.store.getReplies(SRC).length, 0, 'ack creates no reply record');
    assert.ok(!d.patched.some((p) => p.id === ph && p.body.content === '太晚的回覆'));
    // a late reply after ack is refused by the Hub (409) and stays out of Discord
    const late = await relay.muse('/muse/reply', { source_message_id: SRC, content: '太晚的回覆' });
    assert.equal(late.status, 409);
    assert.ok(!d.patched.some((p) => String(p.body?.content).includes('太晚的回覆')));
  } finally {
    await d.close();
  }
});

test('v3 progress relay e2e: Hub expiry (5 claims) pulls the expired outbox item and PATCHes the placeholder to an error', async () => {
  let clock = 1_000_000_000_000;
  const relay = makeRelayHarness(() => clock);
  const d = await createDaemon(relayDaemonOptions(relay));
  const SRC = '933000000000000003';
  try {
    d.send(message({ id: SRC, content: `<@${BOT_ID}> Muse 一直沒有回覆` }));
    await waitFor(() => d.store.getPlaceholder(SRC) !== null, 'placeholder created');
    const ph = d.store.getPlaceholder(SRC)!;
    await waitFor(() => d.store.relayPendingCount() === 0, 'pushed');
    await waitFor(() => d.daemon.status().active_tasks[0]?.stage === 'relayed', 'relayed');

    for (let attempt = 1; attempt <= 5; attempt++) {
      const claim = await relay.muse('/muse/claim', { max: 5, lease_seconds: 15 });
      assert.equal(claim.status, 200);
      assert.equal(claim.body.messages.length, 1, `attempt ${attempt} leases the message`);
      assert.equal(claim.body.messages[0].claim.attempt, attempt);
      clock += 16_000;
    }
    // 6th claim: attempts exhausted & lease expired → inbox row becomes expired and Hub emits `expired`
    const expiredClaim = await relay.muse('/muse/claim', { max: 5, lease_seconds: 15 });
    assert.equal(expiredClaim.status, 200);
    assert.equal(expiredClaim.body.messages.length, 0);
    const outbox = relay.hub.daemonOutbox(50).items;
    assert.ok(outbox.some((i: any) => i.type === 'expired' && i.source_message_id === SRC), 'Hub queued expired item');
    // a late reply is refused with 410 (expired)
    const late = await relay.muse('/muse/reply', { source_message_id: SRC, content: '過期後才回' });
    assert.equal(late.status, 410);

    (d.daemon as any).relay.kick();
    await waitFor(() => d.daemon.status().active_tasks.length === 0, 'expired task removed');
    await waitFor(
      () => d.patched.some((p) => p.id === ph && /等待 Muse 處理逾時/.test(String(p.body.content))),
      'placeholder edited to timeout error',
    );
    await waitFor(() => relay.hub.daemonOutbox(50).items.length === 0, 'expired/progress outbox acked');

    assert.equal(d.store.getPlaceholder(SRC), null);
    assert.equal(d.store.getReplies(SRC).length, 0, 'no reply record for an expired task');
    assert.equal(d.posted.length, 1, 'no new POST when editing the placeholder to an error');
    assert.ok(!d.patched.some((p) => String(p.body?.content).includes('過期後才回')), 'late reply never reaches Discord');
    for (const c of d.calls) assert.ok(!JSON.stringify(c.body ?? '').includes('過期後才回'));
  } finally {
    await d.close();
  }
});

test('v3 progress relay: discord_placeholder=false skips the placeholder POST and delivers the final reply as a normal referenced POST', async () => {
  const relay = makeRelayHarness();
  const d = await createDaemon(relayDaemonOptions(relay, { progress: { discord_placeholder: false } }));
  const SRC = '933000000000000004';
  const FINAL = '沒有佔位訊息的最終回覆';
  try {
    d.send(message({ id: SRC, content: `<@${BOT_ID}> 不回進度訊息` }));
    let st = d.daemon.status();
    assert.equal(st.active_tasks.length, 1);
    assert.equal(st.active_tasks[0]!.stage, 'queued');
    await waitFor(() => d.store.relayPendingCount() === 0, 'pushed');
    assert.equal(d.posted.length, 0, 'no placeholder POST when discord_placeholder=false');
    assert.equal(d.store.getPlaceholder(SRC), null);
    const claim = await relay.muse('/muse/claim', { max: 5 });
    assert.equal(claim.status, 200);
    const rg = await relay.muse('/muse/reply', { source_message_id: SRC, content: FINAL });
    assert.equal(rg.status, 200);
    (d.daemon as any).relay.kick();
    await waitFor(() => d.store.getReplies(SRC)[0]?.status === 'sent', 'final reply sent via POST');
    await waitFor(() => d.daemon.status().active_tasks.length === 0, 'task removed');
    const post = d.posted[0]!;
    assert.equal(post.body.content, FINAL);
    assert.equal(post.body.message_reference.message_id, SRC);
    assert.deepEqual(post.body.allowed_mentions.parse, []);
    assert.equal(d.patched.length, 0, 'no PATCH without a placeholder');
    assert.equal(d.store.getReplies(SRC)[0]!.reply_message_id, post.id);
  } finally {
    await d.close();
  }
});

// keep imports used (documentation aid: helper config used by unit tests)
void FRIEND_ID;
void STRANGER_ID;
void scanDir;
