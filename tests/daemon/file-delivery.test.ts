import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { ConfigError, ConfigStore, DEFAULT_CONFIG, mergeConfig } from '../../sidecar/daemon/src/config.ts';
import { Daemon } from '../../sidecar/daemon/src/daemon.ts';
import { Store } from '../../sidecar/daemon/src/db.ts';
import { deliveryErrorLabel } from '../../src/deliveryErrors.ts';
import { DiscordRest } from '../../sidecar/daemon/src/discord-rest.ts';
import { FileLogger, MemoryLogger } from '../../sidecar/daemon/src/logger.ts';
import {
  BOT_ID, CHANNEL_ID, FAKE_API_TOKEN, FAKE_BOT_TOKEN, fakeFetch, GUILD_ID, json, message, OWNER_ID, scanDir, socketFactory, STRANGER_ID, tmpDir,
  type FetchCall,
} from './helpers.ts';

const RELAY = 'https://musecord-relay.example.test';
const D = 'd'.repeat(64);
const DM_CHANNEL = '610000000000000006';
const OWNER_DM = '620000000000000006';
const ID = '774000000000000001';
const TERMS = { max_files: 5, max_total_bytes: 20_971_520, extensions: null, work_minutes: 30 };
const DONE_TEXT = '📬 檔案已私訊給你。';
const FAILED_TEXT = '⚠️ 檔案傳送失敗，請再說一次。';
const UNKNOWN_TEXT = '⚠️ 不確定檔案有沒有送到，請先看私訊；沒收到的話請再說一次。';
const DECLINED_TEXT = '這份檔案沒有送出。';
const BLOCKED_TEXT = '⚠️ 這份檔案可能含有私人資訊，已自動攔下，沒有送出。';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const ownerDm = (over: Record<string, unknown> = {}) => message({ id: ID, guild_id: undefined, channel_id: OWNER_DM, mentions: [], content: '做一份 PDF', ...over });
const later = () => { let go!: () => void; const wait = new Promise<void>((r) => (go = r)); return { wait, go }; };

interface Sent { channel: string; payload: any; files: Array<{ name: string; data: Buffer }> }

async function parseForm(call: FetchCall): Promise<Sent> {
  const form = call.init.body as FormData;
  const files: Sent['files'] = [];
  for (let n = 0; form.has(`files[${n}]`); n++) {
    const f = form.get(`files[${n}]`) as File;
    files.push({ name: f.name, data: Buffer.from(await f.arrayBuffer()) });
  }
  assert.equal([...(form as any).keys()].length, files.length + 1, 'only payload_json and files[n]');
  return { channel: /channels\/(\d+)\//.exec(call.url)![1]!, payload: JSON.parse(String(form.get('payload_json'))), files };
}

interface Opts {
  enabled?: boolean;
  features?: string[];
  config?: Record<string, unknown>;
  placeholder?: boolean;
  keywords?: string[];
  /** Reuse the data of an earlier daemon: a restart. */
  from?: { dir: string; store: Store; outbox: any[]; blobs: Map<string, Uint8Array> };
  /** The file check; without it nothing is ever found. */
  scan?: (files: Array<{ name: string; data: Uint8Array }>, keywords: readonly string[], opts?: { totalTimeoutMs?: number; signal?: AbortSignal }) => Promise<any>;
  scanLimits?: { owner: number; guest: number };
  onHealth?: () => Response | Promise<Response>;
  onFile?: (id: string, signal: AbortSignal) => Response | undefined | Promise<Response | undefined>;
  onOpenDm?: () => Response | Promise<Response>;
  onForm?: () => Response | Promise<Response>;
  onEdit?: (text: string) => Response | undefined | Promise<Response | undefined>;
  onDelete?: () => Response | undefined;
  /** Text messages, including the progress message. */
  onPost?: (text: string) => Response | undefined | Promise<Response | undefined>;
}

/** Real daemon; the relay is faked from the plan's Shared contract, Discord from its API. */
async function setup(opts: Opts = {}) {
  const dir = opts.from?.dir ?? tmpDir();
  const store = opts.from?.store ?? new Store(path.join(dir, 'musecord.db'));
  const outbox = opts.from?.outbox ?? [];
  const blobs = opts.from?.blobs ?? new Map<string, Uint8Array>();
  const config = new ConfigStore(dir);
  if (!opts.from) {
    config.set({
      allowed_guild_id: GUILD_ID, trusted_sender_ids: [OWNER_ID], muse: { kind: 'relay' },
      progress: { discord_placeholder: opts.placeholder ?? true },
      relay: { url: RELAY, poll_interval_ms: 1000, files: { enabled: opts.enabled ?? true } }, ...opts.config,
    });
  }
  const inbox: any[] = [];
  const done: string[] = [];
  const downloads: string[] = [];
  const forms: FetchCall[] = [];
  const state = { ack: true };
  let mid = 960000000000000000n;
  const f = fakeFetch(async (c) => {
    const u = new URL(c.url);
    if (c.url.startsWith(RELAY)) {
      assert.equal((c.init.headers as Record<string, string>).Authorization, `Bearer ${D}`);
      switch (u.pathname) {
        case '/daemon/inbox':
          inbox.push(...c.body.messages);
          return json(200, { accepted: c.body.messages.map((m: any) => m.messageId), duplicates: [], rejected: [] });
        case '/daemon/outbox': return json(200, { items: outbox });
        case '/daemon/outbox/ack':
          if (state.ack) outbox.splice(0, outbox.length, ...outbox.filter((i) => !c.body.ids.includes(i.id)));
          return json(200, { ok: true });
        case '/daemon/health': return opts.onHealth?.() ?? json(200, { ok: true, features: opts.features ?? ['progress', 'file_delivery'] });
        case '/daemon/file': {
          const id = u.searchParams.get('id')!;
          downloads.push(id);
          const custom = await opts.onFile?.(id, c.init.signal!);
          if (custom) return custom;
          const b = blobs.get(id);
          return b ? new Response(b as BodyInit, { status: 200, headers: { 'content-type': 'application/octet-stream' } }) : json(404, { error: 'not found' });
        }
        case '/daemon/files/done':
          done.push(c.body.source_message_id);
          return json(200, { ok: true, deleted: 1 });
      }
      return json(404, {});
    }
    if (u.pathname.endsWith('/users/@me/channels')) return opts.onOpenDm?.() ?? json(200, { id: DM_CHANNEL });
    if (u.pathname.endsWith('/users/@me')) return json(200, { id: BOT_ID, username: 'muse' });
    if (u.pathname.endsWith('/gateway/bot')) return json(200, { url: 'wss://gateway.discord.gg' });
    if (u.pathname.endsWith('/typing')) return new Response(null, { status: 204 });
    if (c.init.body instanceof FormData) {
      forms.push(c);
      return opts.onForm?.() ?? json(200, { id: String(mid++) });
    }
    if (c.init.method === 'PATCH') return (await opts.onEdit?.(c.body.content)) ?? json(200, { id: u.pathname.split('/').pop() });
    if (c.init.method === 'DELETE') return opts.onDelete?.() ?? new Response(null, { status: 204 });
    if (u.pathname.endsWith('/messages')) return (await opts.onPost?.(c.body.content)) ?? json(200, { id: String(mid++) });
    return json(404, {});
  });
  const events: any[] = [];
  const sf = socketFactory();
  const daemon = new Daemon({
    dataDir: dir, logger: new FileLogger({ dir: path.join(dir, 'logs'), minLevel: 'debug' }), store, config,
    emit: (event, data) => events.push({ event, data }), fetchImpl: f.fn, createSocket: sf.create, statusThrottleMs: 0, fileRetryMs: 30,
    scanFiles: opts.scan ?? (async () => ({ findings: {} })), fileScanLimits: opts.scanLimits,
  });
  await daemon.bootstrap({ secrets: { discord_bot_token: FAKE_BOT_TOKEN, local_api_token: FAKE_API_TOKEN, muse_api_key: null, relay_daemon_token: D, privacy_keywords: opts.keywords ?? [] } });
  await daemon.starting;
  const ws = sf.last();
  ws.push({ op: 10, d: { heartbeat_interval: 60_000 } });
  ws.push({ op: 0, t: 'READY', s: 1, d: { session_id: 'x', resume_gateway_url: 'wss://r.discord.gg', user: { id: BOT_ID, username: 'muse' }, guilds: [{ id: GUILD_ID }] } });
  ws.push({ op: 0, t: 'GUILD_CREATE', s: 2, d: { id: GUILD_ID } });
  let seq = 3;
  let item = 1000 * (1 + outbox.length);
  const until = async (ok: () => boolean, what: string) => {
    for (let i = 0; i < 300; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)); }
    assert.fail(`timed out: ${what}`);
  };
  const kick = () => (daemon as any).relay.kick();
  const row = (id = ID) => store.db.prepare('SELECT * FROM file_deliveries WHERE source_message_id = ?').get(id) as any;
  const s = {
    dir, store, config, daemon, outbox, blobs, inbox, done, downloads, forms, events, state, calls: f.calls, until, kick, row,
    ready: () => until(() => daemon.status().relay.files.supported !== null, 'Worker features known'),
    send: async (d: any) => {
      const n = inbox.length;
      ws.push({ op: 0, t: 'MESSAGE_CREATE', s: seq++, d });
      await until(() => inbox.length > n, 'pushed to the Worker');
    },
    push: (it: Record<string, unknown>) => { outbox.push({ id: item++, source_message_id: ID, ...it }); kick(); },
    /** Muse replied with these files (name → bytes). */
    files: (list: Array<[string, Uint8Array]>, over: Record<string, unknown> = {}) => {
      const files = list.map(([name, data]) => {
        const id = `f_${randomUUID()}`;
        blobs.set(id, data);
        return { id, name, size: data.length, sha256: sha(data) };
      });
      s.push({ type: 'reply', content: '做好了', files, ...over });
      return files;
    },
    settled: (status: string, id = ID) => until(() => row(id)?.status === status && !daemon.status().busy, `${status} (now ${row(id)?.status})`),
    /** Text messages and edits, in order. */
    said: () => f.calls.filter((c) => /discord\.com.*\/messages(\/\d+)?$/.test(c.url) && c.body?.content).map((c) => String(c.body.content)),
    deleted: () => f.calls.filter((c) => c.init.method === 'DELETE' && /\/messages\/\d+$/.test(c.url)),
    [Symbol.asyncDispose]: () => daemon.shutdown(),
  };
  return s;
}

// ---------------------------------------------------------------- config
test('config: files are off by default, merge and validate', () => {
  assert.deepEqual(DEFAULT_CONFIG.relay.files, { enabled: false, allow_guests: false, guest_approval: true, guest_daily_limit: 3, receive: false, storage: false, guest_storage: false });
  let c = mergeConfig(DEFAULT_CONFIG, { relay: { url: RELAY, files: { enabled: true, extra: 1 } } });
  assert.deepEqual(c.relay.files, { enabled: true, allow_guests: false, guest_approval: true, guest_daily_limit: 3, receive: false, storage: false, guest_storage: false }, 'a v0.6.0 file: guests stay off');
  assert.deepEqual(mergeConfig(c, { relay: { files: { allow_guests: true, guest_approval: false, guest_daily_limit: 20 } } }).relay.files, { enabled: true, allow_guests: true, guest_approval: false, guest_daily_limit: 20, receive: false, storage: false, guest_storage: false });
  c = mergeConfig(c, { relay: { poll_interval_ms: 5000, fallback: { daily_limit: 5 } } });
  assert.equal(c.relay.files.enabled, true, 'other relay settings leave it alone');
  assert.equal(mergeConfig(c, { relay: { files: { enabled: false } } }).relay.fallback.daily_limit, 5);
  assert.equal(mergeConfig(DEFAULT_CONFIG, { relay: { url: RELAY, poll_interval_ms: 3000 } }).relay.files.enabled, false, 'v0.5.0 files load unchanged');
  for (const files of [
    { enabled: 'yes' }, { enabled: 1 }, { enabled: null }, [], null, true, { allow_guests: 1 }, { guest_approval: 'no' }, { guest_approval: null },
    { guest_daily_limit: 0 }, { guest_daily_limit: 21 }, { guest_daily_limit: 1.5 }, { guest_daily_limit: '3' }, { receive: 1 }, { receive: null }, { storage: 'on' }, { guest_storage: 1 },
  ]) {
    assert.throws(() => mergeConfig(DEFAULT_CONFIG, { relay: { files } }), ConfigError, JSON.stringify(files));
  }
});

// ---------------------------------------------------------------- who gets the field
test('daemon: fileDelivery is attached only when allowed', async () => {
  const plain = async (opts: Opts, msg = message({ id: ID })) => {
    await using s = await setup(opts);
    await s.until(() => s.daemon.status().relay.ok === true, 'first sync');
    if (opts.enabled !== false) await s.ready();
    await s.send(msg);
    return s.inbox[0];
  };
  const v050 = ['messageId', 'channelId', 'guildId', 'authorId', 'authorDisplayName', 'isDM', 'trustScope', 'conversationKey', 'content', 'timestamp', 'persona', 'visibility', 'privacyContext', 'memoryPolicy'];
  assert.deepEqual(Object.keys(await plain({ enabled: false })), v050, 'switch off: nothing new is sent');
  assert.equal('fileDelivery' in (await plain({ features: ['progress'] })), false, 'old Worker');
  assert.deepEqual((await plain({})).fileDelivery, TERMS, 'Owner in a server');
  assert.deepEqual((await plain({}, ownerDm())).fileDelivery, TERMS, 'Owner in a DM');
  assert.deepEqual((await plain({}, message({ id: ID, content: `<@${BOT_ID}> !私密 做一份 PDF` }))).fileDelivery, TERMS, '!私密 is fine');
  const guest = await plain(
    { config: { access: { public_channels: { enabled: true, channel_ids: [CHANNEL_ID] } } } },
    message({ id: ID, author: { id: STRANGER_ID, username: 'x' } }),
  );
  assert.equal(guest.trustScope, 'public');
  assert.equal('fileDelivery' in guest, false, 'guest');
  const collab = await plain(
    { features: ['file_delivery', 'friend_fallback', 'friend_collab'], config: { relay: { url: RELAY, poll_interval_ms: 1000, files: { enabled: true }, fallback: { enabled: true } } } },
    message({ id: ID, content: `<@${BOT_ID}> !協作 做一份 PDF` }),
  );
  assert.ok(collab.collab);
  assert.equal('fileDelivery' in collab, false, '!協作: this Worker would drop the terms without a word');
  const collabFiles = await plain(
    { features: ['file_delivery', 'friend_fallback', 'friend_collab', 'file_collab'], config: { relay: { url: RELAY, poll_interval_ms: 1000, files: { enabled: true }, fallback: { enabled: true } } } },
    message({ id: ID, content: `<@${BOT_ID}> !協作 做一份 PDF` }),
  );
  assert.deepEqual(collabFiles.fileDelivery, TERMS, '!協作: the Worker narrows them when it merges the answers');
  const noFiles = await plain(
    { enabled: false, features: ['file_delivery', 'friend_fallback', 'friend_collab'], config: { relay: { url: RELAY, poll_interval_ms: 1000, files: { enabled: false }, fallback: { enabled: true } } } },
    message({ id: ID, content: `<@${BOT_ID}> !協作 做一份 PDF` }),
  );
  assert.deepEqual(Object.keys(noFiles), [...v050, 'collab'], '!協作 with files off');
});

test('daemon: fileDelivery waits until the Worker is known to support it, and again after the Worker changes', async () => {
  const gate = later();
  await using s = await setup({ onHealth: async () => { await gate.wait; return json(200, { features: ['file_delivery'] }); } });
  await s.send(message({ id: ID }));
  assert.equal('fileDelivery' in s.inbox[0], false);
  assert.equal(s.daemon.status().relay.files.supported, null);
  gate.go();
  await s.ready();
  await s.send(message({ id: '774000000000000002' }));
  assert.deepEqual(s.inbox[1].fileDelivery, TERMS);
  await s.daemon.setConfig({ config: { relay: { url: 'https://other.example.test' } } });
  assert.equal(s.daemon.status().relay.files.supported, null, 'a different Worker has to be asked first');
});

// ---------------------------------------------------------------- Discord REST
test('rest: file message is one multipart request', async () => {
  const f = fakeFetch(() => json(200, { id: '9' }));
  const rest = new DiscordRest({ getToken: () => FAKE_BOT_TOKEN, logger: new MemoryLogger(), fetchImpl: f.fn });
  const a = randomBytes(3000), b = randomBytes(10);
  const files = [{ name: '行程表 🗾 #1.pdf', data: a }, { name: 'a&b 100%.txt', data: b }];
  assert.deepEqual(await rest.createFileMessage('123', { content: '好了', nonce: 'n1', replyToMessageId: '77', files }), { kind: 'sent', id: '9', status: 200 });
  assert.equal(f.calls.length, 1);
  const call = f.calls[0]!;
  assert.ok(call.url.endsWith('/channels/123/messages'));
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, `Bot ${FAKE_BOT_TOKEN}`);
  assert.ok(!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type'), 'fetch adds the boundary itself');
  const sent = await parseForm(call);
  assert.deepEqual(sent.files.map((x) => x.name), files.map((x) => x.name));
  assert.ok(sent.files[0]!.data.equals(a) && sent.files[1]!.data.equals(b));
  assert.deepEqual(sent.payload, {
    content: '好了', nonce: 'n1', enforce_nonce: true, allowed_mentions: { parse: [], replied_user: true },
    message_reference: { message_id: '77', fail_if_not_exists: false },
    attachments: [{ id: 0, filename: files[0]!.name }, { id: 1, filename: files[1]!.name }],
  });
  // What really goes over the wire keeps the names too.
  const wire = await new Request('https://x.test', { method: 'POST', body: call.init.body as FormData }).formData();
  assert.equal((wire.get('files[0]') as File).name, '行程表 🗾 #1.pdf');

  await rest.createFileMessage('123', { content: '', nonce: 'n2', files });
  const noReply = (await parseForm(f.calls[1]!)).payload;
  assert.deepEqual(noReply.allowed_mentions, { parse: [] });
  assert.equal('message_reference' in noReply, false);
});

test('rest: file message waits out 429 and never repeats an ambiguous one; openDm reports what happened', async () => {
  const make = (handler: () => Response) => {
    const f = fakeFetch(handler);
    return { f, rest: new DiscordRest({ getToken: () => FAKE_BOT_TOKEN, logger: new MemoryLogger(), fetchImpl: f.fn, sleep: async () => {} }) };
  };
  const msg = { content: '', nonce: 'n', files: [{ name: 'a', data: new Uint8Array([1]) }] };
  let n = 0;
  const limited = make(() => (n++ === 0 ? json(429, { retry_after: 0 }) : json(200, { id: '5' })));
  assert.equal((await limited.rest.createFileMessage('1', msg)).kind, 'sent');
  assert.equal(limited.f.calls.length, 2);
  const down = make(() => json(502, {}));
  assert.deepEqual(await down.rest.createFileMessage('1', msg), { kind: 'unknown', status: 502, code: 'http_502' });
  assert.equal(down.f.calls.length, 1);
  const lost = make(() => { throw new TypeError('fetch failed'); });
  assert.deepEqual(await lost.rest.createFileMessage('1', msg), { kind: 'unknown', status: null, code: 'network_error' });
  assert.deepEqual(await lost.rest.openDm(OWNER_ID), { kind: 'unknown', status: null, code: 'network_error' });

  const ok = make(() => json(200, { id: DM_CHANNEL }));
  assert.deepEqual(await ok.rest.openDm(OWNER_ID), { kind: 'ok', channelId: DM_CHANNEL });
  assert.ok(ok.f.calls[0]!.url.endsWith('/users/@me/channels'));
  assert.deepEqual(ok.f.calls[0]!.body, { recipient_id: OWNER_ID });
  assert.deepEqual(await make(() => json(403, { code: 50007 })).rest.openDm(OWNER_ID), { kind: 'failed', status: 403, code: 'discord_50007' });
  assert.equal((await make(() => json(200, {})).rest.openDm(OWNER_ID)).kind, 'unknown');
});

// ---------------------------------------------------------------- delivery
test('delivery: guild question → files in the DM of the stored author, channel shows only the fixed text', async () => {
  const hold = later();
  await using s = await setup({ onFile: async () => { await hold.wait; return undefined; } });
  await s.ready();
  await s.send(message({ id: ID }));
  s.push({ type: 'progress', stage: 'making_file', label: '排版行程表' });
  await s.until(() => s.said().some((c) => /^📄 Muse（Muse）正在製作檔案…（\d+ 秒）\n🔎 排版行程表$/.test(c)), 'making_file shown');
  assert.equal(s.daemon.status().active_tasks[0]!.stage, 'making_file');
  const a = randomBytes(2_500_000), b = randomBytes(5);
  // The item tries to pick someone else; only MuseCord's own record decides.
  const files = s.files([['行程表 🗾 #1&2%.pdf', a], ['b.txt', b]], { content: '做好了，共 5 天', author_id: STRANGER_ID, recipient_id: STRANGER_ID, channel_id: '1' });
  await s.until(() => s.said().some((c) => /^📤 正在私訊檔案…（\d+ 秒）$/.test(c)), 'sending_file shown');
  assert.equal(s.daemon.status().active_tasks[0]!.stage, 'sending_file');
  assert.equal(s.daemon.status().busy, true);
  hold.go();
  await s.settled('sent');

  const open = s.calls.filter((c) => c.url.endsWith('/users/@me/channels'));
  assert.deepEqual(open.map((c) => c.body), [{ recipient_id: OWNER_ID }]);
  assert.equal(s.forms.length, 1);
  const sent = await parseForm(s.forms[0]!);
  assert.equal(sent.channel, DM_CHANNEL);
  assert.equal(sent.payload.content, '做好了，共 5 天');
  assert.deepEqual(sent.payload.allowed_mentions, { parse: [] });
  assert.equal('message_reference' in sent.payload, false);
  assert.deepEqual(sent.files.map((f) => f.name), ['行程表 🗾 #1&2%.pdf', 'b.txt']);
  assert.ok(sent.files[0]!.data.equals(a) && sent.files[1]!.data.equals(b));

  assert.equal(s.said().at(-1), DONE_TEXT);
  assert.ok(!s.said().some((c) => c.includes('行程表 🗾') || c.includes('共 5 天')), 'no name or description in the channel');
  assert.deepEqual(s.done, [ID]);
  assert.deepEqual(s.downloads, files.map((f) => f.id));
  assert.deepEqual(s.daemon.status().active_tasks, []);
});

test('progress: file stages never turn into the "slow" text', async () => {
  await using s = await setup({ config: { progress: { discord_placeholder: true, slow_threshold_seconds: 15 } } });
  await s.send(message({ id: ID }));
  const progress = (s.daemon as any).progress;
  progress.tasks.get(ID).startedAtMs -= 95_000;
  progress.setStage(ID, 'making_file');
  await s.until(() => s.said().includes('📄 Muse（Muse）正在製作檔案…（95 秒）'), 'making_file');
  progress.setStage(ID, 'sending_file');
  await s.until(() => s.said().includes('📤 正在私訊檔案…（95 秒）'), 'sending_file');
});

test('delivery: DM question → files as a reply, placeholder removed', async () => {
  await using s = await setup();
  await s.ready();
  await s.send(ownerDm());
  await s.until(() => !!s.store.getPlaceholder(ID), 'placeholder');
  const placeholder = s.store.getPlaceholder(ID)!;
  const before = s.said().length;
  s.files([['a.pdf', randomBytes(100)]]);
  await s.settled('sent');
  const sent = await parseForm(s.forms[0]!);
  assert.equal(sent.channel, OWNER_DM);
  assert.deepEqual(sent.payload.message_reference, { message_id: ID, fail_if_not_exists: false });
  assert.deepEqual(sent.payload.allowed_mentions, { parse: [], replied_user: true });
  assert.equal(s.calls.some((c) => c.url.endsWith('/users/@me/channels')), false);
  assert.deepEqual(s.deleted().map((c) => c.url.split('/').slice(-3)), [[OWNER_DM, 'messages', placeholder]]);
  assert.ok(s.said().slice(before).every((c) => c.startsWith('📤')), 'no extra text');
});

test('delivery: files without content', async () => {
  for (const content of [undefined, null, '']) {
    await using s = await setup();
    await s.send(message({ id: ID }));
    s.files([['a.pdf', randomBytes(10)]], { content });
    await s.settled('sent');
    const sent = await parseForm(s.forms[0]!);
    assert.equal(sent.payload.content, '');
    assert.equal(sent.files.length, 1);
  }
});

test('delivery: without a progress message, or when it was deleted, the result is a new reply', async () => {
  {
    await using s = await setup({ placeholder: false });
    await s.send(message({ id: ID }));
    s.files([['a.pdf', randomBytes(10)]]);
    await s.settled('sent');
    assert.deepEqual(s.said(), [DONE_TEXT]);
    const post = s.calls.find((c) => c.body?.content === DONE_TEXT)!;
    assert.equal(post.init.method, 'POST');
    assert.equal(post.body.message_reference.message_id, ID);
  }
  await using s = await setup({ onEdit: () => json(404, { code: 10008 }) });
  await s.send(message({ id: ID }));
  s.files([['a.pdf', randomBytes(10)]]);
  await s.settled('sent');
  const posts = s.calls.filter((c) => c.body?.content === DONE_TEXT && c.init.method === 'POST');
  assert.equal(posts.length, 1);
});

test('delivery: a guild result edits in place even in repost mode', async () => {
  await using s = await setup({ config: { progress: { discord_placeholder: true, final_reply_mode: 'repost' } } });
  await s.send(message({ id: ID }));
  await s.until(() => !!s.store.getPlaceholder(ID), 'placeholder');
  s.files([['a.pdf', randomBytes(10)]]);
  await s.settled('sent');
  assert.deepEqual(s.calls.filter((c) => c.body?.content === DONE_TEXT).map((c) => c.init.method), ['PATCH']);
});

test('delivery: the same item twice sends once', async () => {
  await using s = await setup();
  await s.send(message({ id: ID }));
  s.state.ack = false; // the Worker never hears the ack, so it hands out the item on every pull
  s.files([['a.pdf', randomBytes(10)]]);
  await s.settled('sent');
  const pulls = () => s.calls.filter((c) => c.url.includes('/daemon/outbox?')).length;
  const n = pulls();
  s.kick();
  await s.until(() => pulls() >= n + 1, 'pulled again');
  s.kick();
  await s.until(() => pulls() >= n + 2, 'and again');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.forms.length, 1);
  assert.equal(s.row().status, 'sent');
  assert.equal(s.said().filter((c) => c === DONE_TEXT).length, 1);
});

test('delivery: restart while sending becomes unknown and is not resent', async () => {
  const hang = later();
  const first = await setup({ onForm: async () => { await hang.wait; return json(200, { id: '1' }); } });
  await first.send(message({ id: ID }));
  await first.until(() => !!first.store.getPlaceholder(ID), 'placeholder');
  const placeholder = first.store.getPlaceholder(ID)!;
  first.files([['a.pdf', randomBytes(10)]]);
  await first.until(() => first.forms.length === 1, 'POST under way');
  assert.equal(first.row().status, 'sending', 'written before the POST');
  // The first process dies here; the second one opens the same database.
  await using s = await setup({ from: first });
  await s.settled('unknown');
  assert.equal(s.forms.length, 0);
  assert.equal(s.row().error_code, 'interrupted');
  const note = s.calls.find((c) => c.body?.content === UNKNOWN_TEXT)!;
  assert.equal(note.init.method, 'PATCH');
  assert.ok(note.url.endsWith(`/${placeholder}`));
  assert.deepEqual(s.done, [ID]);
  hang.go();
  await first.daemon.shutdown();
});

test('delivery: restart while queued delivers', async () => {
  const first = await setup({ onFile: () => json(503, {}) });
  await first.send(message({ id: ID }));
  await first.until(() => !!first.store.getPlaceholder(ID), 'placeholder');
  first.files([['行程.pdf', Buffer.from('hello')]]);
  await first.until(() => first.downloads.length > 0, 'tried once');
  await first.daemon.shutdown();
  assert.equal(first.row().status, 'queued');
  await using s = await setup({ from: first });
  await s.settled('sent');
  assert.equal((await parseForm(s.forms[0]!)).files[0]!.name, '行程.pdf');
  const note = s.calls.find((c) => c.body?.content === DONE_TEXT)!;
  assert.equal(note.init.method, 'PATCH', 'the old progress message is updated');
});

test('delivery: stopping during a download keeps it for the next start', async () => {
  const s = await setup({
    // A body that never arrives; like the real fetch, it fails once the request is aborted.
    onFile: (_id, signal) => new Response(new ReadableStream({
      start: (c) => { if (signal.aborted) c.error(signal.reason); else signal.addEventListener('abort', () => c.error(signal.reason)); },
    }), { status: 200 }),
  });
  await s.send(message({ id: ID }));
  s.files([['a.pdf', randomBytes(10)]]);
  await s.until(() => s.downloads.length === 1, 'downloading');
  const started = Date.now();
  await s.daemon.shutdown();
  assert.ok(Date.now() - started < 1500, 'does not wait for the download');
  assert.equal(s.row().status, 'queued');
  assert.equal(s.forms.length, 0);
});

test('delivery: switch turned off, or author no longer trusted, before sending → declined', async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['switch off', { relay: { files: { enabled: false } } }],
    ['no longer trusted', { trusted_sender_ids: [STRANGER_ID] }],
  ];
  for (const [what, change] of cases) {
    { // while Muse is still making it
      await using s = await setup();
      await s.send(message({ id: ID }));
      await s.daemon.setConfig({ config: change });
      s.files([['a.pdf', randomBytes(10)]]);
      await s.settled('declined');
      assert.equal(s.downloads.length + s.forms.length, 0, what);
      assert.equal(s.said().at(-1), DECLINED_TEXT);
      assert.deepEqual(s.done, [ID]);
    }
    { // during the download
      const hold = later();
      await using s = await setup({ onFile: async () => { await hold.wait; return undefined; } });
      await s.send(message({ id: ID }));
      s.files([['a.pdf', randomBytes(10)]]);
      await s.until(() => s.downloads.length === 1, 'downloading');
      await s.daemon.setConfig({ config: change });
      hold.go();
      await s.settled('declined');
      assert.equal(s.forms.length, 0, what);
      assert.equal(s.said().at(-1), DECLINED_TEXT);
    }
    { // while the DM channel is being opened: the last moment before sending
      const hold = later();
      await using s = await setup({ onOpenDm: async () => { await hold.wait; return json(200, { id: DM_CHANNEL }); } });
      await s.send(message({ id: ID }));
      s.files([['a.pdf', randomBytes(10)]]);
      await s.until(() => s.calls.some((c) => c.url.endsWith('/users/@me/channels')), 'opening the DM');
      await s.daemon.setConfig({ config: change });
      hold.go();
      await s.settled('declined');
      assert.equal(s.forms.length, 0, what);
    }
  }
});

test('delivery: files for a guest or an unknown message are never sent', async () => {
  await using s = await setup({ config: { access: { public_channels: { enabled: true, channel_ids: [CHANNEL_ID] } } } });
  await s.send(message({ id: ID, author: { id: STRANGER_ID, username: 'x' } }));
  // Even a guest who has since become trusted: the message itself was not the Owner's.
  await s.daemon.setConfig({ config: { trusted_sender_ids: [OWNER_ID, STRANGER_ID] } });
  s.files([['a.pdf', randomBytes(10)]]);
  await s.settled('declined');
  assert.equal(s.said().at(-1), DECLINED_TEXT);
  s.files([['a.pdf', randomBytes(10)]], { source_message_id: '774000000000000099' });
  await s.until(() => s.done.includes('774000000000000099'), 'relay told to drop them');
  await s.until(() => s.outbox.length === 0, 'item acknowledged');
  assert.equal(s.row('774000000000000099'), undefined);
  assert.equal(s.downloads.length + s.forms.length, 0);
});

test('delivery: wrong hash, wrong size, too many files, bad ids → never sent', async () => {
  const good = Buffer.from('0123456789');
  const id = () => `f_${randomUUID()}`;
  const ref = (over: Record<string, unknown> = {}) => ({ id: id(), name: 'a.pdf', size: 10, sha256: sha(good), ...over });
  const cases: Array<[string, string, Record<string, unknown>, Uint8Array?]> = [
    ['hash', 'file_mismatch', { files: [ref({ sha256: 'a'.repeat(64) })] }],
    ['longer than declared', 'file_mismatch', { files: [ref()] }, Buffer.concat([good, good])],
    ['shorter than declared', 'file_mismatch', { files: [ref({ size: 11 })] }],
    ['six files', 'invalid_files', { files: Array.from({ length: 6 }, () => ref()) }],
    ['total', 'invalid_files', { files: [ref({ size: 20_971_520 }), ref({ size: 1 })] }],
    ['id', 'invalid_files', { files: [ref({ id: 'f_../../daemon/outbox' })] }],
    ['sha', 'invalid_files', { files: [ref({ sha256: 'xyz' })] }],
    ['size', 'invalid_files', { files: [ref({ size: 0 })] }],
    ['size type', 'invalid_files', { files: [ref({ size: '10' })] }],
    ['name', 'invalid_files', { files: [ref({ name: '' })] }],
    ['not an object', 'invalid_files', { files: [null] }],
    ['long text', 'invalid_files', { files: [ref()], content: 'x'.repeat(1801) }],
  ];
  for (const [what, code, item, body] of cases) {
    await using s = await setup({ onFile: () => new Response((body ?? good) as BodyInit, { status: 200 }) });
    await s.send(message({ id: ID }));
    s.push({ type: 'reply', content: 'ok', ...item });
    await s.settled('failed');
    assert.equal(s.row().error_code, code, what);
    assert.equal(s.forms.length, 0, what);
    assert.equal(s.said().at(-1), FAILED_TEXT, what);
    if (code === 'invalid_files') assert.equal(s.downloads.length, 0, what);
    assert.deepEqual(s.done, [ID], what);
  }
});

test('delivery: a download that never ends stops at the declared size', async () => {
  let pulled = 0;
  await using s = await setup({
    onFile: () => new Response(new ReadableStream({ pull: (c) => { pulled++; c.enqueue(new Uint8Array(1000)); } }), { status: 200 }),
  });
  await s.send(message({ id: ID }));
  s.files([['a.pdf', randomBytes(3000)]]);
  await s.settled('failed');
  assert.equal(s.row().error_code, 'file_mismatch');
  assert.ok(pulled < 10, `stopped reading (${pulled})`);
});

test('delivery: relay outage retries, 404 fails, 24 hours expires', async () => {
  {
    let n = 0;
    await using s = await setup({
      onFile: () => {
        n++;
        if (n === 1) throw new TypeError('fetch failed');
        return n === 2 ? json(503, {}) : undefined;
      },
    });
    await s.send(message({ id: ID }));
    s.files([['a.pdf', randomBytes(10)]]);
    await s.settled('sent');
    assert.equal(n, 3);
    assert.equal(s.forms.length, 1);
  }
  {
    await using s = await setup({ onFile: () => json(404, {}) });
    await s.send(message({ id: ID }));
    s.files([['a.pdf', randomBytes(10)]]);
    await s.settled('failed');
    assert.equal(s.row().error_code, 'file_missing');
    assert.equal(s.downloads.length, 1);
    assert.equal(s.said().at(-1), FAILED_TEXT);
  }
  await using s = await setup({ onFile: () => json(503, {}) });
  await s.send(message({ id: ID }));
  s.files([['a.pdf', randomBytes(10)]]);
  await s.until(() => s.downloads.length >= 2, 'retrying');
  assert.equal(s.row().status, 'queued');
  assert.equal(s.daemon.status().busy, true);
  s.store.db.prepare('UPDATE file_deliveries SET created_at = ?').run(new Date(Date.now() - 86_400_001).toISOString());
  await s.settled('failed');
  assert.equal(s.row().error_code, 'expired');
  assert.equal(s.said().at(-1), FAILED_TEXT);
  assert.deepEqual(s.done, [ID]);
});

test('delivery: opening the DM is retried after an outage, since nothing was sent', async () => {
  let n = 0;
  await using s = await setup({
    onOpenDm: () => {
      n++;
      if (n === 1) throw new TypeError('fetch failed');
      return n === 2 ? json(500, {}) : json(200, { id: DM_CHANNEL });
    },
  });
  await s.send(message({ id: ID }));
  s.files([['a.pdf', randomBytes(10)]]);
  await s.settled('sent');
  assert.equal(s.forms.length, 1);
});

test('delivery: DM closed', async () => {
  const text = '📪 檔案做好了，但我沒辦法私訊你。請開啟「允許來自伺服器成員的私人訊息」後再說一次。';
  const cases: Opts[] = [{ onForm: () => json(403, { code: 50007 }) }, { onOpenDm: () => json(403, {}) }];
  for (const opts of cases) {
    await using s = await setup(opts);
    await s.send(message({ id: ID }));
    s.files([['a.pdf', randomBytes(10)]]);
    await s.settled('failed');
    assert.equal(s.row().error_code, 'dm_closed');
    assert.equal(s.said().at(-1), text);
    assert.deepEqual(s.done, [ID]);
  }
});

test('delivery: a rejected Bot token is waited out, whether opening the DM or sending', async () => {
  for (const step of ['open', 'send']) {
    let n = 0;
    const answer = (ok: unknown) => (++n < 4 ? json(401, {}) : json(200, ok));
    await using s = await setup(step === 'open' ? { onOpenDm: () => answer({ id: DM_CHANNEL }) } : { onForm: () => answer({ id: '1' }) });
    await s.send(message({ id: ID }));
    s.files([['a.pdf', randomBytes(10)]]);
    await s.settled('sent');
    assert.equal(n, 4);
    assert.equal(s.said().filter((c) => c === DONE_TEXT).length, 1);
  }
});

test('delivery: Discord refuses the files → failed with its code', async () => {
  await using s = await setup({ onForm: () => json(413, { code: 40005 }) });
  await s.send(message({ id: ID }));
  s.files([['a.pdf', randomBytes(10)]]);
  await s.settled('failed');
  assert.equal(s.row().error_code, 'discord_40005');
  assert.equal(s.said().at(-1), FAILED_TEXT);
});

test('delivery: ambiguous send is unknown and never repeated', async () => {
  const cases: Array<() => Response> = [() => json(502, {}), () => { throw new TypeError('socket hang up'); }];
  for (const onForm of cases) {
    await using s = await setup({ onForm });
    await s.send(message({ id: ID }));
    s.files([['a.pdf', randomBytes(10)]]);
    await s.settled('unknown');
    await new Promise((r) => setTimeout(r, 120)); // several retry intervals
    assert.equal(s.forms.length, 1);
    assert.equal(s.said().at(-1), UNKNOWN_TEXT);
    assert.deepEqual(s.done, [ID]);
  }
});

test('delivery: secret in the text or a file name blocks', async () => {
  const secret = 'sk-' + 'liveABCDEFGH1234567890';
  for (const notify of [true, false]) {
    for (const where of ['text', 'name']) {
      await using s = await setup({ config: { privacy: { notify_tray_on_block: notify } } });
      await s.send(message({ id: ID }));
      s.files([[where === 'name' ? `${secret}.txt` : 'a.txt', randomBytes(10)]], where === 'text' ? { content: `金鑰 ${secret}` } : {});
      await s.settled('blocked');
      assert.equal(s.row().error_code, 'pii_secret');
      assert.equal(s.row().content, null);
      assert.equal(s.row().files, null);
      assert.equal(s.downloads.length + s.forms.length, 0);
      assert.equal(s.said().at(-1), BLOCKED_TEXT);
      assert.equal(s.daemon.status().counters.privacy_blocked, 1);
      assert.deepEqual(
        s.events.filter((e) => e.event === 'notify').map((e) => e.data),
        notify ? [{ level: 'warn', title: '已攔截一份可能含有私人資訊的檔案', body: '檔案沒有送出，也沒有保留檔名。' }] : [],
      );
      assert.deepEqual(s.done, [ID]);
    }
  }
  // An Owner DM: ordinary personal data and custom keywords are not blocked, as for text replies there.
  await using s = await setup({ keywords: ['機密代號'] });
  await s.send(message({ id: ID }));
  s.files([['機密代號.txt', randomBytes(10)]], { content: '聯絡 someone@example.com' });
  await s.settled('sent');
});

test('delivery: a slow download does not hold up a text reply', async () => {
  const hold = later();
  await using s = await setup({ onFile: async () => { await hold.wait; return undefined; } });
  await s.send(message({ id: ID }));
  await s.send(message({ id: '774000000000000002' }));
  await s.send(message({ id: '774000000000000003' }));
  s.files([['a.pdf', randomBytes(10)]]);
  s.files([['b.pdf', randomBytes(10)]], { source_message_id: '774000000000000003' });
  await s.until(() => s.downloads.length === 1, 'downloading');
  s.push({ type: 'reply', source_message_id: '774000000000000002', content: '我在' });
  await s.until(() => s.said().includes('我在'), 'text reply');
  assert.equal(s.forms.length, 0);
  assert.equal(s.downloads.length, 1, 'one delivery at a time');
  hold.go();
  await s.settled('sent');
  await s.settled('sent', '774000000000000003');
  assert.equal(s.forms.length, 2);
});

test('delivery: tool calls are ignored; memory proposals work as on a text reply', async () => {
  await using s = await setup();
  let ran = 0;
  (s.daemon as any).executeMusicTools = async () => { ran++; return { details: [], notices: [] }; };
  await s.send(ownerDm());
  s.files([['a.pdf', randomBytes(10)]], { tool_calls: [{ name: 'music.stop', args: {} }], memory_proposals: [{ content: '喜歡日本行程', scope_hint: 'owner_private' }] });
  await s.settled('sent');
  assert.equal(ran, 0);
  assert.equal(s.daemon.status().memory.pending_count, 1);
});

test('delivery: a failed files/done call does not change the result', async () => {
  await using s = await setup();
  await s.send(message({ id: ID }));
  (s.daemon as any).relay.filesDone = async () => { throw new Error('offline'); };
  s.files([['a.pdf', randomBytes(10)]]);
  await s.settled('sent');
  assert.equal(s.said().at(-1), DONE_TEXT);
});

test('delivery: nothing sensitive is left', async () => {
  const cases: Array<[string, Opts]> = [
    ['sent', {}],
    ['failed', { onForm: () => json(400, { code: 50035 }) }],
    ['unknown', { onForm: () => json(500, {}) }],
  ];
  for (const [status, opts] of cases) {
    await using s = await setup(opts);
    await s.send(message({ id: ID }));
    s.files([['祕密行程表.pdf', randomBytes(10)]], { content: '說明文字在此' });
    await s.settled(status);
    const r = s.row();
    assert.equal(r.content, null);
    assert.equal(r.files, null);
    assert.equal(r.file_count, 1);
    assert.equal(r.total_bytes, 10);
    assert.ok(!/祕密行程表|說明文字在此/.test(JSON.stringify(r)));
    assert.ok(!/祕密行程表|說明文字在此/.test(scanDir(path.join(s.dir, 'logs'))), 'logs');
    assert.ok(!/祕密行程表|說明文字在此/.test(JSON.stringify(s.events)), 'events');
  }
});

// ---------------------------------------------------------------- `!協作`
const COLLAB = { config: { relay: { url: RELAY, poll_interval_ms: 1000, files: { enabled: true }, fallback: { enabled: true, friend_name: '小華' } } }, features: ['file_delivery', 'friend_fallback', 'friend_collab', 'file_collab'] };
const TOGETHER = '（和小華的 Muse 一起製作）';
const ALONE = '（小華的 Muse 沒有回應，以下是單獨製作）';
const collabAsk = (over: Record<string, unknown> = {}) => message({ id: ID, content: `<@${BOT_ID}> !協作 做一份行程表`, ...over });

test('!協作: the files go straight to the Owner, and the text says who took part', async () => {
  for (const [via, line] of [['collab', TOGETHER], ['solo', ALONE]] as const) {
    for (const [content, findings, text] of [['共 5 天', {}, `${line}\n共 5 天`], ['', {}, line], ['共 5 天', { gps: 1 }, `${line}\n共 5 天\n\n⚠️ 檔案裡可能有敏感資料（照片位置），轉傳給別人前請先檢查。`]] as const) {
      await using s = await setup({ ...COLLAB, scan: async () => ({ findings }) });
      await s.send(collabAsk());
      s.files([['a.pdf', randomBytes(10)]], { via, content });
      await s.settled('sent');
      const sent = await parseForm(s.forms[0]!);
      assert.equal(sent.channel, DM_CHANNEL);
      assert.equal(sent.payload.content, text);
      assert.ok(!('components' in sent.payload));
      assert.equal(s.said().at(-1), DONE_TEXT);
      assert.ok(!JSON.stringify(s.row()).includes('小華'), 'nothing of the text stays');
    }
  }
});

test('!協作: the text fits into one message even in the longest case', async () => {
  const name = '🗾'.repeat(20);
  const findings = { pii_secret: 99999, pii_card: 99999, pii_tw_id: 99999, custom_keyword: 99999, gps: 99999 };
  await using s = await setup({ ...COLLAB, config: { relay: { ...COLLAB.config.relay, fallback: { enabled: true, friend_name: name } } }, scan: async () => ({ findings }) });
  await s.send(collabAsk());
  s.files([['a.pdf', randomBytes(10)]], { via: 'solo', content: 'x'.repeat(1800) });
  await s.settled('sent');
  const { content } = (await parseForm(s.forms[0]!)).payload;
  assert.ok(content.startsWith(`（${name}的 Muse 沒有回應，以下是單獨製作）\nxxx`) && content.endsWith('請先檢查。'));
  assert.ok(content.length <= 2000, String(content.length));
});

test('!協作: with the friend’s words in it the type list applies to the Owner too; alone it does not', async () => {
  for (const [via, name, status] of [['collab', 'a.zip', 'failed'], ['collab', 'a.pdf.exe', 'failed'], ['collab', 'a.PDF', 'sent'], ['solo', 'a.zip', 'sent']] as const) {
    await using s = await setup(COLLAB);
    await s.send(collabAsk());
    s.files([[name, randomBytes(10)]], { via });
    await s.settled(status);
    assert.equal(s.row().error_code, status === 'failed' ? 'invalid_files' : null, `${via} ${name}`);
    assert.equal(s.forms.length, status === 'sent' ? 1 : 0);
  }
});

test('!協作: files that claim to come from the friend’s Muse are refused', async () => {
  for (const via of ['friend', 'someone', '', 5]) {
    await using s = await setup(COLLAB);
    await s.send(collabAsk());
    s.files([['a.pdf', randomBytes(10)]], { via });
    await s.settled('failed');
    assert.equal(s.row().error_code, 'invalid_files', String(via));
    assert.equal(s.downloads.length + s.forms.length, 0);
    assert.equal(s.said().at(-1), FAILED_TEXT);
    assert.deepEqual(s.done, [ID]);
  }
});

test('!協作: memory proposals count only when the Owner’s Muse worked alone, as for text', async () => {
  for (const [via, n] of [['collab', 0], ['solo', 1]] as const) {
    await using s = await setup(COLLAB);
    await s.send(ownerDm({ content: '!協作 做一份行程表' }));
    s.files([['a.pdf', randomBytes(10)]], { via, memory_proposals: [{ content: '喜歡日本行程', scope_hint: 'owner_private' }] });
    await s.settled('sent');
    assert.equal(s.daemon.status().memory.pending_count, n, via);
  }
});

test('!協作: a text answer to a file request stays as it was', async () => {
  for (const [via, text] of [['collab', '（和小華的 Muse 一起回答）\n做不出來'], ['solo', '（小華的 Muse 沒有回應，以下是單獨回答）\n做不出來'], ['friend', '（由小華的 Muse 代答）\n做不出來']]) {
    await using s = await setup(COLLAB);
    await s.send(collabAsk());
    s.push({ type: 'reply', content: '做不出來', via });
    await s.until(() => s.said().includes(text!), text!);
    assert.equal(s.row(), undefined);
  }
});

// ---------------------------------------------------------------- the check of the Owner's own files
test('own files: findings only add a warning, and only the serious ones', async () => {
  const cases: Array<[Record<string, number>, string, string]> = [
    [{}, '做好了', '做好了'],
    [{ pii_email: 3, pii_phone: 1, media: 2, images_inside: 1, unreadable: 1 }, '做好了', '做好了'],
    [{ pii_card: 2, gps: 1, pii_email: 1 }, '做好了', '做好了\n\n⚠️ 檔案裡可能有敏感資料（信用卡號 ×2、照片位置），轉傳給別人前請先檢查。'],
    [{ pii_secret: 1 }, '', '⚠️ 檔案裡可能有敏感資料（疑似金鑰或密碼），轉傳給別人前請先檢查。'],
    [{ pii_secret: 999, pii_card: 999, pii_tw_id: 999, custom_keyword: 999, gps: 999 }, 'x'.repeat(1800),
      `${'x'.repeat(1800)}\n\n⚠️ 檔案裡可能有敏感資料（疑似金鑰或密碼 ×999、信用卡號 ×999、身分證字號 ×999、你設定的敏感詞 ×999、照片位置 ×999），轉傳給別人前請先檢查。`],
  ];
  for (const [findings, content, expected] of cases) {
    await using s = await setup({ scan: async () => ({ findings }) });
    await s.send(ownerDm());
    s.files([['a.pdf', randomBytes(10)]], { content });
    await s.settled('sent');
    const sent = await parseForm(s.forms[0]!);
    assert.equal(sent.payload.content, expected);
    assert.ok(expected.length <= 2000);
    assert.ok(!('components' in sent.payload) && !('embeds' in sent.payload));
    assert.equal(s.row().error_code, null);
  }
});

test('own files: a check that fails or never ends does not stop them', async () => {
  const scans: Array<NonNullable<Opts['scan']>> = [async () => { throw new Error('boom'); }, () => new Promise(() => undefined), async () => null, async () => ({ findings: { odd: 1 } })];
  for (const scan of scans) {
    await using s = await setup({ scan, scanLimits: { owner: 60, guest: 60_000 } });
    await s.send(message({ id: ID }));
    s.files([['a.pdf', randomBytes(10)]]);
    await s.settled('sent');
    assert.equal((await parseForm(s.forms[0]!)).payload.content, '做好了');
  }
});

test('own files: checked once within 30 seconds, after the download, with the keywords; not again when Discord is down', async () => {
  const seen: any[] = [];
  let opens = 0;
  await using s = await setup({
    keywords: ['機密代號'], onOpenDm: () => (++opens < 3 ? json(500, {}) : json(200, { id: DM_CHANNEL })),
    scan: async (files, keywords, opts) => { seen.push({ files, keywords, opts }); return { findings: { gps: 1 } }; },
  });
  await s.send(message({ id: ID }));
  const data = randomBytes(10);
  s.files([['a.jpg', data]]);
  await s.settled('sent');
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].files[0].name, seen[0].keywords], ['a.jpg', ['機密代號']]);
  assert.ok(Buffer.from(seen[0].files[0].data).equals(data));
  assert.ok(seen[0].opts.totalTimeoutMs > 20_000 && seen[0].opts.totalTimeoutMs <= 30_000);
  assert.match((await parseForm(s.forms[0]!)).payload.content, /照片位置/);
});

// ---------------------------------------------------------------- telling the person who asked
const lost = (): Response => { throw new TypeError('fetch failed'); };
const pause = (ms = 150) => new Promise((r) => setTimeout(r, ms)); // several retry intervals
const isResult = (text: string) => !/^[⏳📡🧠📄📤]/u.test(text);

test('result: an edit that did not reach Discord is repeated until it does, without sending the files again', async () => {
  const outages: Array<[string, () => Response]> = [['network', lost], ['5xx', () => json(503, {})], ['429', () => json(429, { retry_after: 0 })]];
  for (const [what, outage] of outages) {
    for (const [status, text, onForm] of [['unknown', UNKNOWN_TEXT, lost], ['sent', DONE_TEXT, undefined]] as const) {
      let down = true, tries = 0;
      const shown: string[] = [];
      await using s = await setup({
        onForm,
        onEdit: (t) => {
          if (!isResult(t)) return undefined;
          tries++;
          if (down) return outage();
          shown.push(t);
          return undefined;
        },
      });
      await s.send(message({ id: ID }));
      await s.until(() => !!s.store.getPlaceholder(ID), 'placeholder');
      const placeholder = s.store.getPlaceholder(ID)!;
      s.files([['a.pdf', randomBytes(10)]]);
      await s.settled(status);
      const n = tries;
      await s.until(() => tries >= n + 12, `${what}: keeps trying`);
      assert.equal(s.row().placeholder_message_id, placeholder, 'survives a restart');
      down = false;
      await s.until(() => s.row().placeholder_message_id === null, `${what}: reported`);
      const total = tries;
      await pause();
      assert.equal(tries, total, 'and then stops');
      assert.deepEqual(shown, [text]);
      assert.equal(s.forms.length, 1, 'the files went out once');
      assert.deepEqual(s.done, [ID]);
      assert.equal(s.said().filter((c) => c === text).length, tries, 'edits only');
    }
  }
});

test('result: still unreported when MuseCord closes → reported by the next start', async () => {
  const first = await setup({ onEdit: (t) => (isResult(t) ? lost() : undefined) });
  await first.send(message({ id: ID }));
  await first.until(() => !!first.store.getPlaceholder(ID), 'placeholder');
  const placeholder = first.store.getPlaceholder(ID)!;
  first.files([['a.pdf', randomBytes(10)]]);
  await first.settled('sent');
  await first.daemon.shutdown();
  const tries = first.said().length;
  await pause();
  assert.equal(first.said().length, tries, 'a closed daemon stops trying');
  await using s = await setup({ from: first });
  await s.until(() => s.row().placeholder_message_id === null, 'reported');
  assert.deepEqual(s.calls.filter((c) => c.init.method === 'PATCH').map((c) => [c.url.split('/').pop(), c.body.content]), [[placeholder, DONE_TEXT]]);
  assert.equal(s.forms.length, 0);
});

test('result: a progress message that Discord confirms late is still used', async () => {
  const hold = later();
  let tries = 0;
  await using s = await setup({
    onPost: async () => { await hold.wait; return undefined; },
    onEdit: (t) => (isResult(t) && ++tries < 3 ? lost() : undefined),
  });
  await s.send(message({ id: ID }));
  s.files([['a.pdf', randomBytes(10)]]);
  await s.until(() => s.row()?.status === 'sent', 'sent');
  hold.go();
  await s.until(() => tries === 3 && s.row().placeholder_message_id === null, 'reported');
  assert.deepEqual(s.calls.filter((c) => c.body?.content === DONE_TEXT).map((c) => c.init.method), ['PATCH', 'PATCH', 'PATCH']);
});

test('result: a new post with an unclear outcome is never repeated, not even after a restart', async () => {
  const gone = (t: string) => (isResult(t) ? json(404, { code: 10008 }) : undefined);
  const posts = (s: { calls: FetchCall[] }) => s.calls.filter((c) => c.body?.content === DONE_TEXT && c.init.method === 'POST').length;
  for (const onPost of [lost, () => json(500, {})]) {
    const first = await setup({ onEdit: gone, onPost: (t) => (isResult(t) ? onPost() : undefined) });
    await first.send(message({ id: ID }));
    await first.until(() => !!first.store.getPlaceholder(ID), 'placeholder');
    first.files([['a.pdf', randomBytes(10)]]);
    await first.settled('sent');
    await pause();
    assert.equal(posts(first), 1);
    await first.daemon.shutdown();
    await using s = await setup({ from: first });
    await pause();
    assert.equal(posts(s), 0);
  }
  // MuseCord dies while the post is under way.
  const hang = later();
  const first = await setup({ onEdit: gone, onPost: async (t) => { if (isResult(t)) await hang.wait; return undefined; } });
  await first.send(message({ id: ID }));
  await first.until(() => !!first.store.getPlaceholder(ID), 'placeholder');
  first.files([['a.pdf', randomBytes(10)]]);
  await first.until(() => posts(first) === 1, 'post under way');
  {
    await using s = await setup({ from: first, onEdit: gone });
    await pause();
    assert.equal(posts(s), 0);
  }
  hang.go();
  await first.daemon.shutdown();
});

test('result: a new post that Discord refused is tried again, and appears once', async () => {
  for (const placeholder of [true, false]) {
    let refused = 0, accepted = 0;
    await using s = await setup({
      placeholder,
      onEdit: (t) => (isResult(t) ? json(404, { code: 10008 }) : undefined),
      onPost: (t) => {
        if (!isResult(t)) return undefined;
        if (refused < 8) { refused++; return json(429, { retry_after: 0 }); } // more than one attempt waits out
        accepted++;
        return undefined;
      },
    });
    await s.send(message({ id: ID }));
    if (placeholder) await s.until(() => !!s.store.getPlaceholder(ID), 'placeholder');
    s.files([['a.pdf', randomBytes(10)]]);
    await s.until(() => accepted === 1, 'posted');
    await pause();
    assert.equal(accepted, 1);
    assert.equal(s.row().placeholder_message_id, null);
    assert.equal(s.forms.length, 1);
  }
});

test('result: after a DM delivery the progress message is removed even if the first tries fail', async () => {
  const cases: Array<() => Response | undefined> = [() => undefined, () => json(404, { code: 10008 })];
  for (const last of cases) {
    let tries = 0;
    await using s = await setup({ onDelete: () => (++tries === 1 ? lost() : tries === 2 ? json(503, {}) : last()) });
    await s.send(ownerDm());
    await s.until(() => !!s.store.getPlaceholder(ID), 'placeholder');
    const placeholder = s.store.getPlaceholder(ID)!;
    s.files([['a.pdf', randomBytes(10)]]);
    await s.settled('sent');
    await s.until(() => s.row().placeholder_message_id === null, 'removed');
    await pause();
    assert.equal(tries, 3);
    assert.ok(s.deleted().every((c) => c.url.endsWith(`/${OWNER_DM}/messages/${placeholder}`)));
    assert.equal(s.forms.length, 1);
    assert.ok(!s.said().some(isResult), 'no text in the DM');
  }
});

test('result: reporting is given up 24 hours after the delivery ended', async () => {
  let tries = 0;
  await using s = await setup({ onEdit: (t) => { if (!isResult(t)) return undefined; tries++; return lost(); } });
  await s.send(message({ id: ID }));
  await s.until(() => !!s.store.getPlaceholder(ID), 'placeholder');
  s.files([['a.pdf', randomBytes(10)]]);
  await s.settled('sent');
  await s.until(() => tries >= 2, 'retrying');
  s.store.db.prepare('UPDATE file_deliveries SET updated_at = ?').run(new Date(Date.now() - 86_400_001).toISOString());
  await s.until(() => s.row().placeholder_message_id === null, 'given up');
  const n = tries;
  await pause();
  assert.equal(tries, n);
  assert.equal(s.row().status, 'sent');
});

test('result: an unreported result does not keep MuseCord busy, even while a try is under way', async () => {
  const hang = later();
  let tries = 0;
  await using s = await setup({
    onEdit: async (t) => {
      if (!isResult(t)) return undefined;
      if (++tries > 1) await hang.wait;
      return tries > 1 ? undefined : lost();
    },
  });
  await s.send(message({ id: ID }));
  await s.until(() => !!s.store.getPlaceholder(ID), 'placeholder');
  s.files([['a.pdf', randomBytes(10)]]);
  await s.until(() => tries === 2, 'second try under way');
  assert.equal(s.row().status, 'sent');
  assert.equal(s.daemon.status().busy, false);
  assert.deepEqual(s.daemon.status().active_tasks, []);
  hang.go();
  await s.until(() => s.row().placeholder_message_id === null, 'reported');
});

test('delivery: switch off or account removed while waiting out a Discord 429 → declined, not sent', async () => {
  const cases: Record<string, unknown>[] = [{ relay: { files: { enabled: false } } }, { trusted_sender_ids: [STRANGER_ID] }];
  for (const change of cases) {
    await using s = await setup({ onForm: () => (s.forms.length === 1 ? json(429, { retry_after: 0.15 }) : json(200, { id: '1' })) });
    await s.send(message({ id: ID }));
    s.files([['a.pdf', randomBytes(10)]]);
    await s.until(() => s.forms.length === 1, 'rate limited');
    await s.daemon.setConfig({ config: change });
    await s.settled('declined');
    assert.equal(s.forms.length, 1);
    assert.equal(s.row().error_code, null);
    assert.equal(s.said().at(-1), DECLINED_TEXT);
    assert.deepEqual(s.done, [ID]);
  }
  // Left on, the wait ends in a normal delivery.
  await using s = await setup({ onForm: () => (s.forms.length === 1 ? json(429, { retry_after: 0.05 }) : json(200, { id: '1' })) });
  await s.send(message({ id: ID }));
  s.files([['a.pdf', randomBytes(10)]]);
  await s.settled('sent');
  assert.equal(s.forms.length, 2);
});

// ---------------------------------------------------------------- UI data
test('audit.list returns file_deliveries', async () => {
  await using s = await setup();
  assert.deepEqual(s.daemon.auditList({}).file_deliveries, []);
  await s.send(message({ id: ID }));
  s.files([['a.pdf', randomBytes(10)], ['b.pdf', randomBytes(20)]]);
  await s.settled('sent');
  const list = s.daemon.auditList({ status: 'failed' });
  assert.deepEqual(list.records, []);
  assert.equal(list.file_deliveries.length, 1, 'the status filter is for replies only');
  const { created_at, updated_at, ...rest } = list.file_deliveries[0]!;
  assert.deepEqual(rest, { source_message_id: ID, guest: false, kind: 'files', status: 'sent', file_count: 2, total_bytes: 30, error_code: null });
  assert.ok(created_at <= updated_at);
});

test('log page: every fixed error code has a plain explanation, other codes are shown as they are', () => {
  const fixed = [
    'dm_closed', 'file_missing', 'file_mismatch', 'invalid_files', 'expired', // the plan's own codes
    'invalid_text', 'interrupted', 'timeout', 'network_error', 'rate_limited', 'truncated_response', 'malformed_response', 'missing_token', 'internal', 'pii_secret',
  ];
  for (const code of fixed) assert.match(deliveryErrorLabel(code) ?? '', /\p{Script=Han}/u, code);
  for (const code of ['http_502', 'discord_40005', 'constructor']) assert.equal(deliveryErrorLabel(code), null, code);
});

test('store: finished deliveries are pruned with the other records, unfinished ones are kept', async () => {
  const store = new Store(path.join(tmpDir(), 'musecord.db'));
  const add = (id: string) => store.insertFileDelivery({
    source_message_id: id, author_id: OWNER_ID, guest: false, status: 'queued', nonce: 'n', content: 'x', files: '[]', file_count: 1, total_bytes: 1, placeholder_message_id: null, error_code: null,
  });
  for (const id of ['1', '2', '3']) assert.equal(add(id), true);
  assert.equal(add('1'), false, 'one row per message');
  store.settleFileDelivery('1', 'sent', null);
  store.settleFileDelivery('2', 'unknown', 'timeout');
  store.db.prepare('UPDATE file_deliveries SET updated_at = ?').run(new Date(Date.now() - 31 * 86_400_000).toISOString());
  store.prune();
  assert.deepEqual(store.listFileDeliveries(10).map((r) => r.source_message_id), ['3']);
  store.close();
});

test('status: relay.files.supported and busy', async () => {
  {
    await using s = await setup({ features: ['progress'] });
    await s.until(() => s.daemon.status().relay.files.supported === false, 'old Worker');
    assert.equal(s.daemon.status().busy, false);
  }
  await using off = await setup({ enabled: false });
  await off.until(() => off.daemon.status().relay.ok === true, 'synced');
  assert.equal(off.daemon.status().relay.files.supported, null);
  assert.equal(off.calls.some((c) => c.url.endsWith('/daemon/health')), false, 'not polled while both features are off');
  await off.daemon.setConfig({ config: { relay: { files: { enabled: true } } } });
  await off.until(() => off.daemon.status().relay.files.supported === true, 'checked once switched on');
});
