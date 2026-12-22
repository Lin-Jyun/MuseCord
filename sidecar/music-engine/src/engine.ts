import { asRecord, EngineError, toEngineError } from './errors.ts';
import { DEFAULT_MUSIC_CONFIG, normalizeMusicConfig } from './config.ts';
import { classifyPlayQuery } from './url-policy.ts';
import type { PlayQuery } from './url-policy.ts';
import { checkDurationLimit, checkPermission, checkQueueLimits, normalizeVolume, sanitizeRequesterName } from './policy.ts';
import { buildFfmpegArgs, buildYtDlpArgs, isToolFileAvailable, sanitizeToolError } from './commands.ts';
import { pipedStdio, ProcessRunner } from './process.ts';
import type { ChildProcessLike } from './process.ts';
import { randomBytes } from 'node:crypto';
import { DEFAULT_RESOLVE_TIMEOUT_MS, TrackResolver } from './resolver.ts';
import type { ResolvedTrack, VideoFormat, VideoSource, VideoSources } from './resolver.ts';
import type { PlaybackHandle, VoiceBackend } from './voice-backend.ts';
import type {
  ConfigureResult,
  EngineEvent,
  LogFn,
  MusicActionOk,
  MusicClearResult,
  MusicConfig,
  MusicCurrentTrack,
  MusicPlayResult,
  MusicQueueItem,
  MusicRemoveResult,
  MusicState,
  MusicStatus,
  MusicStatusSummary,
  TrustScope,
} from './types.ts';

/* ------------------------------------------------------------------ */
/* Internal shapes                                                     */
/* ------------------------------------------------------------------ */

interface TrackItem {
  title: string;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  requested_by: string;
  requester_name: string | null;
  audio_url: string;
  video: VideoSources | null;
}

interface ActiveTrack extends TrackItem {
  /** Random per playback, so the same song queued twice still counts as a new track. */
  id: string;
  startedAt: number | null;
  pausedAt: number | null;
  pausedTotal: number;
  handle: PlaybackHandle | null;
  ffmpeg: ChildProcessLike | null;
  stderr: string;
  playing: boolean;
  settled: boolean;
  probeAbort: AbortController | null;
}

/** ffmpeg exiting non-zero this soon after Playing means no real audio was ever produced. */
const EARLY_FFMPEG_FAILURE_MS = 3000;

type IdleReason = 'ended' | 'empty_channel';

interface IdleTimerState {
  handle: unknown;
  deadline: number;
  reasons: Set<IdleReason>;
}

interface Reservation {
  requested_by: string;
}

interface VoiceTarget {
  guildId: string;
  channelId: string;
}

export type TheaterNow =
  | { track: null }
  | {
      track: { id: string; title: string; duration_seconds: number | null; thumbnail_url: string | null; formats: VideoFormat[] };
      position_ms: number;
      paused: boolean;
    };

export interface MusicEngineOptions {
  backend: VoiceBackend;
  emit?: (event: EngineEvent) => void;
  log?: LogFn;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  fileAvailable?: (filePath: string | null) => boolean;
  runner?: ProcessRunner;
  resolveTimeoutMs?: number;
  /**
   * Waits until the resolved stream URL accepts requests (YouTube TV clients answer 403 during a
   * pre-roll ad window). Omitted → ffmpeg starts immediately (unit tests).
   */
  streamProbe?: (url: string, signal: AbortSignal) => Promise<boolean>;
}

interface ParsedPlay {
  query: PlayQuery;
  guildId: string;
  channelId: string | null;
  requestedBy: string;
  requesterName: string | null;
  scope: TrustScope;
}

const noopLog: LogFn = () => {};

const defaultSetTimer = (fn: () => void, ms: number): unknown => {
  const timer = setTimeout(fn, ms);
  (timer as { unref?: () => void }).unref?.();
  return timer;
};

const defaultClearTimer = (handle: unknown): void => {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
};

function describeError(err: unknown): string {
  if (err instanceof EngineError) return `${err.code}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Map the fine-grained engine state machine to the coarse StatusSnapshot.music_status. */
export function summarizeMusicStatus(status: MusicStatus): MusicStatusSummary {
  switch (status) {
    case 'disabled':
      return 'disabled';
    case 'deps_missing':
      return 'deps_missing';
    case 'playing':
      return 'playing';
    case 'paused':
      return 'paused';
    case 'error':
      return 'error';
    default:
      return 'idle';
  }
}

function parsePlayParams(raw: unknown): ParsedPlay {
  const params = asRecord(raw);
  if (!params) throw new EngineError('INVALID_PARAMS', 'music.play 的參數必須是物件。');
  // Classify the query first so "-evil"/non-YouTube URLs are always rejected on their own merits.
  const query = classifyPlayQuery(params.query);
  const scope = params.trust_scope;
  if (scope !== 'owner' && scope !== 'friend' && scope !== 'public') {
    throw new EngineError('INVALID_PARAMS', 'trust_scope 必須是 owner、friend 或 public。');
  }
  const guildId = params.guild_id;
  if (typeof guildId !== 'string' || guildId.trim() === '') {
    throw new EngineError('INVALID_PARAMS', 'guild_id 必須是非空字串。');
  }
  let channelId: string | null = null;
  if (typeof params.channel_id === 'string') {
    channelId = params.channel_id.trim() === '' ? null : params.channel_id.trim();
  } else if (params.channel_id !== null && params.channel_id !== undefined) {
    throw new EngineError('INVALID_PARAMS', 'channel_id 必須是字串或 null。');
  }
  const requestedBy = params.requested_by;
  if (typeof requestedBy !== 'string' || requestedBy.trim() === '') {
    throw new EngineError('INVALID_PARAMS', 'requested_by 必須是非空字串。');
  }
  return {
    query,
    guildId: guildId.trim(),
    channelId,
    requestedBy: requestedBy.trim(),
    requesterName: sanitizeRequesterName(params.requester_name),
    scope,
  };
}

/* ------------------------------------------------------------------ */
/* Engine                                                              */
/* ------------------------------------------------------------------ */

/**
 * Pure-ish music engine orchestrator. All side effects go through injected collaborators
 * (voice backend, process runner, timers, filesystem probe, emit/log), which keeps the whole
 * state machine testable without Discord, network, yt-dlp or ffmpeg.
 */
export class MusicEngine {
  private readonly backend: VoiceBackend;
  private readonly emit?: (event: EngineEvent) => void;
  private readonly log: LogFn;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly fileAvailable: (filePath: string | null) => boolean;
  private readonly runner: ProcessRunner;
  private readonly resolver: TrackResolver;
  private readonly resolveTimeoutMs: number;
  private readonly streamProbe: ((url: string, signal: AbortSignal) => Promise<boolean>) | null;

  // Configuration / credentials (bot_token is never stored anywhere).
  private config: MusicConfig = { ...DEFAULT_MUSIC_CONFIG };
  private botUserId: string | null = null;
  private ytDlpPath: string | null = null;
  private ffmpegPath: string | null = null;
  private denoPath: string | null = null;

  // Observable state.
  private status: MusicStatus = 'deps_missing';
  private errorMessage: string | null = null;
  private deps = { yt_dlp: false, ffmpeg: false, deno: false };
  private volume: number = DEFAULT_MUSIC_CONFIG.default_volume;
  private volumeExplicit = false;
  private current: ActiveTrack | null = null;
  private queue: TrackItem[] = [];
  private voiceTarget: VoiceTarget | null = null;
  private connected = false;

  // Coordination.
  private epoch = 0;
  private playTail: Promise<void> = Promise.resolve();
  private reservations: Reservation[] = [];
  private resolveAbort: AbortController | null = null;
  private idle: IdleTimerState | null = null;
  private occupants = new Map<string, Map<string, { channelId: string; isBot: boolean }>>();
  private lastEmitted: string | null = null;

  constructor(options: MusicEngineOptions) {
    this.backend = options.backend;
    this.emit = options.emit;
    this.log = options.log ?? noopLog;
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? defaultSetTimer;
    this.clearTimer = options.clearTimer ?? defaultClearTimer;
    this.fileAvailable = options.fileAvailable ?? ((p) => isToolFileAvailable(p));
    this.runner = options.runner ?? new ProcessRunner();
    this.resolver = new TrackResolver(this.runner);
    this.resolveTimeoutMs = options.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
    this.streamProbe = options.streamProbe ?? null;
    this.refreshDeps();
    this.status = 'deps_missing';
  }

  /* ---------------------------- helpers ---------------------------- */

  private refreshDeps(): void {
    this.deps = {
      yt_dlp: this.fileAvailable(this.ytDlpPath),
      ffmpeg: this.fileAvailable(this.ffmpegPath),
      deno: this.fileAvailable(this.denoPath),
    };
  }

  private baseStatus(): MusicStatus {
    if (!this.config.enabled) return 'disabled';
    this.refreshDeps();
    if (!this.deps.yt_dlp || !this.deps.ffmpeg || !this.deps.deno) return 'deps_missing';
    return 'idle';
  }

  private blockedError(): EngineError | null {
    if (!this.config.enabled) return new EngineError('DISABLED', '音樂功能已在設定中停用。');
    this.refreshDeps();
    if (!this.deps.yt_dlp || !this.deps.ffmpeg || !this.deps.deno) {
      return new EngineError(
        'DEPENDENCY_MISSING',
        '音樂元件尚未安裝或路徑無效（需要 yt-dlp、ffmpeg 與 deno），請在 App 的「音樂」分頁下載音樂元件後再試。',
      );
    }
    return null;
  }

  private commit(): void {
    const snapshot = this.getState();
    const json = JSON.stringify(snapshot);
    if (json === this.lastEmitted) return;
    this.lastEmitted = json;
    try {
      this.emit?.({ event: 'music.state', data: snapshot });
    } catch (err) {
      this.log('warn', `送出 music.state 事件失敗：${describeError(err)}`);
    }
  }

  private positionSeconds(active: ActiveTrack): number {
    if (active.startedAt === null) return 0;
    const effectiveNow = active.pausedAt ?? this.now();
    const elapsedMs = Math.max(0, effectiveNow - active.startedAt - active.pausedTotal);
    const seconds = Math.floor(elapsedMs / 1000);
    return active.duration_seconds !== null ? Math.min(seconds, active.duration_seconds) : seconds;
  }

  private snapshotCurrent(active: ActiveTrack): MusicCurrentTrack {
    return {
      title: active.title,
      thumbnail_url: active.thumbnail_url,
      duration_seconds: active.duration_seconds,
      position_seconds: this.positionSeconds(active),
      requested_by: active.requested_by,
      requester_name: active.requester_name,
    };
  }

  private snapshotQueue(): MusicQueueItem[] {
    return this.queue.map((item, index) => ({
      index,
      title: item.title,
      duration_seconds: item.duration_seconds,
      requested_by: item.requested_by,
      requester_name: item.requester_name,
    }));
  }

  /* --------------------------- theater ----------------------------- */

  /** Precise playback position for the optional video view (MusicState only has whole seconds). */
  theaterNow(): TheaterNow {
    const t = this.current;
    if (!t) return { track: null };
    return {
      track: { id: t.id, title: t.title, duration_seconds: t.duration_seconds, thumbnail_url: t.thumbnail_url, formats: (['mp4', 'webm'] as const).filter((f) => t.video?.[f]) },
      position_ms: Math.round(t.handle?.positionMs?.() ?? this.positionSeconds(t) * 1000),
      // Before the first audio packet the picture has to wait as well.
      paused: this.status !== 'playing',
    };
  }

  /** Signed video URL of the current track, for the daemon only (never part of MusicState or logs). */
  theaterSource(raw: unknown): VideoSource {
    const p = asRecord(raw);
    const t = this.current;
    const source = p?.format === 'mp4' || p?.format === 'webm' ? t?.video?.[p.format] : null;
    if (!t || t.id !== p?.track_id || !source) throw new EngineError('NO_ACTIVE_TRACK', '目前沒有可顯示的影片。');
    return { ...source };
  }

  /* ---------------------------- state ------------------------------ */

  getState(): MusicState {
    if (
      this.current === null &&
      !this.connected &&
      this.voiceTarget === null &&
      this.status !== 'resolving' &&
      this.status !== 'connecting_voice' &&
      this.status !== 'error'
    ) {
      // Keep degraded statuses in sync with disk/config while nothing is active.
      this.status = this.baseStatus();
    }
    const idle = this.idle;
    const idleRemaining = idle ? Math.max(0, Math.ceil((idle.deadline - this.now()) / 1000)) : null;
    const target = this.voiceTarget;
    return {
      status: this.status,
      music_status: summarizeMusicStatus(this.status),
      current: this.current ? this.snapshotCurrent(this.current) : null,
      guild_id: target?.guildId ?? null,
      guild_name: null,
      channel_id: target?.channelId ?? null,
      voice_channel_name: null,
      volume: this.volume,
      queue: this.snapshotQueue(),
      error: this.errorMessage,
      deps: { yt_dlp: this.deps.yt_dlp, ffmpeg: this.deps.ffmpeg, deno: this.deps.deno },
      idle_remaining_seconds: idleRemaining,
    };
  }

  /* --------------------------- configure --------------------------- */

  configure(raw: unknown): ConfigureResult {
    const params = asRecord(raw);
    if (!params) throw new EngineError('INVALID_PARAMS', 'configure 的參數必須是物件。');

    // Validate everything first so a bad field cannot leave a half-applied configuration.
    let nextConfig = this.config;
    if ('config' in params && params.config !== undefined) {
      if (!asRecord(params.config)) throw new EngineError('INVALID_PARAMS', 'config 必須是物件。');
      nextConfig = normalizeMusicConfig(params.config, this.config);
    }
    if ('bot_token' in params && params.bot_token !== undefined && typeof params.bot_token !== 'string') {
      throw new EngineError('INVALID_PARAMS', 'bot_token 必須是字串。');
    }
    // SECURITY: params.bot_token is intentionally never copied into a field, logged, persisted or
    // returned: @discordjs/voice only needs the adapter bridge and the daemon owns the Gateway.
    let nextBotUserId = this.botUserId;
    if ('bot_user_id' in params && params.bot_user_id !== undefined) {
      if (params.bot_user_id === null) {
        nextBotUserId = null;
      } else if (typeof params.bot_user_id === 'string') {
        const trimmed = params.bot_user_id.trim();
        if (trimmed.length > 64) throw new EngineError('INVALID_PARAMS', 'bot_user_id 過長。');
        nextBotUserId = trimmed === '' ? null : trimmed;
      } else {
        throw new EngineError('INVALID_PARAMS', 'bot_user_id 必須是字串或 null。');
      }
    }
    let nextYtDlp = this.ytDlpPath;
    if ('yt_dlp_path' in params && params.yt_dlp_path !== undefined) {
      if (params.yt_dlp_path !== null && typeof params.yt_dlp_path !== 'string') {
        throw new EngineError('INVALID_PARAMS', 'yt_dlp_path 必須是字串或 null。');
      }
      nextYtDlp = typeof params.yt_dlp_path === 'string' && params.yt_dlp_path !== '' ? params.yt_dlp_path : null;
    }
    let nextFfmpeg = this.ffmpegPath;
    if ('ffmpeg_path' in params && params.ffmpeg_path !== undefined) {
      if (params.ffmpeg_path !== null && typeof params.ffmpeg_path !== 'string') {
        throw new EngineError('INVALID_PARAMS', 'ffmpeg_path 必須是字串或 null。');
      }
      nextFfmpeg = typeof params.ffmpeg_path === 'string' && params.ffmpeg_path !== '' ? params.ffmpeg_path : null;
    }
    let nextDeno = this.denoPath;
    if ('deno_path' in params && params.deno_path !== undefined) {
      if (params.deno_path !== null && typeof params.deno_path !== 'string') {
        throw new EngineError('INVALID_PARAMS', 'deno_path 必須是字串或 null。');
      }
      nextDeno = typeof params.deno_path === 'string' && params.deno_path !== '' ? params.deno_path : null;
    }

    // Apply atomically.
    this.config = nextConfig;
    this.botUserId = nextBotUserId;
    this.ytDlpPath = nextYtDlp;
    this.ffmpegPath = nextFfmpeg;
    this.denoPath = nextDeno;
    this.backend.setBotUserId(nextBotUserId);
    if (!this.volumeExplicit) this.volume = nextConfig.default_volume;
    if (this.current?.handle) {
      try {
        this.current.handle.setVolume(this.volume);
      } catch {
        /* ignore */
      }
    }
    this.refreshDeps();

    const hasDeps = this.deps.yt_dlp && this.deps.ffmpeg && this.deps.deno;
    const hadSession =
      this.current !== null ||
      this.connected ||
      this.voiceTarget !== null ||
      this.queue.length > 0 ||
      this.reservations.length > 0 ||
      this.resolveAbort !== null ||
      this.idle !== null;
    if (!nextConfig.enabled) {
      this.epoch += 1;
      if (hadSession) {
        this.stopInternal();
      } else {
        this.errorMessage = null;
        this.status = 'disabled';
      }
    } else if (!hasDeps && this.current === null) {
      // Nothing can play without the tools: leave voice, drop pending queue, show deps_missing.
      if (hadSession) {
        this.epoch += 1;
        this.stopInternal();
      } else {
        this.errorMessage = null;
        this.status = 'deps_missing';
      }
    } else if (this.current === null && this.status !== 'resolving' && this.status !== 'connecting_voice' && this.status !== 'ended') {
      this.status = this.baseStatus();
      this.errorMessage = null;
    }
    this.commit();

    const tokenNote = typeof params.bot_token === 'string' && params.bot_token !== '' ? 'received-and-discarded' : 'absent';
    this.log(
      'info',
      `configure：enabled=${this.config.enabled} yt_dlp=${this.deps.yt_dlp ? 'ok' : 'missing'} ffmpeg=${this.deps.ffmpeg ? 'ok' : 'missing'} deno=${this.deps.deno ? 'ok' : 'missing'} bot_user_id=${this.botUserId ? 'set' : 'null'} bot_token=${tokenNote}`,
    );
    return { ok: true, state: this.getState() };
  }

  /* ----------------------------- stop ------------------------------ */

  /** Stop playback, kill every child, clear queue and leave voice. Never throws. */
  private stopInternal(): void {
    const abort = this.resolveAbort;
    this.resolveAbort = null;
    if (abort) {
      try {
        abort.abort();
      } catch {
        /* ignore */
      }
    }
    this.resolver.killActive();

    const active = this.current;
    this.current = null;
    if (active) {
      active.settled = true;
      active.probeAbort?.abort();
      active.probeAbort = null;
      const handle = active.handle;
      active.handle = null;
      if (handle) {
        try {
          handle.stop();
        } catch {
          /* ignore */
        }
      }
      const ffmpeg = active.ffmpeg;
      active.ffmpeg = null;
      this.runner.killTree(ffmpeg);
    }

    this.queue = [];
    this.reservations = [];
    this.cancelIdle();
    this.connected = false;
    this.voiceTarget = null;
    try {
      this.backend.leave();
    } catch (err) {
      this.log('warn', `backend.leave 失敗：${describeError(err)}`);
    }
    this.errorMessage = null;
    this.status = this.baseStatus();
  }

  /** Explicit music.stop: always succeeds; message explains whether anything was active. */
  stop(): MusicActionOk {
    const hadVoice = this.voiceTarget !== null || this.connected;
    const activeStatuses: MusicStatus[] = ['resolving', 'connecting_voice', 'buffering', 'playing', 'paused', 'ended', 'error'];
    const hadWork =
      this.current !== null ||
      this.queue.length > 0 ||
      this.reservations.length > 0 ||
      hadVoice ||
      activeStatuses.includes(this.status);
    this.epoch += 1;
    this.stopInternal();
    this.commit();
    let message = '目前沒有播放中的音樂。';
    if (hadWork) message = hadVoice ? '已停止播放、清空佇列並離開語音頻道。' : '已停止播放並清空佇列。';
    return { ok: true, message, state: this.getState() };
  }

  /** Called by main.ts on stdin close / signal / fatal error. */
  shutdown(): void {
    this.epoch += 1;
    this.stopInternal();
    this.commit();
  }

  /* ----------------------------- play ------------------------------ */

  play(raw: unknown): Promise<MusicPlayResult> {
    let parsed: ParsedPlay;
    try {
      parsed = parsePlayParams(raw);
    } catch (err) {
      // Always report invalid play input as a rejected promise (never a synchronous throw).
      return Promise.reject(err);
    }
    const epoch = this.epoch;
    return this.serializePlay(() => this.playSerialized(parsed, epoch));
  }

  private serializePlay<T>(task: () => Promise<T>): Promise<T> {
    const run = this.playTail.then(task, task);
    this.playTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Status to show when a resolve fails / is rejected while nothing is playing. */
  private restoreAfterInactiveFailure(): void {
    if (this.connected && this.voiceTarget) {
      this.status = 'ended';
      // Keep an already armed idle timer; if none is armed, the human who is present keeps the bot
      // connected until they leave or the next play command arrives.
    } else {
      this.status = this.baseStatus();
    }
  }

  private async playSerialized(p: ParsedPlay, epoch: number): Promise<MusicPlayResult> {
    if (epoch !== this.epoch) throw new EngineError('CANCELLED', '點歌已取消（已收到停止指令）。');
    const { guildId, channelId, requestedBy, requesterName, scope, query } = p;
    if (channelId === null) {
      throw new EngineError('NO_VOICE_CHANNEL', '請先加入語音頻道，再使用點歌功能。');
    }

    const permission = checkPermission(scope, this.config);
    if (!permission.ok) throw new EngineError(permission.code, permission.message);

    const blocked = this.blockedError();
    if (blocked) {
      if (this.current === null) {
        this.status = this.baseStatus();
        this.errorMessage = null;
        this.commit();
      }
      throw blocked;
    }
    if (!this.botUserId) {
      throw new EngineError('VOICE_ERROR', '尚未取得 Bot 的使用者 ID，無法加入語音頻道，請等待 Bot 連線完成後再試。');
    }
    if (!this.ytDlpPath || !this.ffmpegPath || !this.denoPath) {
      const again = this.blockedError();
      if (again) throw again;
      throw new EngineError('DEPENDENCY_MISSING', '音樂元件尚未安裝或路徑無效。');
    }

    // Single active voice policy (SPEC §6.3): only Owner may preempt playback in another guild.
    if (this.voiceTarget !== null && this.voiceTarget.guildId !== guildId && scope !== 'owner') {
      throw new EngineError('BUSY_OTHER_GUILD', '目前正在其他伺服器播放中。');
    }

    const activeCount = this.current ? 1 : 0;
    const pendingCount = this.queue.length + this.reservations.length;
    const pendingForRequester =
      this.queue.filter((item) => item.requested_by === requestedBy).length +
      this.reservations.filter((reservation) => reservation.requested_by === requestedBy).length;
    const limit = checkQueueLimits({ config: this.config, activeCount, pendingCount, pendingForRequester, trustScope: scope });
    if (!limit.ok) throw new EngineError(limit.code, limit.message);

    const reservation: Reservation = { requested_by: requestedBy };
    this.reservations.push(reservation);
    if (this.current === null) {
      this.status = 'resolving';
      this.errorMessage = null;
      this.commit();
    }

    const abortController = new AbortController();
    this.resolveAbort = abortController;
    let resolved: ResolvedTrack;
    try {
      resolved = await this.resolver.resolve(this.ytDlpPath, buildYtDlpArgs(query, this.denoPath), {
        signal: abortController.signal,
        timeoutMs: this.resolveTimeoutMs,
        isSearch: query.kind === 'search',
      });
    } catch (err) {
      this.reservations = this.reservations.filter((entry) => entry !== reservation);
      if (this.resolveAbort === abortController) this.resolveAbort = null;
      const error = toEngineError(err);
      if (this.current === null && this.status === 'resolving') {
        this.errorMessage = null;
        this.restoreAfterInactiveFailure();
        this.commit();
      }
      throw error;
    }
    this.reservations = this.reservations.filter((entry) => entry !== reservation);
    if (this.resolveAbort === abortController) this.resolveAbort = null;
    if (epoch !== this.epoch) throw new EngineError('CANCELLED', '點歌已取消（已收到停止指令）。');
    if (this.current === null && this.status !== 'resolving' && !(this.connected && this.voiceTarget)) {
      throw new EngineError('CANCELLED', '點歌已取消。');
    }

    const durationCheck = checkDurationLimit(resolved.duration_seconds, this.config);
    if (!durationCheck.ok) {
      if (this.current === null && this.status === 'resolving') {
        this.errorMessage = null;
        this.restoreAfterInactiveFailure();
        this.commit();
      }
      throw new EngineError(durationCheck.code, durationCheck.message);
    }
    const item: TrackItem = {
      title: resolved.title,
      thumbnail_url: resolved.thumbnail_url,
      duration_seconds: resolved.duration_seconds,
      requested_by: requestedBy,
      requester_name: requesterName,
      audio_url: resolved.audio_url,
      video: resolved.video,
    };

    // Already connected to the requested channel?
    const sameChannel =
      this.connected && this.voiceTarget !== null && this.voiceTarget.guildId === guildId && this.voiceTarget.channelId === channelId;
    if (sameChannel) {
      if (this.current !== null) {
        this.queue.push(item);
        const index = this.queue.length - 1;
        this.commit();
        return {
          ok: true,
          action: 'queued',
          switched: false,
          message: `已將「${item.title}」加入待播佇列（第 ${this.queue.length} 首）。`,
          title: item.title,
          queue_index: index,
          state: this.getState(),
        };
      }
      this.errorMessage = null;
      const started = this.startTrack(item, { resetIdle: true });
      this.evaluateOccupancy();
      this.commit();
      if (!started) {
        throw new EngineError('PLAYBACK_ERROR', this.errorMessage ?? '無法開始播放這首歌。');
      }
      return {
        ok: true,
        action: 'playing',
        switched: false,
        message: `開始播放「${item.title}」。`,
        title: item.title,
        queue_index: null,
        state: this.getState(),
      };
    }

    // Single active voice channel policy: only Owner may preempt another guild.
    if (this.voiceTarget !== null && this.voiceTarget.guildId !== guildId && scope !== 'owner') {
      throw new EngineError('BUSY_OTHER_GUILD', '目前正在其他伺服器播放中。');
    }
    let switched = false;
    let clearedPrevious = false;
    if (this.voiceTarget !== null) {
      switched = true;
      clearedPrevious = this.current !== null || this.queue.length > 0;
      this.stopInternal(); // keeps our epoch and in-flight resolve; clears queue/current and leaves voice
    }
    if (epoch !== this.epoch) throw new EngineError('CANCELLED', '點歌已取消（已收到停止指令）。');

    this.cancelIdle();
    this.current = null;
    this.queue = [];
    this.errorMessage = null;
    this.voiceTarget = { guildId, channelId };
    this.connected = false;
    this.status = 'connecting_voice';
    this.commit();

    try {
      await this.backend.join({ guildId, channelId, selfMute: false, selfDeaf: true, daveEncryption: true });
    } catch (err) {
      this.voiceTarget = null;
      this.connected = false;
      try {
        this.backend.leave();
      } catch {
        /* ignore */
      }
      if (epoch !== this.epoch) {
        this.status = this.baseStatus();
        this.errorMessage = null;
        this.commit();
        throw new EngineError('CANCELLED', '點歌已取消（已收到停止指令）。');
      }
      const error = toEngineError(err);
      if (error.code === 'CANCELLED') {
        this.status = this.baseStatus();
        this.errorMessage = null;
        this.commit();
        throw new EngineError('CANCELLED', '點歌已取消。');
      }
      this.log('warn', `加入語音頻道失敗：${describeError(err)}`);
      const friendly =
        err instanceof EngineError && err.code !== 'INTERNAL'
          ? err.message
          : '無法連線語音頻道，請確認 Bot 具備「連線」與「說話」權限，且語音頻道存在。';
      this.errorMessage = friendly;
      this.status = 'error';
      this.commit();
      throw new EngineError('VOICE_ERROR', friendly);
    }

    if (epoch !== this.epoch) {
      // stop()/disable/config change arrived while waiting for the voice connection.
      try {
        this.backend.leave();
      } catch {
        /* ignore */
      }
      this.voiceTarget = null;
      this.connected = false;
      this.status = this.baseStatus();
      this.errorMessage = null;
      this.commit();
      throw new EngineError('CANCELLED', '點歌已取消（已收到停止指令）。');
    }

    this.connected = true;
    const started = this.startTrack(item, { resetIdle: true });
    this.evaluateOccupancy();
    this.commit();
    if (!started) {
      throw new EngineError('PLAYBACK_ERROR', this.errorMessage ?? '無法開始播放這首歌。');
    }
    let prefix = '';
    if (switched) {
      prefix = clearedPrevious
        ? '已離開原本的語音頻道並切換至新頻道（原播放與待播佇列已清空），'
        : '已切換至新的語音頻道，';
    }
    return {
      ok: true,
      action: 'playing',
      switched,
      message: `${prefix}開始播放「${item.title}」。`,
      title: item.title,
      queue_index: null,
      state: this.getState(),
    };
  }

  /* --------------------------- playback ---------------------------- */

  /** Starts a track. Returns false when playback could not be started immediately (state is 'error'). */
  private startTrack(item: TrackItem, options: { resetIdle?: boolean } = {}): boolean {
    if (options.resetIdle) this.cancelIdle();
    const active: ActiveTrack = {
      ...item,
      id: randomBytes(16).toString('hex'),
      startedAt: null,
      pausedAt: null,
      pausedTotal: 0,
      handle: null,
      ffmpeg: null,
      stderr: '',
      playing: false,
      settled: false,
      probeAbort: null,
    };
    this.current = active;
    this.errorMessage = null;
    this.status = 'buffering';
    this.commit();

    const ffmpegPath = this.ffmpegPath;
    if (!ffmpegPath || !this.fileAvailable(ffmpegPath)) {
      this.settleTrack(active, 'error', '找不到 ffmpeg，請在 App 的「音樂」分頁重新安裝音樂元件。');
      return false;
    }
    let args: string[];
    try {
      args = buildFfmpegArgs(item.audio_url);
    } catch (err) {
      this.settleTrack(active, 'error', toEngineError(err).message);
      return false;
    }
    if (this.streamProbe) {
      const probeAbort = new AbortController();
      active.probeAbort = probeAbort;
      this.streamProbe(item.audio_url, probeAbort.signal)
        .catch(() => true)
        .then((ready) => {
          active.probeAbort = null;
          if (active.settled || this.current !== active) return; // skipped / stopped while waiting
          if (!ready) this.log('warn', '音訊串流在等待時間內仍未就緒，仍嘗試播放。');
          this.spawnAndPlay(active, ffmpegPath, args);
        });
      return true;
    }
    return this.spawnAndPlay(active, ffmpegPath, args);
  }

  private spawnAndPlay(active: ActiveTrack, ffmpegPath: string, args: string[]): boolean {
    let started = true;
    let child: ChildProcessLike;
    try {
      child = this.runner.spawn(ffmpegPath, args, pipedStdio());
    } catch (err) {
      this.log('warn', `無法啟動 ffmpeg：${describeError(err)}`);
      this.settleTrack(active, 'error', '無法啟動 ffmpeg 播放音樂，請確認音樂元件已正確安裝。');
      return false;
    }
    active.ffmpeg = child;

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (active.settled) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      active.stderr = (active.stderr + text).slice(-4096);
    });
    child.on('error', (err: Error) => {
      this.log('warn', `ffmpeg error 事件：${describeError(err)}`);
      if (this.current === active && !active.settled) {
        this.settleTrack(active, 'error', '無法啟動 ffmpeg 播放音樂，請確認音樂元件已正確安裝。');
      }
    });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.current !== active || active.settled) return;
      if (code !== 0) {
        const detail = sanitizeToolError(active.stderr);
        this.log('warn', `ffmpeg 提前結束（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${detail ? `：${detail}` : ''}`);
        // The player flips to Playing on its silence padding before ffmpeg has produced any audio, so
        // a failure within the first seconds is still "never played" (e.g. googlevideo 403).
        const playedMs = active.startedAt === null ? 0 : this.now() - active.startedAt;
        if (!active.playing || playedMs < EARLY_FFMPEG_FAILURE_MS) {
          // Failed before real audio reached the player: report an error for this track now.
          this.settleTrack(active, 'error', detail ? `無法播放這首歌曲（ffmpeg：${detail}）。` : '無法播放這首歌曲（ffmpeg 無法解碼音訊串流）。');
        }
        // If audio already started, the player drains and emits Idle → onEnded advances the queue.
      }
    });

    const stdout = child.stdout;
    if (!stdout) {
      this.settleTrack(active, 'error', 'ffmpeg 無法輸出音訊，請確認音樂元件已正確安裝。');
      return false;
    }
    stdout.on('error', () => {
      /* ffmpeg pipe teardown errors are handled via child close / player error */
    });

    try {
      const handle = this.backend.play(stdout, {
        volume: this.volume,
        onPlaying: () => {
          if (active.settled || this.current !== active) return;
          active.playing = true;
          if (active.startedAt === null) {
            active.startedAt = this.now();
            active.pausedAt = null;
            active.pausedTotal = 0;
          }
          if (this.status === 'buffering') {
            this.status = 'playing';
            this.commit();
          }
        },
        onEnded: () => {
          if (active.settled || this.current !== active) return;
          this.settleTrack(active, 'ended');
        },
        onError: (message: string) => {
          if (active.settled || this.current !== active) return;
          this.settleTrack(active, 'error', message || '播放音訊時發生錯誤，請嘗試下一首。');
        },
      });
      if (active.settled) {
        try {
          handle.stop();
        } catch {
          /* ignore */
        }
      } else {
        active.handle = handle;
      }
    } catch (err) {
      this.log('warn', `backend.play 失敗：${describeError(err)}`);
      this.settleTrack(active, 'error', '無法開始播放，請確認 Bot 仍在語音頻道中。');
      started = false;
    }
    return started;
  }

  private settleTrack(active: ActiveTrack, outcome: 'ended' | 'error', message?: string): void {
    if (active.settled) return;
    active.settled = true;
    active.probeAbort?.abort();
    active.probeAbort = null;
    const handle = active.handle;
    active.handle = null;
    if (handle) {
      try {
        handle.stop();
      } catch {
        /* ignore */
      }
    }
    const ffmpeg = active.ffmpeg;
    active.ffmpeg = null;
    this.runner.killTree(ffmpeg);
    if (this.current !== active) return;
    this.current = null;

    if (outcome === 'error') {
      this.status = 'error';
      this.errorMessage = message ?? '播放時發生錯誤。';
      this.log('warn', `播放失敗：${this.errorMessage}`);
      if (this.connected && this.voiceTarget) this.scheduleIdle('ended');
      this.commit();
      return;
    }

    const next = this.queue.shift();
    if (next) {
      // ENDED with pending queue → next track immediately. An armed empty-room timer keeps its
      // remaining time instead of being reset by automatic track changes.
      this.startTrack(next);
      return;
    }
    this.errorMessage = null;
    if (this.connected && this.voiceTarget) {
      this.status = 'ended';
      this.scheduleIdle('ended');
      this.commit();
    } else {
      this.status = this.baseStatus();
      this.commit();
    }
  }

  /* --------------------------- transport --------------------------- */

  private cancelIdle(): void {
    const idle = this.idle;
    if (!idle) return;
    this.idle = null;
    try {
      this.clearTimer(idle.handle);
    } catch {
      /* ignore */
    }
  }

  private scheduleIdle(reason: IdleReason): void {
    if (!this.connected || !this.voiceTarget) return;
    if (this.idle) {
      this.idle.reasons.add(reason);
      return;
    }
    const seconds = Math.max(0.05, this.config.idle_disconnect_seconds);
    const delayMs = Math.max(50, Math.round(seconds * 1000));
    let handle: unknown;
    handle = this.setTimer(() => {
      if (this.idle && this.idle.handle === handle) this.onIdleExpired();
    }, delayMs);
    this.idle = { handle, deadline: this.now() + delayMs, reasons: new Set([reason]) };
    this.log('debug', `閒置計時器啟動（${reason}，${seconds} 秒）`);
  }

  private onIdleExpired(): void {
    if (!this.idle) return;
    const reasons = [...this.idle.reasons].join(',');
    this.idle = null;
    this.log('info', `閒置逾時（${reasons}），停止播放並自動離場。`);
    this.epoch += 1;
    this.stopInternal();
    this.commit();
  }

  private countOtherHumans(target: VoiceTarget): number {
    const guild = this.occupants.get(target.guildId);
    if (!guild) return 0;
    let count = 0;
    for (const [userId, state] of guild) {
      if (state.channelId !== target.channelId) continue;
      if (state.isBot) continue;
      if (this.botUserId !== null && userId === this.botUserId) continue;
      count++;
    }
    return count;
  }

  /** Recompute the empty-room idle timer for the active channel without cancelling an 'ended' timer. */
  private evaluateOccupancy(): void {
    const target = this.voiceTarget;
    if (!this.connected || !target) return;
    if (this.countOtherHumans(target) > 0) {
      if (this.idle) {
        this.idle.reasons.delete('empty_channel');
        if (this.idle.reasons.size === 0) this.cancelIdle();
      }
      return;
    }
    this.scheduleIdle('empty_channel');
  }

  private isBotVoiceRecord(rec: Record<string, unknown>, userId: string): boolean {
    if (this.botUserId !== null && userId === this.botUserId) return true;
    if (rec.bot === true) return true;
    const member = asRecord(rec.member);
    const memberUser = asRecord(member?.user);
    if (memberUser?.bot === true) return true;
    return false;
  }

  /* --------------------------- gateway ----------------------------- */

  /** Daemon gateway.session_reset: Gateway re-IDENTIFY occurred, re-send op 4 if active. */
  handleSessionReset(): void {
    if (!this.voiceTarget) return;
    if (!this.connected && this.status !== 'connecting_voice') return;
    try {
      this.backend.onSessionReset();
    } catch (err) {
      this.log('warn', `backend.onSessionReset 失敗：${describeError(err)}`);
    }
  }

  /** Daemon VOICE_STATE_UPDATE: update occupancy and forward bot state to the voice backend. */
  handleVoiceState(data: unknown): void {
    try {
      this.backend.feedVoiceState(data);
    } catch (err) {
      this.log('warn', `backend.feedVoiceState 失敗：${describeError(err)}`);
    }
    const rec = asRecord(data);
    if (!rec || typeof rec.guild_id !== 'string' || typeof rec.user_id !== 'string') return;
    const guildId = rec.guild_id;
    const userId = rec.user_id;
    let guild = this.occupants.get(guildId);
    if (!guild) {
      guild = new Map();
      this.occupants.set(guildId, guild);
    }
    const channelId = typeof rec.channel_id === 'string' && rec.channel_id !== '' ? rec.channel_id : null;
    if (channelId === null) guild.delete(userId);
    else guild.set(userId, { channelId, isBot: this.isBotVoiceRecord(rec, userId) });

    if (this.connected && this.voiceTarget) {
      this.evaluateOccupancy();
      this.commit();
    }
  }

  /** Daemon voice.snapshot: authoritative list of tracked voice states. Replaces occupancy state. */
  handleVoiceSnapshot(states: unknown): void {
    if (!Array.isArray(states)) {
      this.log('warn', 'voice.snapshot 的 data 必須是陣列，已忽略。');
      return;
    }
    const next = new Map<string, Map<string, { channelId: string; isBot: boolean }>>();
    for (const raw of states) {
      try {
        this.backend.feedVoiceState(raw);
      } catch (err) {
        this.log('warn', `backend.feedVoiceState 失敗：${describeError(err)}`);
      }
      const rec = asRecord(raw);
      if (!rec || typeof rec.guild_id !== 'string' || typeof rec.user_id !== 'string') continue;
      const channelId = typeof rec.channel_id === 'string' && rec.channel_id !== '' ? rec.channel_id : null;
      if (channelId === null) continue;
      let guild = next.get(rec.guild_id);
      if (!guild) {
        guild = new Map();
        next.set(rec.guild_id, guild);
      }
      guild.set(rec.user_id, { channelId, isBot: this.isBotVoiceRecord(rec, rec.user_id) });
    }
    this.occupants = next;
    if (this.connected && this.voiceTarget) {
      this.evaluateOccupancy();
      this.commit();
    }
  }

  /** Daemon VOICE_SERVER_UPDATE: relayed verbatim to the voice adapter (never logged). */
  handleVoiceServer(data: unknown): void {
    try {
      this.backend.feedVoiceServer(data);
    } catch (err) {
      this.log('warn', `backend.feedVoiceServer 失敗：${describeError(err)}`);
    }
  }

  /* --------------------------- controls ---------------------------- */

  pause(): MusicActionOk {
    const current = this.current;
    if (this.status === 'paused' && current) {
      return { ok: true, message: `音樂已經暫停（「${current.title}」）。`, state: this.getState() };
    }
    if (!current || this.status !== 'playing' || !current.handle) {
      throw new EngineError('NO_ACTIVE_TRACK', '目前沒有正在播放的歌曲。');
    }
    current.handle.pause();
    current.pausedAt = this.now();
    this.status = 'paused';
    this.commit();
    return { ok: true, message: `已暫停播放「${current.title}」。`, state: this.getState() };
  }

  resume(): MusicActionOk {
    const current = this.current;
    if (this.status === 'playing' && current) {
      return { ok: true, message: `音樂正在播放中（「${current.title}」）。`, state: this.getState() };
    }
    if (!current || this.status !== 'paused' || !current.handle) {
      throw new EngineError('NO_ACTIVE_TRACK', '目前沒有暫停中的歌曲。');
    }
    current.handle.resume();
    if (current.pausedAt !== null) {
      current.pausedTotal += Math.max(0, this.now() - current.pausedAt);
      current.pausedAt = null;
    }
    this.status = 'playing';
    this.commit();
    return { ok: true, message: `已繼續播放「${current.title}」。`, state: this.getState() };
  }

  setVolume(raw: unknown): MusicActionOk {
    const params = asRecord(raw);
    if (!params || !('volume' in params)) {
      throw new EngineError('INVALID_PARAMS', 'music.volume 需要 volume 參數（0-100）。');
    }
    const volume = normalizeVolume(params.volume);
    if (volume === null) throw new EngineError('INVALID_PARAMS', '音量必須是 0 到 100 的數字。');
    this.volumeExplicit = true;
    this.volume = volume;
    if (this.current?.handle) {
      try {
        this.current.handle.setVolume(volume);
      } catch {
        /* ignore */
      }
    }
    this.commit();
    return { ok: true, message: `音量已調整為 ${volume}%。`, state: this.getState() };
  }

  skip(): MusicActionOk {
    const current = this.current;
    if (current) {
      const oldTitle = current.title;
      current.settled = true;
      this.current = null;
      const handle = current.handle;
      current.handle = null;
      if (handle) {
        try {
          handle.stop();
        } catch {
          /* ignore */
        }
      }
      const ffmpeg = current.ffmpeg;
      current.ffmpeg = null;
      this.runner.killTree(ffmpeg);

      const next = this.queue.shift();
      if (next) {
        const started = this.startTrack(next, { resetIdle: true });
        this.evaluateOccupancy();
        this.commit();
        const message = started
          ? `已跳過「${oldTitle}」，正在播放「${next.title}」。`
          : `已跳過「${oldTitle}」，但無法播放「${next.title}」：${this.errorMessage ?? '播放失敗。'}`;
        return { ok: true, message, state: this.getState() };
      }
      this.errorMessage = null;
      if (this.connected && this.voiceTarget) {
        this.status = 'ended';
        this.scheduleIdle('ended');
      } else {
        this.status = this.baseStatus();
      }
      this.commit();
      return { ok: true, message: `已跳過「${oldTitle}」，待播佇列已無其他歌曲。`, state: this.getState() };
    }

    // Error state with pending tracks: skip starts the next pending track.
    const next = this.queue.shift();
    if (next) {
      const started = this.startTrack(next, { resetIdle: true });
      this.evaluateOccupancy();
      this.commit();
      return {
        ok: true,
        message: started ? `已開始播放「${next.title}」。` : (this.errorMessage ?? '無法開始播放。'),
        state: this.getState(),
      };
    }
    throw new EngineError('NO_ACTIVE_TRACK', '目前沒有正在播放的歌曲。');
  }

  remove(raw: unknown): MusicRemoveResult {
    const params = asRecord(raw);
    if (!params || !('index' in params)) {
      throw new EngineError('INVALID_PARAMS', 'music.remove 需要 index 參數（從 0 開始的待播佇列索引）。');
    }
    const index = params.index;
    if (typeof index !== 'number' || !Number.isInteger(index)) {
      throw new EngineError('INVALID_PARAMS', 'index 必須是整數。');
    }
    if (index < 0 || index >= this.queue.length) {
      throw new EngineError('INVALID_INDEX', `找不到待播佇列中的第 ${index + 1} 首歌曲。`);
    }
    const removed = this.queue.splice(index, 1)[0]!;
    this.commit();
    return {
      ok: true,
      message: `已從待播佇列移除「${removed.title}」。`,
      state: this.getState(),
      removed: { title: removed.title, requested_by: removed.requested_by },
      removed_index: index,
    };
  }

  clear(): MusicClearResult {
    const removedCount = this.queue.length;
    if (removedCount > 0) this.queue = [];
    this.commit();
    return {
      ok: true,
      message: removedCount > 0 ? `已清空待播佇列（共 ${removedCount} 首）。` : '待播佇列已經是空的。',
      state: this.getState(),
      removed_count: removedCount,
    };
  }
}
