/**
 * Public protocol and state types for the MuseCord music engine (v0.3.0).
 *
 * Wire protocol: newline-delimited JSON over stdin/stdout.
 *  - daemon -> engine request:  { id, method, params }
 *  - engine -> daemon response: { id, result } | { id, error: { code, message } }
 *  - daemon -> engine event:    { event, data }
 *  - engine -> daemon event:    { event, data }
 *  - engine -> daemon request:  { id: "engine:<n>", method, params }
 *  - daemon -> engine response: { id, result } | { id, error: { code, message } }
 */

export type TrustScope = 'owner' | 'friend' | 'public';

export interface MusicConfig {
  enabled: boolean;
  /** 0-100 */
  default_volume: number;
  /** 1-100, applies to playing + pending queue */
  max_queue_size: number;
  /** 1-50, applies to non-owner pending requests only */
  max_per_user: number;
  /** 1-360 */
  max_duration_minutes: number;
  /** seconds (daemon/UI enforces 30-1800; the engine defensively accepts >= 0.05) */
  idle_disconnect_seconds: number;
  allow_friends: boolean;
  allow_public: boolean;
}

/** Internal state machine values (SPEC §6.3 + degraded modes). */
export type MusicStatus =
  | 'idle'
  | 'resolving'
  | 'connecting_voice'
  | 'buffering'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'error'
  | 'deps_missing'
  | 'disabled';

/** Coarse status consumed by StatusSnapshot.music_status and the tray/UI. */
export type MusicStatusSummary =
  | 'disabled'
  | 'deps_missing'
  | 'idle'
  | 'playing'
  | 'paused'
  | 'error';

export interface MusicCurrentTrack {
  title: string;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  position_seconds: number;
  requested_by: string;
  requester_name: string | null;
}

export interface MusicQueueItem {
  /** 0-based index into state.queue (pending tracks only; does not include the current track). */
  index: number;
  title: string;
  duration_seconds: number | null;
  requested_by: string;
  requester_name: string | null;
}

export interface MusicState {
  status: MusicStatus;
  music_status: MusicStatusSummary;
  current: MusicCurrentTrack | null;
  guild_id: string | null;
  guild_name: string | null;
  channel_id: string | null;
  voice_channel_name: string | null;
  /** 0-100 */
  volume: number;
  queue: MusicQueueItem[];
  error: string | null;
  deps: { yt_dlp: boolean; ffmpeg: boolean; deno: boolean };
  /** Seconds until auto-leave; null when no idle timer is armed. */
  idle_remaining_seconds: number | null;
}

/* ------------------------------------------------------------------ */
/* Engine command params / results                                     */
/* ------------------------------------------------------------------ */

export interface ConfigureParams {
  config?: Partial<MusicConfig>;
  /** Accepted for forward compatibility and immediately discarded. Never stored, logged or echoed. */
  bot_token?: string;
  bot_user_id?: string | null;
  yt_dlp_path?: string | null;
  ffmpeg_path?: string | null;
  deno_path?: string | null;
}

export interface ConfigureResult {
  ok: true;
  state: MusicState;
}

export interface MusicPlayParams {
  query: string;
  guild_id: string;
  channel_id: string | null;
  requested_by: string;
  requester_name?: string | null;
  trust_scope: TrustScope;
}

export interface MusicActionOk {
  ok: true;
  message: string;
  state: MusicState;
}

export interface MusicPlayResult extends MusicActionOk {
  action: 'playing' | 'queued';
  /** True when the engine left another guild/channel and cleared its old playback/queue. */
  switched: boolean;
  title: string;
  /** null when the track started immediately; otherwise its 0-based pending queue index. */
  queue_index: number | null;
}

export interface MusicVolumeParams {
  volume: number;
}

export interface MusicRemoveParams {
  /** 0-based index into state.queue (pending tracks only). */
  index: number;
}

export interface MusicRemoveResult extends MusicActionOk {
  removed: { title: string; requested_by: string } | null;
  removed_index: number | null;
}

export interface MusicClearResult extends MusicActionOk {
  removed_count: number;
}

export type EngineMethod =
  | 'configure'
  | 'music.state'
  | 'music.play'
  | 'music.pause'
  | 'music.resume'
  | 'music.skip'
  | 'music.stop'
  | 'music.volume'
  | 'music.remove'
  | 'music.clear';

/* ------------------------------------------------------------------ */
/* Wire messages                                                       */
/* ------------------------------------------------------------------ */

export type RpcId = string | number;

export interface EngineRequest {
  id: RpcId;
  method: EngineMethod | string;
  params?: unknown;
}

export interface EngineSuccessResponse {
  id: RpcId;
  result: unknown;
}

export interface EngineErrorResponse {
  id: RpcId | null;
  error: { code: string; message: string };
}

export type EngineResponse = EngineSuccessResponse | EngineErrorResponse;

export interface MusicStateEvent {
  event: 'music.state';
  data: MusicState;
}

export interface EngineReadyEvent {
  event: 'engine.ready';
  data: { pid: number; node: string };
}

export type EngineEvent =
  | MusicStateEvent
  | EngineReadyEvent
  | { event: string; data: unknown };

/** Engine -> daemon request params. Daemon must send Gateway op 4 with these fields. */
export interface GatewayVoiceStateParams {
  guild_id: string;
  channel_id: string | null;
  self_mute: boolean;
  self_deaf: boolean;
}

/** Daemon's response to `gateway.voice_state_update`: `{ok:true}` / true = sent, `{ok:false}` / false = failed. */
export type GatewayVoiceStateResult = boolean | { ok?: boolean; message?: string };

export interface VoiceStateData {
  guild_id?: string | null;
  channel_id?: string | null;
  user_id?: string;
  session_id?: string;
  bot?: boolean;
  member?: {
    user?: {
      id?: string;
      bot?: boolean;
    };
  };
  self_mute?: boolean;
  self_deaf?: boolean;
  self_video?: boolean;
  suppress?: boolean;
  request_to_speak_timestamp?: string | null;
  [key: string]: unknown;
}

export interface VoiceServerData {
  guild_id?: string;
  token?: string;
  endpoint?: string | null;
  [key: string]: unknown;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFn = (level: LogLevel, message: string) => void;
