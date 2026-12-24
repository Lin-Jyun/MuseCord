export type MuseKind = "mock" | "http_api" | "http_web" | "relay";
export type MuseRequestFormat = "openai_chat" | "simple";
export type MuseAuthScheme = "bearer" | "header" | "none";

export interface MuseConfig {
  kind: MuseKind;
  endpoint: string | null;
  model: string | null;
  request_format: MuseRequestFormat;
  auth_scheme: MuseAuthScheme;
  auth_header_name: string;
  timeout_ms: number;
  max_retries: number;
}

export interface Persona {
  id: string;
  name: string;
  emoji: string;
  summary: string;
  prompt: string;
  builtin: boolean;
}

export interface RelayConfig {
  url: string | null;
  poll_interval_ms: number;
  /** 朋友的 Muse 代答；舊後端可能尚未回傳。 */
  fallback?: FallbackConfig;
  /** 傳送與接收檔案；舊後端可能尚未回傳，視為關閉。 */
  files?: FilesConfig;
}

export interface FilesConfig {
  enabled: boolean;
  /** 以下各項舊後端可能尚未回傳。 */
  allow_guests?: boolean;
  guest_approval?: boolean;
  guest_daily_limit?: number;
  /** 把 Owner 傳的圖片以外附件交給 Muse；與傳送互不影響。 */
  receive?: boolean;
  /** 讓 Muse 在它的雲端電腦保存檔案。 */
  storage?: boolean;
  /** 其他人各自的區塊；需要 storage 和 allow_guests。 */
  guest_storage?: boolean;
}

export interface FallbackConfig {
  enabled: boolean;
  friend_name: string;
  allow_dm: boolean;
  /** 開放其他人使用 !協作；舊後端可能尚未回傳。 */
  collab_guests?: boolean;
  wait_seconds: number;
  daily_limit: number;
}

export interface AccessConfig {
  friends: {
    enabled: boolean;
    user_ids: string[];
  };
  public_channels: {
    enabled: boolean;
    channel_ids: string[];
  };
  user_cooldown_seconds: number;
  channel_cooldown_seconds: number;
  daily_limit_per_user: number;
}

/** v0.3.0 雙層隱私防護設定（CONTRACT §11）。 */
export interface PrivacyConfig {
  /** 公開頻道防護為強制行為（SPEC v3.2 §2.1），沒有關閉開關。僅 Owner 本人在此清單內的伺服器發言才豁免。 */
  private_guild_ids: string[];
  builtin_pii_block: boolean;
  blocked_placeholder_text: string;
  notify_tray_on_block: boolean;
}

export type MemoryWritePolicy = "owner_dm_only" | "owner_only" | "readonly";

/** v0.3.0 記憶寫入權限策略設定（CONTRACT §12）。 */
export interface MemoryConfig {
  write_policy: MemoryWritePolicy;
  /** 一鍵鎖定（持久化）：有效模式為 readonly 並拒絕人工寫入，不會改動 write_policy。 */
  locked: boolean;
  require_approval_for_proposed: boolean;
  max_entries: number;
  inject_in_guild_channels: boolean;
}

/** v0.3.0 思考進度設定（CONTRACT §13）。 */
export interface ProgressConfig {
  discord_placeholder: boolean;
  update_interval_ms: number;
  slow_threshold_seconds: number;
  /** edit：原地覆蓋佔位訊息（Discord 編輯不會通知）；repost：另發一則會提醒的回覆並刪除佔位訊息。 */
  final_reply_mode: "edit" | "repost";
}

/** v0.3.0 YouTube 音樂引擎設定（CONTRACT §15）。 */
export interface MusicConfig {
  enabled: boolean;
  default_volume: number;
  max_queue_size: number;
  max_per_user: number;
  max_duration_minutes: number;
  idle_disconnect_seconds: number;
  allow_friends: boolean;
  allow_public: boolean;
}

export interface Config {
  version: 1;
  /** 舊版單一伺服器欄位，保留相容（同步等於 allowed_guild_ids[0] ?? null）。 */
  allowed_guild_id: string | null;
  /** v0.3.0 主要多伺服器白名單；舊後端可能尚未回傳。 */
  allowed_guild_ids?: string[];
  trusted_sender_ids: string[];
  autostart_bot: boolean;
  api: { port: number };
  muse: MuseConfig;
  personas: Persona[];
  active_persona_id: string | null;
  announce_on_switch: boolean;
  relay: RelayConfig;
  access: AccessConfig;
  privacy?: PrivacyConfig;
  memory?: MemoryConfig;
  progress?: ProgressConfig;
  music?: MusicConfig;
  theater?: TheaterConfig;
}

/** 影片畫面（Discord Activity）；舊後端可能尚未回傳。 */
export interface TheaterConfig {
  enabled: boolean;
  url: string | null;
  app_id: string | null;
}

export type PartialConfig = Partial<
  Omit<
    Config,
    | "api"
    | "muse"
    | "relay"
    | "access"
    | "privacy"
    | "memory"
    | "progress"
    | "music"
    | "theater"
  >
> & {
  api?: Partial<Config["api"]>;
  muse?: Partial<MuseConfig>;
  relay?: Partial<RelayConfig>;
  access?: Partial<Omit<AccessConfig, "friends" | "public_channels">> & {
    friends?: Partial<AccessConfig["friends"]>;
    public_channels?: Partial<AccessConfig["public_channels"]>;
  };
  privacy?: Partial<PrivacyConfig>;
  memory?: Partial<MemoryConfig>;
  progress?: Partial<ProgressConfig>;
  music?: Partial<MusicConfig>;
  theater?: Partial<TheaterConfig>;
};

export type BotState = "stopped" | "connecting" | "ready" | "reconnecting" | "fatal";

/** v0.3.0 音樂引擎摘要狀態（StatusSnapshot.music_status）。 */
export type MusicStatus = "disabled" | "deps_missing" | "idle" | "playing" | "paused" | "error";

export interface JoinedGuild {
  id: string;
  name: string;
  ready: boolean;
  allowed: boolean;
  is_private: boolean;
  /** GUILD_CREATE 提供的成員數；未知時為 null（舊後端可能未回傳）。 */
  member_count?: number | null;
}

/** 伺服器頻道列表中的類別標題（不是可發言的頻道）。 */
export interface ChannelCategory {
  id: string;
  guild_id: string;
  name: string;
}

export type TrustScope = "owner" | "friend" | "public";

export type ActiveTaskStage =
  | "queued"
  | "relayed"
  | "claimed"
  | "thinking"
  | "searching"
  | "drafting"
  | "handover"
  | "consulting"
  | "making_file"
  | "scanning_file"
  | "awaiting_approval"
  | "sending_file"
  | "sending";

/** 進行中的思考任務；只含階段與安全標籤，不含任何對話原文。 */
export interface ActiveTask {
  source_message_id: string;
  guild_name?: string | null;
  trust_scope?: TrustScope;
  visibility?: "dm" | "guild_channel";
  stage: ActiveTaskStage | string;
  label?: string | null;
  persona_name?: string | null;
  persona_emoji?: string | null;
  started_at: string;
  updated_at?: string;
}

export interface StatusSnapshot {
  daemon_version: string;
  bot: BotState;
  fatal: { code: number | string; message: string } | null;
  latency_ms: number | null;
  guild_count: number;
  target_guild_ready: boolean;
  bot_user: { id: string; username: string } | null;
  configured: {
    has_token: boolean;
    has_guild: boolean;
    has_trusted_sender: boolean;
  };
  muse: {
    kind: string;
    ok: boolean | null;
    detail: string | null;
  };
  api: {
    port: number | null;
  };
  counters: {
    accepted: number;
    dropped: number;
    replies_sent: number;
    unknown_pending: number;
    failed: number;
    rate_limited?: number;
    accepted_by_scope?: {
      owner: number;
      friend: number;
      public: number;
    };
    privacy_blocked?: number;
  };
  music_status: MusicStatus | string;
  theater?: { enabled: boolean; connected: boolean; viewers: number; error: string | null };
  busy: boolean;
  persona: { id: string; name: string; emoji: string } | null;
  relay: {
    configured: boolean;
    ok: boolean | null;
    detail: string | null;
    last_poll_at: string | null;
    pending_inbox: number;
    /** 朋友的 Muse 代答狀態；null 表示還不知道，舊後端可能尚未回傳。 */
    friend?: { supported: boolean | null; collab?: boolean | null; token_set: boolean | null; last_seen_at: string | null };
    /** Worker 是否支援傳送檔案、傳給其他人，接收檔案、儲存空間，以及用 !協作 做檔案；null 表示還不知道，舊後端可能尚未回傳。 */
    files?: { supported: boolean | null; guests?: boolean | null; receive?: boolean | null; storage?: boolean | null; collab?: boolean | null };
  };
  /** v0.3.0：Bot 已加入的伺服器清單；舊後端可能尚未回傳。 */
  joined_guilds?: JoinedGuild[];
  /** 已知的頻道類別，用來提示誤填的公開頻道 ID；舊後端可能尚未回傳。 */
  channel_categories?: ChannelCategory[];
  /** v0.3.0：即時思考任務；舊後端可能尚未回傳。 */
  active_tasks?: ActiveTask[];
  /** v0.3.0：記憶庫摘要；舊後端可能尚未回傳。 */
  memory?: {
    write_policy: string;
    locked?: boolean;
    approved_count: number;
    pending_count: number;
  };
}

export type ReplyStatus =
  | "queued"
  | "sending"
  | "sent"
  | "failed"
  | "unknown"
  | "blocked_privacy";

export interface AuditRecord {
  source_message_id: string;
  chunk_index: number;
  channel_id: string;
  status: ReplyStatus;
  reply_message_id: string | null;
  http_status: number | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  duration_ms: number | null;
}

export type FileDeliveryStatus =
  | "queued"
  | "awaiting_approval"
  | "approved"
  | "sending"
  | "sent"
  | "failed"
  | "unknown"
  | "blocked"
  | "declined";

/** 檔案傳送紀錄；不含檔名與內容。 */
export interface FileDeliveryRecord {
  source_message_id: string;
  /** 提問的人不是 Owner。 */
  guest: boolean;
  /** `text` 是私訊文字（例如檔案清單），沒有檔案；舊後端沒有這個欄位，視為檔案。 */
  kind?: "files" | "text";
  status: FileDeliveryStatus;
  file_count: number;
  total_bytes: number;
  error_code: string | null;
  created_at: string;
  updated_at: string;
}

export interface AuditListResult {
  records: AuditRecord[];
  /** 舊後端可能尚未回傳。 */
  file_deliveries?: FileDeliveryRecord[];
}

export interface VaultStatus {
  has_discord_bot_token: boolean;
  has_muse_api_key: boolean;
  has_relay_tokens: boolean;
}

export interface MuseTestResult {
  ok: boolean;
  detail: string;
  latency_ms: number;
}

export interface RelayTestResult {
  ok: boolean;
  detail: string;
  latency_ms: number;
}

export interface PersonaActivateResult {
  ok: true;
  persona: Persona | null;
  announced: boolean;
}

export interface NotifyEvent {
  level: "info" | "warn" | "error";
  title: string;
  body: string;
}

export type NavTab =
  | "dashboard"
  | "personas"
  | "memory"
  | "privacy"
  | "music"
  | "wizard"
  | "settings"
  | "audit";

export interface AppPaths {
  app_version: string;
  install_dir: string;
  data_dir: string;
  logs_dir: string;
  uninstaller_available: boolean;
}

export type UpdatePhase =
  | "idle"
  | "checking"
  | "downloading"
  | "ready"
  | "waiting_idle"
  | "installing"
  | "error";

export interface UpdateStateEvent {
  phase: UpdatePhase;
  progress?: number;
  version?: string;
  message?: string;
}

export interface UpdateCheckResult {
  current: string;
  available: boolean;
  version?: string;
  notes?: string;
  date?: string;
}

export interface UpdateSettings {
  auto_update: boolean;
  last_check_at: string | null;
}

/* -------------------------------------------------------------------------- */
/* v0.3.0 記憶管理（CONTRACT §12）                                             */
/* -------------------------------------------------------------------------- */

export type MemoryScope = "owner_private" | "guild_safe";
export type MemorySource = "manual" | "discord_cmd" | "proposed";
export type MemoryStatus = "approved" | "pending" | "disabled";

export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  content: string;
  source: MemorySource;
  status: MemoryStatus;
  created_at: string;
  updated_at: string;
}

export interface MemoryListResult {
  entries: MemoryEntry[];
}

export type MemoryCloudAction = "list" | "forget" | "sync_policy";

export interface MemoryCloudActionResult {
  ok: true;
  request_id: string;
}

/** daemon://memory_admin_result 事件酬載。 */
export interface MemoryAdminResult {
  request_id: string;
  /** 後端找不到對應的待處理請求時可能為 null。 */
  action: MemoryCloudAction | null;
  ok: boolean;
  detail?: string;
  data?: unknown;
  at?: string;
}

/* -------------------------------------------------------------------------- */
/* v0.3.0 音樂引擎（CONTRACT §15）                                              */
/* -------------------------------------------------------------------------- */

export type MusicStateStatus =
  | "idle"
  | "resolving"
  | "connecting_voice"
  | "buffering"
  | "playing"
  | "paused"
  | "ended"
  | "error"
  | "deps_missing"
  | "disabled";

export interface MusicCurrentTrack {
  title: string;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  position_seconds: number;
  requested_by: string;
  requester_name?: string | null;
}

export interface MusicQueueItem {
  index: number;
  title: string;
  duration_seconds: number | null;
  requested_by: string;
  requester_name?: string | null;
}

export interface MusicState {
  status: MusicStateStatus;
  music_status?: MusicStatus;
  current: MusicCurrentTrack | null;
  guild_id: string | null;
  guild_name: string | null;
  channel_id: string | null;
  voice_channel_name: string | null;
  volume: number;
  queue: MusicQueueItem[];
  error: string | null;
  deps?: { yt_dlp: boolean; ffmpeg: boolean; deno?: boolean };
}

export interface MusicActionResponse {
  ok: boolean;
  detail?: string;
  state?: MusicState;
}

/** Tauri command `music_deps_status` / `music_deps_install` 回傳值。 */
export interface MusicDepsStatus {
  yt_dlp: boolean;
  ffmpeg: boolean;
  deno: boolean;
  ready: boolean;
  manifest?: unknown;
  bin_dir: string;
}

/** Tauri event `music://deps-progress` 酬載。 */
export interface MusicDepsProgress {
  phase: "downloading" | "verifying" | "extracting" | "done" | "error";
  item: "yt-dlp" | "ffmpeg" | "deno" | "all";
  progress?: number;
  message?: string;
}
