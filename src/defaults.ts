import type {
  MemoryConfig,
  MusicConfig,
  PrivacyConfig,
  ProgressConfig,
} from "./types";

export const DEFAULT_BLOCKED_PLACEHOLDER =
  "⚠️ 這則回覆包含受保護的私人資訊，已自動攔截不公開顯示。如需查看，請改用私訊詢問。";

export const DEFAULT_PRIVACY_CONFIG: PrivacyConfig = {
  private_guild_ids: [],
  builtin_pii_block: true,
  blocked_placeholder_text: DEFAULT_BLOCKED_PLACEHOLDER,
  notify_tray_on_block: true,
};

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  write_policy: "owner_dm_only",
  locked: false,
  require_approval_for_proposed: true,
  max_entries: 100,
  inject_in_guild_channels: true,
};

export const DEFAULT_PROGRESS_CONFIG: ProgressConfig = {
  discord_placeholder: true,
  update_interval_ms: 4000,
  slow_threshold_seconds: 60,
  final_reply_mode: "edit",
};

export const DEFAULT_MUSIC_CONFIG: MusicConfig = {
  enabled: true,
  default_volume: 50,
  max_queue_size: 50,
  max_per_user: 10,
  max_duration_minutes: 180,
  idle_disconnect_seconds: 300,
  allow_friends: true,
  allow_public: false,
};

/** 與舊後端相容的 privacy 預設合併（後端未回傳 privacy 時使用預設值）。 */
export function resolvePrivacyConfig(value?: Partial<PrivacyConfig> | null): PrivacyConfig {
  return { ...DEFAULT_PRIVACY_CONFIG, ...(value ?? {}) };
}

export function resolveMemoryConfig(value?: Partial<MemoryConfig> | null): MemoryConfig {
  return { ...DEFAULT_MEMORY_CONFIG, ...(value ?? {}) };
}

export function resolveProgressConfig(value?: Partial<ProgressConfig> | null): ProgressConfig {
  return { ...DEFAULT_PROGRESS_CONFIG, ...(value ?? {}) };
}

export function resolveMusicConfig(value?: Partial<MusicConfig> | null): MusicConfig {
  return { ...DEFAULT_MUSIC_CONFIG, ...(value ?? {}) };
}

/**
 * 取得伺服器白名單：以 allowed_guild_ids 為主，舊後端只有 allowed_guild_id 時回退相容。
 */
export function resolveAllowedGuildIds(
  config:
    | { allowed_guild_ids?: string[]; allowed_guild_id?: string | null }
    | null
    | undefined
): string[] {
  if (!config) return [];
  const raw = Array.isArray(config.allowed_guild_ids)
    ? config.allowed_guild_ids
    : config.allowed_guild_id
    ? [config.allowed_guild_id]
    : [];
  return Array.from(new Set(raw.filter((id): id is string => typeof id === "string" && id.length > 0)));
}

/** 遮蔽/截斷任意錯誤字串，避免把巨大堆疊塞進 Toast。 */
export function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.length > 400 ? `${raw.slice(0, 400)}…` : raw;
}
