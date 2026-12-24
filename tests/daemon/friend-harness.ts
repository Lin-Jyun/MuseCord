import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { ConfigStore } from '../../sidecar/daemon/src/config.ts';
import { Daemon } from '../../sidecar/daemon/src/daemon.ts';
import { Store } from '../../sidecar/daemon/src/db.ts';
import { FileLogger } from '../../sidecar/daemon/src/logger.ts';
import { openStored, storeUpload, type FileStore } from '../../relay/src/files.ts';
import { Hub } from '../../relay/src/hub.ts';
import { handle } from '../../relay/src/router.ts';
import { memSql } from '../relay/helpers.ts';
import { BOT_ID, FAKE_API_TOKEN, FAKE_BOT_TOKEN, fakeFetch, GUILD_ID, json, OWNER_ID, socketFactory, tmpDir } from './helpers.ts';

export const RELAY_TEST_URL = 'https://musecord-relay.example.test';
const URL_ = RELAY_TEST_URL;
const D = 'd'.repeat(64), M = 'm'.repeat(64), F = 'f'.repeat(64);
export const DM_CHANNEL = '610000000000000006';
/** The DM channel Discord opens for this account. */
export const dmOf = (user: string) => (user === OWNER_ID ? DM_CHANNEL : `8${user.slice(1)}`);

function nodeHasher() {
  const h = createHash('sha256');
  return { update: (c: Uint8Array) => void h.update(c), hex: async () => h.digest('hex') };
}

// ---------------------------------------------------------------- end to end (daemon + real router + real hub)
export async function friendHarness(fallback: Record<string, unknown>, opts: { oldWorker?: boolean; /** What the Worker claims to support. */ features?: string[]; /** Discord's file host, as the Worker reaches it. */ cdn?: (url: string, init?: RequestInit) => Response | Promise<Response>; keywords?: string[]; placeholder?: boolean; config?: Record<string, unknown>; from?: { hub: Hub; dir: string; store: Store; tick: (ms: number) => number } } = {}) {
  // `from`: the same relay and the same MuseCord data after a restart.
  let t = Date.now();
  const hub = opts.from?.hub ?? new Hub(memSql(), () => t);
  const env = { DAEMON_TOKEN: D, MUSE_TOKEN: M, FRIEND_TOKEN: F };
  const inbox: any[] = [];
  const call = async (op: string, body: any, limit: number): Promise<unknown> => {
    if (op === 'daemon.inbox') inbox.push(...body.messages);
    const ops: Record<string, () => unknown> = {
      'daemon.inbox': () => hub.daemonInbox(body), 'daemon.outbox': () => hub.daemonOutbox(limit), 'daemon.ack': () => hub.daemonAck(body),
      'daemon.filesDone': () => hub.daemonFilesDone(body),
      'muse.claim': () => hub.museClaim(body), 'muse.progress': () => hub.museProgress(body), 'muse.reply': () => hub.museReply(body),
      'muse.image': () => hub.museImage(body), 'muse.attachment': () => hub.museAttachment(body), 'muse.ack': () => hub.museAck(body),
      'friend.claim': () => hub.friendClaim(body), 'friend.reply': () => hub.friendReply(body), 'friend.ack': () => hub.friendAck(body),
      health: () => (opts.oldWorker ? { ...hub.health(), features: ['progress'] } : opts.features ? { ...hub.health(), features: opts.features } : hub.health()),
    };
    return ops[op]!();
  };
  const files: FileStore | undefined = opts.oldWorker ? undefined : {
    put: (id, name, body) => storeUpload(hub, id, name, body, nodeHasher()),
    get: async (id) => openStored(hub, id),
  };
  /** Never the real network. */
  const cdn = async (url: string, init?: RequestInit) => {
    if (!opts.cdn) throw new TypeError('fetch failed');
    return opts.cdn(url, init);
  };
  /** A request to the relay exactly as it arrives over HTTP. */
  const http = (method: string, path_: string, token: string, body?: string | Uint8Array) =>
    handle(new Request(new URL(path_, URL_), { method, headers: { authorization: `Bearer ${token}` }, body: body as BodyInit | undefined }), env, call, cdn, files);
  const dir = opts.from?.dir ?? tmpDir();
  const store = opts.from?.store ?? new Store(path.join(dir, 'musecord.db'));
  const config = new ConfigStore(dir);
  if (!opts.from) config.set({
    allowed_guild_id: GUILD_ID, trusted_sender_ids: [OWNER_ID], progress: { discord_placeholder: opts.placeholder ?? false },
    muse: { kind: 'relay' }, relay: { url: URL_, poll_interval_ms: 1000, fallback }, ...opts.config,
  });
  let mid = 960000000000000000n;
  const f = fakeFetch((c) => {
    if (c.url.startsWith(URL_)) {
      return handle(new Request(c.url, { method: c.init.method, headers: c.init.headers as Record<string, string>, ...(typeof c.init.body === 'string' ? { body: c.init.body } : {}) }), env, call, cdn, files);
    }
    if (new URL(c.url).hostname === 'cdn.discordapp.com') return cdn(c.url, c.init);
    if (c.url.endsWith('/users/@me/channels')) return json(200, { id: dmOf(c.body.recipient_id) });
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
    for (let i = 0; i < 1000; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)); }
    assert.fail(`timed out: ${what}`);
  };
  return {
    hub, daemon, inbox, until, dir, store, calls: f.calls, tick: opts.from?.tick ?? ((ms: number) => (t += ms)),
    muse: (method: string, path_: string, body?: string | Uint8Array) => http(method, path_, M, body),
    friend: (method: string, path_: string, body?: string | Uint8Array) => http(method, path_, F, body),
    send: async (d: any) => { const n = inbox.length; ws.push({ op: 0, t: 'MESSAGE_CREATE', s: seq++, d }); await until(() => inbox.length > n, 'pushed to the Worker'); },
    dispatch: (type: string, d: any) => ws.push({ op: 0, t: type, s: seq++, d }),
    say: async (d: any) => { ws.push({ op: 0, t: 'MESSAGE_CREATE', s: seq++, d }); },
    kick: () => (daemon as any).relay.kick(),
    said: () => f.calls.filter((c) => /discord\.com.*\/messages(\/\d+)?$/.test(c.url) && c.body?.content).map((c) => String(c.body.content)),
    [Symbol.asyncDispose]: () => daemon.shutdown(),
  };
}
