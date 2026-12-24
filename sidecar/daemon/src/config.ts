import fs from 'node:fs';
import path from 'node:path';
import { BUILTIN_PERSONAS, normalizePersonas, PersonaError, withBuiltins, type Persona } from './persona.ts';

export type MuseKind = 'mock' | 'http_api' | 'http_web' | 'relay';

export interface AccessConfig {
  friends: { enabled: boolean; user_ids: string[] };
  public_channels: { enabled: boolean; channel_ids: string[] };
  user_cooldown_seconds: number;
  channel_cooldown_seconds: number;
  daily_limit_per_user: number;
}

/**
 * Guild-channel protection is mandatory (SPEC v3.2 §2.1): there is deliberately no
 * `protect_guild_channels` switch. Legacy files that still carry it are ignored on load.
 */
export interface PrivacyConfig {
  /** Owner-only private guilds; always a subset of allowed_guild_ids. Non-owners are still protected. */
  private_guild_ids: string[];
  builtin_pii_block: boolean;
  blocked_placeholder_text: string;
  notify_tray_on_block: boolean;
}

export type MemoryWritePolicy = 'owner_dm_only' | 'owner_only' | 'readonly';

export interface MemoryConfig {
  write_policy: MemoryWritePolicy;
  /** Persisted lock: effective mode is readonly and manual writes are refused; write_policy is untouched. */
  locked: boolean;
  require_approval_for_proposed: boolean;
  max_entries: number;
  inject_in_guild_channels: boolean;
}

export interface ProgressConfig {
  discord_placeholder: boolean;
  update_interval_ms: number;
  slow_threshold_seconds: number;
  /** 'edit' replaces the placeholder in place (edits never notify); 'repost' POSTs a pinging reply then deletes it. */
  final_reply_mode: 'edit' | 'repost';
}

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

/** Optional video view: a Discord Activity fed through the user's own theater Worker. */
export interface TheaterConfig {
  enabled: boolean;
  url: string | null;
  app_id: string | null;
}

export interface MuseConfig {
  kind: MuseKind;
  endpoint: string | null;
  model: string | null;
  request_format: 'openai_chat' | 'simple';
  auth_scheme: 'bearer' | 'header' | 'none';
  auth_header_name: string;
  timeout_ms: number;
  max_retries: number;
}

/** Let a friend's Muse answer the Owner's messages when the Owner's own Muse stays silent. */
export interface FallbackConfig {
  enabled: boolean;
  friend_name: string;
  allow_dm: boolean;
  /** Let friends and public-channel guests use `!協作`. */
  collab_guests: boolean;
  wait_seconds: number;
  daily_limit: number;
}

/** `enabled`: Muse may send files by DM, to the Owner, and to the people already let in once `allow_guests` is on. */
export interface FilesConfig {
  enabled: boolean;
  allow_guests: boolean;
  /** Ask the Owner before every guest file. Off: only before those the check could not clear. */
  guest_approval: boolean;
  /** Per person in 24 hours. */
  guest_daily_limit: number;
  /** Independent of the above: Muse may read the Owner's attachments other than images. */
  receive: boolean;
  /** Also independent: Muse may keep files on its own computer, in folders MuseCord names. */
  storage: boolean;
  /** Everyone else who may get files has an area of their own; needs `storage` and `allow_guests`. */
  guest_storage: boolean;
}

export interface Config {
  version: 1;
  allowed_guild_id: string | null;
  allowed_guild_ids: string[];
  trusted_sender_ids: string[];
  autostart_bot: boolean;
  api: { port: number };
  muse: MuseConfig;
  personas: Persona[];
  active_persona_id: string | null;
  announce_on_switch: boolean;
  relay: { url: string | null; poll_interval_ms: number; fallback: FallbackConfig; files: FilesConfig };
  access: AccessConfig;
  privacy: PrivacyConfig;
  memory: MemoryConfig;
  progress: ProgressConfig;
  music: MusicConfig;
  theater: TheaterConfig;
}

export const DEFAULT_CONFIG: Config = {
  version: 1,
  allowed_guild_id: null,
  allowed_guild_ids: [],
  trusted_sender_ids: [],
  autostart_bot: true,
  api: { port: 0 },
  muse: {
    kind: 'mock',
    endpoint: null,
    model: null,
    request_format: 'openai_chat',
    auth_scheme: 'bearer',
    auth_header_name: 'Authorization',
    timeout_ms: 30_000,
    max_retries: 2,
  },
  personas: BUILTIN_PERSONAS.map((p) => ({ ...p })),
  active_persona_id: null,
  announce_on_switch: true,
  relay: {
    url: null,
    poll_interval_ms: 3000,
    fallback: { enabled: false, friend_name: '朋友', allow_dm: false, collab_guests: false, wait_seconds: 180, daily_limit: 20 },
    files: { enabled: false, allow_guests: false, guest_approval: true, guest_daily_limit: 3, receive: false, storage: false, guest_storage: false },
  },
  access: {
    friends: { enabled: false, user_ids: [] },
    public_channels: { enabled: false, channel_ids: [] },
    user_cooldown_seconds: 30,
    channel_cooldown_seconds: 5,
    daily_limit_per_user: 50,
  },
  privacy: {
    private_guild_ids: [],
    builtin_pii_block: true,
    blocked_placeholder_text: '⚠️ 這則回覆包含受保護的私人資訊，已自動攔截不公開顯示。如需查看，請改用私訊詢問。',
    notify_tray_on_block: true,
  },
  memory: {
    write_policy: 'owner_dm_only',
    locked: false,
    require_approval_for_proposed: true,
    max_entries: 100,
    inject_in_guild_channels: true,
  },
  progress: {
    discord_placeholder: true,
    update_interval_ms: 4000,
    slow_threshold_seconds: 60,
    final_reply_mode: 'edit',
  },
  music: {
    enabled: true,
    default_volume: 50,
    max_queue_size: 50,
    max_per_user: 10,
    max_duration_minutes: 180,
    idle_disconnect_seconds: 300,
    allow_friends: true,
    allow_public: false,
  },
  theater: { enabled: false, url: null, app_id: null },
};

export class ConfigError extends Error {}

const SNOWFLAKE = /^\d{17,20}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
/** The name is printed inside a Discord message: no control characters, markdown or mentions. */
const FRIEND_NAME = /^[^\p{C}*_~`|<>@#[\]()\\]{1,20}$/u;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** SSRF guard: only https://, or plain http:// to the local machine. */
export function validateEndpoint(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new ConfigError('Muse Endpoint 不是有效的網址');
  }
  if (url.username || url.password) throw new ConfigError('Muse Endpoint 不可在網址中夾帶帳號密碼');
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)) return url;
  throw new ConfigError('Muse Endpoint 只允許 https://，或 http://127.0.0.1 / localhost 本機服務');
}

function isInt(n: unknown, min: number, max: number): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
}

function pickTrimmed(src: Record<string, unknown>, key: string): Record<string, unknown> {
  const v = src[key];
  return typeof v === 'string' ? { ...src, [key]: v.trim() } : src;
}

/** Merge a partial update (shallow, with `api` and `muse` merged one level deeper) and validate. */
export function mergeConfig(base: Config, patch: unknown): Config {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new ConfigError('config 必須是物件');
  }
  const p = patch as Record<string, unknown>;
  const sub = (v: unknown, name: string): Record<string, unknown> => {
    if (v === undefined) return {};
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new ConfigError(`${name} 必須是物件`);
    return v as Record<string, unknown>;
  };
  const api = sub(p.api, 'api');
  const muse = sub(p.muse, 'muse');
  const relay = sub(p.relay, 'relay');
  const fallback = pickTrimmed(sub(relay.fallback, 'relay.fallback'), 'friend_name');
  const files = sub(relay.files, 'relay.files');
  const access = sub(p.access, 'access');
  const friends = sub(access.friends, 'access.friends');
  const pub = sub(access.public_channels, 'access.public_channels');
  const privacy = sub(p.privacy, 'privacy');
  const memory = sub(p.memory, 'memory');
  const progress = sub(p.progress, 'progress');
  const music = sub(p.music, 'music');
  const theater = sub(p.theater, 'theater');
  // Explicit whitelist: unknown keys (including anything secret-looking) are never persisted.
  const pick = <T extends object>(baseObj: T, src: Record<string, unknown>): T => {
    const out = { ...baseObj } as Record<string, unknown>;
    for (const k of Object.keys(baseObj)) if (k in src) out[k] = src[k];
    return out as T;
  };
  let allowedGuildIds: unknown;
  if ('allowed_guild_ids' in p) allowedGuildIds = Array.isArray(p.allowed_guild_ids) ? [...p.allowed_guild_ids] : p.allowed_guild_ids;
  else if ('allowed_guild_id' in p) {
    // Legacy single-guild field (v0.2.0 config files / old clients). It only ever ADDS its guild:
    // replacing the whole array would silently drop every other allowlisted guild.
    const legacy = p.allowed_guild_id;
    if (legacy !== null && typeof legacy !== 'string') {
      throw new ConfigError('伺服器 ID（allowed_guild_id）必須是 17–20 位數字或 null');
    }
    if (legacy === '') throw new ConfigError('伺服器 ID（allowed_guild_id）必須是 17–20 位數字或 null');
    allowedGuildIds =
      typeof legacy === 'string' && !base.allowed_guild_ids.includes(legacy)
        ? [...base.allowed_guild_ids, legacy]
        : [...base.allowed_guild_ids];
  } else allowedGuildIds = [...base.allowed_guild_ids];
  const next: Config = {
    version: 1,
    allowed_guild_ids: allowedGuildIds as string[],
    allowed_guild_id: Array.isArray(allowedGuildIds) ? ((allowedGuildIds[0] as string | undefined) ?? null) : null,
    trusted_sender_ids: 'trusted_sender_ids' in p ? (p.trusted_sender_ids as string[]) : [...base.trusted_sender_ids],
    autostart_bot: 'autostart_bot' in p ? (p.autostart_bot as boolean) : base.autostart_bot,
    api: pick(base.api, api),
    muse: pick(base.muse, muse),
    personas: base.personas,
    active_persona_id: 'active_persona_id' in p ? (p.active_persona_id as string | null) : base.active_persona_id,
    announce_on_switch: 'announce_on_switch' in p ? (p.announce_on_switch as boolean) : base.announce_on_switch,
    relay: { ...pick(base.relay, relay), fallback: pick(base.relay.fallback, fallback), files: pick(base.relay.files, files) },
    access: {
      ...pick(base.access, access),
      friends: pick(base.access.friends, friends),
      public_channels: pick(base.access.public_channels, pub),
    },
    privacy: pick(base.privacy, privacy),
    memory: pick(base.memory, memory),
    progress: pick(base.progress, progress),
    music: pick(base.music, music),
    theater: pick(base.theater, theater),
  };
  try {
    next.personas = 'personas' in p ? normalizePersonas(p.personas) : withBuiltins(base.personas);
  } catch (err) {
    if (err instanceof PersonaError) throw new ConfigError(err.message);
    throw err;
  }
  validateConfig(next);
  // private_guild_ids must stay a subset of the allowlist: a guild removed from the allowlist must
  // not silently become "private" again when it is re-added later. (Validated first, then filtered.)
  const allowed = new Set(next.allowed_guild_ids);
  next.privacy = { ...next.privacy, private_guild_ids: next.privacy.private_guild_ids.filter((id) => allowed.has(id)) };
  return next;
}

export function validateConfig(c: Config): void {
  if (!Array.isArray(c.allowed_guild_ids) || c.allowed_guild_ids.length > 20) {
    throw new ConfigError('allowed_guild_ids 必須是最多 20 個伺服器 ID 的陣列');
  }
  for (const id of c.allowed_guild_ids) {
    if (typeof id !== 'string' || !SNOWFLAKE.test(id)) throw new ConfigError('伺服器 ID（allowed_guild_ids）必須是 17–20 位數字');
  }
  if (new Set(c.allowed_guild_ids).size !== c.allowed_guild_ids.length) throw new ConfigError('allowed_guild_ids 有重複的伺服器 ID');
  if (c.allowed_guild_id !== (c.allowed_guild_ids[0] ?? null)) {
    throw new ConfigError('allowed_guild_id 必須與 allowed_guild_ids 的第一個 ID 同步');
  }
  if (!Array.isArray(c.trusted_sender_ids) || c.trusted_sender_ids.length > 50) {
    throw new ConfigError('trusted_sender_ids 必須是陣列（最多 50 個）');
  }
  for (const id of c.trusted_sender_ids) {
    if (typeof id !== 'string' || !SNOWFLAKE.test(id)) throw new ConfigError(`使用者 ID「${String(id)}」必須是 17–20 位數字`);
  }
  if (typeof c.autostart_bot !== 'boolean') throw new ConfigError('autostart_bot 必須是布林值');
  if (!(c.api.port === 0 || isInt(c.api.port, 1024, 65535))) throw new ConfigError('API 埠號必須是 0（隨機）或 1024–65535');

  const m = c.muse;
  if (!['mock', 'http_api', 'http_web', 'relay'].includes(m.kind)) throw new ConfigError('Muse 模式必須是 mock / http_api / http_web / relay');
  if (!['openai_chat', 'simple'].includes(m.request_format)) throw new ConfigError('request_format 必須是 openai_chat / simple');
  if (!['bearer', 'header', 'none'].includes(m.auth_scheme)) throw new ConfigError('auth_scheme 必須是 bearer / header / none');
  if (typeof m.auth_header_name !== 'string' || !HEADER_NAME.test(m.auth_header_name)) throw new ConfigError('auth_header_name 不是有效的 HTTP header 名稱');
  if (!isInt(m.timeout_ms, 1000, 300_000)) throw new ConfigError('timeout_ms 必須介於 1000–300000');
  if (!isInt(m.max_retries, 0, 5)) throw new ConfigError('max_retries 必須介於 0–5');
  if (m.model !== null && (typeof m.model !== 'string' || m.model.length > 200)) throw new ConfigError('model 名稱無效');
  if (m.endpoint !== null) {
    if (typeof m.endpoint !== 'string') throw new ConfigError('Muse Endpoint 無效');
    validateEndpoint(m.endpoint);
  }
  if ((m.kind === 'http_api' || m.kind === 'http_web') && !m.endpoint) throw new ConfigError('使用 HTTP 模式時必須填寫 Muse Endpoint');

  if (c.active_persona_id !== null && !c.personas.some((x) => x.id === c.active_persona_id)) {
    throw new ConfigError('目前人設不存在，請重新選擇');
  }
  if (typeof c.announce_on_switch !== 'boolean') throw new ConfigError('announce_on_switch 必須是布林值');

  if (c.relay.url !== null) {
    if (typeof c.relay.url !== 'string') throw new ConfigError('中繼網址無效');
    let u: URL;
    try {
      u = new URL(c.relay.url);
    } catch {
      throw new ConfigError('中繼網址不是有效的網址');
    }
    if (u.protocol !== 'https:' || u.username || u.password) throw new ConfigError('中繼網址必須是 https://（不可夾帶帳密）');
  }
  if (!isInt(c.relay.poll_interval_ms, 1000, 60_000)) throw new ConfigError('中繼輪詢間隔必須介於 1000–60000 毫秒');
  const fb = c.relay.fallback;
  if (typeof fb.enabled !== 'boolean' || typeof fb.allow_dm !== 'boolean' || typeof fb.collab_guests !== 'boolean') throw new ConfigError('代答開關必須是布林值');
  if (typeof fb.friend_name !== 'string' || !FRIEND_NAME.test(fb.friend_name)) {
    throw new ConfigError('朋友的名稱必須是 1–20 字，不可包含 * _ ~ ` | < > @ # [ ] ( ) 等符號');
  }
  if (!isInt(fb.wait_seconds, 60, 480)) throw new ConfigError('代答等待時間必須介於 60–480 秒');
  if (!isInt(fb.daily_limit, 1, 100)) throw new ConfigError('每日代答上限必須介於 1–100');
  const files = c.relay.files;
  if ([files.enabled, files.allow_guests, files.guest_approval, files.receive, files.storage, files.guest_storage].some((v) => typeof v !== 'boolean')) {
    throw new ConfigError('傳送檔案開關必須是布林值');
  }
  if (!isInt(files.guest_daily_limit, 1, 20)) throw new ConfigError('每人每天的檔案次數必須介於 1–20');
  if (m.kind === 'relay' && !c.relay.url) throw new ConfigError('使用 Muse 中繼模式時必須填寫 Worker 網址');

  const a = c.access;
  const ids = (list: unknown, max: number, label: string) => {
    if (!Array.isArray(list) || list.length > max) throw new ConfigError(`${label}必須是陣列（最多 ${max} 個）`);
    for (const id of list) if (typeof id !== 'string' || !SNOWFLAKE.test(id)) throw new ConfigError(`${label}的 ID「${String(id)}」必須是 17–20 位數字`);
    if (new Set(list).size !== list.length) throw new ConfigError(`${label}有重複的 ID`);
  };
  if (typeof a.friends.enabled !== 'boolean' || typeof a.public_channels.enabled !== 'boolean') throw new ConfigError('access 開關必須是布林值');
  ids(a.friends.user_ids, 100, '朋友白名單');
  ids(a.public_channels.channel_ids, 20, '公開頻道清單');
  if (!isInt(a.user_cooldown_seconds, 0, 3600)) throw new ConfigError('使用者冷卻秒數必須介於 0–3600');
  if (!isInt(a.channel_cooldown_seconds, 0, 600)) throw new ConfigError('頻道冷卻秒數必須介於 0–600');
  if (!isInt(a.daily_limit_per_user, 0, 1000)) throw new ConfigError('每日上限必須介於 0–1000');

  const pr = c.privacy;
  if (typeof pr.builtin_pii_block !== 'boolean' || typeof pr.notify_tray_on_block !== 'boolean') {
    throw new ConfigError('privacy 開關必須是布林值');
  }
  ids(pr.private_guild_ids, 20, '私人伺服器清單');
  if (typeof pr.blocked_placeholder_text !== 'string' || pr.blocked_placeholder_text.length === 0 || pr.blocked_placeholder_text.length > 200) {
    throw new ConfigError('blocked_placeholder_text 必須是 1–200 字');
  }

  const mem = c.memory;
  if (!['owner_dm_only', 'owner_only', 'readonly'].includes(mem.write_policy)) {
    throw new ConfigError('memory.write_policy 必須是 owner_dm_only / owner_only / readonly');
  }
  if (typeof mem.locked !== 'boolean' || typeof mem.require_approval_for_proposed !== 'boolean' || typeof mem.inject_in_guild_channels !== 'boolean') {
    throw new ConfigError('memory 開關必須是布林值');
  }
  if (!isInt(mem.max_entries, 1, 300)) throw new ConfigError('memory.max_entries 必須介於 1–300');

  const pg = c.progress;
  if (typeof pg.discord_placeholder !== 'boolean') throw new ConfigError('progress.discord_placeholder 必須是布林值');
  if (!isInt(pg.update_interval_ms, 3000, 15000)) throw new ConfigError('progress.update_interval_ms 必須介於 3000–15000');
  if (!isInt(pg.slow_threshold_seconds, 15, 300)) throw new ConfigError('progress.slow_threshold_seconds 必須介於 15–300');
  if (pg.final_reply_mode !== 'edit' && pg.final_reply_mode !== 'repost') throw new ConfigError('progress.final_reply_mode 必須是 edit / repost');

  const mu = c.music;
  if (
    typeof mu.enabled !== 'boolean' ||
    typeof mu.allow_friends !== 'boolean' ||
    typeof mu.allow_public !== 'boolean'
  ) {
    throw new ConfigError('music 開關必須是布林值');
  }
  if (!isInt(mu.default_volume, 0, 100)) throw new ConfigError('music.default_volume 必須介於 0–100');
  if (!isInt(mu.max_queue_size, 1, 100)) throw new ConfigError('music.max_queue_size 必須介於 1–100');
  if (!isInt(mu.max_per_user, 1, 50)) throw new ConfigError('music.max_per_user 必須介於 1–50');
  if (!isInt(mu.max_duration_minutes, 1, 360)) throw new ConfigError('music.max_duration_minutes 必須介於 1–360');
  if (!isInt(mu.idle_disconnect_seconds, 30, 1800)) throw new ConfigError('music.idle_disconnect_seconds 必須介於 30–1800');

  const th = c.theater;
  if (typeof th.enabled !== 'boolean') throw new ConfigError('theater.enabled 必須是布林值');
  if (th.url !== null) {
    let u: URL | null = null;
    try {
      u = typeof th.url === 'string' ? new URL(th.url) : null;
    } catch { /* handled below */ }
    if (!u || u.protocol !== 'https:' || u.username || u.password) throw new ConfigError('影片 Worker 網址必須是 https://（不可夾帶帳密）');
  }
  if (th.app_id !== null && (typeof th.app_id !== 'string' || !SNOWFLAKE.test(th.app_id))) {
    throw new ConfigError('影片 app 的 Application ID 必須是 17–20 位數字');
  }
  if (th.enabled && (!th.url || !th.app_id)) throw new ConfigError('開啟影片畫面前，請先填寫 Worker 網址與 Application ID');
}

export class ConfigStore {
  private readonly file: string;
  private current: Config;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'config.json');
    this.current = this.load();
  }

  private load(): Config {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return mergeConfig(DEFAULT_CONFIG, raw);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Corrupt or invalid: keep a copy for the user and start from defaults.
        try { fs.copyFileSync(this.file, this.file + '.invalid'); } catch { /* ignore */ }
      }
      return structuredClone(DEFAULT_CONFIG);
    }
  }

  get(): Config {
    return structuredClone(this.current);
  }

  set(patch: unknown): Config {
    const next = mergeConfig(this.current, patch);
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
    this.current = next;
    return this.get();
  }
}
