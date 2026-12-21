import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { Readable } from 'node:stream';
import { EngineError } from '../../sidecar/music-engine/src/errors.ts';
import { ProcessRunner } from '../../sidecar/music-engine/src/process.ts';
import type { ChildProcessLike, SpawnFn, SpawnOptions } from '../../sidecar/music-engine/src/process.ts';
import { MusicEngine, type MusicEngineOptions } from '../../sidecar/music-engine/src/engine.ts';
import type { PlaybackHandle, VoiceBackend, VoiceJoinOptions, VoicePlaybackCallbacks } from '../../sidecar/music-engine/src/voice-backend.ts';
import type { EngineEvent, LogLevel, MusicConfig, MusicState } from '../../sidecar/music-engine/src/types.ts';

export const YTDLP = 'C:\\Users\\test\\AppData\\Local\\com.musecord.app\\bin\\yt-dlp.exe';
export const FFMPEG = 'C:\\Users\\test\\AppData\\Local\\com.musecord.app\\bin\\ffmpeg.exe';
export const DENO = 'C:\\Users\\test\\AppData\\Local\\com.musecord.app\\bin\\deno.exe';
export const BOT_USER = 'bot-user-1';
export const GUILD = 'guild-1';
export const CHANNEL = 'channel-1';
export const TOKEN = 'TEST.BOT.TOKEN.must-never-leak';
export const AUDIO_URL = 'https://rr1---sn-test.googlevideo.com/videoplayback?expire=1&sig=abc';
export const THUMB = 'https://i.ytimg.com/vi/abc/hqdefault.jpg';
export const STATE_KEYS = [
  'status',
  'music_status',
  'current',
  'guild_id',
  'guild_name',
  'channel_id',
  'voice_channel_name',
  'volume',
  'queue',
  'error',
  'deps',
  'idle_remaining_seconds',
];

/* ------------------------------- processes ------------------------------- */

export class FakeChild extends EventEmitter {
  pid: number | undefined;
  stdout: PassThrough | null = null;
  stderr: PassThrough | null = null;
  exitCode: number | null = null;
  killed = false;
  signals: Array<NodeJS.Signals | number | undefined> = [];

  constructor(pid: number, piped: boolean) {
    super();
    this.pid = pid;
    this.stdout = piped ? new PassThrough() : null;
    this.stderr = piped ? new PassThrough() : null;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.signals.push(signal);
    return true;
  }

  /** Simulate process exit: close streams, mark exit code, emit 'close'. */
  close(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode === null) this.exitCode = code ?? 0;
    this.stdout?.end();
    this.stderr?.end();
    this.emit('close', code, signal);
  }

  emitError(error: Error): void {
    this.emit('error', error);
  }
}

export interface SpawnRecord {
  exe: string;
  args: string[];
  options: SpawnOptions;
  child: FakeChild;
}

export class FakeProcesses {
  readonly calls: SpawnRecord[] = [];
  behavior: ((record: SpawnRecord) => void) | null = null;
  /** When true (default), spawning `taskkill /PID <pid> /T /F` marks the target child killed like Windows taskkill. */
  simulateTaskkill = true;
  private nextPid = 5000;

  readonly spawn: SpawnFn = (exe, args, options) => {
    const child = new FakeChild(this.nextPid++, options.stdio[1] === 'pipe');
    const record: SpawnRecord = { exe, args: [...args], options, child };
    this.calls.push(record);
    if (this.simulateTaskkill && /^taskkill$/i.test(exe)) {
      const pidIdx = args.indexOf('/PID');
      const pidVal = pidIdx >= 0 ? Number(args[pidIdx + 1]) : NaN;
      if (Number.isFinite(pidVal)) {
        const target = this.calls.find((c) => c.child.pid === pidVal);
        if (target && target.child.exitCode === null) {
          target.child.kill('SIGKILL');
        }
      }
      queueMicrotask(() => child.close(0));
    }
    this.behavior?.(record);
    return child as unknown as ChildProcessLike;
  };

  ffmpegCalls(): SpawnRecord[] {
    return this.calls.filter((call) => /ffmpeg/i.test(call.exe));
  }

  ytDlpCalls(): SpawnRecord[] {
    return this.calls.filter((call) => /yt-dlp/i.test(call.exe));
  }

  taskkillCalls(): SpawnRecord[] {
    return this.calls.filter((call) => /taskkill/i.test(call.exe));
  }

  /** Last spawned ffmpeg call (the currently active one). */
  lastFfmpeg(): SpawnRecord | undefined {
    return this.ffmpegCalls().at(-1);
  }
}

/** Write a JSON document to a (possibly resolving) yt-dlp fake child and exit cleanly. */
export function completeYtDlp(record: SpawnRecord, payload: unknown, code = 0): void {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  record.child.stdout?.write(text);
  const finish = (): void => {
    record.child.close(code);
  };
  if (record.child.stdout) {
    record.child.stdout.once('end', () => {});
  }
  // 'close' ends our PassThrough streams; emit on the next microtask so listeners are attached.
  queueMicrotask(finish);
}

export function trackPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Test Song',
    duration: 200,
    thumbnail: 'https://i.ytimg.com/vi/abc/hqdefault.jpg',
    url: 'https://rr1---sn-test.googlevideo.com/videoplayback?expire=1&sig=abc',
    ...overrides,
  };
}

/* -------------------------------- timers --------------------------------- */

export class FakeTimers {
  now = 1_000_000;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  readonly nowFn = (): number => this.now;

  readonly setTimer = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.now + ms, fn });
    return id;
  };

  readonly clearTimer = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  get pendingCount(): number {
    return this.timers.size;
  }

  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && timer.at < nextAt) {
          nextAt = timer.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const timer = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.now = Math.max(this.now, timer.at);
      timer.fn();
    }
    this.now = Math.max(this.now, target);
  }
}

/* -------------------------------- backend -------------------------------- */

export class FakePlaybackHandle implements PlaybackHandle {
  paused = 0;
  resumed = 0;
  stopped = 0;
  pausedState = false;
  volumes: number[] = [];

  pause(): void {
    this.paused++;
    this.pausedState = true;
  }

  resume(): void {
    this.resumed++;
    this.pausedState = false;
  }

  setVolume(volume: number): void {
    this.volumes.push(volume);
  }

  stop(): void {
    this.stopped++;
  }
}

export interface FakePlay {
  stream: Readable;
  volume: number;
  callbacks: VoicePlaybackCallbacks;
  handle: FakePlaybackHandle;
}

export class FakeVoiceBackend implements VoiceBackend {
  botUserId: string | null = null;
  joins: VoiceJoinOptions[] = [];
  leaves = 0;
  plays: FakePlay[] = [];
  lastPlay: FakePlay | null = null;
  feedVoiceStates: unknown[] = [];
  feedVoiceServers: unknown[] = [];
  sessionResets = 0;
  joinHandler: ((options: VoiceJoinOptions) => Promise<void>) | null = null;
  /** When true, join() stays pending until resolveJoin()/rejectJoin()/leave() is called. */
  deferJoin = false;
  pendingJoin: { resolve: () => void; reject: (error: Error) => void } | null = null;

  setBotUserId(id: string | null): void {
    this.botUserId = id;
  }

  join(options: VoiceJoinOptions): Promise<void> {
    this.joins.push(options);
    if (this.joinHandler) return this.joinHandler(options);
    if (this.deferJoin || this.pendingJoin) {
      return new Promise<void>((resolve, reject) => {
        this.pendingJoin = { resolve, reject };
      });
    }
    return Promise.resolve();
  }

  leave(): void {
    this.leaves++;
    const pending = this.pendingJoin;
    this.pendingJoin = null;
    if (pending) pending.reject(new EngineError('CANCELLED', '已取消語音連線。'));
  }

  resolveJoin(): void {
    const pending = this.pendingJoin;
    this.pendingJoin = null;
    pending?.resolve();
  }

  rejectJoin(error: Error): void {
    const pending = this.pendingJoin;
    this.pendingJoin = null;
    pending?.reject(error);
  }

  play(input: Readable, options: { volume: number } & VoicePlaybackCallbacks): PlaybackHandle {
    const handle = new FakePlaybackHandle();
    const play: FakePlay = { stream: input, volume: options.volume, callbacks: options, handle };
    this.plays.push(play);
    this.lastPlay = play;
    return handle;
  }

  feedVoiceState(data: unknown): void {
    this.feedVoiceStates.push(data);
  }

  feedVoiceServer(data: unknown): void {
    this.feedVoiceServers.push(data);
  }

  onSessionReset(): boolean {
    this.sessionResets++;
    return true;
  }

  triggerPlaying(): void {
    const play = this.lastPlay;
    if (!play) throw new Error('no active fake play');
    play.callbacks.onPlaying();
  }

  triggerEnded(): void {
    const play = this.lastPlay;
    if (!play) throw new Error('no active fake play');
    play.callbacks.onEnded();
  }

  triggerError(message = 'fake player error'): void {
    const play = this.lastPlay;
    if (!play) throw new Error('no active fake play');
    play.callbacks.onError(message);
  }
}

/* -------------------------------- harness -------------------------------- */

export interface Harness {
  engine: MusicEngine;
  timers: FakeTimers;
  processes: FakeProcesses;
  backend: FakeVoiceBackend;
  events: EngineEvent[];
  logs: Array<{ level: LogLevel; message: string }>;
  files: Set<string>;
  runner: ProcessRunner;
}

export function createHarness(extra: Partial<MusicEngineOptions> = {}): Harness {
  const timers = new FakeTimers();
  const processes = new FakeProcesses();
  const backend = new FakeVoiceBackend();
  const events: EngineEvent[] = [];
  const logs: Array<{ level: LogLevel; message: string }> = [];
  const files = new Set<string>([YTDLP, FFMPEG, DENO]);
  const runner = new ProcessRunner(processes.spawn, 'win32');
  const engine = new MusicEngine({
    backend,
    emit: (event) => events.push(event),
    log: (level, message) => logs.push({ level, message }),
    now: timers.nowFn,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    fileAvailable: (p) => p !== null && files.has(p),
    runner,
    resolveTimeoutMs: 25_000,
    ...extra,
  });
  return { engine, timers, processes, backend, events, logs, files, runner };
}

export function baseConfig(overrides: Partial<MusicConfig> = {}): MusicConfig {
  return {
    enabled: true,
    default_volume: 50,
    max_queue_size: 50,
    max_per_user: 10,
    max_duration_minutes: 180,
    idle_disconnect_seconds: 300,
    allow_friends: true,
    allow_public: false,
    ...overrides,
  };
}

export function configureHarness(
  h: Harness,
  configOverrides: Partial<MusicConfig> = {},
  pathOverrides: { yt_dlp_path?: string | null; ffmpeg_path?: string | null; deno_path?: string | null; bot_user_id?: string | null } = {},
): void {
  const paths = {
    yt_dlp_path: YTDLP,
    ffmpeg_path: FFMPEG,
    deno_path: DENO,
    bot_user_id: BOT_USER,
    ...pathOverrides,
  };
  h.engine.configure({
    config: baseConfig(configOverrides),
    bot_token: TOKEN,
    ...paths,
  });
}

export function playParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    query: 'test song',
    guild_id: GUILD,
    channel_id: CHANNEL,
    requested_by: 'user-1',
    requester_name: 'Alice',
    trust_scope: 'owner',
    ...overrides,
  };
}

export function stateEvents(h: Harness): MusicState[] {
  return h.events.filter((event) => event.event === 'music.state').map((event) => event.data as MusicState);
}

export function lastState(h: Harness): MusicState {
  return h.engine.getState();
}

export function sleep(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Let queued microtasks and setImmediate callbacks run. */
export async function flush(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Await a rejection and assert it is an EngineError with the expected code. */
export async function rejectCode(promise: Promise<unknown>, code: string): Promise<EngineError> {
  let captured: unknown;
  await assert.rejects(promise, (err: unknown) => {
    captured = err;
    return err instanceof EngineError && err.code === code;
  });
  return captured as EngineError;
}

/** Replace the engine's tracked occupants with the given VOICE_STATE_UPDATE-shaped records. */
export function addHumans(
  h: Harness,
  entries: Array<{ guild_id?: string; user_id: string; channel_id?: string | null }> = [{ user_id: 'human-1' }],
): void {
  h.engine.handleVoiceSnapshot(
    entries.map((entry) => ({
      guild_id: entry.guild_id ?? GUILD,
      user_id: entry.user_id,
      channel_id: entry.channel_id === undefined ? CHANNEL : entry.channel_id,
    })),
  );
}

/** Make each yt-dlp spawn resolve (asynchronously) with the next title from the list. */
export function autoTitles(h: Harness, titles: string[], extra: Record<string, unknown> = {}): void {
  let index = 0;
  h.processes.behavior = (record) => {
    if (/yt-dlp/i.test(record.exe)) {
      const title = titles[Math.min(index, titles.length - 1)] ?? `Song ${index + 1}`;
      index++;
      completeYtDlp(record, trackPayload({ title, ...extra }));
    }
  };
}

/** Build a fake music.state event emitter output collector. */
export function createOutputCollector(): { output: PassThrough; lines: () => string[]; objects: () => unknown[]; raw: () => string } {
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    text += chunk;
  });
  return {
    output,
    raw: () => text,
    lines: () => text.split('\n').filter((line) => line.length > 0),
    objects: () => text.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line) as unknown),
  };
}
