import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { ConfigStore } from '../../sidecar/daemon/src/config.ts';
import { Daemon } from '../../sidecar/daemon/src/daemon.ts';
import { Store } from '../../sidecar/daemon/src/db.ts';
import { FileLogger } from '../../sidecar/daemon/src/logger.ts';
import { scanPrivacy } from '../../sidecar/daemon/src/privacy.ts';
import {
  BOT_ID, CHANNEL_ID, FAKE_API_TOKEN, FAKE_BOT_TOKEN, GUILD_ID, OWNER_ID, STRANGER_ID,
  fakeFetch, json, message, scanDir, socketFactory, tmpDir,
  type FetchCall,
} from './helpers.ts';

const FRIEND_ID = '210000000000000021';
const PUBLIC_CH = '610000000000000061';
const VOICE_CH = '630000000000000063';
const FRIEND_VOICE = '630000000000000064';
const PUBLIC_VOICE = '630000000000000065';
const UNALLOWED_GUILD = '900000000000000009';
const MUSE_URL = 'https://ai.example.test/v1/chat/completions';
const HELLO = { op: 10, d: { heartbeat_interval: 40_000 } };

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

// ---------------------------------------------------------------- in-process fake music engine

/** A runnable standalone fixture (kept for real-spawn runs); tests drive the same protocol in-process. */
const FIXTURE_LINES = [
  "import readline from 'node:readline';",
  'const state = { status: "idle", current: null, guild_id: null, guild_name: null, channel_id: null, voice_channel_name: null, volume: 50, queue: [], error: null };',
  'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
  'readline.createInterface({ input: process.stdin }).on("line", (line) => {',
  '  if (!line.trim()) return;',
  '  const msg = JSON.parse(line);',
  '  if (msg.event || typeof msg.method !== "string") return;',
  '  const p = msg.params || {};',
  '  const ok = (detail) => send({ id: msg.id, result: { ok: true, detail, state } });',
  '  switch (msg.method) {',
  '    case "configure": send({ id: msg.id, result: { state } }); break;',
  '    case "music.state": send({ id: msg.id, result: state }); break;',
  '    case "music.play": state.status = "playing"; state.current = { title: p.query, requested_by: p.requested_by, requester_name: p.requester_name || null, duration_seconds: 180, position_seconds: 0, thumbnail_url: null }; state.guild_id = p.guild_id; state.channel_id = p.channel_id; state.queue.push({ index: state.queue.length, title: p.query, duration_seconds: 180, requested_by: p.requested_by, requester_name: p.requester_name || null }); ok("已加入佇列：" + p.query); break;',
  '    case "music.pause": state.status = "paused"; ok("已暫停播放"); break;',
  '    case "music.resume": state.status = "playing"; ok("已繼續播放"); break;',
  '    case "music.skip": ok("已跳過目前曲目"); break;',
  '    case "music.stop": Object.assign(state, { status: "idle", current: null, guild_id: null, channel_id: null, queue: [] }); ok("已停止播放並離開語音頻道"); break;',
  '    case "music.volume": state.volume = p.volume; ok("音量已調整為 " + p.volume); break;',
  '    case "music.remove": state.queue = state.queue.filter((q) => q.index !== p.index); ok("已移除佇列曲目"); break;',
  '    case "music.clear": state.queue = []; ok("已清空佇列"); break;',
  '    default: send({ id: msg.id, error: { code: "METHOD_NOT_FOUND", message: "unknown method" } });',
  '  }',
  '});',
  'send({ event: "engine.ready", data: { pid: process.pid } });',
];

class FakeChild extends EventEmitter {
  pid: number;
  stdin: Writable;
  stdout: PassThrough;
  stderr: PassThrough;
  alive = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  buf = '';
  engine: FakeMusicEngine;

  constructor(pid: number, engine: FakeMusicEngine) {
    super();
    this.pid = pid;
    this.engine = engine;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    const self = this;
    this.stdin = new Writable({
      write(chunk, _enc, cb) {
        if (self.alive) {
          self.buf += String(chunk);
          let idx: number;
          while ((idx = self.buf.indexOf('\n')) >= 0) {
            const line = self.buf.slice(0, idx);
            self.buf = self.buf.slice(idx + 1);
            if (line.trim()) self.engine.onLine(self, line);
          }
        }
        cb();
      },
    });
    this.stdin.on('error', () => {});
    this.stdout.on('error', () => {});
    this.stderr.on('error', () => {});
  }

  writeLine(obj: unknown): void {
    if (!this.alive || this.stdout.destroyed || this.stdout.writableEnded) return;
    try {
      this.stdout.write(JSON.stringify(obj) + '\n');
    } catch { /* ignore */ }
  }

  /** Unexpected exit (kill -9 / segfault) → the watchdog should restart. */
  crash(code: number | null = 1, signal: NodeJS.Signals | null = null): void {
    if (!this.alive) return;
    this.alive = false;
    this.exitCode = code;
    this.signalCode = signal;
    try { this.stdout.end(); } catch { /* ignore */ }
    try { this.stderr.end(); } catch { /* ignore */ }
    // Real ChildProcess emits 'exit' first and 'close' once the stdio streams are closed.
    setImmediate(() => {
      this.emit('exit', code, signal);
      this.emit('close', code, signal);
    });
  }

  kill(signal: NodeJS.Signals | string = 'SIGKILL'): boolean {
    if (!this.alive) return true;
    this.crash(null, String(signal) as NodeJS.Signals);
    return true;
  }
}

interface EngineRequestRecord {
  child: FakeChild;
  id: number;
  method: string;
  params: any;
}

class FakeMusicEngine {
  spawns: FakeChild[] = [];
  spawnArgs: Array<{ command: string; args: string[]; options: any }> = [];
  receivedLines: string[] = [];
  requests: EngineRequestRecord[] = [];
  events: Array<{ child: FakeChild; event: string; data: any }> = [];
  responses: Array<{ child: FakeChild; id: any; result?: any; error?: any }> = [];
  pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  state: any = {
    status: 'idle',
    current: null,
    guild_id: null,
    guild_name: null,
    channel_id: null,
    voice_channel_name: null,
    volume: 50,
    queue: [],
    error: null,
  };
  recordFile: string | null = null;
  autoEngineReady = false;
  private requestSeq = 0;

  onLine(child: FakeChild, line: string): void {
    this.receivedLines.push(line);
    if (this.recordFile) {
      try { fs.appendFileSync(this.recordFile, line + '\n'); } catch { /* ignore */ }
    }
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      this.handleRequest(child, msg.id, msg.method, msg.params);
      return;
    }
    if (msg.id !== undefined && ('result' in msg || 'error' in msg)) {
      this.responses.push({ child, id: msg.id, result: msg.result, error: msg.error });
      const pending = this.pending.get(String(msg.id));
      if (pending) {
        this.pending.delete(String(msg.id));
        clearTimeout(pending.timer);
        if (msg.error) pending.reject(new Error(String(msg.error.message ?? 'engine error')));
        else pending.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.event === 'string') {
      this.events.push({ child, event: msg.event, data: msg.data });
    }
  }

  private handleRequest(child: FakeChild, id: number, method: string, params: any): void {
    const p = params && typeof params === 'object' ? params : {};
    this.requests.push({ child, id, method, params: p });
    const reply = (result: unknown) => child.writeLine({ id, result });
    const fail = (code: string, msg: string) => child.writeLine({ id, error: { code, message: msg } });
    switch (method) {
      case 'configure': {
        if (p.config && typeof p.config.default_volume === 'number') this.state.volume = p.config.default_volume;
        reply({ state: { ...this.state } });
        break;
      }
      case 'music.state':
        reply({ ...this.state });
        break;
      case 'music.play': {
        this.state = {
          ...this.state,
          status: 'playing',
          current: {
            title: p.query,
            thumbnail_url: null,
            duration_seconds: 180,
            position_seconds: 0,
            requested_by: p.requested_by,
            requester_name: p.requester_name ?? null,
          },
          guild_id: p.guild_id,
          guild_name: '主伺服器',
          channel_id: p.channel_id,
          queue: [
            ...this.state.queue,
            {
              index: this.state.queue.length,
              title: p.query,
              duration_seconds: 180,
              requested_by: p.requested_by,
              requester_name: p.requester_name ?? null,
            },
          ],
          error: null,
        };
        reply({ ok: true, detail: `已加入佇列：${p.query}`, state: this.state });
        break;
      }
      case 'music.pause':
        this.state = { ...this.state, status: 'paused' };
        reply({ ok: true, detail: '已暫停播放', state: this.state });
        break;
      case 'music.resume':
        this.state = { ...this.state, status: 'playing' };
        reply({ ok: true, detail: '已繼續播放', state: this.state });
        break;
      case 'music.skip':
        reply({ ok: true, detail: '已跳過目前曲目', state: this.state });
        break;
      case 'music.stop':
        this.state = { ...this.state, status: 'idle', current: null, guild_id: null, channel_id: null, queue: [] };
        reply({ ok: true, detail: '已停止播放並離開語音頻道', state: this.state });
        break;
      case 'music.volume':
        this.state = { ...this.state, volume: p.volume };
        reply({ ok: true, detail: `音量已調整為 ${p.volume}`, state: this.state });
        break;
      case 'music.remove':
        this.state = { ...this.state, queue: this.state.queue.filter((q: any) => q.index !== p.index) };
        reply({ ok: true, detail: '已移除佇列曲目', state: this.state });
        break;
      case 'music.clear':
        this.state = { ...this.state, queue: [] };
        reply({ ok: true, detail: '已清空佇列', state: this.state });
        break;
      default:
        fail('METHOD_NOT_FOUND', `unknown method ${method}`);
    }
  }

  notify(child: FakeChild, event: string, data: unknown): void {
    child.writeLine({ event, data });
  }

  request(child: FakeChild, method: string, params: unknown, timeoutMs = 1500): Promise<any> {
    const id = `engine:${++this.requestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`fake engine request timeout: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      child.writeLine({ id, method, params });
    });
  }

  spawn = (command: string, args: string[], options: Record<string, unknown>) => {
    const child = new FakeChild(1000 + this.spawns.length, this);
    this.spawns.push(child);
    this.spawnArgs.push({ command, args: [...args], options });
    if (this.autoEngineReady) {
      queueMicrotask(() => { if (child.alive) this.notify(child, 'engine.ready', { pid: child.pid }); });
    }
    return child as any;
  };

  byMethod(method: string): EngineRequestRecord[] {
    return this.requests.filter((r) => r.method === method);
  }
}

// ---------------------------------------------------------------- daemon harness

interface MuseSpec {
  text?: string;
  toolCalls?: unknown[];
}

interface MusicHarnessOptions {
  configPatch?: Record<string, unknown>;
  explicitEngine?: boolean; // default true
  withDummyDeps?: boolean; // default true
  binDir?: string;
  useDefaultBinDir?: boolean;
  fixturePath?: string;
  engine?: FakeMusicEngine;
  connect?: boolean; // default true → pushes READY
  muse?: (body: any) => MuseSpec | Promise<MuseSpec>;
}

async function createMusicDaemon(opts: MusicHarnessOptions = {}) {
  const dir = tmpDir('musecord-v3-music-');
  const store = new Store(path.join(dir, 'musecord.db'));
  const config = new ConfigStore(dir);
  config.set({
    allowed_guild_ids: [GUILD_ID],
    trusted_sender_ids: [OWNER_ID],
    muse: { kind: 'http_api', endpoint: MUSE_URL, request_format: 'openai_chat', auth_scheme: 'none' },
    ...opts.configPatch,
  });
  const logger = new FileLogger({ dir: path.join(dir, 'logs'), minLevel: 'debug' });
  const binDir = opts.binDir ?? tmpDir('musecord-v3-music-bin-');
  if (opts.withDummyDeps !== false) {
    fs.writeFileSync(path.join(binDir, 'yt-dlp.exe'), 'dummy');
    fs.writeFileSync(path.join(binDir, 'ffmpeg.exe'), 'dummy');
    fs.writeFileSync(path.join(binDir, 'deno.exe'), 'dummy');
  }
  const fixtureDir = tmpDir('musecord-v3-music-fixture-');
  const fixturePath = opts.fixturePath ?? path.join(fixtureDir, 'fake-music-engine.mjs');
  if (!fs.existsSync(fixturePath)) fs.writeFileSync(fixturePath, FIXTURE_LINES.join('\n') + '\n', 'utf8');
  const recordDir = tmpDir('musecord-v3-music-record-');
  const engine = opts.engine ?? new FakeMusicEngine();
  engine.recordFile = path.join(recordDir, 'engine-received.ndjson');

  const events: Array<{ event: string; data: any }> = [];
  const museCalls: any[] = [];
  const posted: Array<{ id: string; channel: string; body: any }> = [];
  const patched: Array<{ id: string; channel: string; body: any }> = [];
  const deleted: Array<{ id: string; channel: string }> = [];
  let nextId = 980000000000000000n;
  const f = fakeFetch(async (call) => {
    const method = (call.init.method ?? 'GET').toUpperCase();
    const u = new URL(call.url);
    if (call.url === MUSE_URL) {
      museCalls.push(call.body);
      const spec = (await opts.muse?.(call.body)) ?? { text: 'ok' };
      return json(200, {
        choices: [
          {
            message: {
              content: spec.text ?? '',
              ...(spec.toolCalls ? { tool_calls: spec.toolCalls } : {}),
            },
          },
        ],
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
  const explicitEngine = opts.explicitEngine !== false;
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
    musicEngineCommand: explicitEngine ? [process.execPath, fixturePath] : undefined,
    musicEngineSpawn: engine.spawn,
    theaterSocket: () => ({ send() {}, close() {}, addEventListener() {} }),
    musicBinDir: opts.useDefaultBinDir ? undefined : binDir,
  });
  await daemon.bootstrap({
    secrets: {
      discord_bot_token: FAKE_BOT_TOKEN,
      local_api_token: FAKE_API_TOKEN,
      muse_api_key: null,
      relay_daemon_token: null,
      privacy_keywords: [],
    },
  });
  assert.ok(daemon.starting, 'daemon started the bot preflight');
  await daemon.starting;
  const ws = sf.last();
  assert.ok(ws, 'gateway socket created');
  let seq = 2;
  if (opts.connect !== false) {
    ws!.push(HELLO);
    ws!.push({
      op: 0,
      t: 'READY',
      s: 1,
      d: {
        session_id: 'sess-1',
        resume_gateway_url: 'wss://r.discord.gg',
        user: { id: BOT_ID, username: 'muse' },
        guilds: [{ id: GUILD_ID, name: '主伺服器' }],
      },
    });
  }
  const pushEvent = (t: string, d: any) => {
    ws!.push({ op: 0, t, s: seq++, d });
  };
  const send = (d: any) => pushEvent('MESSAGE_CREATE', d);
  const voiceState = (userId: string, channelId: string | null, guildId = GUILD_ID, extra: Record<string, unknown> = {}) =>
    pushEvent('VOICE_STATE_UPDATE', {
      guild_id: guildId,
      channel_id: channelId,
      user_id: userId,
      session_id: 'voice-session',
      self_mute: false,
      self_deaf: false,
      ...extra,
    });
  const close = async () => {
    await daemon.shutdown();
    await sleep(5);
    try { store.close(); } catch { /* already closed */ }
  };
  return {
    dir, store, config, logger, daemon, engine, events, museCalls, posted, patched, deleted, calls: f.calls,
    binDir, fixturePath, recordDir, ws, sf, send, pushEvent, voiceState, close,
  };
}

function httpJson(port: number, method: string, reqPath: string, opts: { token?: string; body?: unknown } = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = {};
    if (data !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(data));
    }
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => {
        let parsed: any = null;
        try { parsed = buf ? JSON.parse(buf) : null; } catch { parsed = buf; }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------------- bootstrap / configure / voice events

test('v3 music bridge: configure carries bot token + deps paths + music config; READY and engine.ready re-configure with bot_user_id; token never logged', async () => {
  const d = await createMusicDaemon();
  try {
    // The engine is spawned during bootstrap, before READY, with the explicit command and no shell.
    assert.equal(d.engine.spawns.length, 1);
    assert.equal(d.engine.spawnArgs[0]!.command, process.execPath);
    assert.deepEqual(d.engine.spawnArgs[0]!.args, [d.fixturePath]);
    assert.equal(d.engine.spawnArgs[0]!.options.shell, false);
    assert.equal(d.engine.spawnArgs[0]!.options.windowsHide, true);
    assert.deepEqual(d.engine.spawnArgs[0]!.options.stdio, ['pipe', 'pipe', 'pipe']);

    await waitFor(() => d.engine.byMethod('configure').some((r) => r.params.bot_user_id === BOT_ID), 'configure after READY with bot_user_id');
    const configures = d.engine.byMethod('configure');
    const first = configures[0]!.params;
    assert.equal(first.bot_token, FAKE_BOT_TOKEN, 'bootstrap configure carries the bot token over stdin');
    assert.equal(first.bot_user_id, null, 'bot_user_id is not known before READY');
    assert.equal(first.yt_dlp_path, path.join(d.binDir, 'yt-dlp.exe'));
    assert.equal(first.ffmpeg_path, path.join(d.binDir, 'ffmpeg.exe'));
    assert.equal(first.deno_path, path.join(d.binDir, 'deno.exe'));
    assert.deepEqual(first.config, d.config.get().music, 'configure forwards the full music config');
    assert.equal(first.config.allow_public, false);

    const afterReady = configures.find((r) => r.params.bot_user_id === BOT_ID)!;
    assert.equal(afterReady.params.bot_token, FAKE_BOT_TOKEN);
    assert.equal(afterReady.params.yt_dlp_path, path.join(d.binDir, 'yt-dlp.exe'));

    // engine.ready event triggers another configure (same bot user id)
    const countBefore = configures.length;
    d.engine.notify(d.engine.spawns[0]!, 'engine.ready', { pid: 1 });
    await waitFor(() => d.engine.byMethod('configure').length > countBefore, 'configure after engine.ready');
    const latest = d.engine.byMethod('configure').at(-1)!;
    assert.equal(latest.params.bot_user_id, BOT_ID);
    assert.equal(latest.params.bot_token, FAKE_BOT_TOKEN);

    await waitFor(() => d.daemon.status().music_status === 'idle', 'music status idle after configure response');
    assert.ok(d.events.some((e) => e.event === 'music_state' && e.data?.status === 'idle'));

    // The token was sent to the engine over stdin (recorded outside dataDir) but never reaches daemon logs/config/db.
    await d.close();
    const recorded = fs.readFileSync(path.join(d.recordDir, 'engine-received.ndjson'), 'utf8');
    assert.ok(recorded.includes('"method":"configure"'));
    assert.ok(recorded.includes(FAKE_BOT_TOKEN), 'fixture record confirms the configure payload carried the token');
    const disk = readAllFiles(d.dir);
    assert.ok(!disk.includes(FAKE_BOT_TOKEN), 'bot token never appears in daemon data dir (config/db/logs)');
    assert.ok(!scanDir(path.join(d.dir, 'logs')).includes(FAKE_BOT_TOKEN));
    // shutdown stops the engine without a watchdog restart
    assert.equal(d.engine.spawns.length, 1);
  } finally {
    await d.close();
  }
});

test('v3 music bridge: VOICE_STATE/SERVER events reach the engine; gateway.voice_state_update sends op4; READY sends gateway.session_reset', async () => {
  const d = await createMusicDaemon();
  try {
    await waitFor(() => d.engine.byMethod('configure').some((r) => r.params.bot_user_id === BOT_ID), 'configured');
    const child = d.engine.spawns[0]!;
    await waitFor(() => d.engine.events.some((e) => e.event === 'gateway.session_reset'), 'gateway.session_reset sent on READY');

    const memberVoicePayload = {
      guild_id: GUILD_ID,
      channel_id: VOICE_CH,
      user_id: OWNER_ID,
      session_id: 'vs-1',
      self_mute: false,
      self_deaf: true,
    };
    d.pushEvent('VOICE_STATE_UPDATE', memberVoicePayload);
    await waitFor(() => d.engine.events.some((e) => e.event === 'voice.state'), 'member voice.state forwarded');
    assert.deepEqual(d.engine.events.find((e) => e.event === 'voice.state')!.data, memberVoicePayload);

    // Bot's own VOICE_STATE_UPDATE is forwarded as gateway.on_voice_state_update
    const botVoicePayload = {
      guild_id: GUILD_ID,
      channel_id: VOICE_CH,
      user_id: BOT_ID,
      session_id: 'bot-vs-1',
      self_mute: false,
      self_deaf: true,
    };
    d.pushEvent('VOICE_STATE_UPDATE', botVoicePayload);
    await waitFor(() => d.engine.events.some((e) => e.event === 'gateway.on_voice_state_update'), 'bot voice state forwarded');
    assert.deepEqual(d.engine.events.find((e) => e.event === 'gateway.on_voice_state_update')!.data, botVoicePayload);

    const serverPayload = { guild_id: GUILD_ID, token: 'voice-token-abc', endpoint: 'voice.example.test:443' };
    d.pushEvent('VOICE_SERVER_UPDATE', serverPayload);
    await waitFor(() => d.engine.events.some((e) => e.event === 'gateway.on_voice_server_update'), 'voice server forwarded');
    assert.deepEqual(d.engine.events.find((e) => e.event === 'gateway.on_voice_server_update')!.data, serverPayload);

    // leave voice is forwarded too (channel_id null)
    d.voiceState(OWNER_ID, null);
    await waitFor(() => d.engine.events.filter((e) => e.event === 'voice.state').length === 2, 'voice.state leave forwarded');
    assert.equal(d.engine.events.filter((e) => e.event === 'voice.state')[1]!.data.channel_id, null);

    // engine → daemon gateway.voice_state_update request → main gateway op 4
    assert.equal(d.daemon.status().bot, 'ready', 'gateway must be READY before op4 bridge test');
    const sentBefore = d.ws!.sent.length;
    const join = await d.engine.request(child, 'gateway.voice_state_update', {
      guild_id: GUILD_ID,
      channel_id: VOICE_CH,
      self_mute: true,
      self_deaf: false,
    });
    assert.deepEqual(join, { ok: true });
    const newOps = d.ws!.sent.slice(sentBefore);
    const op4 = newOps.find((p: any) => p.op === 4);
    assert.ok(op4, 'gateway op4 sent');
    assert.deepEqual(op4.d, { guild_id: GUILD_ID, channel_id: VOICE_CH, self_mute: true, self_deaf: false });
    const resp = d.engine.responses.find((r) => r.id === 'engine:1')!;
    assert.ok(resp, 'engine received the RPC response');
    assert.deepEqual(resp.result, { ok: true });
    assert.equal(resp.error, undefined);

    // leave via engine request → op4 with channel_id null
    const sentBeforeLeave = d.ws!.sent.length;
    const leave = await d.engine.request(child, 'gateway.voice_state_update', { guild_id: GUILD_ID, channel_id: null });
    assert.deepEqual(leave, { ok: true });
    const op4Leave = d.ws!.sent.slice(sentBeforeLeave).find((p: any) => p.op === 4);
    assert.ok(op4Leave);
    assert.equal(op4Leave.d.channel_id, null);

    // invalid params from the engine → structured error, no op4
    const sentBeforeInvalid = d.ws!.sent.length;
    const invalidErr = await d.engine.request(child, 'gateway.voice_state_update', { guild_id: 123, channel_id: VOICE_CH }).then(
      () => null,
      (err: Error) => err,
    );
    assert.ok(invalidErr, 'invalid params yields an error response, not a result');
    const invalidResp = d.engine.responses.at(-1)!;
    assert.equal(invalidResp.error?.code, 'gateway_unavailable');
    assert.equal(d.ws!.sent.length, sentBeforeInvalid, 'no op4 for invalid voice_state params');

    // Re-IDENTIFY (second READY) emits another gateway.session_reset
    const resetsBefore = d.engine.events.filter((e) => e.event === 'gateway.session_reset').length;
    d.ws!.push({
      op: 0,
      t: 'READY',
      s: 99,
      d: {
        session_id: 'sess-2',
        resume_gateway_url: 'wss://r2.discord.gg',
        user: { id: BOT_ID, username: 'muse' },
        guilds: [{ id: GUILD_ID, name: '主伺服器' }],
      },
    });
    await waitFor(
      () => d.engine.events.filter((e) => e.event === 'gateway.session_reset').length > resetsBefore,
      'gateway.session_reset sent after re-IDENTIFY',
    );
  } finally {
    await d.close();
  }
});

test('v3 music bridge: engine gateway.voice_state_update before READY returns a gateway_unavailable error', async () => {
  const d = await createMusicDaemon({ connect: false });
  try {
    await waitFor(() => d.engine.byMethod('configure').length >= 1, 'engine spawned and configured during bootstrap');
    const child = d.engine.spawns[0]!;
    assert.equal(d.daemon.status().bot, 'connecting');
    const err = await d.engine.request(child, 'gateway.voice_state_update', { guild_id: GUILD_ID, channel_id: VOICE_CH }).then(
      () => null,
      (e: Error) => e,
    );
    assert.ok(err instanceof Error, 'failed gateway request resolves as an RPC error');
    const resp = d.engine.responses.at(-1)!;
    assert.equal(resp.error?.code, 'gateway_unavailable');
    assert.match(String(resp.error?.message), /Gateway/);
    assert.equal(d.ws!.sent.filter((p: any) => p.op === 4).length, 0, 'no op4 before gateway READY');
  } finally {
    await d.close();
  }
});

// ---------------------------------------------------------------- IPC roundtrip / voice target / permissions

test('v3 music bridge IPC: music.state/play/pause/resume/skip/stop/volume/remove/clear roundtrip; missing voice channel gives structured error without calling the engine', async () => {
  const d = await createMusicDaemon();
  try {
    await waitFor(() => d.engine.byMethod('configure').some((r) => r.params.bot_user_id === BOT_ID), 'configured');
    await waitFor(() => d.daemon.status().music_status === 'idle', 'idle');
    const plays = () => d.engine.byMethod('music.play').length;

    // --- no voice state: App/direct play returns a helpful structured error and the engine is NOT called
    const noTarget = await d.daemon.musicPlay({ query: '不存在的目標' });
    assert.equal(noTarget.ok, false);
    assert.match(noTarget.detail, /找不到可加入的語音頻道/);
    assert.equal(plays(), 0, 'engine music.play must not be called without a voice channel target');
    assert.equal(noTarget.state.status, 'idle');
    await assert.rejects(d.daemon.musicPlay({ query: '   ' }), (e: any) => e.code === 'invalid_params');
    const guildOnly = await d.daemon.musicPlay({ query: '只有伺服器', guild_id: GUILD_ID });
    assert.equal(guildOnly.ok, false);
    assert.match(guildOnly.detail, /請先加入語音頻道/);
    assert.equal(plays(), 0);
    const wrongGuild = await d.daemon.musicPlay({ query: '外服', guild_id: UNALLOWED_GUILD, channel_id: VOICE_CH });
    assert.equal(wrongGuild.ok, false);
    assert.match(wrongGuild.detail, /不在白名單/);
    assert.equal(plays(), 0);

    // --- owner joins a voice channel → play picks the author's channel
    d.voiceState(OWNER_ID, VOICE_CH);
    const state = await d.daemon.musicState();
    assert.equal(d.engine.byMethod('music.state').length, 1);
    assert.equal(state.status, 'idle');
    assert.equal(state.volume, 50);
    assert.deepEqual(state.deps, { yt_dlp: true, ffmpeg: true, deno: true });

    const played = await d.daemon.musicPlay({ query: '晴天' });
    assert.equal(played.ok, true);
    assert.match(played.detail, /已加入佇列：晴天/);
    let playReq = d.engine.byMethod('music.play').at(-1)!;
    assert.deepEqual(playReq.params, {
      query: '晴天',
      guild_id: GUILD_ID,
      channel_id: VOICE_CH,
      requested_by: OWNER_ID,
      requester_name: 'Owner',
      trust_scope: 'owner',
    });
    assert.equal(played.state.status, 'playing');
    assert.equal(played.state.current?.title, '晴天');
    assert.equal(d.daemon.status().music_status, 'playing');

    const paused = await d.daemon.musicAction('pause', {});
    assert.equal(paused.ok, true);
    assert.match(paused.detail, /已暫停播放/);
    assert.equal(d.engine.byMethod('music.pause').length, 1);
    assert.equal(d.daemon.status().music_status, 'paused');

    const resumed = await d.daemon.musicAction('resume', {});
    assert.equal(resumed.ok, true);
    assert.match(resumed.detail, /已繼續播放/);
    assert.equal(d.engine.byMethod('music.resume').length, 1);
    assert.equal(d.daemon.status().music_status, 'playing');

    const skipped = await d.daemon.musicAction('skip', {});
    assert.equal(skipped.ok, true);
    assert.match(skipped.detail, /已跳過目前曲目/);
    assert.equal(d.engine.byMethod('music.skip').length, 1);

    const vol = await d.daemon.musicAction('volume', { volume: 70 });
    assert.equal(vol.ok, true);
    assert.equal(vol.state.volume, 70);
    assert.deepEqual(d.engine.byMethod('music.volume').at(-1)!.params, { volume: 70 });
    const volumeCalls = d.engine.byMethod('music.volume').length;
    for (const bad of [{ volume: 101 }, { volume: -1 }, { volume: 'loud' }, {}]) {
      await assert.rejects(d.daemon.musicAction('volume', bad), (e: any) => e.code === 'invalid_params');
    }
    assert.equal(d.engine.byMethod('music.volume').length, volumeCalls, 'invalid volumes never reach the engine');

    const removed = await d.daemon.musicAction('remove', { index: 0 });
    assert.equal(removed.ok, true);
    assert.deepEqual(d.engine.byMethod('music.remove').at(-1)!.params, { index: 0 });
    const removeCalls = d.engine.byMethod('music.remove').length;
    for (const bad of [{ index: -1 }, { index: 1.5 }, {}]) {
      await assert.rejects(d.daemon.musicAction('remove', bad), (e: any) => e.code === 'invalid_params');
    }
    assert.equal(d.engine.byMethod('music.remove').length, removeCalls);

    const cleared = await d.daemon.musicAction('clear', {});
    assert.equal(cleared.ok, true);
    assert.equal(d.engine.byMethod('music.clear').length, 1);

    const stopped = await d.daemon.musicAction('stop', {});
    assert.equal(stopped.ok, true);
    assert.match(stopped.detail, /已停止播放並離開語音頻道/);
    assert.equal(d.engine.byMethod('music.stop').length, 1);
    assert.equal(stopped.state.guild_id, null);
    assert.equal(d.daemon.status().music_status, 'idle');

    // explicit guild_id + channel_id target also works
    const explicit = await d.daemon.musicPlay({ query: '第二首', guild_id: GUILD_ID, channel_id: VOICE_CH });
    assert.equal(explicit.ok, true);
    playReq = d.engine.byMethod('music.play').at(-1)!;
    assert.equal(playReq.params.query, '第二首');
    assert.equal(playReq.params.guild_id, GUILD_ID);
    assert.equal(playReq.params.channel_id, VOICE_CH);

    // engine-pushed music.state events drive status().music_status
    const child = d.engine.spawns[0]!;
    d.engine.notify(child, 'music.state', { ...d.engine.state, status: 'paused' });
    await waitFor(() => d.daemon.status().music_status === 'paused', 'paused from engine event');
    d.engine.notify(child, 'music.state', { ...d.engine.state, status: 'playing' });
    await waitFor(() => d.daemon.status().music_status === 'playing', 'playing from engine event');
    d.engine.notify(child, 'music.state', { ...d.engine.state, status: 'error', error: '播放大失敗' });
    await waitFor(() => d.daemon.status().music_status === 'error', 'error from engine event');
    assert.ok(d.events.filter((e) => e.event === 'music_state').length >= 3);
    d.engine.notify(child, 'music.state', { ...d.engine.state, status: 'idle', error: null });
    await waitFor(() => d.daemon.status().music_status === 'idle', 'idle from engine event');
  } finally {
    await d.close();
  }
});

test('v3 music bridge: Muse natural tool_calls invoke music.play and honor owner/friend/public permissions and allow flags', async () => {
  const queue: MuseSpec[] = [];
  const d = await createMusicDaemon({
    configPatch: {
      progress: { discord_placeholder: false },
      music: { allow_friends: false, allow_public: false },
      access: {
        friends: { enabled: true, user_ids: [FRIEND_ID] },
        public_channels: { enabled: true, channel_ids: [PUBLIC_CH] },
        user_cooldown_seconds: 0,
        channel_cooldown_seconds: 0,
      },
    },
    muse: () => queue.shift() ?? { text: 'ok' },
  });
  const playCount = () => d.engine.byMethod('music.play').length;
  const replyText = (src: string) => {
    const p = d.posted.filter((x) => x.body?.message_reference?.message_id === src).at(-1);
    return p ? String(p.body.content) : '';
  };
  try {
    await waitFor(() => d.engine.byMethod('configure').some((r) => r.params.bot_user_id === BOT_ID), 'configured');
    d.voiceState(OWNER_ID, VOICE_CH);
    d.voiceState(FRIEND_ID, FRIEND_VOICE);
    d.voiceState(STRANGER_ID, PUBLIC_VOICE);

    // owner is always allowed, even with both allow flags off
    const OWNER_SRC = '940000000000000001';
    queue.push({ text: '主人好', toolCalls: [{ name: 'music.play', args: { query: '主人之歌' } }] });
    d.send(message({ id: OWNER_SRC, content: `<@${BOT_ID}> 主人點歌` }));
    await d.daemon.idle();
    await waitFor(() => playCount() === 1, 'owner tool call executed');
    assert.equal(replyText(OWNER_SRC), '主人好');
    let play = d.engine.byMethod('music.play').at(-1)!;
    assert.equal(play.params.query, '主人之歌');
    assert.equal(play.params.requested_by, OWNER_ID);
    assert.equal(play.params.requester_name, 'Owner');
    assert.equal(play.params.guild_id, GUILD_ID);
    assert.equal(play.params.channel_id, VOICE_CH, 'owner play targets the author voice channel');
    assert.equal(play.params.trust_scope, 'owner');

    // friend with allow_friends=false → warning reply, engine untouched
    const FRIEND_SRC = '940000000000000002';
    queue.push({ text: '', toolCalls: [{ name: 'music.play', args: { query: '朋友之歌' } }] });
    d.send(message({ id: FRIEND_SRC, author: { id: FRIEND_ID, username: 'friend' }, content: `<@${BOT_ID}> 朋友點歌` }));
    await d.daemon.idle();
    await waitFor(() => replyText(FRIEND_SRC) !== '', 'friend denial reply');
    assert.match(replyText(FRIEND_SRC), /未開放朋友使用音樂功能/);
    assert.equal(playCount(), 1, 'friend tool call not executed when allow_friends=false');

    // public with allow_public=false → warning reply, engine untouched
    const PUBLIC_SRC = '940000000000000003';
    queue.push({ text: '', toolCalls: [{ name: 'music.play', args: { query: '公開之歌' } }] });
    d.send(message({ id: PUBLIC_SRC, author: { id: STRANGER_ID, username: 'public' }, channel_id: PUBLIC_CH, content: `<@${BOT_ID}> 公開點歌` }));
    await d.daemon.idle();
    await waitFor(() => replyText(PUBLIC_SRC) !== '', 'public denial reply');
    assert.match(replyText(PUBLIC_SRC), /未開放公開頻道使用音樂功能/);
    assert.equal(playCount(), 1, 'public tool call not executed when allow_public=false');
    assert.ok(!d.engine.receivedLines.some((l) => l.includes('朋友之歌') || l.includes('公開之歌')));

    // flip the flags → friend and public are now honored with their own voice channel and scope
    await d.daemon.setConfig({ config: { music: { allow_friends: true, allow_public: true } } });
    assert.equal(d.config.get().music.allow_friends, true);
    assert.equal(d.config.get().music.allow_public, true);

    const FRIEND_SRC2 = '940000000000000004';
    queue.push({
      text: '',
      toolCalls: [{ type: 'function', function: { name: 'music.play', arguments: JSON.stringify({ url: 'https://www.youtube.com/watch?v=abc123' }) } }],
    });
    d.send(message({ id: FRIEND_SRC2, author: { id: FRIEND_ID, username: 'friend' }, content: `<@${BOT_ID}> 朋友再點` }));
    await d.daemon.idle();
    await waitFor(() => playCount() === 2, 'friend tool call executed after allow_friends=true');
    play = d.engine.byMethod('music.play').at(-1)!;
    assert.equal(play.params.query, 'https://www.youtube.com/watch?v=abc123');
    assert.equal(play.params.requested_by, FRIEND_ID);
    assert.equal(play.params.requester_name, '朋友');
    assert.equal(play.params.guild_id, GUILD_ID);
    assert.equal(play.params.channel_id, FRIEND_VOICE);
    assert.equal(play.params.trust_scope, 'friend');
    assert.match(replyText(FRIEND_SRC2), /已加入佇列：https:\/\/www\.youtube\.com\/watch\?v=abc123/);

    const PUBLIC_SRC2 = '940000000000000005';
    queue.push({ text: '', toolCalls: [{ name: 'music.volume', args: { value: 35 } }] });
    d.send(message({ id: PUBLIC_SRC2, author: { id: STRANGER_ID, username: 'public' }, channel_id: PUBLIC_CH, content: `<@${BOT_ID}> 公開調音量` }));
    await d.daemon.idle();
    await waitFor(() => d.engine.byMethod('music.volume').length === 1, 'public volume tool call executed after allow_public=true');
    assert.deepEqual(d.engine.byMethod('music.volume')[0]!.params, { volume: 35 });
    assert.match(replyText(PUBLIC_SRC2), /音量已調整為 35/);

    const PUBLIC_SRC3 = '940000000000000006';
    queue.push({ text: '', toolCalls: [{ name: 'music.play', args: { keyword: '公開之歌' } }] });
    d.send(message({ id: PUBLIC_SRC3, author: { id: STRANGER_ID, username: 'public' }, channel_id: PUBLIC_CH, content: `<@${BOT_ID}> 公開也點歌` }));
    await d.daemon.idle();
    await waitFor(() => playCount() === 3, 'public play executed after allow_public=true');
    play = d.engine.byMethod('music.play').at(-1)!;
    assert.equal(play.params.query, '公開之歌');
    assert.equal(play.params.requested_by, STRANGER_ID);
    assert.equal(play.params.requester_name, '訪客');
    assert.equal(play.params.channel_id, PUBLIC_VOICE);
    assert.equal(play.params.trust_scope, 'public');
    assert.equal(d.museCalls.length, 6, 'each message reached Muse once');
  } finally {
    await d.close();
  }
});

test('v3 music bridge: Discord music commands (`!play`, `!pause`, `!volume`, `!queue`, `!skip`, `!stop`) bridge to the engine and honor permissions', async () => {
  const d = await createMusicDaemon({
    configPatch: {
      progress: { discord_placeholder: false },
      music: { allow_friends: false, allow_public: false },
      access: {
        friends: { enabled: true, user_ids: [FRIEND_ID] },
        public_channels: { enabled: true, channel_ids: [PUBLIC_CH] },
        user_cooldown_seconds: 0,
        channel_cooldown_seconds: 0,
      },
    },
    muse: () => ({ text: '（AI 回覆）' }),
  });
  const replyFor = (src: string) => d.posted.filter((p) => p.body?.message_reference?.message_id === src).at(-1)?.body?.content as string | undefined;
  const waitReply = async (src: string) => {
    await waitFor(() => typeof replyFor(src) === 'string', `reply for ${src}`, 1500);
    return replyFor(src)!;
  };
  try {
    await waitFor(() => d.engine.byMethod('configure').some((r) => r.params.bot_user_id === BOT_ID), 'configured');
    await waitFor(() => d.daemon.status().music_status === 'idle', 'idle');
    d.voiceState(OWNER_ID, VOICE_CH);
    d.voiceState(FRIEND_ID, FRIEND_VOICE);
    d.voiceState(STRANGER_ID, PUBLIC_VOICE);

    // owner !play → music.play targets the author's voice channel, no AI call
    const SRC = '941000000000000001';
    d.send(message({ id: SRC, content: `<@${BOT_ID}> !play 晴天` }));
    await waitFor(() => d.engine.byMethod('music.play').length >= 1, '!play command bridged to music.play', 1000);
    const play = d.engine.byMethod('music.play').at(-1)!;
    assert.equal(play.params.query, '晴天');
    assert.equal(play.params.guild_id, GUILD_ID);
    assert.equal(play.params.channel_id, VOICE_CH);
    assert.equal(play.params.requested_by, OWNER_ID);
    assert.equal(play.params.trust_scope, 'owner');
    const playReply = await waitReply(SRC);
    assert.match(playReply, /已加入佇列：晴天/);
    assert.equal(d.museCalls.length, 0, 'music commands never go to the AI');

    // other owner commands
    d.send(message({ id: '941000000000000002', content: `<@${BOT_ID}> !pause` }));
    assert.match(await waitReply('941000000000000002'), /已暫停播放/);
    assert.equal(d.engine.byMethod('music.pause').length, 1);
    d.send(message({ id: '941000000000000003', content: `<@${BOT_ID}> !volume 40` }));
    assert.match(await waitReply('941000000000000003'), /音量已調整為 40/);
    assert.deepEqual(d.engine.byMethod('music.volume').at(-1)!.params, { volume: 40 });
    d.send(message({ id: '941000000000000004', content: `<@${BOT_ID}> !queue` }));
    const queueReply = await waitReply('941000000000000004');
    assert.match(queueReply, /晴天/);
    assert.ok(d.engine.byMethod('music.state').length >= 1);
    d.send(message({ id: '941000000000000005', content: `<@${BOT_ID}> !skip` }));
    assert.match(await waitReply('941000000000000005'), /已跳過目前曲目/);
    assert.equal(d.engine.byMethod('music.skip').length, 1);
    d.send(message({ id: '941000000000000006', content: `<@${BOT_ID}> !stop` }));
    assert.match(await waitReply('941000000000000006'), /已停止播放並離開語音頻道/);
    assert.equal(d.engine.byMethod('music.stop').length, 1);
    d.send(message({ id: '941000000000000007', content: `<@${BOT_ID}> !play` }));
    assert.match(await waitReply('941000000000000007'), /請輸入歌名或 YouTube 網址/);
    assert.equal(d.engine.byMethod('music.play').length, 1, 'empty !play does not call the engine');

    // friend with allow_friends=false → denied, engine untouched
    d.send(message({ id: '941000000000000008', author: { id: FRIEND_ID, username: 'friend' }, content: `<@${BOT_ID}> !play 朋友之歌` }));
    assert.match(await waitReply('941000000000000008'), /沒有使用音樂功能的權限/);
    assert.equal(d.engine.byMethod('music.play').length, 1);
    // public with allow_public=false → denied, engine untouched
    d.send(message({ id: '941000000000000009', author: { id: STRANGER_ID, username: 'public' }, channel_id: PUBLIC_CH, content: `<@${BOT_ID}> !play 公開之歌` }));
    assert.match(await waitReply('941000000000000009'), /沒有使用音樂功能的權限/);
    assert.equal(d.engine.byMethod('music.play').length, 1);

    // enable allow flags → friend and public commands use their own voice channels and scope
    await d.daemon.setConfig({ config: { music: { allow_friends: true, allow_public: true } } });
    d.send(message({ id: '941000000000000010', author: { id: FRIEND_ID, username: 'friend' }, content: `<@${BOT_ID}> !點歌 朋友之歌` }));
    assert.match(await waitReply('941000000000000010'), /已加入佇列：朋友之歌/);
    let lastPlay = d.engine.byMethod('music.play').at(-1)!;
    assert.equal(lastPlay.params.requested_by, FRIEND_ID);
    assert.equal(lastPlay.params.channel_id, FRIEND_VOICE);
    assert.equal(lastPlay.params.trust_scope, 'friend');
    d.send(message({ id: '941000000000000011', author: { id: STRANGER_ID, username: 'public' }, channel_id: PUBLIC_CH, content: `<@${BOT_ID}> !play 公開之歌` }));
    assert.match(await waitReply('941000000000000011'), /已加入佇列：公開之歌/);
    lastPlay = d.engine.byMethod('music.play').at(-1)!;
    assert.equal(lastPlay.params.requested_by, STRANGER_ID);
    assert.equal(lastPlay.params.channel_id, PUBLIC_VOICE);
    assert.equal(lastPlay.params.trust_scope, 'public');
    assert.equal(d.museCalls.length, 0, 'no music command ever reached the AI');
  } finally {
    await d.close();
  }
});

// ---------------------------------------------------------------- watchdog / enable toggle

test('v3 music bridge watchdog: killed/crashed engine respawns; 4 crashes in 5 minutes halt with music_status=error while the text bot stays ready', async () => {
  const d = await createMusicDaemon({
    configPatch: { progress: { discord_placeholder: false } },
    muse: () => ({ text: '文字 Bot 仍正常' }),
  });
  try {
    await waitFor(() => d.engine.byMethod('configure').some((r) => r.params.bot_user_id === BOT_ID), 'configured');
    await waitFor(() => d.daemon.status().music_status === 'idle', 'idle');
    const wsBefore = d.ws;

    // 1) external kill (as if the process were killed) → respawn after ~500ms
    assert.equal(d.engine.spawns.length, 1, 'exactly one engine before kill');
    d.engine.spawns[0]!.kill('SIGKILL');
    await waitFor(() => d.engine.spawns.length === 2, 'respawn after external kill', 2500);
    assert.equal(d.engine.spawns[1]!.alive, true);
    await waitFor(
      () => d.engine.byMethod('configure').some((r) => r.child === d.engine.spawns[1] && r.params.bot_user_id === BOT_ID),
      'respawned engine configured with READY bot_user_id',
    );
    assert.equal(d.daemon.status().bot, 'ready', 'text bot ready after engine kill');
    assert.equal(d.ws, wsBefore, 'gateway socket untouched by engine crash');

    // 2) crash → respawn after ~1000ms
    d.engine.spawns[1]!.crash(1, null);
    await waitFor(() => d.engine.spawns.length === 3, '2nd respawn', 3000);
    // 3) crash → respawn after ~1500ms
    d.engine.spawns[2]!.crash(1, null);
    await waitFor(() => d.engine.spawns.length === 4, '3rd respawn', 3500);
    // 4) crash within the 5 minute window → HALT (no 5th child)
    d.engine.spawns[3]!.crash(1, null);
    await waitFor(() => d.daemon.status().music_status === 'error', 'music_status error after 4th crash');
    await sleep(400);
    assert.equal(d.engine.spawns.length, 4, 'no further respawn after the 4th crash');
    assert.equal(d.daemon.status().bot, 'ready', 'text bot unaffected by watchdog halt');
    assert.equal(d.ws, wsBefore);
    assert.ok(d.events.some((e) => e.event === 'notify' || e.event === 'status'));

    // music actions now fail cleanly, without touching the engine
    const requestsBefore = d.engine.requests.length;
    const play = await d.daemon.musicPlay({ query: '不該播放', guild_id: GUILD_ID, channel_id: VOICE_CH });
    assert.equal(play.ok, false);
    assert.match(play.detail, /已停止/);
    const pause = await d.daemon.musicAction('pause', {});
    assert.equal(pause.ok, false);
    assert.match(pause.detail, /已停止/);
    assert.equal(d.engine.requests.length, requestsBefore, 'no engine requests after watchdog halt');

    // text chat still works end-to-end
    const SRC = '942000000000000001';
    d.send(message({ id: SRC, content: `<@${BOT_ID}> 還在嗎` }));
    await d.daemon.idle();
    await waitFor(() => d.store.getReplies(SRC)[0]?.status === 'sent', 'text reply still delivered');
    assert.ok(d.posted.some((p) => p.body?.content === '文字 Bot 仍正常'));
    assert.equal(d.daemon.status().bot, 'ready');
  } finally {
    await d.close();
  }
});

test('v3 music bridge: disabling music stops the engine without a watchdog respawn; re-enabling spawns and configures a new engine', async () => {
  const d = await createMusicDaemon();
  try {
    await waitFor(() => d.engine.byMethod('configure').some((r) => r.params.bot_user_id === BOT_ID), 'configured');
    assert.equal(d.engine.spawns.length, 1);
    const first = d.engine.spawns[0]!;

    await d.daemon.setConfig({ config: { music: { enabled: false } } });
    await waitFor(() => d.daemon.status().music_status === 'disabled', 'status disabled');
    await waitFor(() => first.alive === false, 'engine stopped on disable');
    assert.equal(d.daemon.status().music_status, 'disabled');
    const play = await d.daemon.musicPlay({ query: '點歌' });
    assert.equal(play.ok, false);
    assert.match(play.detail, /音樂功能已停用/);
    // Wait past the first crash backoff: an intentional stop must NOT respawn.
    await sleep(700);
    assert.equal(d.engine.spawns.length, 1, 'disabled music does not respawn the stopped engine');
    assert.equal(d.engine.requests.filter((r) => r.method === 'music.play').length, 0);

    await d.daemon.setConfig({ config: { music: { enabled: true } } });
    await waitFor(() => d.engine.spawns.length === 2, 'engine respawned after re-enabling music');
    await waitFor(
      () => d.engine.byMethod('configure').some((r) => r.child === d.engine.spawns[1] && r.params.bot_user_id === BOT_ID),
      'new engine configured',
    );
    await waitFor(() => d.daemon.status().music_status === 'idle', 'idle after re-enable');
  } finally {
    await d.close();
  }
});

// ---------------------------------------------------------------- Local API /music

test('v3 music Local API: POST /music/{action} with Bearer invokes the bridge; trust_scope permissions honored; bad bearer rejected', async () => {
  const d = await createMusicDaemon();
  try {
    await waitFor(() => d.engine.byMethod('configure').some((r) => r.params.bot_user_id === BOT_ID), 'configured');
    await waitFor(() => d.daemon.status().music_status === 'idle', 'idle');
    const port = d.daemon.status().api.port!;
    assert.ok(port > 0);

    const stateCallsBefore = d.engine.byMethod('music.state').length;
    const unauth = await httpJson(port, 'POST', '/music/state', { body: {} });
    assert.equal(unauth.status, 401);
    const badAuth = await httpJson(port, 'POST', '/music/state', { token: 'wrong-token', body: {} });
    assert.equal(badAuth.status, 401);
    assert.equal(d.engine.byMethod('music.state').length, stateCallsBefore, 'unauthenticated requests never reach the engine');

    const state = await httpJson(port, 'POST', '/music/state', { token: FAKE_API_TOKEN, body: {} });
    assert.equal(state.status, 200);
    assert.equal(state.body.status, 'idle');
    assert.equal(state.body.volume, 50);
    assert.deepEqual(state.body.deps, { yt_dlp: true, ffmpeg: true, deno: true });
    assert.equal(d.engine.byMethod('music.state').length, stateCallsBefore + 1);

    // no voice state → friendly structured error, engine not called
    const noVoice = await httpJson(port, 'POST', '/music/play', { token: FAKE_API_TOKEN, body: { query: '無語音' } });
    assert.equal(noVoice.status, 200);
    assert.equal(noVoice.body.ok, false);
    assert.match(noVoice.body.detail, /找不到可加入的語音頻道/);
    assert.equal(d.engine.byMethod('music.play').length, 0);

    d.voiceState(OWNER_ID, VOICE_CH);
    const play = await httpJson(port, 'POST', '/music/play', { token: FAKE_API_TOKEN, body: { query: 'API 點歌' } });
    assert.equal(play.status, 200);
    assert.equal(play.body.ok, true);
    assert.match(play.body.detail, /已加入佇列：API 點歌/);
    assert.equal(play.body.state.status, 'playing');
    let playReq = d.engine.byMethod('music.play').at(-1)!;
    assert.equal(playReq.params.query, 'API 點歌');
    assert.equal(playReq.params.guild_id, GUILD_ID);
    assert.equal(playReq.params.channel_id, VOICE_CH);
    assert.equal(playReq.params.requested_by, OWNER_ID);
    assert.equal(playReq.params.trust_scope, 'owner');
    assert.equal(d.daemon.status().music_status, 'playing');

    const emptyQuery = await httpJson(port, 'POST', '/music/play', { token: FAKE_API_TOKEN, body: { query: '  ' } });
    assert.equal(emptyQuery.status, 200);
    assert.equal(emptyQuery.body.ok, false);
    assert.match(emptyQuery.body.detail, /請輸入歌名或 YouTube 網址/);
    assert.equal(d.engine.byMethod('music.play').length, 1);

    const volume = await httpJson(port, 'POST', '/music/volume', { token: FAKE_API_TOKEN, body: { volume: 25 } });
    assert.equal(volume.status, 200);
    assert.equal(volume.body.ok, true);
    assert.equal(volume.body.state.volume, 25);
    assert.deepEqual(d.engine.byMethod('music.volume').at(-1)!.params, { volume: 25 });

    const pause = await httpJson(port, 'POST', '/music/pause', { token: FAKE_API_TOKEN, body: {} });
    assert.equal(pause.status, 200);
    assert.match(pause.body.detail, /已暫停播放/);
    assert.equal(pause.body.state.status, 'paused');
    assert.equal(d.daemon.status().music_status, 'paused');
    const resume = await httpJson(port, 'POST', '/music/resume', { token: FAKE_API_TOKEN, body: {} });
    assert.equal(resume.body.ok, true);
    assert.match(resume.body.detail, /已繼續播放/);
    const skip = await httpJson(port, 'POST', '/music/skip', { token: FAKE_API_TOKEN, body: {} });
    assert.equal(skip.body.ok, true);
    assert.match(skip.body.detail, /已跳過目前曲目/);
    const remove = await httpJson(port, 'POST', '/music/remove', { token: FAKE_API_TOKEN, body: { index: 0 } });
    assert.equal(remove.body.ok, true);
    assert.deepEqual(d.engine.byMethod('music.remove').at(-1)!.params, { index: 0 });
    const clear = await httpJson(port, 'POST', '/music/clear', { token: FAKE_API_TOKEN, body: {} });
    assert.equal(clear.body.ok, true);
    assert.equal(d.engine.byMethod('music.clear').length, 1);
    const stop = await httpJson(port, 'POST', '/music/stop', { token: FAKE_API_TOKEN, body: {} });
    assert.equal(stop.body.ok, true);
    assert.match(stop.body.detail, /已停止播放並離開語音頻道/);
    assert.equal(stop.body.state.status, 'idle');

    // public trust_scope is refused while allow_public=false
    const deniedPublic = await httpJson(port, 'POST', '/music/play', {
      token: FAKE_API_TOKEN,
      body: { query: '公開點歌', trust_scope: 'public', requested_by: STRANGER_ID, guild_id: GUILD_ID, channel_id: PUBLIC_VOICE },
    });
    assert.equal(deniedPublic.status, 200);
    assert.equal(deniedPublic.body.ok, false);
    assert.match(deniedPublic.body.detail, /未開放公開頻道使用音樂功能/);
    assert.equal(d.engine.byMethod('music.play').length, 1, 'denied public play never reaches the engine');

    await d.daemon.setConfig({ config: { music: { allow_public: true } } });
    const allowedPublic = await httpJson(port, 'POST', '/music/play', {
      token: FAKE_API_TOKEN,
      body: { query: '公開點歌', trust_scope: 'public', requested_by: STRANGER_ID, guild_id: GUILD_ID, channel_id: PUBLIC_VOICE },
    });
    assert.equal(allowedPublic.status, 200);
    assert.equal(allowedPublic.body.ok, true);
    playReq = d.engine.byMethod('music.play').at(-1)!;
    assert.equal(playReq.params.query, '公開點歌');
    assert.equal(playReq.params.requested_by, STRANGER_ID);
    assert.equal(playReq.params.trust_scope, 'public');
    assert.equal(playReq.params.guild_id, GUILD_ID);
    assert.equal(playReq.params.channel_id, PUBLIC_VOICE);

    // friend trust_scope is allowed by default (allow_friends=true)
    const friendPlay = await httpJson(port, 'POST', '/music/play', {
      token: FAKE_API_TOKEN,
      body: { query: '朋友點歌', trust_scope: 'friend', requested_by: FRIEND_ID, guild_id: GUILD_ID, channel_id: FRIEND_VOICE },
    });
    assert.equal(friendPlay.body.ok, true);
    playReq = d.engine.byMethod('music.play').at(-1)!;
    assert.equal(playReq.params.trust_scope, 'friend');
    assert.equal(playReq.params.requested_by, FRIEND_ID);
    assert.equal(playReq.params.channel_id, FRIEND_VOICE);

    const unknown = await httpJson(port, 'POST', '/music/dance', { token: FAKE_API_TOKEN, body: {} });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error, 'unknown_music_action');
  } finally {
    await d.close();
  }
});

test('v3 music Local API: disabled music and missing deps return friendly structured errors (no engine spawned)', async () => {
  // missing deps: no explicit engine command + empty bin dir
  const emptyBin = tmpDir('musecord-v3-music-emptybin-');
  const d = await createMusicDaemon({ explicitEngine: false, withDummyDeps: false, binDir: emptyBin });
  try {
    assert.equal(d.engine.spawns.length, 0, 'no engine spawned without deps or explicit command');
    assert.equal(d.daemon.status().music_status, 'deps_missing');
    const port = d.daemon.status().api.port!;

    const playIpc = await d.daemon.musicPlay({ query: '點歌' });
    assert.equal(playIpc.ok, false);
    assert.match(playIpc.detail, /尚未下載音樂元件/);

    const state = await httpJson(port, 'POST', '/music/state', { token: FAKE_API_TOKEN, body: {} });
    assert.equal(state.status, 200);
    assert.equal(state.body.status, 'deps_missing');
    assert.equal(state.body.music_status, 'deps_missing');
    assert.deepEqual(state.body.deps, { yt_dlp: false, ffmpeg: false, deno: false });

    const play = await httpJson(port, 'POST', '/music/play', { token: FAKE_API_TOKEN, body: { query: '點歌' } });
    assert.equal(play.status, 200);
    assert.equal(play.body.ok, false);
    assert.match(play.body.detail, /尚未下載音樂元件/);
    assert.equal(d.engine.spawns.length, 0);

    // disabled music
    await d.daemon.setConfig({ config: { music: { enabled: false } } });
    await waitFor(() => d.daemon.status().music_status === 'disabled', 'disabled status');
    const playDisabled = await httpJson(port, 'POST', '/music/play', { token: FAKE_API_TOKEN, body: { query: '點歌' } });
    assert.equal(playDisabled.status, 200);
    assert.equal(playDisabled.body.ok, false);
    assert.match(playDisabled.body.detail, /音樂功能已停用/);
    const stateDisabled = await httpJson(port, 'POST', '/music/state', { token: FAKE_API_TOKEN, body: {} });
    assert.equal(stateDisabled.status, 200);
    assert.equal(stateDisabled.body.status, 'disabled');
    assert.equal(stateDisabled.body.music_status, 'disabled');
    const pauseDisabled = await httpJson(port, 'POST', '/music/pause', { token: FAKE_API_TOKEN, body: {} });
    assert.equal(pauseDisabled.body.ok, false);
    assert.match(pauseDisabled.body.detail, /音樂功能已停用/);
    assert.equal(d.engine.spawns.length, 0);
  } finally {
    await d.close();
  }
});

// ---------------------------------------------------------------- v3.2 regressions

test('v3.2 music: tool_calls enforce idempotency (music_tool_call_executions), strict validation, Owner DM voice lookup & non-owner cross-guild preemption', async () => {
  const GUILD_B = '720000000000000072';
  const CH_B = '620000000000000062';
  const VOICE_B = '630000000000000066';
  const DM_CH = '640000000000000067';
  const queue: MuseSpec[] = [];
  const d = await createMusicDaemon({
    configPatch: {
      allowed_guild_ids: [GUILD_ID, GUILD_B],
      progress: { discord_placeholder: false },
      music: { allow_friends: true, allow_public: true },
      access: {
        friends: { enabled: true, user_ids: [FRIEND_ID] },
        public_channels: { enabled: true, channel_ids: [PUBLIC_CH, CH_B] },
        user_cooldown_seconds: 0,
        channel_cooldown_seconds: 0,
      },
    },
    muse: () => queue.shift() ?? { text: 'ok' },
  });
  const replyText = (src: string) => {
    const p = d.posted.filter((x) => x.body?.message_reference?.message_id === src).at(-1);
    return p ? String(p.body.content) : '';
  };
  try {
    await waitFor(() => d.engine.byMethod('configure').some((r) => r.params.bot_user_id === BOT_ID), 'configured');
    await waitFor(() => d.daemon.status().music_status === 'idle', 'idle');

    // 1) Owner starts playing in GUILD_ID via GUILD_CREATE voice_states snapshot (including a bot member).
    d.pushEvent('GUILD_CREATE', {
      id: GUILD_ID,
      name: '主伺服器',
      members: [
        { user: { id: OWNER_ID, bot: false } },
        { user: { id: '888000000000000088', bot: true } },
      ],
      voice_states: [
        { user_id: OWNER_ID, channel_id: VOICE_CH, session_id: 'vs-owner' },
        { user_id: '888000000000000088', channel_id: VOICE_CH, session_id: 'vs-bot' },
      ],
    });
    await waitFor(
      () => d.engine.events.some((e) => e.event === 'voice.snapshot' && Array.isArray(e.data) && e.data.some((v: any) => v.user_id === '888000000000000088' && v.bot === true)),
      'GUILD_CREATE voice_states forwarded with bot flag',
    );

    const OWNER_PLAY_SRC = '950000000000000001';
    queue.push({
      text: '幫你放歌',
      toolCalls: [{ name: 'music.play', args: { url: 'http://www.youtube.com/watch?v=dQw4w9WgXcQ' } }],
    });
    d.send(message({ id: OWNER_PLAY_SRC, content: `<@${BOT_ID}> 放歌` }));
    await d.daemon.idle();
    await waitFor(() => d.engine.byMethod('music.play').length === 1, 'owner http->https upgraded play executed');
    assert.equal(d.engine.byMethod('music.play')[0]!.params.query, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.equal(d.store.hasMusicToolCall(OWNER_PLAY_SRC, 0), true);

    // 2) Idempotency: re-invoking executeMusicTools with the SAME source_message_id skips index 0 and does NOT call engine again.
    const dupRes = await d.daemon.executeMusicTools(
      OWNER_PLAY_SRC,
      [{ name: 'music.play', args: { query: '重複點歌' } }],
      'owner',
    );
    assert.equal(dupRes.executed, 0);
    assert.equal(dupRes.skipped, 1);
    assert.equal(d.engine.byMethod('music.play').length, 1, 'duplicate tool_call_index must not re-execute');

    // 3) Non-owner cross-guild preemption blocked for both !play and Muse tool_calls (play & stop).
    d.voiceState(FRIEND_ID, VOICE_B, GUILD_B);
    const FRIEND_PREEMPT_CMD = '950000000000000002';
    d.send(message({ id: FRIEND_PREEMPT_CMD, guild_id: GUILD_B, channel_id: CH_B, author: { id: FRIEND_ID, username: 'friend' }, content: `<@${BOT_ID}> !play 搶歌` }));
    await waitFor(() => replyText(FRIEND_PREEMPT_CMD) !== '', 'friend preemption reply');
    assert.match(replyText(FRIEND_PREEMPT_CMD), /目前正在其他伺服器播放中/);
    assert.equal(d.engine.byMethod('music.play').length, 1, 'friend preemption never reaches engine');

    const FRIEND_PREEMPT_TOOL = '950000000000000003';
    queue.push({ text: '我想幫你換歌', toolCalls: [{ name: 'music.play', args: { query: '朋友跨服搶歌' } }] });
    d.send(message({ id: FRIEND_PREEMPT_TOOL, guild_id: GUILD_B, channel_id: CH_B, author: { id: FRIEND_ID, username: 'friend' }, content: `<@${BOT_ID}> 換歌` }));
    await d.daemon.idle();
    await waitFor(() => replyText(FRIEND_PREEMPT_TOOL) !== '', 'friend tool preemption reply');
    assert.match(replyText(FRIEND_PREEMPT_TOOL), /目前正在其他伺服器播放中/, 'rejection notice appended to non-empty AI reply');
    assert.equal(d.engine.byMethod('music.play').length, 1);

    // 4) Invalid tool_call args (-evil, /playlist, evilyoutube.com, non-integer/out-of-range volume) are rejected before reaching engine.
    const BAD_ARGS_SRC = '950000000000000004';
    queue.push({
      text: '試試看',
      toolCalls: [
        { name: 'music.play', args: { query: '-evil' } },
        { name: 'music.play', args: { url: 'https://evilyoutube.com/watch?v=1' } },
        { name: 'music.play', args: { url: 'https://www.youtube.com/playlist?list=PL123' } },
        { name: 'music.volume', args: { volume: 50.5 } },
        { name: 'music.volume', args: { volume: 150 } },
      ],
    });
    d.send(message({ id: BAD_ARGS_SRC, content: `<@${BOT_ID}> 壞參數` }));
    await d.daemon.idle();
    await waitFor(() => replyText(BAD_ARGS_SRC) !== '', 'bad args notice reply');
    assert.equal(d.engine.byMethod('music.play').length, 1, 'bad play tool_calls never reach engine');
    assert.equal(d.engine.byMethod('music.volume').length, 0, 'bad volume tool_calls never reach engine');
    assert.match(replyText(BAD_ARGS_SRC), /整數/);

    // 5) Owner DM tool_call: finds Owner's voice channel when in a whitelisted guild; refuses with notice when Owner is NOT in voice (no fallback to lastState!).
    const DM_IN_VOICE = '950000000000000005';
    queue.push({ text: '私訊幫你點歌', toolCalls: [{ name: 'music.play', args: { query: '私訊之歌' } }] });
    d.send(message({ id: DM_IN_VOICE, guild_id: undefined, channel_id: DM_CH, content: '幫我播私訊之歌' }));
    await d.daemon.idle();
    await waitFor(() => d.engine.byMethod('music.play').length === 2, 'Owner DM resolved to whitelisted guild voice channel');
    assert.equal(d.engine.byMethod('music.play')[1]!.params.guild_id, GUILD_ID);
    assert.equal(d.engine.byMethod('music.play')[1]!.params.channel_id, VOICE_CH);

    // Owner leaves voice; even though lastState still points to GUILD_ID/VOICE_CH, DM tool_call MUST refuse & report notice.
    d.voiceState(OWNER_ID, null, GUILD_ID);
    const DM_NO_VOICE = '950000000000000006';
    queue.push({ text: '好的來放歌', toolCalls: [{ name: 'music.play', args: { query: '不該執行' } }] });
    d.send(message({ id: DM_NO_VOICE, guild_id: undefined, channel_id: DM_CH, content: '再播一首' }));
    await d.daemon.idle();
    await waitFor(() => replyText(DM_NO_VOICE) !== '', 'Owner DM missing voice channel notice');
    assert.equal(d.engine.byMethod('music.play').length, 2, 'DM tool_call must NOT fall back to lastState');
    assert.match(replyText(DM_NO_VOICE), /找不到你目前所在的白名單伺服器語音頻道/);
  } finally {
    await d.close();
  }
});

test('v3.2 music: default binDir points to %LOCALAPPDATA%\\com.musecord.app\\bin (never MuseCord\\bin) and requires deno.exe', async () => {
  const prevLocal = process.env.LOCALAPPDATA;
  const fakeLocal = tmpDir('musecord-v3-localappdata-');
  const expectedBin = path.join(fakeLocal, 'com.musecord.app', 'bin');
  fs.mkdirSync(expectedBin, { recursive: true });
  fs.writeFileSync(path.join(expectedBin, 'yt-dlp.exe'), 'x');
  fs.writeFileSync(path.join(expectedBin, 'ffmpeg.exe'), 'x');
  // deno.exe intentionally missing first!
  process.env.LOCALAPPDATA = fakeLocal;
  try {
    const d = await createMusicDaemon({ explicitEngine: false, withDummyDeps: false, useDefaultBinDir: true });
    try {
      assert.equal(d.daemon.status().music_status, 'deps_missing', 'missing deno.exe must yield deps_missing');
      const st = await d.daemon.musicState();
      assert.deepEqual(st.deps, { yt_dlp: true, ffmpeg: true, deno: false });
      fs.writeFileSync(path.join(expectedBin, 'deno.exe'), 'x');
      const st2 = await d.daemon.musicState();
      assert.deepEqual(st2.deps, { yt_dlp: true, ffmpeg: true, deno: true });
    } finally {
      await d.close();
    }
  } finally {
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
  }
});

void CHANNEL_ID;

test('theater: play replies carry the Activity link even when the app id looks like a card number; other replies do not', async () => {
  const APP = '1234567890123456785'; // 19 digits, Luhn-valid: the privacy scanner alone would block it
  assert.equal(scanPrivacy(APP, { builtinPiiBlock: true, personalPiiBlock: true, customKeywords: false }).blocked, true);
  const d = await createMusicDaemon({
    configPatch: {
      progress: { discord_placeholder: false },
      theater: { enabled: true, url: 'https://theater.example', app_id: APP },
    },
    muse: () => ({ text: '幫你點歌囉', toolCalls: [{ function: { name: 'music.play', arguments: JSON.stringify({ query: '夜曲' }) } }] }),
  });
  try {
    await d.daemon.updateSecrets({ secrets: { theater_token: 'e'.repeat(64) } });
    await waitFor(() => d.engine.byMethod('configure').some((r) => r.params.bot_user_id === BOT_ID), 'configured');
    d.voiceState(OWNER_ID, VOICE_CH);
    const replyFor = async (id: string, content: string) => {
      d.send(message({ id, content: `<@${BOT_ID}> ${content}` }));
      const find = () => d.posted.find((p) => p.body?.message_reference?.message_id === id)?.body?.content as string | undefined;
      await waitFor(() => find() !== undefined, content);
      return find()!;
    };
    const LINK = new RegExp(`🎬 一起看畫面：https://discord\\.com/activities/${APP}\\?custom_id=[a-f0-9]{32}$`);
    assert.match(await replyFor('942000000000000001', '!play 晴天'), LINK);
    assert.match(await replyFor('942000000000000002', '放一首夜曲'), LINK);
    assert.doesNotMatch(await replyFor('942000000000000003', '!pause'), /discord\.com\/activities/);
    await d.daemon.setConfig({ config: { theater: { enabled: false } } });
    assert.doesNotMatch(await replyFor('942000000000000004', '!play 稻香'), /discord\.com\/activities/);
  } finally {
    await d.close();
  }
});

test('privacy: links MuseCord adds itself are not mistaken for card numbers; real numbers around them still are', async () => {
  const ID = '1234567890123456785'; // Luhn-valid
  const d = await createMusicDaemon({ configPatch: { theater: { enabled: false, url: null, app_id: ID } } });
  try {
    const daemon = d.daemon as any;
    daemon.botUser = { id: ID, username: 'muse' };
    const blocked = (text: string) => daemon.checkOutboundPrivacy({ is_dm: false, guild_id: GUILD_ID, trust_scope: 'owner' }, text).block;
    const invite = `https://discord.com/oauth2/authorize?client_id=${ID}&permissions=3214336&integration_type=0&scope=bot`;
    const activity = `https://discord.com/activities/${ID}?custom_id=${'a1'.repeat(16)}`;
    assert.equal(blocked(`⚠️ 無法連線語音頻道\n邀請連結：${invite}`), false);
    assert.equal(blocked(`開始播放\n🎬 一起看畫面：${activity}`), false);
    assert.equal(blocked(`${invite} 4111 1111 1111 1111`), true);
    assert.equal(blocked(`${activity}\n4111111111111111`), true);
    assert.equal(blocked(`https://evil.example/?client_id=${ID}`), true);
  } finally {
    await d.close();
  }
});
