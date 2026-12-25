// A real daemon with other people in it. Discord and the relay are faked over HTTP, and the scanner is injected.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { ConfigStore } from '../../sidecar/daemon/src/config.ts';
import { Daemon } from '../../sidecar/daemon/src/daemon.ts';
import { Store } from '../../sidecar/daemon/src/db.ts';
import { FileLogger } from '../../sidecar/daemon/src/logger.ts';
import { BOT_ID, CHANNEL_ID, FAKE_API_TOKEN, FAKE_BOT_TOKEN, fakeFetch, GUILD_ID, json, message, OWNER_ID, scanDir, socketFactory, tmpDir, type FetchCall } from './helpers.ts';

export const RELAY = 'https://musecord-relay.example.test';
export const D = 'd'.repeat(64);
export const GUEST = '300000000000000003';
export const GUEST2 = '300000000000000013';
export const ID = '775000000000000001';
export const ID2 = '775000000000000002';
export const HOUR = 3_600_000;
export const GUEST_TERMS = {
  max_files: 5, max_total_bytes: 20_971_520, work_minutes: 10,
  extensions: ['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'md', 'csv', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'mp3', 'wav', 'mp4'],
};
export const ASK = '📋 有人想要一份檔案，要送出嗎？';
export const WAITING = '📬 檔案做好了，等 Bot 的主人確認後私訊給你。';
export const DELIVERED = '📬 檔案已私訊給你。';
export const DECLINED = '這份檔案沒有送出。';
export const BLOCKED = '⚠️ 這份檔案可能含有私人資訊，已自動攔下，沒有送出。';
export const FOOTER = '（這裡的訊息我看不到，要修改請回頻道 @我）';
export const R = {
  sent: '✅ 已送出。', dropped: '🚫 沒有送出。', expired: '⌛ 超過 12 小時沒有確認，沒有送出。', closed: '📪 對方不收私訊，沒有送達。',
  unknown: '⚠️ 不確定有沒有送到，不會自動重送。', failed: '⚠️ 傳送失敗。', gone: '🚫 對方已不能使用，沒有送出。',
};
export const LABELS: Record<string, string> = {
  pii_secret: '疑似金鑰或密碼', pii_card: '信用卡號', pii_tw_id: '身分證字號', custom_keyword: '你設定的敏感詞', gps: '照片位置',
  pii_email: 'Email', pii_phone: '電話號碼', media: '圖片或影音，無法檢查內容', images_inside: '文件裡有圖片，無法檢查圖片內容', unreadable: '有檔案無法檢查',
};
export const HARD = ['pii_secret', 'pii_card', 'pii_tw_id', 'custom_keyword', 'gps'];

export const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
export const later = () => { let go!: () => void; const wait = new Promise<void>((r) => (go = r)); return { wait, go }; };
export const pause = (ms = 150) => new Promise((r) => setTimeout(r, ms)); // several retry intervals
export const lost = (): Response => { throw new TypeError('fetch failed'); };
/** The DM channel Discord opens for this account. */
export const dmOf = (user: string) => `8${user.slice(1)}`;
export const OWNER_DM = dmOf(OWNER_ID);

export interface Form { channel: string; message: string; payload: any; files: Array<{ name: string; data: Buffer }> }
export type Scan = (files: Array<{ name: string; data: Uint8Array }>, keywords: readonly string[], opts?: { totalTimeoutMs?: number; signal?: AbortSignal }) => Promise<{ findings: Record<string, number> }>;
export interface Opts {
  files?: Record<string, unknown>;
  config?: Record<string, unknown>;
  features?: string[];
  keywords?: string[];
  placeholder?: boolean;
  scan?: Scan;
  scanLimits?: { owner: number; guest: number };
  retryMs?: number;
  from?: { dir: string; store: Store; outbox: any[]; blobs: Map<string, Uint8Array> };
  onFile?: (n: number) => Response | undefined | Promise<Response | undefined>;
  onOpenDm?: (user: string) => Response | undefined | Promise<Response | undefined>;
  onForm?: (channel: string) => Response | undefined | Promise<Response | undefined>;
  onEdit?: (channel: string, text: string) => Response | undefined;
  onCallback?: () => Response;
  /** Text messages, not edits. */
  onPost?: (channel: string, text: string) => Response | undefined | Promise<Response | undefined>;
  /** Discord's file host. */
  onCdn?: (url: string, init: RequestInit) => Response | Promise<Response>;
}

export const ACCESS = {
  friends: { enabled: true, user_ids: [GUEST, GUEST2] }, public_channels: { enabled: false, channel_ids: [CHANNEL_ID] },
  user_cooldown_seconds: 0, channel_cooldown_seconds: 0, daily_limit_per_user: 0,
};

export async function setup(opts: Opts = {}) {
  const dir = opts.from?.dir ?? tmpDir();
  const store = opts.from?.store ?? new Store(path.join(dir, 'musecord.db'));
  const outbox = opts.from?.outbox ?? [];
  const blobs = opts.from?.blobs ?? new Map<string, Uint8Array>();
  const config = new ConfigStore(dir);
  if (!opts.from) {
    config.set({
      allowed_guild_id: GUILD_ID, trusted_sender_ids: [OWNER_ID], muse: { kind: 'relay' }, access: ACCESS,
      progress: { discord_placeholder: opts.placeholder ?? true },
      relay: { url: RELAY, poll_interval_ms: 1000, files: { enabled: true, allow_guests: true, ...opts.files } }, ...opts.config,
    });
  }
  const inbox: any[] = [], done: string[] = [], forms: Form[] = [], events: any[] = [], callbacks: FetchCall[] = [];
  const scans: Array<{ names: string[]; keywords: readonly string[]; opts: any }> = [];
  let mid = BigInt(960000000000000000n) + BigInt(Math.floor(Math.random() * 1e9)) * 1000n;
  let downloads = 0;
  const f = fakeFetch(async (c) => {
    const u = new URL(c.url);
    if (u.hostname === 'cdn.discordapp.com') return opts.onCdn?.(c.url, c.init) ?? json(404, {});
    if (c.url.startsWith(RELAY)) {
      switch (u.pathname) {
        case '/daemon/inbox':
          inbox.push(...c.body.messages);
          return json(200, { accepted: c.body.messages.map((m: any) => m.messageId), duplicates: [], rejected: [] });
        case '/daemon/outbox': return json(200, { items: outbox });
        case '/daemon/outbox/ack':
          outbox.splice(0, outbox.length, ...outbox.filter((i) => !c.body.ids.includes(i.id)));
          return json(200, { ok: true });
        case '/daemon/health': return json(200, { ok: true, features: opts.features ?? ['progress', 'file_delivery', 'file_guests'] });
        case '/daemon/file': {
          downloads++;
          const custom = await opts.onFile?.(downloads);
          if (custom) return custom;
          const b = blobs.get(u.searchParams.get('id')!);
          return b ? new Response(b as BodyInit, { status: 200 }) : json(404, {});
        }
        case '/daemon/files/done': done.push(c.body.source_message_id); return json(200, { ok: true });
      }
      return json(404, {});
    }
    if (u.pathname.includes('/interactions/')) {
      callbacks.push(c);
      return opts.onCallback?.() ?? new Response(null, { status: 204 });
    }
    if (u.pathname.endsWith('/users/@me/channels')) return (await opts.onOpenDm?.(c.body.recipient_id)) ?? json(200, { id: dmOf(c.body.recipient_id) });
    if (u.pathname.endsWith('/users/@me')) return json(200, { id: BOT_ID, username: 'muse' });
    if (u.pathname.endsWith('/gateway/bot')) return json(200, { url: 'wss://gateway.discord.gg' });
    if (u.pathname.endsWith('/typing')) return new Response(null, { status: 204 });
    const channel = /channels\/(\d+)\//.exec(c.url)?.[1] ?? '';
    if (c.init.body instanceof FormData) {
      const form = c.init.body;
      const rec: Form = { channel, message: String(mid++), payload: JSON.parse(String(form.get('payload_json'))), files: [] };
      for (let n = 0; form.has(`files[${n}]`); n++) {
        const file = form.get(`files[${n}]`) as File;
        rec.files.push({ name: file.name, data: Buffer.from(await file.arrayBuffer()) });
      }
      forms.push(rec);
      return (await opts.onForm?.(channel)) ?? json(200, { id: rec.message });
    }
    if (c.init.method === 'PATCH') return opts.onEdit?.(channel, c.body.content) ?? json(200, { id: u.pathname.split('/').pop() });
    if (c.init.method === 'DELETE') return new Response(null, { status: 204 });
    if (u.pathname.endsWith('/messages')) return (await opts.onPost?.(channel, c.body.content)) ?? json(200, { id: String(mid++) });
    return json(404, {});
  });
  const sf = socketFactory();
  const daemon = new Daemon({
    dataDir: dir, logger: new FileLogger({ dir: path.join(dir, 'logs'), minLevel: 'debug' }), store, config,
    emit: (event, data) => events.push({ event, data }), fetchImpl: f.fn, createSocket: sf.create, statusThrottleMs: 0, fileRetryMs: opts.retryMs ?? 30,
    fileScanLimits: opts.scanLimits,
    scanFiles: async (files, keywords, o) => {
      scans.push({ names: files.map((x) => x.name), keywords, opts: o });
      return (await (opts.scan ?? (async () => ({ findings: {} })))(files, keywords, o)) as any;
    },
  });
  await daemon.bootstrap({ secrets: { discord_bot_token: FAKE_BOT_TOKEN, local_api_token: FAKE_API_TOKEN, muse_api_key: null, relay_daemon_token: D, privacy_keywords: opts.keywords ?? [] } });
  await daemon.starting;
  const ws = sf.last();
  ws.push({ op: 10, d: { heartbeat_interval: 60_000 } });
  ws.push({ op: 0, t: 'READY', s: 1, d: { session_id: 'x', resume_gateway_url: 'wss://r.discord.gg', user: { id: BOT_ID, username: 'muse' }, guilds: [{ id: GUILD_ID }] } });
  ws.push({ op: 0, t: 'GUILD_CREATE', s: 2, d: { id: GUILD_ID } });
  let seq = 3, item = 1000 * (1 + Math.floor(Math.random() * 1e6)), press = 990000000000000000n;
  const until = async (ok: () => boolean, what: string | (() => string)) => {
    for (let i = 0; i < 1000; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)); }
    assert.fail(`timed out: ${typeof what === 'string' ? what : what()}`);
  };
  const row = (id = ID) => store.db.prepare('SELECT * FROM file_deliveries WHERE source_message_id = ?').get(id) as any;
  const s = {
    dir, store, config, daemon, outbox, blobs, inbox, done, forms, events, scans, callbacks, calls: f.calls, until, row,
    get downloads() { return downloads; },
    request: (id = ID) => store.db.prepare('SELECT * FROM file_requests WHERE source_message_id = ?').get(id) as any,
    ready: () => until(() => daemon.status().relay.files.supported !== null, 'Worker features known'),
    say: (over: Record<string, any> = {}) => {
      ws.push({ op: 0, t: 'MESSAGE_CREATE', s: seq++, d: message({ id: ID, content: `<@${BOT_ID}> 做一份行程表 PDF`, author: { id: GUEST, username: 'ming', global_name: '小明' }, ...over }) });
    },
    /** Someone else asks in the server. */
    ask: async (over: Record<string, any> = {}) => {
      await s.ready();
      const n = inbox.length;
      s.say(over);
      await until(() => inbox.length > n, 'pushed to the Worker');
      return inbox.at(-1);
    },
    push: (it: Record<string, unknown>) => { outbox.push({ id: item++, source_message_id: ID, ...it }); (daemon as any).relay.kick(); },
    files: (list: Array<[string, Uint8Array]> = [['行程表.pdf', randomBytes(20)]], over: Record<string, unknown> = {}) => {
      const files = list.map(([name, data]) => {
        const id = `f_${randomUUID()}`;
        blobs.set(id, data);
        return { id, name, size: data.length, sha256: sha(data) };
      });
      s.push({ type: 'reply', content: '共 5 天', files, ...over });
      return files;
    },
    status: (status: string, id = ID) => until(() => row(id)?.status === status && !daemon.status().busy, () => `${status} (now ${row(id)?.status} ${row(id)?.error_code})`),
    /** Messages with buttons sent to the Owner, and files sent to someone. */
    approvals: () => forms.filter((x) => x.payload.components),
    sentTo: (user: string) => forms.filter((x) => x.channel === dmOf(user) && !x.payload.components),
    /** Asked and waiting for the Owner; returns the approval message. */
    waiting: async (id = ID) => {
      const mine = () => s.approvals().find((x) => x.payload.components[0].components[0].custom_id === `file:send:${id}` && row(id)?.approval_message_id === x.message);
      await until(() => !!mine() && !daemon.status().busy, () => `approval message for ${id} (now ${row(id)?.status} ${row(id)?.error_code})`);
      assert.equal(row(id).status, 'awaiting_approval');
      return mine()!;
    },
    press: (action: 'send' | 'drop', over: Record<string, any> = {}) => {
      const id = over.source ?? ID;
      ws.push({ op: 0, t: 'INTERACTION_CREATE', s: seq++, d: {
        id: String(press++), token: 'interactionTOKENvalue_1234567890', type: 3, channel_id: OWNER_DM,
        data: { component_type: 2, custom_id: `file:${action}:${id}` }, user: { id: OWNER_ID },
        message: { id: row(id)?.approval_message_id ?? '0', channel_id: OWNER_DM }, ...over,
      } });
    },
    /** Edits of a message in this channel: [text, components]. */
    edits: (channel: string) => f.calls.filter((c) => c.init.method === 'PATCH' && c.url.includes(`/channels/${channel}/`)).map((c) => c.body),
    /** Text messages posted there, without edits. */
    posts: (channel: string) => f.calls.filter((c) => c.init.method === 'POST' && c.url.endsWith(`/channels/${channel}/messages`) && typeof c.body?.content === 'string').map((c) => c.body),
    channel: () => f.calls.filter((c) => c.url.includes(`/channels/${CHANNEL_ID}/messages`) && c.body?.content).map((c) => String(c.body.content)),
    notices: () => events.filter((e) => e.event === 'notify').map((e) => e.data),
    set: (relayFiles: Record<string, unknown>) => daemon.setConfig({ config: { relay: { files: relayFiles } } }),
    age: (column: 'created_at' | 'updated_at', ms: number, id = ID) =>
      store.db.prepare(`UPDATE file_deliveries SET ${column} = ? WHERE source_message_id = ?`).run(new Date(Date.now() - ms).toISOString(), id),
    [Symbol.asyncDispose]: () => daemon.shutdown(),
  };
  return s;
}
export type S = Awaited<ReturnType<typeof setup>>;

export const askedBy = (user: string) => `提問的人的 Discord ID：${user}`;
/** MuseCord's own words about the check, in the message with the buttons. */
export const result = (ask: Form) => String(ask.payload.content).split('檢查結果：')[1]!.trim();

/** The Owner's message with buttons shows this result and who asked, and has no buttons left. */
export async function closedWith(s: S, line: string) {
  const text = `${line}\n${askedBy(GUEST)}`;
  await s.until(() => s.edits(OWNER_DM).some((b) => b.content === text), () => `approval message says ${text}, not ${s.edits(OWNER_DM).map((b) => b.content)}`);
  assert.deepEqual(s.edits(OWNER_DM).at(-1).components, []);
  assert.equal(s.edits(OWNER_DM).at(-1).content, text);
}
