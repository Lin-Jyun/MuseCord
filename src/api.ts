import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AppPaths,
  AuditListResult,
  AuditRecord,
  Config,
  MemoryAdminResult,
  MemoryCloudAction,
  MemoryCloudActionResult,
  MemoryEntry,
  MemoryListResult,
  MemoryScope,
  MemoryStatus,
  MuseTestResult,
  MusicActionResponse,
  MusicDepsProgress,
  MusicDepsStatus,
  MusicState,
  NotifyEvent,
  PartialConfig,
  PersonaActivateResult,
  RelayTestResult,
  ReplyStatus,
  StatusSnapshot,
  UpdateCheckResult,
  UpdateSettings,
  UpdateStateEvent,
  VaultStatus,
} from "./types";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function daemonCall<T>(
  method:
    | "status.get"
    | "config.get"
    | "config.set"
    | "bot.start"
    | "bot.stop"
    | "bot.restart"
    | "muse.test"
    | "audit.list"
    | "audit.resolve"
    | "persona.activate"
    | "persona.reset"
    | "relay.test"
    | "memory.list"
    | "memory.create"
    | "memory.update"
    | "memory.delete"
    | "memory.cloud_action"
    | "files.clear_fingerprints"
    | "music.state"
    | "music.play"
    | "music.pause"
    | "music.resume"
    | "music.skip"
    | "music.stop"
    | "music.clear"
    | "music.volume"
    | "music.remove",
  params: Record<string, unknown> = {}
): Promise<T> {
  return invoke<T>("daemon_call", { method, params });
}

export const api = {
  getStatus: () => daemonCall<StatusSnapshot>("status.get"),
  getConfig: () => daemonCall<Config>("config.get"),
  setConfig: (config: PartialConfig) => daemonCall<Config>("config.set", { config }),
  startBot: () => daemonCall<{ ok: true }>("bot.start"),
  stopBot: () => daemonCall<{ ok: true }>("bot.stop"),
  restartBot: () => daemonCall<{ ok: true }>("bot.restart"),
  testMuse: () => daemonCall<MuseTestResult>("muse.test"),
  listAudit: (opts: { limit?: number; status?: ReplyStatus } = {}) =>
    daemonCall<AuditListResult>("audit.list", opts),
  resolveAudit: (
    source_message_id: string,
    chunk_index: number,
    action: "mark_handled" | "retry"
  ) =>
    daemonCall<{ ok: true; record: AuditRecord }>("audit.resolve", {
      source_message_id,
      chunk_index,
      action,
    }),
  activatePersona: (id: string | null, announce?: boolean) =>
    daemonCall<PersonaActivateResult>(
      "persona.activate",
      announce === undefined ? { id } : { id, announce }
    ),
  resetPersona: (id: string) => daemonCall<Config>("persona.reset", { id }),
  testRelay: () => daemonCall<RelayTestResult>("relay.test"),

  // ---- v0.3.0 本機受控記憶庫（CONTRACT §12） ----
  listMemories: (opts: { scope?: MemoryScope; status?: MemoryStatus } = {}) =>
    daemonCall<MemoryListResult>("memory.list", opts),
  createMemory: (input: { scope: MemoryScope; content: string }) =>
    daemonCall<MemoryEntry>("memory.create", input),
  updateMemory: (input: {
    id: string;
    scope?: MemoryScope;
    content?: string;
    status?: MemoryStatus;
  }) => daemonCall<MemoryEntry>("memory.update", input),
  deleteMemory: (id: string) => daemonCall<{ ok: true }>("memory.delete", { id }),
  memoryCloudAction: (input: { action: MemoryCloudAction; target?: string }) =>
    daemonCall<MemoryCloudActionResult>("memory.cloud_action", input),

  clearFileFingerprints: () =>
    daemonCall<{ ok: true; deleted: number }>("files.clear_fingerprints"),

  // ---- v0.3.0 音樂引擎（CONTRACT §15） ----
  getMusicState: () => daemonCall<MusicState>("music.state"),
  playMusic: (query: string) => daemonCall<MusicActionResponse>("music.play", { query }),
  pauseMusic: () => daemonCall<MusicActionResponse>("music.pause"),
  resumeMusic: () => daemonCall<MusicActionResponse>("music.resume"),
  skipMusic: () => daemonCall<MusicActionResponse>("music.skip"),
  stopMusic: () => daemonCall<MusicActionResponse>("music.stop"),
  clearMusicQueue: () => daemonCall<MusicActionResponse>("music.clear"),
  setMusicVolume: (volume: number) =>
    daemonCall<MusicActionResponse>("music.volume", { volume }),
  removeMusicQueueItem: (index: number) =>
    daemonCall<MusicActionResponse>("music.remove", { index }),

  getVaultStatus: () => invoke<VaultStatus>("vault_status"),
  setDiscordToken: (token: string) => invoke<void>("vault_set_discord_token", { token }),
  setMuseKey: (key: string | null) => invoke<void>("vault_set_muse_key", { key }),
  generateRelayTokens: (overwrite = false) =>
    invoke<void>("relay_generate_tokens", { overwrite }),
  copyRelayToken: (which: "daemon" | "muse") =>
    invoke<void>("copy_relay_token", { which }),
  copyLocalApiToken: () => invoke<void>("copy_local_api_token"),
  copyTheaterToken: () => invoke<void>("copy_theater_token"),
  copyFriendToken: () => invoke<void>("copy_friend_token"),
  rotateFriendToken: () => invoke<void>("rotate_friend_token"),
  openLogsDir: () => invoke<void>("open_logs_dir"),
  getAppPaths: () => invoke<AppPaths>("app_paths"),
  uninstallApp: (deleteData: boolean) => invoke<void>("uninstall_app", { deleteData }),
  restartDaemon: () => invoke<void>("daemon_restart"),

  // ---- v0.3.0 Tauri commands：敏感詞金庫 / 邀請連結 / 音樂元件 ----
  getPrivacyKeywords: () => invoke<string[]>("privacy_keywords_get"),
  setPrivacyKeywords: (keywords: string[]) =>
    invoke<void>("privacy_keywords_set", { keywords }),
  openInviteUrl: (url: string) => invoke<void>("open_invite_url", { url }),
  getMusicDepsStatus: () => invoke<MusicDepsStatus>("music_deps_status"),
  installMusicDeps: () => invoke<MusicDepsStatus>("music_deps_install"),

  checkUpdate: () => invoke<UpdateCheckResult>("update_check"),
  installUpdate: (force?: boolean) =>
    invoke<void>("update_install", force === undefined ? {} : { force }),
  getAutostart: () => invoke<boolean>("autostart_get"),
  setAutostart: (enabled: boolean) => invoke<boolean>("autostart_set", { enabled }),
  getUpdateSettings: () => invoke<UpdateSettings>("update_settings_get"),
  setUpdateSettings: (auto_update: boolean) =>
    invoke<UpdateSettings>("update_settings_set", { auto_update }),

  onStatus: (handler: (status: StatusSnapshot) => void): Promise<UnlistenFn> =>
    listen<StatusSnapshot>("daemon://status", (event) => handler(event.payload)),
  onNotify: (handler: (notify: NotifyEvent) => void): Promise<UnlistenFn> =>
    listen<NotifyEvent>("daemon://notify", (event) => handler(event.payload)),
  onUpdateState: (handler: (state: UpdateStateEvent) => void): Promise<UnlistenFn> =>
    listen<UpdateStateEvent>("update://state", (event) => handler(event.payload)),
  onMemoryAdminResult: (handler: (result: MemoryAdminResult) => void): Promise<UnlistenFn> =>
    listen<MemoryAdminResult>("daemon://memory_admin_result", (event) =>
      handler(event.payload)
    ),
  onMusicState: (handler: (state: MusicState) => void): Promise<UnlistenFn> =>
    listen<MusicState>("daemon://music_state", (event) => handler(event.payload)),
  onMusicDepsProgress: (handler: (progress: MusicDepsProgress) => void): Promise<UnlistenFn> =>
    listen<MusicDepsProgress>("music://deps-progress", (event) => handler(event.payload)),
};
