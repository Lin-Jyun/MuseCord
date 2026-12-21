import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigStore, ConfigError, DEFAULT_CONFIG, mergeConfig } from '../../sidecar/daemon/src/config.ts';
import { Daemon } from '../../sidecar/daemon/src/daemon.ts';
import { Store } from '../../sidecar/daemon/src/db.ts';
import { FileLogger, MemoryLogger } from '../../sidecar/daemon/src/logger.ts';
import { MemoryManager } from '../../sidecar/daemon/src/memory.ts';
import { drawPrivacyContext, scanPrivacy } from '../../sidecar/daemon/src/privacy.ts';
import { evaluateMessage } from '../../sidecar/daemon/src/filter.ts';
import { Hub } from '../../relay/src/hub.ts';
import { handle as relayHandle } from '../../relay/src/router.ts';
import { memSql } from '../relay/helpers.ts';
import {
  BOT_ID, CHANNEL_ID, FAKE_API_TOKEN, FAKE_BOT_TOKEN, GUILD_ID, OTHER_GUILD_ID, OWNER_ID, STRANGER_ID,
  fakeFetch, json, message, scanDir, socketFactory, tmpDir,
  type FetchCall,
} from './helpers.ts';

const FRIEND_ID = '210000000000000021';
const PUBLIC_CH = '610000000000000061';
const MUSE_URL = 'https://ai.example.test/v1/chat/completions';
const RELAY_URL = 'https://musecord-relay.example.test';
const RELAY_DAEMON_TOKEN = 'd'.repeat(64);
const RELAY_MUSE_TOKEN = 'm'.repeat(64);
const HELLO = { op: 10, d: { heartbeat_interval: 40_000 } };

const TW_ID = 'A123456789';
// Shaped like a Discord bot token (24-char id part . 6-char timestamp . 38-char HMAC part).
const BOT_TOKEN_REPLY = 'MTAwMDAwMDAwMDAwMDAwMDAx.GaBcDe.abcdefghijklmnopqrstuvwxyz0123456789AB';
const API_KEY = 'sk-live-ABCDEFGH1234567890xyz';

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(cond: () => boolean, label: string, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(5);
  }
  assert.ok(cond(), `timeout waiting for: ${label}`);
}

function readAllFiles(dir: string): string {
  let out = '';
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) out += fs.readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
}

// ---------------------------------------------------------------- daemon harness (HTTP Muse)

interface MuseSpec {
  text?: string;
  toolCalls?: unknown[];
  memoryProposals?: unknown[];
}

interface DaemonOptions {
  configPatch?: Record<string, unknown>;
  keywords?: string[];
  muse?: (body: any) => MuseSpec | Promise<MuseSpec>;
  museFormat?: 'openai_chat' | 'simple';
  fetchExtra?: (call: FetchCall) => Response | Promise<Response> | undefined;
  readyGuilds?: Array<{ id: string; name?: string }>;
  secrets?: Record<string, unknown>;
}

async function createDaemon(opts: DaemonOptions = {}) {
  const dir = tmpDir('musecord-v3-priv-');
  const store = new Store(path.join(dir, 'musecord.db'));
  const config = new ConfigStore(dir);
  config.set({
    allowed_guild_ids: [GUILD_ID],
    trusted_sender_ids: [OWNER_ID],
    muse: {
      kind: 'http_api',
      endpoint: MUSE_URL,
      request_format: opts.museFormat ?? 'openai_chat',
      auth_scheme: 'none',
    },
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
      if (opts.museFormat === 'simple') return json(200, { text: spec.text ?? '' });
      return json(200, {
        choices: [
          {
            message: {
              content: spec.text ?? '',
              ...(spec.toolCalls ? { tool_calls: spec.toolCalls } : {}),
            },
          },
        ],
        ...(spec.memoryProposals ? { memory_proposals: spec.memoryProposals } : {}),
      });
    }
    if (u.pathname.endsWith('/users/@me')) return json(200, { id: BOT_ID, username: 'muse' });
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
  if (daemon.starting) {
    await daemon.starting;
    ws = sf.last();
    assert.ok(ws, 'gateway socket created');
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
  let seq = 2;
  const send = (d: any) => {
    assert.ok(ws, 'gateway ready before sending events');
    ws.push({ op: 0, t: 'MESSAGE_CREATE', s: seq++, d });
  };
  const close = async () => {
    await daemon.shutdown();
    try { store.close(); } catch { /* already closed */ }
  };
  return { dir, store, config, daemon, events, museCalls, posted, patched, deleted, calls: f.calls, ws, send, close };
}

// ---------------------------------------------------------------- config

test('v3 privacy/memory/progress/music config: defaults match SPEC and validation rejects bad values', () => {
  assert.deepEqual(DEFAULT_CONFIG.privacy, {
    private_guild_ids: [],
    builtin_pii_block: true,
    blocked_placeholder_text: '⚠️ 這則回覆包含受保護的私人資訊，已自動攔截不公開顯示。如需查看，請改用私訊詢問。',
    notify_tray_on_block: true,
  });
  assert.deepEqual(DEFAULT_CONFIG.memory, {
    write_policy: 'owner_dm_only',
    locked: false,
    require_approval_for_proposed: true,
    max_entries: 100,
    inject_in_guild_channels: true,
  });
  assert.deepEqual(DEFAULT_CONFIG.progress, {
    discord_placeholder: true,
    update_interval_ms: 4000,
    slow_threshold_seconds: 60,
    final_reply_mode: 'edit',
  });
  assert.deepEqual(DEFAULT_CONFIG.music, {
    enabled: true,
    default_volume: 50,
    max_queue_size: 50,
    max_per_user: 10,
    max_duration_minutes: 180,
    idle_disconnect_seconds: 300,
    allow_friends: true,
    allow_public: false,
  });

  const bad = (patch: Record<string, unknown>, re?: RegExp) => {
    assert.throws(() => mergeConfig(DEFAULT_CONFIG, patch), (err: unknown) => {
      assert.ok(err instanceof ConfigError, `expected ConfigError for ${JSON.stringify(patch)}`);
      if (re) assert.match((err as Error).message, re);
      return true;
    });
  };
  // privacy validation
  // the removed protect_guild_channels switch is ignored (protection is mandatory), never persisted
  assert.equal('protect_guild_channels' in mergeConfig(DEFAULT_CONFIG, { privacy: { protect_guild_channels: false } }).privacy, false);
  bad({ memory: { locked: 'yes' } }, /memory/);
  bad({ progress: { final_reply_mode: 'silent' } }, /final_reply_mode/);
  bad({ privacy: { builtin_pii_block: 1 } }, /privacy/);
  bad({ privacy: { notify_tray_on_block: null } }, /privacy/);
  bad({ privacy: { blocked_placeholder_text: '' } }, /blocked_placeholder_text/);
  bad({ privacy: { blocked_placeholder_text: 'x'.repeat(201) } }, /blocked_placeholder_text/);
  bad({ privacy: { blocked_placeholder_text: 42 } }, /blocked_placeholder_text/);
  bad({ privacy: { private_guild_ids: ['not-a-guild'] } }, /私人伺服器/);
  bad({ privacy: { private_guild_ids: [GUILD_ID, GUILD_ID] } }, /重複/);
  bad({ privacy: { private_guild_ids: Array.from({ length: 21 }, (_, i) => String(100000000000000000n + BigInt(i))) } }, /最多 20/);
  bad({ privacy: { private_guild_ids: 'x' } }, /私人伺服器/);
  // memory validation
  bad({ memory: { write_policy: 'everyone' } }, /write_policy/);
  bad({ memory: { require_approval_for_proposed: 'true' } }, /memory/);
  bad({ memory: { inject_in_guild_channels: 0 } }, /memory/);
  bad({ memory: { max_entries: 0 } }, /max_entries/);
  bad({ memory: { max_entries: 301 } }, /max_entries/);
  bad({ memory: { max_entries: 1.5 } }, /max_entries/);
  // progress validation
  bad({ progress: { discord_placeholder: 'yes' } }, /discord_placeholder/);
  bad({ progress: { update_interval_ms: 2999 } }, /update_interval_ms/);
  bad({ progress: { update_interval_ms: 15001 } }, /update_interval_ms/);
  bad({ progress: { slow_threshold_seconds: 14 } }, /slow_threshold_seconds/);
  bad({ progress: { slow_threshold_seconds: 301 } }, /slow_threshold_seconds/);
  // music validation
  bad({ music: { enabled: 'yes' } }, /music/);
  bad({ music: { allow_friends: 1 } }, /music/);
  bad({ music: { allow_public: 'no' } }, /music/);
  bad({ music: { default_volume: 101 } }, /default_volume/);
  bad({ music: { default_volume: -1 } }, /default_volume/);
  bad({ music: { max_queue_size: 0 } }, /max_queue_size/);
  bad({ music: { max_queue_size: 101 } }, /max_queue_size/);
  bad({ music: { max_per_user: 0 } }, /max_per_user/);
  bad({ music: { max_per_user: 51 } }, /max_per_user/);
  bad({ music: { max_duration_minutes: 0 } }, /max_duration_minutes/);
  bad({ music: { max_duration_minutes: 361 } }, /max_duration_minutes/);
  bad({ music: { idle_disconnect_seconds: 29 } }, /idle_disconnect_seconds/);
  bad({ music: { idle_disconnect_seconds: 1801 } }, /idle_disconnect_seconds/);

  // Valid boundaries are accepted, and secrets/unknown keys are never persisted.
  const ok = mergeConfig(DEFAULT_CONFIG, {
    memory: { write_policy: 'owner_only', max_entries: 300 },
    progress: { update_interval_ms: 3000, slow_threshold_seconds: 15 },
    music: { default_volume: 0, max_queue_size: 100, max_per_user: 50, max_duration_minutes: 360, idle_disconnect_seconds: 30 },
    allowed_guild_ids: [GUILD_ID, OTHER_GUILD_ID],
    privacy: { blocked_placeholder_text: 'x', private_guild_ids: [GUILD_ID, OTHER_GUILD_ID] },
    privacy_keywords: ['should-not-persist'],
  });
  assert.equal(ok.memory.write_policy, 'owner_only');
  assert.equal(ok.memory.max_entries, 300);
  assert.equal(ok.progress.update_interval_ms, 3000);
  assert.equal(ok.music.max_duration_minutes, 360);
  assert.equal(ok.privacy.private_guild_ids.length, 2);
  assert.ok(!('privacy_keywords' in ok), 'unknown secret-looking keys are dropped');

  // privacy unit helpers
  assert.deepEqual(drawPrivacyContext('dm', null, 'owner', []), { redactPersonalInfo: false, reason: 'dm' });
  assert.deepEqual(drawPrivacyContext('guild_channel', GUILD_ID, 'owner', []), { redactPersonalInfo: true, reason: 'shared_guild' });
  assert.deepEqual(drawPrivacyContext('guild_channel', GUILD_ID, 'owner', [GUILD_ID]), { redactPersonalInfo: false, reason: 'private_guild' });
  assert.deepEqual(drawPrivacyContext('guild_channel', GUILD_ID, 'friend', [GUILD_ID]), { redactPersonalInfo: true, reason: 'non_owner' });
  // Built-in PII block only checks secrets when personal PII is off (owner DM / private guild).
  const noPii = { builtinPiiBlock: true, personalPiiBlock: false, customKeywords: false };
  assert.deepEqual(scanPrivacy('muse@example.com 0912-345-678 A123456789', noPii), { blocked: false });
  assert.deepEqual(scanPrivacy(`token ${API_KEY}`, noPii), { blocked: true, category: 'pii_secret' });
});

// ---------------------------------------------------------------- hard blocker

interface BlockedCase {
  label: string;
  reply: string;
  keywords?: string[];
  category: string;
  forbidden: string[];
  placeholder?: boolean;
  notify?: boolean;
}

async function assertBlockedInSharedGuild(c: BlockedCase): Promise<void> {
  const safeText = `🛡️ 安全提示：內容已隱藏（${c.label}）`;
  const d = await createDaemon({
    keywords: c.keywords ?? [],
    muse: () => ({ text: c.reply }),
    configPatch: {
      privacy: {
        blocked_placeholder_text: safeText,
        ...(c.notify === false ? { notify_tray_on_block: false } : {}),
      },
      ...(c.placeholder === false ? { progress: { discord_placeholder: false } } : {}),
    },
  });
  const SRC = '790000000000000001';
  try {
    d.send(message({ id: SRC, content: `<@${BOT_ID}> 請幫我整理一下今天的行程` }));
    await d.daemon.idle();
    await waitFor(
      () =>
        d.store.getReplies(SRC).length === 1 &&
        d.store.getPlaceholder(SRC) === null &&
        d.daemon.status().active_tasks.length === 0,
      `${c.label}: blocked reply settled`,
    );

    const isMessageWrite = (call: FetchCall) =>
      ['POST', 'PATCH'].includes((call.init.method ?? 'GET').toUpperCase()) &&
      /\/channels\/\d+\/messages(\/\d+)?$/.test(new URL(call.url).pathname);
    const messageWrites = d.calls.filter(isMessageWrite);
    assert.ok(messageWrites.length >= 1, `${c.label}: some safe message must be written`);
    for (const w of messageWrites) {
      const body = JSON.stringify(w.body);
      for (const bad of c.forbidden) {
        assert.ok(!body.includes(bad), `${c.label}: forbidden "${bad}" leaked in ${w.init.method} ${w.url}`);
      }
    }
    const safeWrites = messageWrites.filter((w) => w.body?.content === safeText);
    assert.equal(safeWrites.length, 1, `${c.label}: exactly one write carries the configured placeholder text`);

    const rows = d.store.getReplies(SRC);
    assert.equal(rows.length, 1, `${c.label}: one reply record`);
    const row = rows[0]!;
    assert.equal(row.status, 'blocked_privacy');
    assert.equal(row.chunk_index, 0);
    assert.equal(row.content, null, 'blocked reply content is never stored');
    assert.equal(row.error_code, c.category);
    assert.ok(row.reply_message_id, 'safe message id is recorded');

    if (c.placeholder === false) {
      assert.equal((safeWrites[0]!.init.method ?? '').toUpperCase(), 'POST');
      assert.equal(d.posted.length, 1, 'no placeholder + exactly one safe POST');
      const post = d.posted[0]!;
      assert.equal(post.id, row.reply_message_id);
      assert.equal(post.body.content, safeText);
      assert.deepEqual(post.body.allowed_mentions, { parse: [], replied_user: false });
      assert.equal(post.body.message_reference.message_id, SRC);
      assert.equal(d.store.getPlaceholder(SRC), null);
    } else {
      assert.equal((safeWrites[0]!.init.method ?? '').toUpperCase(), 'PATCH');
      const placeholder = d.posted.find((p) => p.body?.message_reference?.message_id === SRC);
      assert.ok(placeholder, `${c.label}: placeholder was POSTed as a reply to the source message`);
      assert.equal(row.reply_message_id, placeholder!.id);
      assert.deepEqual(placeholder!.body.allowed_mentions, { parse: [], replied_user: false });
      assert.equal(placeholder!.body.enforce_nonce, true);
      assert.equal(typeof placeholder!.body.nonce, 'string');
      assert.ok(!String(placeholder!.body.content).includes('請幫我整理'), 'placeholder never echoes the user message');
      const patches = d.patched.filter((p) => p.id === placeholder!.id);
      assert.ok(patches.length >= 1, 'placeholder was edited');
      assert.equal(patches.at(-1)!.body.content, safeText);
      for (const p of patches) assert.deepEqual(p.body.allowed_mentions, { parse: [], replied_user: false });
    }

    const st = d.daemon.status();
    assert.equal(st.counters.privacy_blocked, 1);
    assert.equal(st.counters.replies_sent, 0, 'blocked row is not counted as sent');
    assert.equal(st.active_tasks.length, 0);

    const blockNotifies = d.events.filter((e) => e.event === 'notify' && /已攔截/.test(String(e.data?.title)));
    assert.equal(blockNotifies.length, c.notify === false ? 0 : 1, `${c.label}: tray notify policy`);
    for (const n of blockNotifies) {
      const all = JSON.stringify(n.data);
      for (const bad of c.forbidden) assert.ok(!all.includes(bad), 'notify never contains the original text');
    }

    const SRCNormalized = SRC;
    await d.close();
    const logs = scanDir(path.join(d.dir, 'logs'));
    assert.ok(logs.includes(SRCNormalized), 'log records source_message_id');
    assert.ok(logs.includes(`"category":"${c.category}"`), 'log records the privacy category');
    for (const bad of c.forbidden) {
      assert.ok(!logs.includes(bad), `${c.label}: forbidden "${bad}" leaked into daemon logs`);
    }
    const configText = fs.readFileSync(path.join(d.dir, 'config.json'), 'utf8');
    for (const bad of c.forbidden) assert.ok(!configText.includes(bad), `forbidden "${bad}" in config.json`);
    const disk = readAllFiles(d.dir);
    for (const bad of c.forbidden) assert.ok(!disk.includes(bad), `forbidden "${bad}" on disk (db/wal/logs/config)`);
    for (const kw of c.keywords ?? []) assert.ok(!configText.includes(kw), 'privacy keyword never persisted to config.json');
  } catch (err) {
    await d.close().catch(() => undefined);
    throw err;
  }
}

test('v3 privacy hard block: custom keyword obfuscated with spaces, zero-width chars, full-width ! is fully replaced', async () => {
  const reply = '這是回覆：關 於「秘 密\u200B花園」的內容，不可以外流。';
  await assertBlockedInSharedGuild({
    label: 'custom',
    reply,
    keywords: ['秘密花園'],
    category: 'custom_keyword',
    forbidden: [reply, '秘密花園', '秘密花園'.toLowerCase()],
  });
});

test('v3 privacy hard block: builtin PII/secret categories (full-width and zero-width obfuscation)', async () => {
  const cases: BlockedCase[] = [
    {
      label: 'email',
      reply: '請寄到 ｍｕｓｅ．ｔｅｓ\u200Bｔ＠Ｅｘａｍｐｌｅ．ＣＯＭ 即可。',
      category: 'pii_email',
      forbidden: ['muse.test@example.com', 'muse.test', '請寄到'],
    },
    {
      label: 'mobile',
      reply: '我的電話是 ０９１２－３４５－６７８，晚上打。',
      category: 'pii_phone',
      forbidden: ['0912-345-678', '0912345678', '我的電話是'],
    },
    {
      label: 'landline',
      reply: '公司電話：０２-２３４５-６７８９ 分機 12。',
      category: 'pii_phone',
      forbidden: ['02-2345-6789', '0223456789', '公司電話'],
    },
    {
      label: 'tw-id',
      reply: '身分證字號是 Ａ１２３４５６７８９，請保密。',
      category: 'pii_tw_id',
      forbidden: ['A123456789', 'a123456789', '身分證字號是'],
    },
    {
      label: 'api-key',
      reply: '金鑰是 sk-live-ABC\u200BDEFGH1234567890xyz，別傳出去。',
      category: 'pii_secret',
      forbidden: ['sk-live-ABCDEFGH1234567890xyz', 'sk-live-abc', '金鑰是'],
    },
    {
      label: 'bot-token',
      reply: `Token 是 ${BOT_TOKEN_REPLY} 完畢。`,
      category: 'pii_secret',
      forbidden: [BOT_TOKEN_REPLY, BOT_TOKEN_REPLY.toLowerCase(), 'Token 是'],
    },
  ];
  for (const c of cases) await assertBlockedInSharedGuild(c);
});

test('v3 privacy hard block: invalid Taiwan ID checksum is not falsely blocked', async () => {
  const d = await createDaemon({ muse: () => ({ text: '編號 A123456780 只是範例，不是身分證。' }) });
  const SRC = '790000000000000002';
  try {
    d.send(message({ id: SRC, content: `<@${BOT_ID}> 給我範例編號` }));
    await d.daemon.idle();
    await waitFor(() => d.store.getReplies(SRC)[0]?.status === 'sent', 'non-PII reply sent');
    const rows = d.store.getReplies(SRC);
    assert.equal(rows[0]!.status, 'sent');
    const finalWrite = [...d.posted.map((p) => ({ ...p, method: 'POST' })), ...d.patched.map((p) => ({ ...p, method: 'PATCH' }))].at(-1);
    assert.match(finalWrite!.body.content, /A123456780/);
    assert.equal(d.daemon.status().counters.privacy_blocked, 0);
  } finally {
    await d.close();
  }
});

test('v3 privacy hard block: notify_tray_on_block=false suppresses the notify; progress placeholder disabled sends only a safe POST', async () => {
  const reply = '電話 0912-345-678 不要外流';
  await assertBlockedInSharedGuild({
    label: 'silent',
    reply,
    category: 'pii_phone',
    forbidden: [reply, '0912-345-678', '0912345678'],
    placeholder: false,
    notify: false,
  });
});

// ---------------------------------------------------------------- exceptions

test('v3 privacy exceptions: owner DM allows PII and custom keywords, still blocks API keys', async () => {
  const d = await createDaemon({
    keywords: ['秘密花園'],
    muse: (body) => {
      const user = body.messages.at(-1).content as string;
      if (user.includes('SECRET')) return { text: `外洩金鑰 ${API_KEY} 不要外流` };
      return { text: `私人資訊：秘密花園、muse@example.com、0912-345-678、${TW_ID} 都只給主人。` };
    },
  });
  const SRC1 = '791000000000000001';
  const SRC2 = '791000000000000002';
  try {
    d.send(message({ id: SRC1, guild_id: undefined, mentions: [], content: '跟我說私人資訊' }));
    await d.daemon.idle();
    await waitFor(() => d.store.getReplies(SRC1)[0]?.status === 'sent', 'DM sensitive reply sent');
    const first = d.store.getReplies(SRC1)[0]!;
    assert.equal(first.status, 'sent');
    const finalDM = d.patched.filter((p) => p.channel === CHANNEL_ID).at(-1)!;
    assert.equal(finalDM.body.content, '私人資訊：秘密花園、muse@example.com、0912-345-678、A123456789 都只給主人。');
    assert.equal(d.daemon.status().counters.privacy_blocked, 0);

    d.send(message({ id: SRC2, guild_id: undefined, mentions: [], content: 'SECRET 測試' }));
    await d.daemon.idle();
    await waitFor(() => d.store.getReplies(SRC2)[0]?.status === 'blocked_privacy', 'DM secret blocked');
    const second = d.store.getReplies(SRC2)[0]!;
    assert.equal(second.status, 'blocked_privacy');
    assert.equal(second.error_code, 'pii_secret');
    assert.equal(second.content, null);
    const safe = d.patched.at(-1)!;
    assert.equal(safe.body.content, DEFAULT_CONFIG.privacy.blocked_placeholder_text);
    for (const w of d.calls.filter((c) => ['POST', 'PATCH'].includes((c.init.method ?? '').toUpperCase()) && c.url.includes('/messages'))) {
      assert.ok(!JSON.stringify(w.body).includes(API_KEY), 'API key never reaches Discord');
    }
    assert.equal(d.daemon.status().counters.privacy_blocked, 1);
    assert.equal(d.museCalls.length, 2);
    const systemTexts = d.museCalls[0]!.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content);
    assert.ok(!systemTexts.some((t: string) => t.includes('公開頻道隱私保護')), 'owner DM gets no public privacy prompt');
  } finally {
    await d.close();
  }
});

test('v3 privacy exceptions: owner private guild allows PII/keywords but still blocks bot tokens', async () => {
  const d = await createDaemon({
    keywords: ['秘密花園'],
    configPatch: { allowed_guild_ids: [GUILD_ID], privacy: { private_guild_ids: [GUILD_ID] } },
    muse: (body) => {
      const user = body.messages.at(-1).content as string;
      if (user.includes('SECRET')) return { text: `Token 是 ${BOT_TOKEN_REPLY} 完畢` };
      return { text: `私人資訊：秘密花園、muse@example.com、0912-345-678、${TW_ID} 都只給主人。` };
    },
  });
  const SRC1 = '792000000000000001';
  const SRC2 = '792000000000000002';
  try {
    d.send(message({ id: SRC1, content: `<@${BOT_ID}> 私人伺服器跟我說` }));
    await d.daemon.idle();
    await waitFor(() => d.store.getReplies(SRC1)[0]?.status === 'sent', 'private guild sensitive reply sent');
    assert.equal(d.store.getReplies(SRC1)[0]!.status, 'sent');
    const finalWrite = d.patched.at(-1)!;
    assert.equal(finalWrite.body.content, '私人資訊：秘密花園、muse@example.com、0912-345-678、A123456789 都只給主人。');
    assert.equal(d.daemon.status().counters.privacy_blocked, 0);

    d.send(message({ id: SRC2, content: `<@${BOT_ID}> SECRET 測試` }));
    await d.daemon.idle();
    await waitFor(() => d.store.getReplies(SRC2)[0]?.status === 'blocked_privacy', 'private guild bot token blocked');
    const second = d.store.getReplies(SRC2)[0]!;
    assert.equal(second.status, 'blocked_privacy');
    assert.equal(second.error_code, 'pii_secret');
    assert.equal(second.content, null);
    for (const w of d.calls.filter((c) => ['POST', 'PATCH'].includes((c.init.method ?? '').toUpperCase()) && c.url.includes('/messages'))) {
      assert.ok(!JSON.stringify(w.body).includes(BOT_TOKEN_REPLY), 'bot token never reaches Discord');
    }
    assert.equal(d.daemon.status().counters.privacy_blocked, 1);
  } finally {
    await d.close();
  }
});

test('v3 privacy exceptions: non-owner in a private guild stays redacted (privacyContext) and hard-blocked', async () => {
  const d = await createDaemon({
    keywords: ['私人關鍵字'],
    configPatch: {
      privacy: { private_guild_ids: [GUILD_ID] },
      access: {
        friends: { enabled: true, user_ids: [FRIEND_ID] },
        public_channels: { enabled: true, channel_ids: [PUBLIC_CH] },
        user_cooldown_seconds: 0,
        channel_cooldown_seconds: 0,
      },
    },
    muse: (body) => {
      const user = body.messages.at(-1).content as string;
      return { text: user.includes('EMAIL') ? '請聯絡 muse@example.com 謝謝' : '私下提到 私人關鍵字 的內容' };
    },
  });
  const F_SRC = '793000000000000001';
  const P_SRC = '793000000000000002';
  try {
    d.send(message({ id: F_SRC, author: { id: FRIEND_ID, username: 'friend' }, content: `<@${BOT_ID}> EMAIL 測試` }));
    d.send(message({ id: P_SRC, author: { id: STRANGER_ID, username: 'public' }, channel_id: PUBLIC_CH, content: `<@${BOT_ID}> KEYWORD 測試` }));
    await d.daemon.idle();
    await waitFor(
      () =>
        d.store.getReplies(F_SRC)[0]?.status === 'blocked_privacy' &&
        d.store.getReplies(P_SRC)[0]?.status === 'blocked_privacy',
      'non-owner replies in private guild blocked',
    );
    assert.equal(d.store.getReplies(F_SRC)[0]!.error_code, 'pii_email');
    assert.equal(d.store.getReplies(P_SRC)[0]!.error_code, 'custom_keyword');
    assert.equal(d.daemon.status().counters.privacy_blocked, 2);
    assert.equal(d.store.getReplies(F_SRC)[0]!.content, null);
    assert.equal(d.store.getReplies(P_SRC)[0]!.content, null);
    for (const w of d.calls.filter((c) => ['POST', 'PATCH'].includes((c.init.method ?? '').toUpperCase()) && c.url.includes('/messages'))) {
      const body = JSON.stringify(w.body);
      assert.ok(!body.includes('muse@example.com'), 'non-owner email must not reach Discord');
      assert.ok(!body.includes('私人關鍵字'), 'non-owner custom keyword reply must not reach Discord');
    }
    const finalTexts = d.patched.map((p) => p.body.content);
    assert.ok(finalTexts.filter((t) => t === DEFAULT_CONFIG.privacy.blocked_placeholder_text).length >= 2);

    // privacyContext / memoryPolicy on the Muse requests
    assert.equal(d.museCalls.length, 2);
    for (const call of d.museCalls) {
      const systems = call.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content as string);
      assert.ok(systems.some((t: string) => t.includes('公開頻道隱私保護')), 'redacted non-owner gets the privacy system prompt');
      assert.ok(systems.some((t: string) => /不得透露 Owner 的私人記憶/.test(t)), 'non-owner gets the guest guard');
    }
  } finally {
    await d.close();
  }
});

// ---------------------------------------------------------------- simple payload / prompt / memory policy

test('v3 MuseInboundMessage payload: HTTP simple format carries visibility, privacyContext and memoryPolicy; owner_private never injected into guild', async () => {
  const d = await createDaemon({
    museFormat: 'simple',
    configPatch: { allowed_guild_ids: [GUILD_ID, OTHER_GUILD_ID], privacy: { private_guild_ids: [OTHER_GUILD_ID] } },
    muse: () => ({ text: '收到' }),
  });
  const SRC_S = '794000000000000001';
  const SRC_D = '794000000000000002';
  const SRC_P = '794000000000000003';
  try {
    // seed memories: approved owner_private + guild_safe, pending, disabled
    const mm = new MemoryManager({ store: d.store, config: d.config, logger: new MemoryLogger() });
    const priv = mm.create({ scope: 'owner_private', content: '主人私密：喜歡安靜' });
    const pub = mm.create({ scope: 'guild_safe', content: '公開：喜歡貓' });
    mm.create({ scope: 'owner_private', content: '待審核私密', status: 'pending' });
    mm.create({ scope: 'guild_safe', content: '已停用公開', status: 'disabled' });
    const disabledPriv = mm.create({ scope: 'owner_private', content: '停用私密', status: 'disabled' });
    assert.ok(priv.id && pub.id && disabledPriv.id);

    // 1) owner shared guild → only guild_safe entries, privacyContext shared_guild
    d.send(message({ id: SRC_S, content: `<@${BOT_ID}> 在公開伺服器聊天` }));
    await d.daemon.idle();
    await waitFor(() => d.museCalls.length === 1, 'shared guild Muse call');
    let p = d.museCalls[0]!.message;
    assert.equal(p.visibility, 'guild_channel');
    assert.equal(p.trustScope, 'owner');
    assert.equal(p.conversationKey, 'owner');
    assert.deepEqual(p.privacyContext, { redactPersonalInfo: true, reason: 'shared_guild' });
    assert.equal(p.memoryPolicy.allowRead, true);
    assert.equal(p.memoryPolicy.allowWrite, false, 'owner_dm_only blocks guild writes');
    assert.equal(p.memoryPolicy.writeMode, 'owner_dm_only');
    assert.deepEqual(p.memoryPolicy.injectEntries.map((e: any) => e.content), ['公開：喜歡貓']);
    assert.deepEqual(p.memoryPolicy.injectEntries.map((e: any) => e.scope), ['guild_safe']);
    assert.ok(!JSON.stringify(p).includes('主人私密'), 'owner_private never leaves the daemon for a guild message');
    assert.ok(!JSON.stringify(p).includes('待審核私密'));
    assert.ok(!JSON.stringify(p).includes('已停用公開'));

    // 2) owner DM → both approved scopes injected, no privacy redaction
    d.send(message({ id: SRC_D, guild_id: undefined, mentions: [], content: '私訊聊天' }));
    await d.daemon.idle();
    await waitFor(() => d.museCalls.length === 2, 'DM Muse call');
    p = d.museCalls[1]!.message;
    assert.equal(p.visibility, 'dm');
    assert.equal(p.isDM, true);
    assert.deepEqual(p.privacyContext, { redactPersonalInfo: false, reason: 'dm' });
    assert.equal(p.memoryPolicy.allowRead, true);
    assert.equal(p.memoryPolicy.allowWrite, true);
    assert.equal(p.memoryPolicy.writeMode, 'owner_dm_only');
    const dmContents = p.memoryPolicy.injectEntries.map((e: any) => e.content).sort();
    assert.deepEqual(dmContents, ['主人私密：喜歡安靜', '公開：喜歡貓'].sort());
    assert.ok(!JSON.stringify(p).includes('待審核私密'));

    // 3) owner in private guild → private_guild reason (no redaction), but still only guild_safe entries
    d.send(message({ id: SRC_P, guild_id: OTHER_GUILD_ID, content: `<@${BOT_ID}> 私人伺服器聊天` }));
    await d.daemon.idle();
    await waitFor(() => d.museCalls.length === 3, 'private guild Muse call');
    p = d.museCalls[2]!.message;
    assert.equal(p.visibility, 'guild_channel');
    assert.equal(p.guildId, OTHER_GUILD_ID);
    assert.deepEqual(p.privacyContext, { redactPersonalInfo: false, reason: 'private_guild' });
    assert.equal(p.memoryPolicy.allowRead, true);
    assert.equal(p.memoryPolicy.allowWrite, false);
    assert.deepEqual(p.memoryPolicy.injectEntries.map((e: any) => e.content), ['公開：喜歡貓']);
    assert.ok(!JSON.stringify(p).includes('主人私密'), 'private guild is still a channel: no owner_private entries');
  } finally {
    await d.close();
  }
});

test('v3 openai_chat messages: privacy prompt only when redacted; only permitted approved memories are injected', async () => {
  const d = await createDaemon({
    configPatch: {
      access: {
        friends: { enabled: true, user_ids: [FRIEND_ID] },
        public_channels: { enabled: false, channel_ids: [] },
        user_cooldown_seconds: 0,
        channel_cooldown_seconds: 0,
      },
    },
    muse: () => ({ text: '收到' }),
  });
  const SRC_G = '795000000000000001';
  const SRC_D = '795000000000000002';
  const SRC_F = '795000000000000003';
  try {
    const mm = new MemoryManager({ store: d.store, config: d.config, logger: new MemoryLogger() });
    mm.create({ scope: 'owner_private', content: 'PRIVATE_MEMORY_TOKEN' });
    mm.create({ scope: 'guild_safe', content: 'GUILD_SAFE_MEMORY_TOKEN' });
    mm.create({ scope: 'guild_safe', content: 'PENDING_MEMORY_TOKEN', status: 'pending' });

    const sysTexts = (call: any) =>
      call.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content as string);

    d.send(message({ id: SRC_G, content: `<@${BOT_ID}> 公開伺服器問題` }));
    await d.daemon.idle();
    await waitFor(() => d.museCalls.length === 1, 'guild Muse call');
    let s = sysTexts(d.museCalls[0]!);
    assert.ok(s.some((t: string) => t.includes('公開頻道隱私保護')), 'shared guild owner gets privacy prompt');
    let joined = s.join('\n');
    assert.ok(joined.includes('GUILD_SAFE_MEMORY_TOKEN'));
    assert.ok(!joined.includes('PRIVATE_MEMORY_TOKEN'), 'owner_private not injected into guild');
    assert.ok(!joined.includes('PENDING_MEMORY_TOKEN'), 'pending memory not injected');
    assert.equal(d.museCalls[0]!.messages.at(-1).content, '公開伺服器問題');

    d.send(message({ id: SRC_D, guild_id: undefined, mentions: [], content: '私訊問題' }));
    await d.daemon.idle();
    await waitFor(() => d.museCalls.length === 2, 'DM Muse call');
    s = sysTexts(d.museCalls[1]!);
    joined = s.join('\n');
    assert.ok(!s.some((t: string) => t.includes('公開頻道隱私保護')), 'owner DM has no privacy prompt');
    assert.ok(joined.includes('PRIVATE_MEMORY_TOKEN'));
    assert.ok(joined.includes('GUILD_SAFE_MEMORY_TOKEN'));
    assert.ok(!joined.includes('PENDING_MEMORY_TOKEN'));

    d.send(message({ id: SRC_F, author: { id: FRIEND_ID, username: 'friend' }, content: `<@${BOT_ID}> 朋友問題` }));
    await d.daemon.idle();
    await waitFor(() => d.museCalls.length === 3, 'friend Muse call');
    s = sysTexts(d.museCalls[2]!);
    joined = s.join('\n');
    assert.ok(s.some((t: string) => t.includes('公開頻道隱私保護')), 'non-owner gets privacy prompt even in public guild allowlist');
    assert.ok(s.some((t: string) => /不得透露 Owner 的私人記憶/.test(t)));
    assert.ok(!joined.includes('PRIVATE_MEMORY_TOKEN'));
    assert.ok(!joined.includes('GUILD_SAFE_MEMORY_TOKEN'), 'non-owner never gets memory entries');
    assert.ok(!joined.includes('已核准的長期記憶'));
  } finally {
    await d.close();
  }
});

test('v3 memory.policy: friend/public always read=false write=false inject=[]; owner_dm_only/owner_only/readonly rules', () => {
  const dir = tmpDir();
  const store = new Store(path.join(dir, 'musecord.db'));
  const config = new ConfigStore(dir);
  const mm = new MemoryManager({ store, config, logger: new MemoryLogger() });
  try {
    const priv = mm.create({ scope: 'owner_private', content: '私密記憶' });
    const pub = mm.create({ scope: 'guild_safe', content: '公開記憶' });
    mm.create({ scope: 'owner_private', content: '待審核', status: 'pending' });
    mm.create({ scope: 'guild_safe', content: '已停用', status: 'disabled' });

    // friend/public never read or write, regardless of policy or visibility
    for (const policy of ['owner_dm_only', 'owner_only', 'readonly'] as const) {
      config.set({ memory: { write_policy: policy } });
      for (const trustScope of ['friend', 'public'] as const) {
        for (const visibility of ['dm', 'guild_channel'] as const) {
          const pol = mm.buildPolicy({ trustScope, visibility });
          assert.equal(pol.allowRead, false);
          assert.equal(pol.allowWrite, false);
          assert.deepEqual(pol.injectEntries, []);
          assert.equal(pol.writeMode, policy);
        }
      }
    }

    // owner_dm_only (default)
    config.set({ memory: { write_policy: 'owner_dm_only', inject_in_guild_channels: true } });
    let dm = mm.buildPolicy({ trustScope: 'owner', visibility: 'dm' });
    assert.equal(dm.allowRead, true);
    assert.equal(dm.allowWrite, true);
    assert.deepEqual(dm.injectEntries.map((e) => e.id).sort(), [priv.id, pub.id].sort());
    let guild = mm.buildPolicy({ trustScope: 'owner', visibility: 'guild_channel' });
    assert.equal(guild.allowRead, true);
    assert.equal(guild.allowWrite, false);
    assert.deepEqual(guild.injectEntries.map((e) => e.id), [pub.id]);
    assert.ok(guild.injectEntries.every((e) => e.scope === 'guild_safe'));

    // inject_in_guild_channels=false → no entries in guild channels
    config.set({ memory: { inject_in_guild_channels: false } });
    guild = mm.buildPolicy({ trustScope: 'owner', visibility: 'guild_channel' });
    assert.deepEqual(guild.injectEntries, []);
    assert.equal(guild.allowRead, true);
    assert.equal(guild.allowWrite, false);

    // owner_only → owner guild write allowed; still no owner_private entries in guild
    config.set({ memory: { write_policy: 'owner_only', inject_in_guild_channels: true } });
    dm = mm.buildPolicy({ trustScope: 'owner', visibility: 'dm' });
    assert.equal(dm.allowWrite, true);
    guild = mm.buildPolicy({ trustScope: 'owner', visibility: 'guild_channel' });
    assert.equal(guild.allowWrite, true);
    assert.deepEqual(guild.injectEntries.map((e) => e.id), [pub.id]);

    // readonly → owner writes disabled in DM and guild
    config.set({ memory: { write_policy: 'readonly' } });
    dm = mm.buildPolicy({ trustScope: 'owner', visibility: 'dm' });
    assert.equal(dm.allowWrite, false);
    assert.equal(dm.allowRead, true);
    assert.equal(dm.injectEntries.length, 2);
    guild = mm.buildPolicy({ trustScope: 'owner', visibility: 'guild_channel' });
    assert.equal(guild.allowWrite, false);
    assert.deepEqual(guild.injectEntries.map((e) => e.id), [pub.id]);
  } finally {
    store.close();
  }
});

test('v3 memory proposals: owner write → pending/approved by config; non-owner, readonly and owner_dm_only guild writes are ignored', async () => {
  const d = await createDaemon({
    configPatch: {
      access: {
        friends: { enabled: true, user_ids: [FRIEND_ID] },
        public_channels: { enabled: false, channel_ids: [] },
        user_cooldown_seconds: 0,
        channel_cooldown_seconds: 0,
      },
    },
    muse: (body) => {
      const user = body.messages.at(-1).content as string;
      return {
        text: '好的',
        memoryProposals: [{ scope: 'owner_private', content: `記住:${user}` }],
      };
    },
  });
  const contents = () => d.store.listMemories().map((m) => m.content);
  try {
    // owner DM with require_approval_for_proposed=true → pending/proposed
    d.send(message({ id: '796000000000000001', guild_id: undefined, mentions: [], content: 'p1' }));
    await d.daemon.idle();
    await waitFor(() => d.store.listMemories().some((m) => m.content === '記住:p1'), 'p1 proposed');
    let rec = d.store.listMemories().find((m) => m.content === '記住:p1')!;
    assert.equal(rec.status, 'pending');
    assert.equal(rec.source, 'proposed');
    assert.equal(rec.scope, 'owner_private');

    // owner guild with default owner_dm_only → allowWrite=false → ignored
    d.send(message({ id: '796000000000000002', content: `<@${BOT_ID}> p2` }));
    await d.daemon.idle();
    await sleep(30);
    assert.ok(!contents().includes('記住:p2'), 'owner_dm_only blocks guild proposals');

    // friend in guild → ignored even though guild writes may be allowed for owner
    d.config.set({ memory: { write_policy: 'owner_only' } });
    d.send(message({ id: '796000000000000003', author: { id: FRIEND_ID, username: 'friend' }, content: `<@${BOT_ID}> p3` }));
    await d.daemon.idle();
    await sleep(30);
    assert.ok(!contents().includes('記住:p3'), 'non-owner proposals ignored');
    assert.equal(d.store.listMemories().length, 1);

    // owner guild with owner_only → allowWrite=true → proposal accepted (still pending by default)
    d.send(message({ id: '796000000000000004', content: `<@${BOT_ID}> p4` }));
    await d.daemon.idle();
    await waitFor(() => contents().includes('記住:p4'), 'p4 proposed');
    assert.equal(d.store.listMemories().find((m) => m.content === '記住:p4')!.status, 'pending');

    // require_approval_for_proposed=false → direct approved
    d.config.set({ memory: { write_policy: 'owner_dm_only', require_approval_for_proposed: false } });
    d.send(message({ id: '796000000000000005', guild_id: undefined, mentions: [], content: 'p5' }));
    await d.daemon.idle();
    await waitFor(() => contents().includes('記住:p5'), 'p5 proposed');
    assert.equal(d.store.listMemories().find((m) => m.content === '記住:p5')!.status, 'approved');

    // duplicate proposal is ignored
    d.send(message({ id: '796000000000000006', guild_id: undefined, mentions: [], content: 'p5' }));
    await d.daemon.idle();
    await sleep(30);
    assert.equal(contents().filter((c) => c === '記住:p5').length, 1, 'duplicate proposals are deduped');

    // readonly blocks owner AI proposals
    d.config.set({ memory: { write_policy: 'readonly' } });
    d.send(message({ id: '796000000000000007', guild_id: undefined, mentions: [], content: 'p6' }));
    await d.daemon.idle();
    await sleep(30);
    assert.ok(!contents().includes('記住:p6'), 'readonly blocks proposals');
    assert.equal(d.daemon.status().memory.write_policy, 'readonly');
  } finally {
    await d.close();
  }
});

// ---------------------------------------------------------------- relay harness for payload + cloud admin

function makeRelayHarness() {
  const hub = new Hub(memSql());
  const env = { DAEMON_TOKEN: RELAY_DAEMON_TOKEN, MUSE_TOKEN: RELAY_MUSE_TOKEN };
  const callHub = async (op: string, body: unknown, limit: number): Promise<unknown> => {
    switch (op) {
      case 'daemon.inbox': return hub.daemonInbox(body);
      case 'daemon.outbox': return hub.daemonOutbox(limit);
      case 'daemon.ack': return hub.daemonAck(body);
      case 'daemon.admin': return hub.daemonAdmin(body);
      case 'health': return hub.health();
      case 'muse.claim': return hub.museClaim(body);
      case 'muse.reply': return hub.museReply(body);
      case 'muse.typing': return hub.museTyping(body);
      case 'muse.progress': return hub.museProgress(body);
      case 'muse.adminClaim': return hub.museAdminClaim(body);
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

test('v3 relay payload: pushed MuseInboundMessage carries visibility, privacyContext and memoryPolicy for DM/guild/private guild', async () => {
  const relay = makeRelayHarness();
  const d = await createDaemon({
    configPatch: {
      muse: { kind: 'relay' },
      relay: { url: RELAY_URL, poll_interval_ms: 1000 },
      allowed_guild_ids: [GUILD_ID, OTHER_GUILD_ID],
      privacy: { private_guild_ids: [OTHER_GUILD_ID] },
    },
    secrets: { relay_daemon_token: RELAY_DAEMON_TOKEN },
    fetchExtra: relay.fetchHandler,
  });
  const SRC_G = '798000000000000001';
  const SRC_D = '798000000000000002';
  const SRC_P = '798000000000000003';
  try {
    const mm = new MemoryManager({ store: d.store, config: d.config, logger: new MemoryLogger() });
    mm.create({ scope: 'owner_private', content: 'RELAY_PRIVATE_MEMORY' });
    mm.create({ scope: 'guild_safe', content: 'RELAY_GUILD_MEMORY' });
    mm.create({ scope: 'guild_safe', content: 'RELAY_PENDING_MEMORY', status: 'pending' });

    d.send(message({ id: SRC_G, content: `<@${BOT_ID}> 公開伺服器` }));
    d.send(message({ id: SRC_D, guild_id: undefined, mentions: [], content: '私訊' }));
    d.send(message({ id: SRC_P, guild_id: OTHER_GUILD_ID, content: `<@${BOT_ID}> 私人伺服器` }));
    await waitFor(() => d.store.relayPendingCount() === 0, 'relay queue pushed to Hub', 4000);
    const claimed = (relay.hub.museClaim({ max: 5 }).messages ?? []) as any[];
    assert.equal(claimed.length, 3);
    const byId = (id: string) => claimed.find((m) => m.messageId === id)!;

    const g = byId(SRC_G);
    assert.equal(g.visibility, 'guild_channel');
    assert.equal(g.guildId, GUILD_ID);
    assert.deepEqual(g.privacyContext, { redactPersonalInfo: true, reason: 'shared_guild' });
    assert.equal(g.memoryPolicy.allowRead, true);
    assert.equal(g.memoryPolicy.allowWrite, false);
    assert.equal(g.memoryPolicy.writeMode, 'owner_dm_only');
    assert.deepEqual(g.memoryPolicy.injectEntries.map((e: any) => e.content), ['RELAY_GUILD_MEMORY']);
    assert.ok(!JSON.stringify(g).includes('RELAY_PRIVATE_MEMORY'), 'owner_private is never pushed for a guild message');
    assert.ok(!JSON.stringify(g).includes('RELAY_PENDING_MEMORY'));

    const dm = byId(SRC_D);
    assert.equal(dm.visibility, 'dm');
    assert.equal(dm.isDM, true);
    assert.deepEqual(dm.privacyContext, { redactPersonalInfo: false, reason: 'dm' });
    assert.equal(dm.memoryPolicy.allowWrite, true);
    assert.deepEqual(
      dm.memoryPolicy.injectEntries.map((e: any) => e.content).sort(),
      ['RELAY_GUILD_MEMORY', 'RELAY_PRIVATE_MEMORY'],
    );

    const p = byId(SRC_P);
    assert.equal(p.visibility, 'guild_channel');
    assert.equal(p.guildId, OTHER_GUILD_ID);
    assert.deepEqual(p.privacyContext, { redactPersonalInfo: false, reason: 'private_guild' });
    assert.equal(p.memoryPolicy.allowWrite, false);
    assert.deepEqual(p.memoryPolicy.injectEntries.map((e: any) => e.content), ['RELAY_GUILD_MEMORY']);
    assert.ok(!JSON.stringify(p).includes('RELAY_PRIVATE_MEMORY'));
  } finally {
    await d.close();
  }
});

test('v3 memory.cloud_action: not_configured without relay; validates action/target', async () => {
  const d = await createDaemon({});
  try {
    await assert.rejects(d.daemon.memoryCloudAction({ action: 'list' }), (e: any) => e.code === 'not_configured');
    await assert.rejects(d.daemon.memoryCloudAction({ action: 'bogus' }), (e: any) => e.code === 'invalid_params');
    await assert.rejects(d.daemon.memoryCloudAction({ action: 'forget' }), (e: any) => e.code === 'invalid_params');
    await assert.rejects(d.daemon.memoryCloudAction({ action: 'forget', target: '  ' }), (e: any) => e.code === 'invalid_params');
    await assert.rejects(d.daemon.memoryCloudAction({ action: 'forget', target: 'x'.repeat(501) }), (e: any) => e.code === 'invalid_params');
    await assert.rejects(d.daemon.memoryCloudAction({ action: 'sync_policy' }), (e: any) => e.code === 'not_configured');
    // before bootstrap → not_bootstrapped
    const dir = tmpDir();
    const bare = new Daemon({
      dataDir: dir,
      logger: new MemoryLogger(),
      store: new Store(path.join(dir, 'db')),
      config: new ConfigStore(dir),
      emit: () => {},
    });
    await assert.rejects(bare.memoryCloudAction({ action: 'list' }), (e: any) => e.code === 'not_bootstrapped');
    await bare.shutdown();
  } finally {
    await d.close();
  }
});

test('v3 memory cloud admin: dedicated admin queue round-trip, old watchers never see it, emits memory_admin_result, never writes to Discord', async () => {
  const relay = makeRelayHarness();
  const d = await createDaemon({
    configPatch: {
      muse: { kind: 'relay' },
      relay: { url: RELAY_URL, poll_interval_ms: 1000 },
      memory: { write_policy: 'owner_only', max_entries: 42, require_approval_for_proposed: false, inject_in_guild_channels: false },
    },
    secrets: { relay_daemon_token: RELAY_DAEMON_TOKEN },
    fetchExtra: relay.fetchHandler,
  });
  try {
    const listRes = await d.daemon.memoryCloudAction({ action: 'list' });
    const forgetRes = await d.daemon.memoryCloudAction({ action: 'forget', target: '舊暱稱' });
    const syncRes = await d.daemon.memoryCloudAction({ action: 'sync_policy' });
    for (const r of [listRes, forgetRes, syncRes]) {
      assert.equal(r.ok, true);
      assert.match(r.request_id, /^adm_[0-9a-f-]{36}$/, 'own id space, never a Discord snowflake');
    }
    assert.equal(new Set([listRes.request_id, forgetRes.request_id, syncRes.request_id]).size, 3, 'unique request ids');

    // Nothing emitted yet (result only arrives via Hub outbox admin_result)
    assert.equal(d.events.filter((e) => e.event === 'memory_admin_result').length, 0);
    // memoryCloudAction itself never posts to Discord
    assert.equal(d.posted.length + d.patched.length + d.deleted.length, 0);

    // SPEC v3.2 §3.3: admin tasks never enter the chat inbox, so an old watcher's /muse/claim sees nothing.
    const oldWatcher = await relay.muse('/muse/claim', { max: 10 });
    assert.equal(oldWatcher.status, 200);
    assert.equal((oldWatcher.body.messages as any[]).length, 0, 'old watchers can never claim memory_admin tasks');

    // Only watchers that know the admin endpoint pick them up.
    const claim = await relay.muse('/muse/admin/claim', { max: 5 });
    assert.equal(claim.status, 200);
    const tasks = claim.body.tasks as any[];
    assert.equal(tasks.length, 3);
    const byReq = (id: string) => tasks.find((m) => m.request_id === id)!;
    for (const r of [listRes, forgetRes, syncRes]) {
      const m = byReq(r.request_id);
      assert.equal(m.kind, 'memory_admin');
      assert.ok(!('content' in m), 'admin task carries no chat content');
      assert.equal(m.trustScope, undefined, 'not a chat payload');
      assert.equal(m.policy.write_policy, 'owner_only');
      assert.equal(m.policy.max_entries, 42);
      assert.equal(m.policy.effective_write_policy, 'owner_only');
    }
    assert.equal(byReq(listRes.request_id).action, 'list');
    assert.equal(byReq(listRes.request_id).target, undefined);
    assert.equal(byReq(forgetRes.request_id).action, 'forget');
    assert.equal(byReq(forgetRes.request_id).target, '舊暱稱');
    assert.equal(byReq(syncRes.request_id).action, 'sync_policy');

    // A memory_admin task can never be replied to Discord through /muse/reply (not a chat id at all).
    const refused = await relay.muse('/muse/reply', { source_message_id: forgetRes.request_id, content: '這不該出現在 Discord' });
    assert.equal(refused.status, 400);
    // Nor can a normal chat message be answered via the admin result endpoint.
    const chatId = '799000000000000009';
    relay.hub.daemonInbox({ messages: [{ messageId: chatId, content: 'hi', trustScope: 'owner' }] });
    const notAdmin = await relay.muse('/muse/admin/result', { request_id: chatId, ok: true });
    assert.equal(notAdmin.status, 400);

    // Muse reports admin results; they must reach the daemon as memory_admin_result events.
    const r1 = await relay.muse('/muse/admin/result', { request_id: listRes.request_id, ok: true, detail: '雲端記憶 2 筆', data: { entries: ['a', 'b'] } });
    assert.equal(r1.status, 200);
    const r2 = await relay.muse('/muse/admin/result', { request_id: forgetRes.request_id, ok: false, detail: '找不到該項目' });
    assert.equal(r2.status, 200);
    const r3 = await relay.muse('/muse/admin/result', { request_id: syncRes.request_id, ok: true, summary: '策略已同步' });
    assert.equal(r3.status, 200);
    // the chat message is still claimable as a normal chat message
    relay.hub.museClaim({ max: 10 });

    (d.daemon as any).relay.kick();
    await waitFor(() => d.events.filter((e) => e.event === 'memory_admin_result').length === 3, 'memory_admin_result events emitted');
    await waitFor(() => relay.hub.daemonOutbox(50).items.filter((i) => i.type === 'admin_result').length === 0, 'admin_result outbox acked');

    const results = d.events.filter((e) => e.event === 'memory_admin_result').map((e) => e.data);
    const byId = (id: string) => results.find((r) => r.request_id === id)!;
    assert.equal(byId(listRes.request_id).action, 'list');
    assert.equal(byId(listRes.request_id).ok, true);
    assert.equal(byId(listRes.request_id).detail, '雲端記憶 2 筆');
    assert.deepEqual(byId(listRes.request_id).data, { entries: ['a', 'b'] });
    assert.ok(!Number.isNaN(Date.parse(byId(listRes.request_id).at)));
    assert.equal(byId(forgetRes.request_id).action, 'forget');
    assert.equal(byId(forgetRes.request_id).ok, false);
    assert.equal(byId(forgetRes.request_id).detail, '找不到該項目');
    assert.equal(byId(syncRes.request_id).action, 'sync_policy');
    assert.equal(byId(syncRes.request_id).ok, true);

    // Admin results NEVER go to Discord (no message POST/PATCH/DELETE at all).
    const discordWrites = d.calls.filter(
      (c) => c.url.startsWith('https://discord.com/api/v10/channels/') && /\/messages(\/\d+)?$/.test(new URL(c.url).pathname),
    );
    assert.equal(discordWrites.length, 0, 'no Discord writes for admin results');
    for (const w of discordWrites) assert.ok(!JSON.stringify(w.body ?? '').includes('雲端記憶'));

    // pending map cleaned: a redelivered same request id would have action null; not needed here.
  } finally {
    await d.close();
  }
});

// ---------------------------------------------------------------- SQLite memories + IPC validation

test('v3 memories SQLite: CRUD, scope/status filters, counts, and persistence across reopen', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'musecord.db');
  let store = new Store(file);
  try {
    const ts = '2026-01-01T00:00:00.000Z';
    const mk = (id: string, scope: 'owner_private' | 'guild_safe', content: string, source: 'manual' | 'discord_cmd' | 'proposed', status: 'approved' | 'pending' | 'disabled') =>
      store.createMemory({ id, scope, content, source, status, created_at: ts, updated_at: ts });
    const a = mk('m-a', 'owner_private', '私密 A', 'manual', 'approved');
    const b = mk('m-b', 'guild_safe', '公開 B', 'discord_cmd', 'approved');
    const c = mk('m-c', 'guild_safe', '待審 C', 'proposed', 'pending');
    const d = mk('m-d', 'owner_private', '停用 D', 'manual', 'disabled');
    assert.deepEqual(a, { id: 'm-a', scope: 'owner_private', content: '私密 A', source: 'manual', status: 'approved', created_at: ts, updated_at: ts });
    assert.equal(store.getMemory('m-a')?.content, '私密 A');
    assert.equal(store.getMemory('nope'), null);
    assert.equal(store.countMemories(), 4);
    assert.equal(store.countMemories('approved'), 2);
    assert.equal(store.countMemories('pending'), 1);
    assert.equal(store.countMemories('disabled'), 1);
    assert.deepEqual(store.listMemories({ scope: 'guild_safe' }).map((m) => m.id).sort(), ['m-b', 'm-c']);
    assert.deepEqual(store.listMemories({ scope: 'guild_safe', status: 'approved' }).map((m) => m.id), ['m-b']);
    assert.deepEqual(store.listMemories({ status: 'disabled' }).map((m) => m.id), ['m-d']);
    assert.equal(store.listMemories({ limit: 2 }).length, 2);
    assert.equal(store.listMemories().length, 4);

    const upd = store.updateMemory('m-c', { status: 'approved', content: '核准 C', scope: 'owner_private' })!;
    assert.equal(upd.status, 'approved');
    assert.equal(upd.content, '核准 C');
    assert.equal(upd.scope, 'owner_private');
    assert.equal(upd.source, 'proposed', 'source is not changed by updateMemory');
    assert.equal(upd.created_at, ts);
    assert.ok(upd.updated_at >= ts);
    assert.equal(store.updateMemory('missing', { content: 'x' }), null);
    assert.equal(store.deleteMemory('m-d'), true);
    assert.equal(store.deleteMemory('m-d'), false);
    assert.equal(store.getMemory('m-d'), null);
    assert.equal(store.countMemories(), 3);
    // b and c remain; ids still unique
    assert.ok(b.id && c.id && d.id);
  } finally {
    store.close();
  }
  // reopening the same file keeps the memories
  store = new Store(file);
  try {
    assert.equal(store.countMemories(), 3);
    assert.equal(store.getMemory('m-c')?.content, '核准 C');
    assert.deepEqual(store.listMemories({ scope: 'owner_private', status: 'approved' }).map((m) => m.id).sort(), ['m-a', 'm-c']);
  } finally {
    store.close();
  }
});

test('v3 memory IPC: list/create/update/delete validation, max_entries, pending approval via update, status counts', async () => {
  const d = await createDaemon({ configPatch: { memory: { max_entries: 2 } } });
  const invalid = async (p: Promise<unknown>, re?: RegExp) => {
    await assert.rejects(p, (e: any) => {
      assert.equal(e.code, 'invalid_params', `expected invalid_params, got ${e.code}: ${e.message}`);
      if (re) assert.match(e.message, re);
      return true;
    });
  };
  try {
    assert.deepEqual(d.daemon.memoryList({}), { entries: [] });
    const m1 = d.daemon.memoryCreate({ scope: 'owner_private', content: '  M1  ' });
    assert.equal(m1.content, 'M1');
    assert.equal(m1.scope, 'owner_private');
    assert.equal(m1.source, 'manual');
    assert.equal(m1.status, 'approved');
    assert.match(m1.id, /^[0-9a-f-]{36}$/);
    const m2 = d.daemon.memoryCreate({ scope: 'guild_safe', content: 'M2', status: 'pending' });
    assert.equal(m2.status, 'pending');
    assert.deepEqual(d.daemon.status().memory, { write_policy: 'owner_dm_only', locked: false, approved_count: 1, pending_count: 1 });

    // max_entries enforced (approved + pending; disabled entries do not take a slot)
    await invalid(Promise.resolve().then(() => d.daemon.memoryCreate({ scope: 'owner_private', content: 'M3' })), /已滿/);

    // list filters
    assert.deepEqual(d.daemon.memoryList({ scope: 'guild_safe' }).entries.map((m) => m.id), [m2.id]);
    assert.deepEqual(d.daemon.memoryList({ status: 'pending' }).entries.map((m) => m.id), [m2.id]);
    assert.deepEqual(d.daemon.memoryList({ scope: 'owner_private', status: 'approved' }).entries.map((m) => m.id), [m1.id]);
    await invalid(Promise.resolve().then(() => d.daemon.memoryList({ scope: 'public' })), /scope|範圍/);
    await invalid(Promise.resolve().then(() => d.daemon.memoryList({ status: 'deleted' })), /狀態/);

    // validation on create
    for (const params of [
      { scope: 'public', content: 'x' },
      { scope: 'owner_private' },
      { scope: 'owner_private', content: '   ' },
      { scope: 'owner_private', content: 42 },
      { scope: 'owner_private', content: '字'.repeat(501) },
      { scope: 'owner_private', content: 'x', status: 'unknown' },
    ]) {
      await invalid(Promise.resolve().then(() => d.daemon.memoryCreate(params as Record<string, unknown>)));
    }
    assert.equal(d.store.countMemories(), 2, 'invalid creations did not add rows');

    // approve pending via update + edit content/scope
    const approved = d.daemon.memoryUpdate({ id: m2.id, status: 'approved' });
    assert.equal(approved.status, 'approved');
    assert.equal(approved.updated_at >= m2.updated_at, true);
    let st = d.daemon.status().memory;
    assert.equal(st.approved_count, 2);
    assert.equal(st.pending_count, 0);
    const edited = d.daemon.memoryUpdate({ id: m1.id, content: 'M1 updated', scope: 'guild_safe' });
    assert.equal(edited.content, 'M1 updated');
    assert.equal(edited.scope, 'guild_safe');
    assert.equal(d.store.getMemory(m1.id)?.content, 'M1 updated');

    // update validation
    await invalid(Promise.resolve().then(() => d.daemon.memoryUpdate({})), /id/);
    await invalid(Promise.resolve().then(() => d.daemon.memoryUpdate({ id: '00000000-0000-0000-0000-000000000000', content: 'x' })), /找不到/);
    await invalid(Promise.resolve().then(() => d.daemon.memoryUpdate({ id: m1.id, content: '   ' })), /不可為空白/);
    await invalid(Promise.resolve().then(() => d.daemon.memoryUpdate({ id: m1.id, content: 'x'.repeat(501) })), /500/);
    await invalid(Promise.resolve().then(() => d.daemon.memoryUpdate({ id: m1.id, status: 'bad' })), /狀態/);
    await invalid(Promise.resolve().then(() => d.daemon.memoryUpdate({ id: m1.id, scope: 'nope' })), /範圍/);
    assert.equal(d.store.getMemory(m1.id)?.content, 'M1 updated', 'failed updates did not persist');

    // delete validation + capacity freed
    await invalid(Promise.resolve().then(() => d.daemon.memoryDelete({})), /id/);
    await invalid(Promise.resolve().then(() => d.daemon.memoryDelete({ id: 'no-such-id' })), /找不到/);
    assert.deepEqual(d.daemon.memoryDelete({ id: m1.id }), { ok: true });
    assert.equal(d.store.getMemory(m1.id), null);
    await invalid(Promise.resolve().then(() => d.daemon.memoryDelete({ id: m1.id })), /找不到/);
    const m3 = d.daemon.memoryCreate({ scope: 'owner_private', content: 'M3 after delete' });
    assert.equal(m3.status, 'approved');
    assert.deepEqual(d.daemon.memoryList({}).entries.map((m) => m.content).sort(), ['M2', 'M3 after delete']);
    st = d.daemon.status().memory;
    assert.deepEqual(st, { write_policy: 'owner_dm_only', locked: false, approved_count: 2, pending_count: 0 });
  } finally {
    await d.close();
  }
});

// ---------------------------------------------------------------- Discord memory commands

async function commandReply(d: Awaited<ReturnType<typeof createDaemon>>, sourceId: string): Promise<string> {
  await waitFor(
    () => d.posted.some((p) => p.body?.message_reference?.message_id === sourceId),
    `command reply for ${sourceId}`,
  );
  return d.posted.filter((p) => p.body?.message_reference?.message_id === sourceId).at(-1)!.body.content as string;
}

test('v3 memory commands: owner DM `!記住` saves approved owner_private; `!記憶` lists; `!忘記` deletes by keyword and id prefix', async () => {
  const d = await createDaemon({ configPatch: { progress: { discord_placeholder: false } } });
  try {
    d.send(message({ id: '797000000000000001', guild_id: undefined, mentions: [], content: '！記住 我喜歡喝無糖綠茶' }));
    let reply = await commandReply(d, '797000000000000001');
    await waitFor(() => d.store.countMemories() === 1, 'first memory saved');
    let mem = d.store.listMemories()[0]!;
    assert.equal(mem.scope, 'owner_private');
    assert.equal(mem.content, '我喜歡喝無糖綠茶');
    assert.equal(mem.source, 'discord_cmd');
    assert.equal(mem.status, 'approved');
    assert.match(reply, /已記住/);
    assert.match(reply, /私訊專用/);
    assert.ok(reply.includes(mem.id.slice(0, 8)));

    d.send(message({ id: '797000000000000002', guild_id: undefined, mentions: [], content: '!記住 我也喜歡貓咪' }));
    await commandReply(d, '797000000000000002');
    await waitFor(() => d.store.countMemories() === 2, 'second memory saved');
    const first = d.store.listMemories().find((m) => m.content === '我喜歡喝無糖綠茶')!;
    assert.equal(first.scope, 'owner_private');

    // full-width command normalization lists everything in DM
    d.send(message({ id: '797000000000000003', guild_id: undefined, mentions: [], content: '！記憶' }));
    reply = await commandReply(d, '797000000000000003');
    assert.match(reply, /已啟用的記憶（2 筆）/);
    assert.ok(reply.includes('我喜歡喝無糖綠茶'));
    assert.ok(reply.includes('我也喜歡貓咪'));
    assert.ok(reply.includes(first.id.slice(0, 8)));
    assert.match(reply, /私訊專用/);

    // ambiguous keyword (matches 2): nothing is deleted, ids are listed instead (SPEC v3.2 §3.2)
    d.send(message({ id: '797000000000000009', guild_id: undefined, mentions: [], content: '!忘記 喜歡' }));
    reply = await commandReply(d, '797000000000000009');
    assert.match(reply, /符合的記憶有 2 筆/);
    assert.ok(reply.includes(first.id.slice(0, 8)));
    assert.ok(!reply.includes('無糖綠茶'), 'ids only, never contents');
    assert.equal(d.store.countMemories(), 2);

    // forget by unique keyword: echoes the id only
    const cat = d.store.listMemories().find((m) => m.content === '我也喜歡貓咪')!;
    d.send(message({ id: '797000000000000004', guild_id: undefined, mentions: [], content: '!忘記 貓咪' }));
    reply = await commandReply(d, '797000000000000004');
    assert.match(reply, /已忘記記憶/);
    assert.ok(reply.includes(cat.id.slice(0, 8)));
    assert.ok(!reply.includes('貓咪'), 'deletion confirmation never echoes content');
    assert.equal(d.store.countMemories(), 1);
    assert.equal(d.store.getMemory(first.id)?.content, '我喜歡喝無糖綠茶');

    // forget by id prefix
    d.send(message({ id: '797000000000000005', guild_id: undefined, mentions: [], content: `!忘記 ${first.id.slice(0, 8)}` }));
    reply = await commandReply(d, '797000000000000005');
    assert.match(reply, /已忘記記憶/);
    assert.equal(d.store.countMemories(), 0);

    // not found / missing argument
    d.send(message({ id: '797000000000000006', guild_id: undefined, mentions: [], content: '!忘記 不存在' }));
    reply = await commandReply(d, '797000000000000006');
    assert.match(reply, /找不到符合的記憶/);
    d.send(message({ id: '797000000000000007', guild_id: undefined, mentions: [], content: '!忘記' }));
    reply = await commandReply(d, '797000000000000007');
    assert.match(reply, /請提供要忘記的記憶/);
    d.send(message({ id: '797000000000000008', guild_id: undefined, mentions: [], content: '!記住' }));
    reply = await commandReply(d, '797000000000000008');
    assert.match(reply, /請輸入要記住的內容/);
    assert.equal(d.museCalls.length, 0, 'owner memory commands never call Muse');
    assert.equal(d.daemon.status().memory.approved_count, 0);
  } finally {
    await d.close();
  }
});

test('v3 memory commands: guild `!記住` requires 公開 regardless of write_policy; `!記憶`/`!忘記` in guild only see guild_safe', async () => {
  const d = await createDaemon({ configPatch: { progress: { discord_placeholder: false } } });
  try {
    d.daemon.memoryCreate({ scope: 'owner_private', content: 'PRIVATE_LIST_TOKEN' });
    d.daemon.memoryCreate({ scope: 'guild_safe', content: 'GUILD_LIST_TOKEN' });

    // without 公開 a guild write is refused (would otherwise store something private in a public place)
    d.send(message({ id: '798100000000000001', content: `<@${BOT_ID}> !記住 不該存進去的秘密` }));
    let reply = await commandReply(d, '798100000000000001');
    assert.match(reply, /!記住 公開/);
    assert.equal(d.store.countMemories(), 2);

    // SPEC v3.2 §3.1: allowWrite (owner_dm_only) only governs AI auto-writes; an explicit Owner
    // `!記住 公開` is manual management and is allowed in a guild channel.
    d.send(message({ id: '798100000000000002', content: `<@${BOT_ID}> !記住 公開 可公開的新記憶` }));
    reply = await commandReply(d, '798100000000000002');
    assert.match(reply, /已記住（公開可用/);
    const added = d.store.listMemories().find((m) => m.content === '可公開的新記憶')!;
    assert.equal(added.scope, 'guild_safe');
    assert.equal(added.source, 'discord_cmd');
    assert.equal(added.status, 'approved');
    assert.equal(d.store.countMemories(), 3);

    d.send(message({ id: '798100000000000003', content: `<@${BOT_ID}> !記憶` }));
    reply = await commandReply(d, '798100000000000003');
    assert.ok(reply.includes('GUILD_LIST_TOKEN'), 'guild_safe memory is listed in guild');
    assert.ok(reply.includes('公開可用'));
    assert.ok(!reply.includes('PRIVATE_LIST_TOKEN'), 'owner_private memory NEVER listed in a guild channel');
    assert.ok(!reply.includes('私訊專用'));
    assert.match(reply, /已啟用的記憶（2 筆）/);

    d.send(message({ id: '798100000000000004', guild_id: undefined, mentions: [], content: '!記憶' }));
    reply = await commandReply(d, '798100000000000004');
    assert.ok(reply.includes('PRIVATE_LIST_TOKEN'));
    assert.ok(reply.includes('GUILD_LIST_TOKEN'));
    assert.match(reply, /已啟用的記憶（3 筆）/);

    // owner DM writes owner_private
    d.send(message({ id: '798100000000000007', guild_id: undefined, mentions: [], content: '!記住 私密新記憶' }));
    reply = await commandReply(d, '798100000000000007');
    assert.match(reply, /已記住（私訊專用/);
    assert.equal(d.store.listMemories().find((m) => m.content === '私密新記憶')!.scope, 'owner_private');
    assert.equal(d.store.countMemories(), 4);

    // `!忘記` in guild only touches guild_safe; private memory ids/keywords are not reachable
    const priv = d.store.listMemories().find((m) => m.content === 'PRIVATE_LIST_TOKEN')!;
    d.send(message({ id: '798100000000000008', content: `<@${BOT_ID}> !忘記 ${priv.id.slice(0, 8)}` }));
    reply = await commandReply(d, '798100000000000008');
    assert.match(reply, /找不到符合的公開記憶/);
    assert.ok(d.store.getMemory(priv.id), 'owner_private memory survives a guild forget attempt');
    d.send(message({ id: '798100000000000009', content: `<@${BOT_ID}> !忘記 PRIVATE_LIST_TOKEN` }));
    reply = await commandReply(d, '798100000000000009');
    assert.match(reply, /找不到符合的公開記憶/);
    assert.ok(d.store.getMemory(priv.id));

    d.send(message({ id: '798100000000000010', content: `<@${BOT_ID}> !忘記 可公開的新記憶` }));
    reply = await commandReply(d, '798100000000000010');
    assert.match(reply, /已忘記記憶/);
    assert.ok(!reply.includes('可公開的新記憶'));
    assert.equal(d.store.listMemories().find((m) => m.content === '可公開的新記憶'), undefined);
    assert.equal(d.museCalls.length, 0, 'owner memory commands never call Muse');
  } finally {
    await d.close();
  }
});

test('v3 memory commands: `!記憶 鎖定` persists memory.locked (write_policy untouched), blocks writes and AI proposals, survives restart, `!記憶 解鎖` restores', async () => {
  const d = await createDaemon({
    configPatch: { memory: { write_policy: 'owner_only' }, progress: { discord_placeholder: false } },
    muse: () => ({ text: 'AI 回覆', memoryProposals: [{ scope: 'owner_private', content: '不該通過的提議' }] }),
  });
  try {
    d.send(message({ id: '798200000000000001', guild_id: undefined, mentions: [], content: '!記住 鎖定前' }));
    await commandReply(d, '798200000000000001');
    assert.equal(d.store.countMemories(), 1);

    d.send(message({ id: '798200000000000002', content: `<@${BOT_ID}> !記憶 鎖定` }));
    let reply = await commandReply(d, '798200000000000002');
    assert.match(reply, /已鎖定/);
    assert.equal(d.config.get().memory.locked, true);
    assert.equal(d.config.get().memory.write_policy, 'owner_only', 'lock never overwrites write_policy');
    assert.equal(d.daemon.status().memory.locked, true);

    // the lock is persisted: a fresh ConfigStore (= App restart) still sees it and the original policy
    const reloaded = new ConfigStore(d.dir).get().memory;
    assert.equal(reloaded.locked, true);
    assert.equal(reloaded.write_policy, 'owner_only');

    // writes from DM and guild are refused while locked
    d.send(message({ id: '798200000000000003', guild_id: undefined, mentions: [], content: '!記住 鎖定後' }));
    reply = await commandReply(d, '798200000000000003');
    assert.match(reply, /已鎖定/);
    d.send(message({ id: '798200000000000004', content: `<@${BOT_ID}> !記住 公開 鎖定後公開` }));
    reply = await commandReply(d, '798200000000000004');
    assert.match(reply, /已鎖定/);
    assert.equal(d.store.countMemories(), 1);

    // AI proposal from owner DM is ignored while locked, and the policy sent to Muse is readonly
    d.send(message({ id: '798200000000000005', guild_id: undefined, mentions: [], content: '一般聊天' }));
    await waitFor(() => d.posted.some((p) => p.body?.message_reference?.message_id === '798200000000000005'), 'AI reply while locked');
    await sleep(30);
    assert.equal(d.store.countMemories(), 1, 'lock blocks AI proposals');
    const policy = (d.daemon as any).memory.buildPolicy({ trustScope: 'owner', visibility: 'dm', guildId: null });
    assert.equal(policy.writeMode, 'readonly', 'effective write mode while locked');
    assert.equal(policy.allowWrite, false);

    d.send(message({ id: '798200000000000006', guild_id: undefined, mentions: [], content: '!記憶 鎖定' }));
    reply = await commandReply(d, '798200000000000006');
    assert.match(reply, /已經是鎖定/);

    d.send(message({ id: '798200000000000007', guild_id: undefined, mentions: [], content: '!記憶 解鎖' }));
    reply = await commandReply(d, '798200000000000007');
    assert.match(reply, /維持 owner_only/);
    assert.equal(d.config.get().memory.locked, false);
    assert.equal(d.config.get().memory.write_policy, 'owner_only');

    d.send(message({ id: '798200000000000008', content: `<@${BOT_ID}> !記住 公開 解鎖後公開` }));
    reply = await commandReply(d, '798200000000000008');
    assert.match(reply, /已記住（公開可用/);
    assert.equal(d.store.countMemories(), 2);
    const publicMem = d.store.listMemories().find((m) => m.content === '解鎖後公開')!;
    assert.equal(publicMem.scope, 'guild_safe');
  } finally {
    await d.close();
  }
});

test('v3 memory commands: friend/public `!記憶` `!記住` `!忘記` are normal AI chat and never alter memories or policy', async () => {
  const d = await createDaemon({
    configPatch: {
      progress: { discord_placeholder: false },
      access: {
        friends: { enabled: true, user_ids: [FRIEND_ID] },
        public_channels: { enabled: true, channel_ids: [PUBLIC_CH] },
        user_cooldown_seconds: 0,
        channel_cooldown_seconds: 0,
      },
    },
    muse: () => ({ text: 'AI:一般回覆' }),
  });
  try {
    const seeded = d.daemon.memoryCreate({ scope: 'guild_safe', content: 'KEEP_ME' });
    const before = d.config.get().memory;

    const msgs = [
      { id: '798300000000000001', author: { id: FRIEND_ID, username: 'friend' }, content: `<@${BOT_ID}> !記住 朋友亂寫` },
      { id: '798300000000000002', author: { id: FRIEND_ID, username: 'friend' }, content: `<@${BOT_ID}> !忘記 KEEP_ME` },
      { id: '798300000000000003', author: { id: STRANGER_ID, username: 'public' }, channel_id: PUBLIC_CH, content: `<@${BOT_ID}> !記憶 鎖定` },
      { id: '798300000000000004', author: { id: STRANGER_ID, username: 'public' }, channel_id: PUBLIC_CH, content: `<@${BOT_ID}> !記憶` },
    ];
    for (const m of msgs) d.send(message(m));
    await d.daemon.idle();
    await waitFor(
      () => msgs.every((m) => d.posted.some((p) => p.body?.message_reference?.message_id === m.id)),
      'all non-owner commands answered by AI',
    );

    assert.equal(d.museCalls.length, 4, 'each non-owner command reached the AI');
    const expectedContents = ['!記住 朋友亂寫', '!忘記 KEEP_ME', '!記憶 鎖定', '!記憶'];
    const actualContents = d.museCalls.map((c) => c.messages.at(-1).content);
    assert.deepEqual(actualContents, expectedContents, 'commands are forwarded verbatim as normal chat');
    for (const c of d.museCalls) {
      const payload = c; // openai_chat: check no memory entries injected for non-owners
      const joined = payload.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content).join('\n');
      assert.ok(!joined.includes('KEEP_ME'), 'non-owner never receives memory entries');
    }
    for (const m of msgs) {
      const reply = d.posted.filter((p) => p.body?.message_reference?.message_id === m.id).at(-1)!;
      assert.equal(reply.body.content, 'AI:一般回覆');
    }
    assert.deepEqual(d.store.listMemories().map((m) => m.id), [seeded.id], 'no memory created or deleted');
    assert.equal(d.store.getMemory(seeded.id)?.content, 'KEEP_ME');
    assert.deepEqual(d.config.get().memory, before, 'write policy untouched');
    assert.equal(d.config.get().memory.write_policy, 'owner_dm_only');
  } finally {
    await d.close();
  }
});

// ---------------------------------------------------------------- SPEC v3.2 review-fix regressions

async function relayDeliver(d: Awaited<ReturnType<typeof createDaemon>>, relay: ReturnType<typeof makeRelayHarness>, sourceId: string) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    (d.daemon as any).relay.kick();
    const claimed = relay.hub.museClaim({ max: 10 }).messages as any[];
    if (claimed.some((m) => m.messageId === sourceId)) return;
    await sleep(20);
  }
  throw new Error(`relay never received ${sourceId}`);
}

test('v3.2 fix: a reply blocked by the privacy gate never executes its tool_calls (relay mode)', async () => {
  const relay = makeRelayHarness();
  const d = await createDaemon({
    configPatch: { muse: { kind: 'relay' }, relay: { url: RELAY_URL, poll_interval_ms: 1000 } },
    secrets: { relay_daemon_token: RELAY_DAEMON_TOKEN },
    keywords: ['王小明'],
    fetchExtra: relay.fetchHandler,
  });
  let toolRuns = 0;
  (d.daemon as any).executeMusicTools = async () => {
    toolRuns++;
    return { details: [], notices: [] };
  };
  try {
    const SRC = '796500000000000001';
    d.send(message({ id: SRC, content: `<@${BOT_ID}> 放首歌` }));
    await relayDeliver(d, relay, SRC);
    const r = await relay.muse('/muse/reply', {
      source_message_id: SRC,
      content: '王小明說要聽這首',
      tool_calls: [{ name: 'music.play', args: { query: '晴天' } }],
    });
    assert.equal(r.status, 200);
    (d.daemon as any).relay.kick();
    await waitFor(() => d.store.getReplies(SRC)[0]?.status === 'blocked_privacy', 'reply hard-blocked');
    await sleep(30);
    assert.equal(toolRuns, 0, 'tool_calls must not run when the reply is privacy-blocked');
    const everything = JSON.stringify([...d.posted, ...d.patched]);
    assert.ok(!everything.includes('王小明'));
  } finally {
    await d.close();
  }
});

test('v3.2 fix: a clean reply still executes its tool_calls before replying (relay mode)', async () => {
  const relay = makeRelayHarness();
  const d = await createDaemon({
    configPatch: { muse: { kind: 'relay' }, relay: { url: RELAY_URL, poll_interval_ms: 1000 } },
    secrets: { relay_daemon_token: RELAY_DAEMON_TOKEN },
    fetchExtra: relay.fetchHandler,
  });
  let toolRuns = 0;
  (d.daemon as any).executeMusicTools = async () => {
    toolRuns++;
    return { details: [], notices: [] };
  };
  try {
    const SRC = '796500000000000002';
    d.send(message({ id: SRC, content: `<@${BOT_ID}> 放首歌` }));
    await relayDeliver(d, relay, SRC);
    const rr = await relay.muse('/muse/reply', { source_message_id: SRC, content: '幫你點晴天', tool_calls: [{ name: 'music.play', args: { query: '晴天' } }] });
    assert.equal(rr.status, 200, JSON.stringify(rr.body));
    (d.daemon as any).relay.kick();
    await waitFor(() => d.store.getReplies(SRC)[0]?.status === 'sent', 'reply sent');
    assert.equal(toolRuns, 1);
  } finally {
    await d.close();
  }
});

test('v3.2 fix: relay memory_proposals are kept only for Owner DM under owner_dm_only, dropped for guild messages', async () => {
  const relay = makeRelayHarness();
  const d = await createDaemon({
    configPatch: { muse: { kind: 'relay' }, relay: { url: RELAY_URL, poll_interval_ms: 1000 } },
    secrets: { relay_daemon_token: RELAY_DAEMON_TOKEN },
    fetchExtra: relay.fetchHandler,
  });
  try {
    const DM = '796500000000000003';
    const G = '796500000000000004';
    d.send(message({ id: DM, guild_id: undefined, mentions: [], content: '我最近迷上綠茶' }));
    d.send(message({ id: G, content: `<@${BOT_ID}> 我最近迷上咖啡` }));
    await relayDeliver(d, relay, DM);
    await relayDeliver(d, relay, G).catch(() => undefined); // may already be claimed in the same batch
    await relay.muse('/muse/reply', { source_message_id: DM, content: '記下來了', memory_proposals: [{ content: '喜歡綠茶', scope_hint: 'guild_safe' }] });
    await relay.muse('/muse/reply', { source_message_id: G, content: '咖啡很棒', memory_proposals: [{ content: '喜歡咖啡' }] });
    (d.daemon as any).relay.kick();
    await waitFor(() => d.store.getReplies(DM)[0]?.status === 'sent' && d.store.getReplies(G)[0]?.status === 'sent', 'both replies sent');
    const mems = d.store.listMemories();
    assert.deepEqual(mems.map((m) => [m.content, m.status, m.source]), [['喜歡綠茶', 'pending', 'proposed']]);
    assert.ok(!mems.some((m) => m.content === '喜歡咖啡'), 'guild proposal dropped (allowWrite=false)');
  } finally {
    await d.close();
  }
});

test('v3.2 fix: final_reply_mode=repost POSTs a pinging reply and deletes the placeholder', async () => {
  const d = await createDaemon({
    configPatch: { progress: { final_reply_mode: 'repost' } },
    muse: () => ({ text: 'REPOST_FINAL' }),
  });
  try {
    const SRC = '796500000000000005';
    d.send(message({ id: SRC, guild_id: undefined, mentions: [], content: '嗨' }));
    await waitFor(() => d.posted.some((p) => p.body?.content === 'REPOST_FINAL'), 'final reply posted');
    const placeholder = d.posted.find((p) => p.body?.content !== 'REPOST_FINAL')!;
    assert.equal(placeholder.body.allowed_mentions.replied_user, false, 'placeholder never pings');
    const final = d.posted.find((p) => p.body?.content === 'REPOST_FINAL')!;
    assert.equal(final.body.allowed_mentions.replied_user, true, 'repost pings the sender');
    assert.equal(final.body.message_reference.message_id, SRC);
    await waitFor(() => d.deleted.some((x) => x.id === placeholder.id), 'placeholder deleted');
    assert.ok(!d.patched.some((p) => p.body?.content === 'REPOST_FINAL'), 'repost mode never edits the final text in');
  } finally {
    await d.close();
  }
});

test('v3.2 fix: PATCH 403 on the placeholder degrades the final reply to a normal POST', async () => {
  const d = await createDaemon({
    muse: () => ({ text: 'FORBIDDEN_FALLBACK' }),
    fetchExtra: (call) =>
      String(call.init.method ?? '').toUpperCase() === 'PATCH' && /\/messages\/\d+$/.test(new URL(call.url).pathname)
        ? json(403, { code: 50001, message: 'Missing Access' })
        : undefined,
  });
  try {
    const SRC = '796500000000000006';
    d.send(message({ id: SRC, guild_id: undefined, mentions: [], content: '嗨' }));
    await waitFor(() => d.posted.some((p) => p.body?.content === 'FORBIDDEN_FALLBACK'), 'fallback POST');
    assert.equal(d.store.getReplies(SRC)[0]!.status, 'sent');
  } finally {
    await d.close();
  }
});

test('v3.2 fix: an old Worker without /daemon/admin yields a clear "update the Worker" error', async () => {
  const d = await createDaemon({
    configPatch: { muse: { kind: 'relay' }, relay: { url: RELAY_URL, poll_interval_ms: 60000 } },
    secrets: { relay_daemon_token: RELAY_DAEMON_TOKEN },
    fetchExtra: (call) => (call.url.startsWith(RELAY_URL) ? json(404, { error: 'not_found' }) : undefined),
  });
  try {
    await assert.rejects(d.daemon.memoryCloudAction({ action: 'list' }), /Worker 版本過舊/);
  } finally {
    await d.close();
  }
});
