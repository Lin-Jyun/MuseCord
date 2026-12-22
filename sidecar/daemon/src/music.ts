import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Config } from './config.ts';
import type { Logger } from './logger.ts';
import type { TrustScope } from './filter.ts';
import type { TheaterNow, VideoFormat } from './theater.ts';
import { parseStrictVolume, validateMusicPlayQuery } from './music-commands.ts';

export type MusicEngineStatus = 'idle' | 'resolving' | 'connecting_voice' | 'buffering' | 'playing' | 'paused' | 'ended' | 'error' | 'deps_missing' | 'disabled';

export interface MusicToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface MusicToolCallContext {
  sourceMessageId: string;
  authorId: string;
  authorName?: string;
  trustScope: TrustScope;
  guildId: string | null;
  isDM: boolean;
}

export interface MusicToolCallExecutionResult {
  details: string[];
  notices: string[];
  executed: number;
  skipped: number;
  /** True when at least one music.play succeeded. */
  played?: boolean;
}

export interface MusicQueueItem {
  index: number;
  title: string;
  duration_seconds: number | null;
  requested_by: string;
  requester_name?: string | null;
}

export interface MusicState {
  status: MusicEngineStatus;
  music_status: 'disabled' | 'deps_missing' | 'idle' | 'playing' | 'paused' | 'error';
  current: {
    title: string;
    thumbnail_url: string | null;
    duration_seconds: number | null;
    position_seconds: number;
    requested_by: string;
    requester_name?: string | null;
  } | null;
  guild_id: string | null;
  guild_name: string | null;
  channel_id: string | null;
  voice_channel_name: string | null;
  volume: number;
  queue: MusicQueueItem[];
  error: string | null;
  deps?: { yt_dlp: boolean; ffmpeg: boolean; deno: boolean };
  idle_remaining_seconds?: number | null;
}

export interface MusicActionResult {
  ok: boolean;
  detail: string;
  state: MusicState;
}

export interface VoiceStateRecord {
  guild_id: string | null;
  channel_id: string | null;
  user_id: string;
  bot?: boolean;
  session_id?: string | null;
  self_mute?: boolean;
  self_deaf?: boolean;
}

export interface MusicManagerDeps {
  logger: Logger;
  getConfig: () => Config;
  getBotToken: () => string | null;
  getBotUserId: () => string | null;
  getOwnerId: () => string | null;
  getGuildName: (guildId: string | null) => string | null;
  getVoiceStates: () => VoiceStateRecord[];
  sendVoiceState: (payload: { guild_id: string; channel_id: string | null; self_mute?: boolean; self_deaf?: boolean }) => boolean;
  onState: (state: MusicState) => void;
  scheduleStatus: () => void;
  /** Explicit command passed by tests/embedders. */
  command?: string[];
  spawnImpl?: (command: string, args: string[], options: Record<string, unknown>) => ChildProcessWithoutNullStreams;
  binDir?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class MusicEngineError extends Error {}

function parseCommand(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (const ch of input.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

const DEFAULT_MUSIC: Omit<MusicState, 'status' | 'music_status' | 'volume' | 'deps'> = {
  current: null,
  guild_id: null,
  guild_name: null,
  channel_id: null,
  voice_channel_name: null,
  queue: [],
  error: null,
  idle_remaining_seconds: null,
};

function normalizeMusicState(raw: any, fallback: MusicState): MusicState {
  if (!raw || typeof raw !== 'object') return fallback;
  const status = typeof raw.status === 'string' ? (raw.status as MusicEngineStatus) : fallback.status;
  const derived =
    raw.music_status ??
    (status === 'playing' || status === 'paused' || status === 'error' || status === 'deps_missing' || status === 'disabled'
      ? status
      : 'idle');
  return {
    status,
    music_status: derived,
    current: raw.current && typeof raw.current === 'object' ? raw.current : null,
    guild_id: typeof raw.guild_id === 'string' ? raw.guild_id : null,
    guild_name: typeof raw.guild_name === 'string' ? raw.guild_name : null,
    channel_id: typeof raw.channel_id === 'string' ? raw.channel_id : null,
    voice_channel_name: typeof raw.voice_channel_name === 'string' ? raw.voice_channel_name : null,
    volume: Number.isFinite(Number(raw.volume)) ? Math.min(100, Math.max(0, Number(raw.volume))) : fallback.volume,
    queue: Array.isArray(raw.queue)
      ? raw.queue.map((q: any, i: number) => ({
          index: Number.isInteger(q?.index) ? q.index : i,
          title: String(q?.title ?? '未知曲目'),
          duration_seconds: q?.duration_seconds == null ? null : Number(q.duration_seconds),
          requested_by: String(q?.requested_by ?? ''),
          requester_name: typeof q?.requester_name === 'string' ? q.requester_name : null,
        }))
      : [],
    error: typeof raw.error === 'string' ? raw.error : null,
    deps: raw.deps && typeof raw.deps === 'object' ? raw.deps : fallback.deps,
    idle_remaining_seconds:
      raw.idle_remaining_seconds === null || raw.idle_remaining_seconds === undefined
        ? null
        : Number.isFinite(Number(raw.idle_remaining_seconds))
          ? Number(raw.idle_remaining_seconds)
          : null,
  };
}

/**
 * Supervises the independent music-engine subprocess. A crash or bad link here never touches the
 * text bot Gateway connection: the Watchdog restarts up to 3 times in 5 minutes, then reports error.
 */
export class MusicManager {
  private readonly deps: MusicManagerDeps;
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private crashTimes: number[] = [];
  private crashHalted = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private intentional = new WeakSet<ChildProcessWithoutNullStreams>();
  private lastState: MusicState;
  private started = false;
  private disposed = false;
  private depsReady = { yt_dlp: false, ffmpeg: false, deno: false };
  private readonly binDir: string;
  private readonly explicitCommand: string[] | null;
  private readonly spawnImpl: (command: string, args: string[], options: Record<string, unknown>) => ChildProcessWithoutNullStreams;

  constructor(deps: MusicManagerDeps) {
    this.deps = deps;
    const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    this.binDir = deps.binDir ?? path.join(local, 'com.musecord.app', 'bin');
    const envCmd = process.env.MUSECORD_MUSIC_ENGINE_CMD?.trim();
    this.explicitCommand = deps.command?.length ? [...deps.command] : envCmd ? parseCommand(envCmd) : null;
    this.spawnImpl = deps.spawnImpl ?? ((command, args, options) => nodeSpawn(command, args, options) as ChildProcessWithoutNullStreams);
    this.lastState = this.emptyState('idle', 'idle');
    this.refreshDeps();
  }

  private get config() {
    return this.deps.getConfig();
  }

  private emptyState(status: MusicState['status'], musicStatus: MusicState['music_status']): MusicState {
    const cfg = this.config;
    return {
      ...DEFAULT_MUSIC,
      status,
      music_status: musicStatus,
      volume: cfg.music.default_volume,
      deps: { ...this.depsReady },
      queue: [],
    };
  }

  private enginePaths(): { yt: string; ff: string; deno: string } {
    return {
      yt: path.join(this.binDir, 'yt-dlp.exe'),
      ff: path.join(this.binDir, 'ffmpeg.exe'),
      deno: path.join(this.binDir, 'deno.exe'),
    };
  }

  private refreshDeps(): boolean {
    const { yt, ff, deno } = this.enginePaths();
    const exists = (p: string) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    };
    this.depsReady = { yt_dlp: exists(yt), ffmpeg: exists(ff), deno: exists(deno) };
    return this.depsReady.yt_dlp && this.depsReady.ffmpeg && this.depsReady.deno;
  }

  private hasExplicitEngine(): boolean {
    return !!(this.explicitCommand && this.explicitCommand.length > 0);
  }

  private canSpawn(): boolean {
    const cfg = this.config;
    if (!cfg.music.enabled) return false;
    if (this.hasExplicitEngine()) return true;
    if (!this.refreshDeps()) return false;
    return this.resolveEngineCommand().length > 0;
  }

  private resolveEngineCommand(): string[] {
    if (this.explicitCommand?.length) return this.explicitCommand;
    const nodeExe = process.env.MUSECORD_NODE_EXE ?? process.execPath;
    const nodeName = path.basename(nodeExe).toLowerCase();
    if (nodeName.includes('node')) {
      // Locate the engine from the entry script / cwd without import.meta so the CJS SEA bundle
      // (where import.meta is unavailable) behaves identically to running the TS sources.
      const bases: string[] = [];
      if (process.argv[1]) {
        let dir = path.dirname(path.resolve(process.argv[1]));
        for (let i = 0; i < 5; i++) {
          bases.push(dir);
          const parent = path.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      }
      bases.push(process.cwd());
      const engines: string[] = [];
      for (const base of bases) {
        engines.push(path.join(base, 'music-engine'));
        engines.push(path.join(base, 'sidecar', 'music-engine'));
      }
      for (const engine of engines) {
        const dists = [
          path.join(engine, 'dist', 'music-engine.mjs'),
          path.join(engine, 'dist', 'main.mjs'),
          path.join(engine, 'dist', 'main.cjs'),
        ];
        for (const dist of dists) if (fs.existsSync(dist)) return [nodeExe, dist];
        const src = path.join(engine, 'src', 'main.ts');
        if (fs.existsSync(src)) return [nodeExe, src];
      }
      return [];
    }
    const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    const exeDir = path.dirname(process.execPath);
    const hasBoth = (node: string, entry: string) => fs.existsSync(node) && fs.existsSync(entry);
    const bundledDirs = [
      path.join(exeDir, 'music-engine'),
      path.join(exeDir, 'resources', 'music-engine'),
      path.join(local, 'MuseCord', 'music-engine'),
      path.join(local, 'com.musecord.app', 'bin'),
    ];
    for (const dir of bundledDirs) {
      const node = path.join(dir, 'node.exe');
      const entry = path.join(dir, 'music-engine.mjs');
      if (hasBoth(node, entry)) return [node, entry];
    }
    const exes = [
      path.join(local, 'MuseCord', 'music-engine', 'musecord-music-engine.exe'),
      path.join(exeDir, 'musecord-music-engine.exe'),
      path.join(exeDir, 'music-engine', 'musecord-music-engine.exe'),
    ];
    for (const exe of exes) if (fs.existsSync(exe)) return [exe];
    return [];
  }

  /** Called after bootstrap secrets are available and whenever config changes. */
  sync(): void {
    if (this.disposed) return;
    const cfg = this.config;
    if (!cfg.music.enabled) {
      this.crashHalted = false;
      this.crashTimes = [];
      void this.stopEngine();
      this.setState(this.emptyState('disabled', 'disabled'));
      return;
    }
    const depsOk = this.refreshDeps();
    if (!depsOk && !this.hasExplicitEngine()) {
      void this.stopEngine();
      if (this.lastState.music_status !== 'deps_missing') {
        this.setState(this.emptyState('deps_missing', 'deps_missing'));
      }
      return;
    }
    this.started = true;
    if (this.crashHalted) return;
    if (!this.child) {
      this.spawnEngine();
      return;
    }
    void this.sendConfigure().catch((err) => this.deps.logger.debug('music configure 失敗', { reason: (err as Error).message }));
  }

  private spawnEngine(): void {
    const command = this.resolveEngineCommand();
    if (command.length === 0) {
      this.setState({ ...this.emptyState('error', 'error'), error: '找不到音樂引擎執行檔' });
      return;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawnImpl(command[0], command.slice(1), {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch (err) {
      this.deps.logger.warn('啟動音樂引擎失敗', { reason: (err as Error).message });
      this.recordCrash();
      return;
    }
    this.child = child;
    this.deps.logger.info('音樂引擎子行程已啟動', { pid: child.pid ?? null });
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => this.handleLine(line));
    const errRl = readline.createInterface({ input: child.stderr });
    errRl.on('line', (line) => {
      if (!line.trim()) return;
      // Engine failures (ffmpeg 403, voice errors…) must reach daemon.log even without MUSECORD_DEBUG.
      if (/\]\s+(?:WARN|ERROR)\s/.test(line)) this.deps.logger.warn('music-engine', { line: line.slice(0, 300) });
      else this.deps.logger.debug('music-engine stderr', { line: line.slice(0, 300) });
    });
    child.on('error', (err) => {
      this.deps.logger.warn('音樂引擎行程錯誤', { reason: err.message });
    });
    child.on('close', (code, signal) => {
      rl.close();
      errRl.close();
      this.handleExit(child, code, signal);
    });
    child.stdin.on('error', () => {
      /* engine died; exit handler cleans up */
    });
    void this.sendConfigure().catch((err) => this.deps.logger.debug('music configure 失敗', { reason: (err as Error).message }));
    if (this.lastState.music_status === 'disabled' || this.lastState.music_status === 'deps_missing' || this.lastState.music_status === 'error') {
      this.setState(this.emptyState('idle', 'idle'));
    }
    this.deps.scheduleStatus();
  }

  private sendEvent(event: string, data: unknown): void {
    const child = this.child;
    if (!child || !child.stdin.writable) return;
    try {
      child.stdin.write(JSON.stringify({ event, data }) + '\n');
    } catch {
      /* ignore; exit handler restarts */
    }
  }

  private sendConfigure(): Promise<unknown> {
    if (!this.child) return Promise.resolve();
    this.refreshDeps();
    const cfg = this.config;
    const { yt, ff, deno } = this.enginePaths();
    const params = {
      config: { ...cfg.music },
      bot_token: this.deps.getBotToken(),
      bot_user_id: this.deps.getBotUserId(),
      yt_dlp_path: yt,
      ffmpeg_path: ff,
      deno_path: deno,
    };
    const req = this.request<any>('configure', params, 10000).then((res) => {
      if (res?.state) {
        const next = normalizeMusicState(res.state, this.lastState);
        this.lastState = {
          ...next,
          guild_name: next.guild_name ?? (next.guild_id ? this.deps.getGuildName(next.guild_id) : null),
          deps: { ...this.depsReady },
        };
        this.deps.onState(this.lastState);
        this.deps.scheduleStatus();
      }
      return res;
    });
    this.sendEvent('voice.snapshot', this.deps.getVoiceStates());
    return req;
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      this.deps.logger.debug('music-engine 輸出非 JSON，已忽略');
      return;
    }
    // Engine → daemon request
    if (typeof msg?.method === 'string') {
      if (
        (msg.method === 'gateway.voice_state_update' || msg.method === 'gateway.voice_state') &&
        msg.params &&
        typeof msg.params === 'object'
      ) {
        const p = msg.params as Record<string, unknown>;
        const ok = typeof p.guild_id === 'string' && (p.channel_id === null || typeof p.channel_id === 'string')
          ? this.deps.sendVoiceState({
              guild_id: p.guild_id as string,
              channel_id: (p.channel_id as string | null) ?? null,
              self_mute: p.self_mute === true,
              self_deaf: p.self_deaf === true,
            })
          : false;
        this.writeToEngine({ id: msg.id, ...(ok ? { result: { ok: true } } : { error: { code: 'gateway_unavailable', message: 'Gateway 目前無法送出語音狀態' } }) });
      } else if (msg.method === 'music.event' && msg.params && typeof msg.params === 'object') {
        const st = normalizeMusicState((msg.params as any).state, this.lastState);
        this.setState(st);
        this.writeToEngine({ id: msg.id, result: { ok: true } });
      } else {
        this.writeToEngine({ id: msg.id, error: { code: 'unknown_method', message: `未知的 music-engine 方法：${String(msg.method)}` } });
      }
      return;
    }
    if (typeof msg?.event === 'string') {
      if (msg.event === 'music.state' || msg.event === 'music.state_changed') {
        this.setState(normalizeMusicState(msg.data, this.lastState));
      } else if (msg.event === 'engine.ready') {
        void this.sendConfigure().catch(() => undefined);
      }
      return;
    }
    if (typeof msg?.id === 'number') {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) pending.reject(new MusicEngineError(String(msg.error.message ?? '音樂引擎錯誤')));
      else pending.resolve(msg.result);
    }
  }

  private writeToEngine(msg: unknown): void {
    const child = this.child;
    if (!child || !child.stdin.writable) return;
    try {
      child.stdin.write(JSON.stringify(msg) + '\n');
    } catch {
      /* ignore */
    }
  }

  private request<T = any>(method: string, params: unknown, timeoutMs = 15000): Promise<T> {
    const child = this.child;
    if (!child || !child.stdin.writable) return Promise.reject(new MusicEngineError('音樂引擎尚未啟動'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new MusicEngineError('音樂引擎回應逾時'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new MusicEngineError(`寫入音樂引擎失敗：${(err as Error).message}`));
      }
    });
  }

  private failPending(message: string): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new MusicEngineError(message));
    }
  }

  private handleExit(child: ChildProcessWithoutNullStreams, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child === child) this.child = null;
    this.failPending('音樂引擎已結束');
    if (this.disposed || this.intentional.has(child)) return;
    this.deps.logger.warn('音樂引擎意外結束', { code, signal: signal ?? null });
    if (!this.crashHalted) {
      this.setState({ ...this.lastState, status: 'error', music_status: 'error', error: '音樂引擎已中斷，正在嘗試重新啟動…' });
    }
    this.recordCrash();
  }

  private recordCrash(): void {
    if (this.disposed) return;
    const now = Date.now();
    this.crashTimes = this.crashTimes.filter((t) => now - t < 300_000);
    this.crashTimes.push(now);
    if (this.crashTimes.length >= 4) {
      this.crashHalted = true;
      this.setState({ ...this.emptyState('error', 'error'), error: '音樂引擎 5 分鐘內崩潰 4 次，已停止自動重啟（文字功能不受影響）' });
      this.deps.logger.error('音樂引擎多次崩潰，已停止自動重啟');
      return;
    }
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const delay = 500 * this.crashTimes.length;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.disposed || this.crashHalted) return;
      if (!this.config.music.enabled) return;
      this.spawnEngine();
    }, delay);
    this.restartTimer.unref?.();
  }

  private forceKillChild(child: ChildProcessWithoutNullStreams): void {
    const pid = child.pid;
    const directKill = () => {
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch { /* ignore */ }
    };
    if (!this.deps.spawnImpl && process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
      let done = false;
      const fallback = () => {
        if (done) return;
        done = true;
        directKill();
      };
      try {
        const killer = nodeSpawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          shell: false,
        });
        const t = setTimeout(fallback, 500);
        t.unref?.();
        killer.once('close', () => {
          clearTimeout(t);
          fallback();
        });
        killer.once('error', () => {
          clearTimeout(t);
          fallback();
        });
        return;
      } catch { /* fall through */ }
    }
    directKill();
  }

  private stopEngine(graceMs = this.deps.spawnImpl ? 30 : 800): Promise<void> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (!this.child) return Promise.resolve();
    const child = this.child;
    this.child = null;
    this.intentional.add(child);
    this.failPending('音樂引擎已停止');
    if (child.exitCode !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        clearTimeout(hardTimer);
        child.removeListener('close', finish);
        resolve();
      };
      child.once('close', finish);
      // Graceful shutdown signal first so music-engine can kill ffmpeg/yt-dlp/deno cleanly.
      try {
        if (child.stdin.writable) {
          child.stdin.write(JSON.stringify({ method: 'shutdown', params: null }) + '\n');
          child.stdin.end();
        }
      } catch { /* ignore */ }
      const graceTimer = setTimeout(() => {
        if (settled) return;
        this.forceKillChild(child);
      }, graceMs);
      graceTimer.unref?.();
      const hardTimer = setTimeout(finish, graceMs + 700);
      hardTimer.unref?.();
    });
  }

  private setState(state: MusicState): void {
    const enriched = {
      ...state,
      guild_name: state.guild_name ?? (state.guild_id ? this.deps.getGuildName(state.guild_id) : null),
      deps: state.deps ?? { ...this.depsReady },
    };
    this.lastState = enriched;
    this.deps.onState(enriched);
    this.deps.scheduleStatus();
  }

  statusText(): 'disabled' | 'deps_missing' | 'idle' | 'playing' | 'paused' | 'error' {
    const cfg = this.config;
    if (!cfg.music.enabled) return 'disabled';
    const depsOk = this.refreshDeps();
    if (!depsOk && !this.hasExplicitEngine()) return 'deps_missing';
    if (this.crashHalted) return 'error';
    if (this.lastState.music_status === 'error') return 'error';
    if (!this.child) return this.started ? 'error' : 'idle';
    if (this.lastState.music_status === 'playing' || this.lastState.music_status === 'paused') return this.lastState.music_status;
    return 'idle';
  }

  async state(): Promise<MusicState> {
    const cfg = this.config;
    if (!cfg.music.enabled) return this.emptyState('disabled', 'disabled');
    const depsOk = this.refreshDeps();
    if (!depsOk && !this.hasExplicitEngine()) return this.emptyState('deps_missing', 'deps_missing');
    if (this.crashHalted) return this.lastState;
    if (!this.child) this.sync();
    if (!this.child) {
      if (this.lastState.music_status === 'error') return this.lastState;
      return { ...this.emptyState('idle', 'idle'), error: '音樂引擎尚未啟動' };
    }
    try {
      const raw = await this.request('music.state', {}, 5000);
      const next = normalizeMusicState(raw, this.lastState);
      this.lastState = {
        ...next,
        guild_name: next.guild_name ?? (next.guild_id ? this.deps.getGuildName(next.guild_id) : null),
        deps: { ...this.depsReady },
      };
      return this.lastState;
    } catch {
      return this.lastState;
    }
  }

  private failState(detail: string): MusicActionResult {
    return { ok: false, detail, state: { ...this.lastState } };
  }

  private resolveVoiceTarget(
    params: { guild_id?: unknown; channel_id?: unknown },
    requesterId: string,
    options: { allowLastStateFallback?: boolean; isDM?: boolean } = {},
  ): { guild_id: string; channel_id: string } | string {
    const cfg = this.config;
    const states = this.deps.getVoiceStates();
    const allowed = new Set(cfg.allowed_guild_ids);
    const reqGuild = typeof params.guild_id === 'string' ? params.guild_id : null;
    const reqChannel = typeof params.channel_id === 'string' ? params.channel_id : null;
    if (reqGuild && reqChannel) {
      if (!allowed.has(reqGuild)) return '此伺服器不在白名單內';
      return { guild_id: reqGuild, channel_id: reqChannel };
    }
    if (reqGuild) {
      if (!allowed.has(reqGuild)) return '此伺服器不在白名單內';
      const mine = states.find((s) => s.guild_id === reqGuild && s.user_id === requesterId && s.channel_id);
      if (mine?.channel_id) return { guild_id: reqGuild, channel_id: mine.channel_id };
      return '請先加入語音頻道，再使用音樂功能。';
    }
    const ownerId = this.deps.getOwnerId();
    const candidateUser = requesterId || ownerId || '';
    const mine = states.find((s) => s.user_id === candidateUser && s.channel_id && s.guild_id && allowed.has(s.guild_id));
    if (mine?.channel_id && mine.guild_id) return { guild_id: mine.guild_id, channel_id: mine.channel_id };
    if (options.isDM) {
      return '找不到你目前所在的白名單伺服器語音頻道，未執行點歌操作，請先加入語音頻道再試。';
    }
    if (options.allowLastStateFallback && this.lastState.guild_id && this.lastState.channel_id && allowed.has(this.lastState.guild_id)) {
      return { guild_id: this.lastState.guild_id, channel_id: this.lastState.channel_id };
    }
    return '找不到可加入的語音頻道，請先在 Discord 加入語音頻道。';
  }

  private isPreemptionBlocked(trustScope: TrustScope, requesterGuildId?: string | null): boolean {
    if (trustScope === 'owner') return false;
    if (!this.lastState.guild_id || !requesterGuildId) return false;
    return this.lastState.guild_id !== requesterGuildId;
  }

  private normalizeResult(result: any): MusicActionResult {
    const rawState = result?.state ? normalizeMusicState(result.state, this.lastState) : this.lastState;
    if (result?.state) {
      this.lastState = {
        ...rawState,
        guild_name: rawState.guild_name ?? (rawState.guild_id ? this.deps.getGuildName(rawState.guild_id) : null),
        deps: { ...this.depsReady },
      };
      this.deps.onState(this.lastState);
      this.deps.scheduleStatus();
    }
    return {
      ok: result?.ok !== false,
      detail: typeof result?.detail === 'string' ? result.detail : typeof result?.message === 'string' ? result.message : '',
      state: this.lastState,
    };
  }

  async play(
    params: Record<string, unknown>,
    requester: {
      id: string;
      name?: string;
      trust_scope: TrustScope;
      guild_id?: string | null;
      isDM?: boolean;
      allowLastStateFallback?: boolean;
    },
  ): Promise<MusicActionResult> {
    const cfg = this.config;
    if (!cfg.music.enabled) return this.failState('音樂功能已停用');
    const depsOk = this.refreshDeps();
    if (!depsOk && !this.hasExplicitEngine()) return this.failState('尚未下載音樂元件，請到「音樂」分頁安裝 yt-dlp、ffmpeg 與 deno');
    if (this.crashHalted) return this.failState('音樂引擎已停止（多次崩潰），文字功能不受影響');
    if (!this.child) {
      this.sync();
      if (!this.child) return this.failState('音樂引擎尚未就緒，請稍後再試');
    }
    const validated = validateMusicPlayQuery(params.query);
    if (!validated.ok) return this.failState(validated.detail);
    if (requester.trust_scope === 'friend' && !cfg.music.allow_friends) return this.failState('目前未開放朋友使用音樂功能');
    if (requester.trust_scope === 'public' && !cfg.music.allow_public) return this.failState('目前未開放公開頻道使用音樂功能');
    const target = this.resolveVoiceTarget(
      { guild_id: params.guild_id ?? requester.guild_id ?? undefined, channel_id: params.channel_id },
      requester.id,
      { allowLastStateFallback: requester.allowLastStateFallback === true, isDM: requester.isDM === true },
    );
    if (typeof target === 'string') return this.failState(target);
    if (this.isPreemptionBlocked(requester.trust_scope, target.guild_id)) {
      return this.failState('目前正在其他伺服器播放中。');
    }
    try {
      const result = await this.request(
        'music.play',
        {
          query: validated.query,
          guild_id: target.guild_id,
          channel_id: target.channel_id,
          requested_by: requester.id,
          requester_name: requester.name ?? null,
          trust_scope: requester.trust_scope,
        },
        45_000,
      );
      return this.normalizeResult(result);
    } catch (err) {
      return this.failState((err as Error).message);
    }
  }

  async action(
    action: string,
    params: Record<string, unknown> = {},
    actor?: { trust_scope: TrustScope; guild_id?: string | null },
  ): Promise<MusicActionResult> {
    const cfg = this.config;
    if (action === 'state') {
      return { ok: true, detail: '', state: await this.state() };
    }
    if (!cfg.music.enabled) return this.failState('音樂功能已停用');
    if (this.crashHalted) return this.failState('音樂引擎已停止（多次崩潰），文字功能不受影響');
    if (!this.child) {
      const depsOk = this.refreshDeps();
      if (!depsOk && !this.hasExplicitEngine()) return this.failState('尚未下載音樂元件');
      return this.failState('音樂引擎尚未就緒');
    }
    if (actor && this.isPreemptionBlocked(actor.trust_scope, actor.guild_id)) {
      return this.failState('目前正在其他伺服器播放中。');
    }
    const reqParams: Record<string, unknown> = {};
    if (action === 'volume') {
      const volume = parseStrictVolume(params.volume);
      if (volume === null) return this.failState('音量必須是 0–100 的整數');
      reqParams.volume = volume;
    } else if (action === 'remove') {
      const index = Number(params.index);
      if (!Number.isInteger(index) || index < 0) return this.failState('要移除的佇列索引無效');
      reqParams.index = index;
    }
    try {
      const result = await this.request(`music.${action}`, reqParams, 15_000);
      return this.normalizeResult(result);
    } catch (err) {
      return this.failState((err as Error).message);
    }
  }

  /**
   * Idempotent execution entry point for Muse natural-language music `tool_calls` (SPEC v3.2 §6.4).
   * Callers (e.g. Daemon's privacy-gated reply pipeline) must run the outbound privacy gate BEFORE
   * invoking this method so blocked replies never trigger music actions.
   */
  async executeToolCalls(
    ctx: MusicToolCallContext,
    calls: MusicToolCall[],
    claimExecution: (sourceMessageId: string, toolCallIndex: number) => boolean,
  ): Promise<MusicToolCallExecutionResult> {
    const cfg = this.config;
    if (ctx.trustScope === 'friend' && (!cfg.music.allow_friends || !cfg.access.friends.enabled)) {
      const msg = '目前未開放朋友使用音樂功能。';
      return { details: [`⚠️ ${msg}`], notices: [msg], executed: 0, skipped: 0 };
    }
    if (ctx.trustScope === 'public' && !cfg.music.allow_public) {
      const msg = '目前未開放公開頻道使用音樂功能。';
      return { details: [`⚠️ ${msg}`], notices: [msg], executed: 0, skipped: 0 };
    }
    const allowed = new Set(['music.play', 'music.pause', 'music.resume', 'music.skip', 'music.stop', 'music.volume']);
    const details: string[] = [];
    const notices: string[] = [];
    let executed = 0;
    let skipped = 0;
    let played = false;
    const bounded = calls.slice(0, 10);
    for (let index = 0; index < bounded.length; index++) {
      const call = bounded[index];
      if (!call || typeof call.name !== 'string' || !allowed.has(call.name)) continue;
      if (!claimExecution(ctx.sourceMessageId, index)) {
        skipped++;
        continue;
      }
      executed++;
      const args = call.args && typeof call.args === 'object' ? call.args : {};
      let res: MusicActionResult;
      if (call.name === 'music.play') {
        const query = [args.query, args.keyword, args.url, args.text].find((v) => typeof v === 'string') as string | undefined;
        if (!query || !query.trim()) {
          res = { ok: false, detail: 'Muse 想點歌但沒有提供歌名或網址。', state: await this.state() };
        } else {
          res = await this.play(
            { query, guild_id: ctx.isDM ? undefined : (ctx.guildId ?? undefined) },
            {
              id: ctx.authorId,
              name: ctx.authorName ?? (ctx.trustScope === 'owner' ? 'Owner' : ctx.trustScope === 'friend' ? '朋友' : '訪客'),
              trust_scope: ctx.trustScope,
              guild_id: ctx.isDM ? null : ctx.guildId,
              isDM: ctx.isDM,
              allowLastStateFallback: false,
            },
          );
          played ||= res.ok;
        }
      } else if (call.name === 'music.volume') {
        const v = parseStrictVolume(args.volume ?? args.value);
        res =
          v !== null
            ? await this.action('volume', { volume: v }, { trust_scope: ctx.trustScope, guild_id: ctx.guildId })
            : { ok: false, detail: '音量必須是 0–100 的整數。', state: await this.state() };
      } else {
        res = await this.action(call.name.slice('music.'.length), args, { trust_scope: ctx.trustScope, guild_id: ctx.guildId });
      }
      if (res.detail) {
        details.push(res.detail);
        if (!res.ok) notices.push(res.detail);
      } else if (!res.ok) {
        details.push('音樂操作失敗。');
        notices.push('音樂操作失敗。');
      }
      this.deps.scheduleStatus();
    }
    return { details, notices, executed, skipped, ...(played ? { played } : {}) };
  }

  /** Current track with a precise position, for the theater view. Null when nothing is playing. */
  async theaterNow(): Promise<TheaterNow | null> {
    if (!this.child) return null;
    const r = await this.request<TheaterNow | { track: null }>('theater.now', {}, 3000);
    return r?.track ? (r as TheaterNow) : null;
  }

  async theaterSource(trackId: string, format: VideoFormat): Promise<{ url: string; user_agent: string | null }> {
    return this.request('theater.source', { track_id: trackId, format }, 3000);
  }

  voiceEvent(event: 'voice.state' | 'voice.server', data: unknown): void {
    if (event === 'voice.server') {
      this.sendEvent('gateway.on_voice_server_update', data);
      return;
    }
    const botId = this.deps.getBotUserId();
    const userId = data && typeof data === 'object' ? (data as { user_id?: unknown }).user_id : null;
    if (botId && userId === botId) {
      this.sendEvent('gateway.on_voice_state_update', data);
    } else {
      this.sendEvent('voice.state', data);
    }
  }

  pushVoiceSnapshot(): void {
    if (!this.child) return;
    this.sendEvent('voice.snapshot', this.deps.getVoiceStates());
  }

  onGatewaySessionReset(): void {
    if (!this.child) return;
    this.sendEvent('gateway.session_reset', null);
  }

  shutdown(): Promise<void> {
    this.disposed = true;
    return this.stopEngine();
  }
}
