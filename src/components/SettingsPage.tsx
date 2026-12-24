import { useEffect, useRef, useState } from "react";
import {
  Check,
  Cloud,
  Copy,
  Download,
  Eye,
  EyeOff,
  ExternalLink,
  HardDrive,
  Info,
  KeyRound,
  Link2,
  Music,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
  Timer,
  Trash2,
  Users,
} from "lucide-react";
import { api, isTauriRuntime } from "../api";
import { copyTextToClipboard } from "../clipboard";
import { AutostartCard } from "./AutostartCard";
import { FileDeliveryCard } from "./FileDeliveryCard";
import { FriendFallbackCard } from "./FriendFallbackCard";
import {
  resolveAllowedGuildIds,
  resolveMusicConfig,
  resolvePrivacyConfig,
  resolveProgressConfig,
} from "../defaults";
import {
  buildInviteUrl,
  INVITE_PERMISSIONS_TEXT,
  INVITE_PERMISSIONS_TEXT_VOICE,
} from "../invite";
import { checkPublicChannelId } from "../publicChannels";
import type {
  AccessConfig,
  AppPaths,
  Config,
  MuseAuthScheme,
  MuseKind,
  MuseRequestFormat,
  MuseTestResult,
  RelayTestResult,
  StatusSnapshot,
  UpdateCheckResult,
  UpdateSettings,
  UpdateStateEvent,
  VaultStatus,
} from "../types";

interface SettingsPageProps {
  config: Config | null;
  status: StatusSnapshot | null;
  vaultStatus: VaultStatus | null;
  appVersion: string;
  updateState: UpdateStateEvent | null;
  updateCheck: UpdateCheckResult | null;
  updateSettings: UpdateSettings | null;
  onUpdateCheckResult: (res: UpdateCheckResult | null) => void;
  onUpdateSettingsChanged: (settings: UpdateSettings) => void;
  onConfigUpdated: (cfg: Config) => void;
  onVaultUpdated: () => Promise<void>;
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

const SNOWFLAKE_RE = /^\d{17,20}$/;
const MAX_FRIENDS = 100;
const MAX_PUBLIC_CHANNELS = 20;
const MAX_GUILDS = 20;

export function SettingsPage({
  config,
  status,
  vaultStatus,
  appVersion,
  updateState,
  updateCheck,
  updateSettings,
  onUpdateCheckResult,
  onUpdateSettingsChanged,
  onConfigUpdated,
  onVaultUpdated,
  onToast,
}: SettingsPageProps) {
  const [allowedGuildIds, setAllowedGuildIds] = useState<string[]>(
    resolveAllowedGuildIds(config)
  );
  const [privateGuildIds, setPrivateGuildIds] = useState<string[]>(
    resolvePrivacyConfig(config?.privacy).private_guild_ids
  );
  const [guildId, setGuildId] = useState("");
  const [trustedIds, setTrustedIds] = useState<string[]>(config?.trusted_sender_ids ?? []);
  const [newSenderId, setNewSenderId] = useState("");
  const [autostartBot, setAutostartBot] = useState(config?.autostart_bot ?? true);
  const [apiPort, setApiPort] = useState(String(config?.api.port ?? 0));

  // Access modes (CONTRACT §9)
  const [friendsEnabled, setFriendsEnabled] = useState(config?.access?.friends.enabled ?? false);
  const [friendIds, setFriendIds] = useState<string[]>(config?.access?.friends.user_ids ?? []);
  const [newFriendId, setNewFriendId] = useState("");
  const [publicEnabled, setPublicEnabled] = useState(
    config?.access?.public_channels.enabled ?? false
  );
  const [publicChannelIds, setPublicChannelIds] = useState<string[]>(
    config?.access?.public_channels.channel_ids ?? []
  );
  const [newChannelId, setNewChannelId] = useState("");
  const [userCooldown, setUserCooldown] = useState(
    String(config?.access?.user_cooldown_seconds ?? 30)
  );
  const [channelCooldown, setChannelCooldown] = useState(
    String(config?.access?.channel_cooldown_seconds ?? 5)
  );
  const [dailyLimit, setDailyLimit] = useState(
    String(config?.access?.daily_limit_per_user ?? 50)
  );
  const [pendingAccess, setPendingAccess] = useState<AccessConfig | null>(null);
  const accessDialogRef = useRef<HTMLDialogElement>(null);

  // v0.3.0 音樂設定（CONTRACT §15）
  const initialMusic = resolveMusicConfig(config?.music);
  const [musicEnabled, setMusicEnabled] = useState(initialMusic.enabled);
  const [defaultVolume, setDefaultVolume] = useState(String(initialMusic.default_volume));
  const [maxQueueSize, setMaxQueueSize] = useState(String(initialMusic.max_queue_size));
  const [maxPerUser, setMaxPerUser] = useState(String(initialMusic.max_per_user));
  const [maxDurationMinutes, setMaxDurationMinutes] = useState(
    String(initialMusic.max_duration_minutes)
  );
  const [idleDisconnectSeconds, setIdleDisconnectSeconds] = useState(
    String(initialMusic.idle_disconnect_seconds)
  );
  const [allowFriendsMusic, setAllowFriendsMusic] = useState(initialMusic.allow_friends);
  const [allowPublicMusic, setAllowPublicMusic] = useState(initialMusic.allow_public);
  const [savingMusic, setSavingMusic] = useState(false);

  // v0.3.0 思考進度設定（CONTRACT §13）
  const initialProgress = resolveProgressConfig(config?.progress);
  const [discordPlaceholder, setDiscordPlaceholder] = useState(
    initialProgress.discord_placeholder
  );
  const [progressIntervalMs, setProgressIntervalMs] = useState(
    String(initialProgress.update_interval_ms)
  );
  const [slowThresholdSeconds, setSlowThresholdSeconds] = useState(
    String(initialProgress.slow_threshold_seconds)
  );
  const [finalReplyMode, setFinalReplyMode] = useState<"edit" | "repost">(
    initialProgress.final_reply_mode
  );
  const [savingProgress, setSavingProgress] = useState(false);

  // Muse fields
  const [museKind, setMuseKind] = useState<MuseKind>(config?.muse.kind ?? "mock");
  const [museEndpoint, setMuseEndpoint] = useState(config?.muse.endpoint ?? "");
  const [museModel, setMuseModel] = useState(config?.muse.model ?? "");
  const [museFormat, setMuseFormat] = useState<MuseRequestFormat>(
    config?.muse.request_format ?? "openai_chat"
  );
  const [museAuthScheme, setMuseAuthScheme] = useState<MuseAuthScheme>(
    config?.muse.auth_scheme ?? "bearer"
  );
  const [museAuthHeader, setMuseAuthHeader] = useState(
    config?.muse.auth_header_name ?? "Authorization"
  );
  const [timeoutMs, setTimeoutMs] = useState(String(config?.muse.timeout_ms ?? 30000));
  const [maxRetries, setMaxRetries] = useState(String(config?.muse.max_retries ?? 2));

  // Relay fields (CONTRACT §8)
  const [relayUrl, setRelayUrl] = useState(config?.relay?.url ?? "");
  const [relayPollMs, setRelayPollMs] = useState(String(config?.relay?.poll_interval_ms ?? 3000));
  const [relayTesting, setRelayTesting] = useState(false);
  const [relayTestResult, setRelayTestResult] = useState<RelayTestResult | null>(null);
  const [generatingRelay, setGeneratingRelay] = useState(false);
  const relayOverwriteDialogRef = useRef<HTMLDialogElement>(null);

  // Vault inputs (always cleared after submit; Bot Token is strictly masked)
  const [discordTokenInput, setDiscordTokenInput] = useState("");
  const [museKeyInput, setMuseKeyInput] = useState("");
  const [showMuseKey, setShowMuseKey] = useState(false);

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<MuseTestResult | null>(null);

  // Install location & uninstall
  const [paths, setPaths] = useState<AppPaths | null>(null);
  const [deleteDataOnUninstall, setDeleteDataOnUninstall] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);
  const uninstallDialogRef = useRef<HTMLDialogElement>(null);

  // App updater (CONTRACT §10)
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [savingUpdateSettings, setSavingUpdateSettings] = useState(false);
  const [updateErrorText, setUpdateErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    api.getAppPaths().then(setPaths).catch(() => setPaths(null));
  }, []);

  useEffect(() => {
    if (!config) return;
    setAllowedGuildIds(resolveAllowedGuildIds(config));
    setPrivateGuildIds(resolvePrivacyConfig(config.privacy).private_guild_ids);
    setTrustedIds(config.trusted_sender_ids);
    setAutostartBot(config.autostart_bot);
    setApiPort(String(config.api.port));
    setMuseKind(config.muse.kind);
    setMuseEndpoint(config.muse.endpoint ?? "");
    setMuseModel(config.muse.model ?? "");
    setMuseFormat(config.muse.request_format);
    setMuseAuthScheme(config.muse.auth_scheme);
    setMuseAuthHeader(config.muse.auth_header_name);
    setTimeoutMs(String(config.muse.timeout_ms));
    setMaxRetries(String(config.muse.max_retries));
    if (config.relay) {
      setRelayUrl(config.relay.url ?? "");
      setRelayPollMs(String(config.relay.poll_interval_ms));
    }
    if (config.access) {
      setFriendsEnabled(config.access.friends.enabled);
      setFriendIds(config.access.friends.user_ids);
      setPublicEnabled(config.access.public_channels.enabled);
      setPublicChannelIds(config.access.public_channels.channel_ids);
      setUserCooldown(String(config.access.user_cooldown_seconds));
      setChannelCooldown(String(config.access.channel_cooldown_seconds));
      setDailyLimit(String(config.access.daily_limit_per_user));
    }
    const music = resolveMusicConfig(config.music);
    setMusicEnabled(music.enabled);
    setDefaultVolume(String(music.default_volume));
    setMaxQueueSize(String(music.max_queue_size));
    setMaxPerUser(String(music.max_per_user));
    setMaxDurationMinutes(String(music.max_duration_minutes));
    setIdleDisconnectSeconds(String(music.idle_disconnect_seconds));
    setAllowFriendsMusic(music.allow_friends);
    setAllowPublicMusic(music.allow_public);
    const progress = resolveProgressConfig(config.progress);
    setDiscordPlaceholder(progress.discord_placeholder);
    setProgressIntervalMs(String(progress.update_interval_ms));
    setSlowThresholdSeconds(String(progress.slow_threshold_seconds));
    setFinalReplyMode(progress.final_reply_mode);
  }, [config]);

  const joinedGuilds = status?.joined_guilds ?? [];
  const joinedGuildIdSet = new Set(joinedGuilds.map((g) => g.id));
  const publicChannelIssue = (id: string) =>
    checkPublicChannelId(id, joinedGuilds, allowedGuildIds, status?.channel_categories ?? []);
  const publicChannelIssues = publicChannelIds.flatMap((id) => publicChannelIssue(id) ?? []);
  const extraAllowedIds = allowedGuildIds.filter((id) => !joinedGuildIdSet.has(id));
  const orphanPrivateIds = privateGuildIds.filter((id) => !allowedGuildIds.includes(id));
  const botClientId = status?.bot_user?.id ?? "";
  const textInviteUrl = botClientId
    ? buildInviteUrl(botClientId, INVITE_PERMISSIONS_TEXT)
    : "";
  const voiceInviteUrl = botClientId
    ? buildInviteUrl(botClientId, INVITE_PERMISSIONS_TEXT_VOICE)
    : "";

  async function handleUninstall() {
    setUninstalling(true);
    try {
      await api.uninstallApp(deleteDataOnUninstall);
    } catch (err) {
      setUninstalling(false);
      uninstallDialogRef.current?.close();
      onToast("error", "無法解除安裝", String(err));
    }
  }

  function handleAddSender() {
    const trimmed = newSenderId.trim();
    if (!SNOWFLAKE_RE.test(trimmed)) {
      onToast("warn", "無效的使用者 ID", "Discord User ID 必須為 17–20 位純數字。");
      return;
    }
    if (trustedIds.includes(trimmed)) {
      onToast("info", "已在白名單中", `使用者 ${trimmed} 已經存在。`);
      return;
    }
    setTrustedIds((prev) => [...prev, trimmed]);
    setNewSenderId("");
  }

  function handleRemoveSender(id: string) {
    setTrustedIds((prev) => prev.filter((item) => item !== id));
  }

  function toggleAllowedGuild(id: string, checked: boolean) {
    if (checked) {
      if (allowedGuildIds.includes(id)) return;
      if (allowedGuildIds.length >= MAX_GUILDS) {
        onToast("warn", "伺服器白名單已達上限", `最多可允許 ${MAX_GUILDS} 個伺服器。`);
        return;
      }
      setAllowedGuildIds((prev) => [...prev, id]);
    } else {
      setAllowedGuildIds((prev) => prev.filter((item) => item !== id));
      // 私人伺服器例外只對白名單內的伺服器有意義，移出白名單時一併取消。
      setPrivateGuildIds((prev) => prev.filter((item) => item !== id));
    }
  }

  function togglePrivateGuild(id: string, checked: boolean) {
    if (checked) {
      setPrivateGuildIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    } else {
      setPrivateGuildIds((prev) => prev.filter((item) => item !== id));
    }
  }

  function handleRemoveAllowedGuild(id: string) {
    toggleAllowedGuild(id, false);
  }

  function handleAddGuild() {
    const trimmed = guildId.trim();
    if (!SNOWFLAKE_RE.test(trimmed)) {
      onToast("warn", "無效的伺服器 ID", "Discord 伺服器 ID 必須為 17–20 位純數字。");
      return;
    }
    if (allowedGuildIds.includes(trimmed)) {
      onToast("info", "已在白名單中", `伺服器 ${trimmed} 已經存在。`);
      return;
    }
    if (allowedGuildIds.length >= MAX_GUILDS) {
      onToast("warn", "伺服器白名單已達上限", `最多可允許 ${MAX_GUILDS} 個伺服器。`);
      return;
    }
    setAllowedGuildIds((prev) => [...prev, trimmed]);
    setGuildId("");
  }

  function handleAddFriend() {
    const trimmed = newFriendId.trim();
    if (!SNOWFLAKE_RE.test(trimmed)) {
      onToast("warn", "無效的使用者 ID", "Discord User ID 必須為 17–20 位純數字。");
      return;
    }
    if (friendIds.includes(trimmed)) {
      onToast("info", "已在朋友白名單中", `使用者 ${trimmed} 已經存在。`);
      return;
    }
    if (friendIds.length >= MAX_FRIENDS) {
      onToast("warn", "已達上限", `朋友白名單最多可設定 ${MAX_FRIENDS} 個使用者 ID。`);
      return;
    }
    setFriendIds((prev) => [...prev, trimmed]);
    setNewFriendId("");
  }

  function handleAddPublicChannel() {
    const trimmed = newChannelId.trim();
    if (!SNOWFLAKE_RE.test(trimmed)) {
      onToast("warn", "無效的頻道 ID", "Discord Channel ID 必須為 17–20 位純數字。");
      return;
    }
    const issue = publicChannelIssue(trimmed);
    if (issue) {
      onToast("warn", issue.kind === "guild" ? "這是伺服器 ID" : "這是類別 ID", issue.message);
      return;
    }
    if (publicChannelIds.includes(trimmed)) {
      onToast("info", "已在公開頻道清單中", `頻道 ${trimmed} 已經存在。`);
      return;
    }
    if (publicChannelIds.length >= MAX_PUBLIC_CHANNELS) {
      onToast("warn", "已達上限", `公開頻道最多可設定 ${MAX_PUBLIC_CHANNELS} 個頻道 ID。`);
      return;
    }
    setPublicChannelIds((prev) => [...prev, trimmed]);
    setNewChannelId("");
  }

  async function commitAccessConfig(nextAccess: AccessConfig) {
    setSaving(true);
    try {
      const updated = await api.setConfig({ access: nextAccess });
      onConfigUpdated(updated);
      onToast("ok", "已儲存其他成員使用權限", "背景服務已即時套用新的白名單與冷卻規則。");
    } catch (err) {
      onToast("error", "儲存權限失敗", String(err));
    } finally {
      setSaving(false);
      setPendingAccess(null);
      if (accessDialogRef.current?.open) {
        accessDialogRef.current.close();
      }
    }
  }

  function handleSaveAccess(e: React.FormEvent) {
    e.preventDefault();
    const uCd = Number(userCooldown);
    const cCd = Number(channelCooldown);
    const dLim = Number(dailyLimit);

    if (!Number.isInteger(uCd) || uCd < 0 || uCd > 3600) {
      onToast("warn", "冷卻秒數無效", "每位使用者冷卻秒數須介於 0 至 3600 之間。");
      return;
    }
    if (!Number.isInteger(cCd) || cCd < 0 || cCd > 600) {
      onToast("warn", "公開頻道冷卻秒數無效", "公開頻道冷卻秒數須介於 0 至 600 之間。");
      return;
    }
    if (!Number.isInteger(dLim) || dLim < 0 || dLim > 1000) {
      onToast("warn", "每人每日上限無效", "每人每日上限須介於 0（不限）至 1000 之間。");
      return;
    }
    if (friendIds.length > MAX_FRIENDS) {
      onToast("warn", "朋友白名單超限", `最多允許 ${MAX_FRIENDS} 個使用者 ID。`);
      return;
    }
    if (publicChannelIds.length > MAX_PUBLIC_CHANNELS) {
      onToast("warn", "公開頻道清單超限", `最多允許 ${MAX_PUBLIC_CHANNELS} 個頻道 ID。`);
      return;
    }

    const nextAccess: AccessConfig = {
      friends: { enabled: friendsEnabled, user_ids: friendIds },
      public_channels: { enabled: publicEnabled, channel_ids: publicChannelIds },
      user_cooldown_seconds: uCd,
      channel_cooldown_seconds: cCd,
      daily_limit_per_user: dLim,
    };

    const wasFriendsEnabled = config?.access?.friends.enabled ?? false;
    const wasPublicEnabled = config?.access?.public_channels.enabled ?? false;
    const turningOn =
      (!wasFriendsEnabled && friendsEnabled) || (!wasPublicEnabled && publicEnabled);

    if (turningOn) {
      setPendingAccess(nextAccess);
      accessDialogRef.current?.showModal();
      return;
    }

    void commitAccessConfig(nextAccess);
  }

  async function handleSavePermissions(e: React.FormEvent) {
    e.preventDefault();
    const cleanedManualGuild = guildId.trim();
    if (cleanedManualGuild && !SNOWFLAKE_RE.test(cleanedManualGuild)) {
      onToast("warn", "伺服器 ID 格式錯誤", "請輸入 17–20 位純數字的 Discord 伺服器 ID，或留空。");
      return;
    }
    let nextAllowed = allowedGuildIds;
    if (cleanedManualGuild && !nextAllowed.includes(cleanedManualGuild)) {
      nextAllowed = [...nextAllowed, cleanedManualGuild];
    }
    if (nextAllowed.length > MAX_GUILDS) {
      onToast("warn", "伺服器白名單超限", `最多可允許 ${MAX_GUILDS} 個伺服器 ID。`);
      return;
    }
    const parsedPort = Number(apiPort);
    if (
      !Number.isInteger(parsedPort) ||
      (parsedPort !== 0 && (parsedPort < 1024 || parsedPort > 65535))
    ) {
      onToast("warn", "埠號無效", "本機 HTTP API 埠號須為 0（自動分配）或 1024–65535。");
      return;
    }

    // 私人伺服器例外僅對白名單內的伺服器有意義；不在白名單中的舊 ID 於儲存時移除。
    const nextPrivate = privateGuildIds.filter((id) => nextAllowed.includes(id));
    const existingPrivacy = resolvePrivacyConfig(config?.privacy);

    setSaving(true);
    try {
      const updated = await api.setConfig({
        allowed_guild_ids: nextAllowed,
        allowed_guild_id: nextAllowed[0] ?? null,
        privacy: { ...existingPrivacy, private_guild_ids: nextPrivate },
        trusted_sender_ids: trustedIds,
        autostart_bot: autostartBot,
        api: { port: parsedPort },
      });
      onConfigUpdated(updated);
      setGuildId("");
      setAllowedGuildIds(nextAllowed);
      setPrivateGuildIds(nextPrivate);
      onToast(
        "ok",
        "已儲存權限與伺服器設定",
        `背景服務已即時套用新的伺服器白名單（${nextAllowed.length} 個）與隱私例外。`
      );
    } catch (err) {
      onToast("error", "儲存設定失敗", String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveMusic(e: React.FormEvent) {
    e.preventDefault();
    const volume = Number(defaultVolume);
    const queueSize = Number(maxQueueSize);
    const perUser = Number(maxPerUser);
    const duration = Number(maxDurationMinutes);
    const idleSeconds = Number(idleDisconnectSeconds);
    if (!Number.isInteger(volume) || volume < 0 || volume > 100) {
      onToast("warn", "預設音量無效", "預設音量須為 0 至 100 之間的整數。");
      return;
    }
    if (!Number.isInteger(queueSize) || queueSize < 1 || queueSize > 100) {
      onToast("warn", "佇列上限無效", "佇列上限須為 1 至 100 之間的整數。");
      return;
    }
    if (!Number.isInteger(perUser) || perUser < 1 || perUser > 50) {
      onToast("warn", "每人待播上限無效", "單一非 Owner 的待播上限須為 1 至 50 之間的整數。");
      return;
    }
    if (!Number.isInteger(duration) || duration < 1 || duration > 360) {
      onToast("warn", "單曲時長上限無效", "單曲時長上限須為 1 至 360 分鐘之間的整數。");
      return;
    }
    if (!Number.isInteger(idleSeconds) || idleSeconds < 30 || idleSeconds > 1800) {
      onToast("warn", "閒置離場秒數無效", "閒置自動離場秒數須為 30 至 1800 之間的整數。");
      return;
    }
    setSavingMusic(true);
    try {
      const updated = await api.setConfig({
        music: {
          enabled: musicEnabled,
          default_volume: volume,
          max_queue_size: queueSize,
          max_per_user: perUser,
          max_duration_minutes: duration,
          idle_disconnect_seconds: idleSeconds,
          allow_friends: allowFriendsMusic,
          allow_public: allowPublicMusic,
        },
      });
      onConfigUpdated(updated);
      onToast(
        "ok",
        "已儲存音樂設定",
        "新的音樂引擎開關、音量與防濫用上限已寫入設定；可至「音樂」分頁控制播放。"
      );
    } catch (err) {
      onToast("error", "儲存音樂設定失敗", String(err));
    } finally {
      setSavingMusic(false);
    }
  }

  async function handleSaveProgress(e: React.FormEvent) {
    e.preventDefault();
    const interval = Number(progressIntervalMs);
    const slowSeconds = Number(slowThresholdSeconds);
    if (!Number.isInteger(interval) || interval < 3000 || interval > 15000) {
      onToast("warn", "進度更新間隔無效", "更新間隔須為 3000 至 15000 毫秒之間的整數。");
      return;
    }
    if (!Number.isInteger(slowSeconds) || slowSeconds < 15 || slowSeconds > 300) {
      onToast("warn", "慢速提示門檻無效", "慢速提示門檻須為 15 至 300 秒之間的整數。");
      return;
    }
    setSavingProgress(true);
    try {
      const updated = await api.setConfig({
        progress: {
          discord_placeholder: discordPlaceholder,
          update_interval_ms: interval,
          slow_threshold_seconds: slowSeconds,
          final_reply_mode: finalReplyMode,
        },
      });
      onConfigUpdated(updated);
      onToast(
        "ok",
        "已儲存思考進度設定",
        "Discord 進度訊息與慢速提示門檻已更新，App 儀表板進度卡亦會同步套用。"
      );
    } catch (err) {
      onToast("error", "儲存進度設定失敗", String(err));
    } finally {
      setSavingProgress(false);
    }
  }

  async function handleCopyInvite(url: string, label: string) {
    if (!url) return;
    const copied = await copyTextToClipboard(url);
    if (copied) {
      onToast("ok", "已複製邀請連結", `${label}已寫入系統剪貼簿，可貼到瀏覽器開啟邀請頁。`);
    } else {
      onToast("warn", "無法自動複製", "請手動選取邀請卡片中的連結並複製。");
    }
  }

  async function handleOpenInvite(url: string) {
    if (!url) return;
    if (!isTauriRuntime()) {
      onToast("info", "僅限桌面應用程式", "瀏覽器預覽模式無法直接開啟系統瀏覽器，請使用「複製連結」。");
      return;
    }
    try {
      await api.openInviteUrl(url);
    } catch (err) {
      onToast("error", "無法開啟邀請連結", String(err));
    }
  }

  async function handleSaveMuse(e?: React.FormEvent) {
    if (e) e.preventDefault();
    const parsedTimeout = Number(timeoutMs);
    const parsedRetries = Number(maxRetries);
    if (!Number.isInteger(parsedTimeout) || parsedTimeout < 1000 || parsedTimeout > 300000) {
      onToast("warn", "逾時設定無效", "逾時時間須介於 1000 至 300000 毫秒之間。");
      return false;
    }
    if (!Number.isInteger(parsedRetries) || parsedRetries < 0 || parsedRetries > 5) {
      onToast("warn", "重試次數無效", "重試次數須介於 0 至 5 次之間。");
      return false;
    }

    setSaving(true);
    try {
      const updated = await api.setConfig({
        muse: {
          kind: museKind,
          endpoint:
            museKind === "mock" || museKind === "relay" ? null : museEndpoint.trim() || null,
          model: museModel.trim() || null,
          request_format: museFormat,
          auth_scheme: museAuthScheme,
          auth_header_name: museAuthHeader.trim() || "Authorization",
          timeout_ms: parsedTimeout,
          max_retries: parsedRetries,
        },
      });
      onConfigUpdated(updated);
      onToast("ok", "已儲存 Muse Adapter 設定", "設定已同步寫入本機設定檔。");
      return true;
    } catch (err) {
      onToast("error", "儲存 Muse 設定失敗", String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleTestMuse() {
    const saved = await handleSaveMuse();
    if (!saved) return;
    setTesting(true);
    try {
      const res = await api.testMuse();
      setTestResult(res);
      onToast(
        res.ok ? "ok" : "warn",
        res.ok ? "Muse 連線測試成功" : "Muse 連線測試失敗",
        `${res.detail}（${res.latency_ms} ms）`
      );
    } catch (err) {
      onToast("error", "Muse 測試失敗", String(err));
    } finally {
      setTesting(false);
    }
  }

  async function handleSaveRelay(e?: React.FormEvent): Promise<boolean> {
    if (e) e.preventDefault();
    const trimmedUrl = relayUrl.trim();
    if (trimmedUrl && !/^https:\/\/.+/i.test(trimmedUrl)) {
      onToast("warn", "Worker 網址格式無效", "Muse 中繼網址只允許 https:// 開頭的網址。");
      return false;
    }
    const poll = Number(relayPollMs);
    if (!Number.isInteger(poll) || poll < 1000 || poll > 60000) {
      onToast("warn", "輪詢間隔無效", "輪詢間隔須介於 1000 至 60000 毫秒之間。");
      return false;
    }

    setSaving(true);
    try {
      const updated = await api.setConfig({
        relay: {
          url: trimmedUrl || null,
          poll_interval_ms: poll,
        },
      });
      onConfigUpdated(updated);
      onToast("ok", "已儲存 Muse 中繼設定", "Worker 網址與輪詢間隔已更新。");
      return true;
    } catch (err) {
      onToast("error", "儲存中繼設定失敗", String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function performGenerateRelayTokens(overwrite: boolean) {
    setGeneratingRelay(true);
    try {
      await api.generateRelayTokens(overwrite);
      await onVaultUpdated();
      onToast(
        "ok",
        overwrite ? "已重新產生中繼金鑰" : "已產生中繼金鑰",
        "DAEMON_TOKEN 與 MUSE_TOKEN 已存入 Windows 憑證管理員，請分別複製至 Worker 與 Muse。"
      );
    } catch (err) {
      onToast("error", "產生中繼金鑰失敗", String(err));
    } finally {
      setGeneratingRelay(false);
      if (relayOverwriteDialogRef.current?.open) {
        relayOverwriteDialogRef.current.close();
      }
    }
  }

  function handleClickGenerateRelayTokens() {
    if (vaultStatus?.has_relay_tokens) {
      relayOverwriteDialogRef.current?.showModal();
    } else {
      void performGenerateRelayTokens(false);
    }
  }

  async function handleCopyRelayToken(which: "daemon" | "muse") {
    try {
      await api.copyRelayToken(which);
      const label = which === "daemon" ? "Worker 用 DAEMON_TOKEN" : "Muse 用 MUSE_TOKEN";
      onToast(
        "ok",
        `已複製 ${label}`,
        "已寫入系統剪貼簿（30 秒後若未變更將自動清除）。"
      );
    } catch (err) {
      onToast("error", "複製中繼金鑰失敗", String(err));
    }
  }

  async function handleTestRelay() {
    const saved = await handleSaveRelay();
    if (!saved) return;
    setRelayTesting(true);
    try {
      const res = await api.testRelay();
      setRelayTestResult(res);
      onToast(
        res.ok ? "ok" : "warn",
        res.ok ? "中繼連線測試成功" : "中繼連線測試失敗",
        `${res.detail}（${res.latency_ms} ms）`
      );
    } catch (err) {
      onToast("error", "中繼測試失敗", String(err));
    } finally {
      setRelayTesting(false);
    }
  }

  async function handleUpdateDiscordToken(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = discordTokenInput.trim();
    if (!trimmed) {
      onToast("warn", "Token 不可為空", "請輸入新的 Discord Bot Token。");
      return;
    }
    setSaving(true);
    try {
      await api.setDiscordToken(trimmed);
      setDiscordTokenInput("");
      await onVaultUpdated();
      onToast(
        "ok",
        "已更新 Discord Bot Token",
        "已安全存入 Windows 憑證管理員並通知背景服務（若 Bot 運作中將自動重連）。"
      );
    } catch (err) {
      onToast("error", "更新 Bot Token 失敗", String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleUpdateMuseKey(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = museKeyInput.trim();
    if (!trimmed) {
      onToast("warn", "API Key 不可為空", "若要清除既有金鑰，請使用「清除金鑰」按鈕。");
      return;
    }
    setSaving(true);
    try {
      await api.setMuseKey(trimmed);
      setMuseKeyInput("");
      setShowMuseKey(false);
      await onVaultUpdated();
      onToast("ok", "已更新 Muse API Key", "已安全存入 Windows 憑證管理員。");
    } catch (err) {
      onToast("error", "更新 Muse API Key 失敗", String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleClearMuseKey() {
    setSaving(true);
    try {
      await api.setMuseKey(null);
      setMuseKeyInput("");
      await onVaultUpdated();
      onToast("info", "已清除 Muse API Key", "已從 Windows 憑證管理員移除。");
    } catch (err) {
      onToast("error", "清除失敗", String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleCopyLocalToken() {
    try {
      await api.copyLocalApiToken();
      onToast(
        "ok",
        "已複製本機 API Token",
        "已寫入剪貼簿（Bearer 認證用，30 秒後若未變更將自動清除）。"
      );
    } catch (err) {
      onToast("error", "複製失敗", String(err));
    }
  }

  return (
    <section aria-labelledby="settings-heading">
      <div className="page-header">
        <div>
          <h1 id="settings-heading" className="page-title">
            權限與連線設定
          </h1>
          <p className="page-subtitle">
            管理多伺服器白名單、邀請連結、受信任傳送者、其他成員使用權限、音樂與進度設定、Muse 中繼與 Windows 憑證金庫
          </p>
        </div>
      </div>

      <form
        className="card form-stack"
        aria-labelledby="perm-card-title"
        onSubmit={handleSavePermissions}
        noValidate
      >
        <h2 id="perm-card-title" className="card-title">
          <Shield size={18} aria-hidden="true" />
          多伺服器白名單與 Owner 身分（Default-Deny）
        </h2>

        <p className="field-hint" style={{ margin: 0 }}>
          勾選 Bot 已加入的伺服器即可加入白名單（最多 {MAX_GUILDS} 個）；未允許伺服器的訊息一律在背景層丟棄。Owner
          的私訊 DM 不受伺服器白名單限制，但只有 Owner 可私訊 Bot。
        </p>

        <fieldset className="form-stack" style={{ gap: "0.75rem" }}>
          <legend>Bot 已加入的伺服器</legend>
          {joinedGuilds.length === 0 ? (
            <p className="field-hint" style={{ margin: 0 }}>
              尚未取得 Bot 已加入的伺服器清單。請先啟動 Bot 並完成連線，或使用下方手動輸入伺服器 ID。
            </p>
          ) : (
            <ul className="guild-check-list" aria-label="Bot 已加入的伺服器">
              {joinedGuilds.map((g) => {
                const allowed = allowedGuildIds.includes(g.id);
                const isPrivate = privateGuildIds.includes(g.id);
                return (
                  <li key={g.id} className="guild-check-item">
                    <div className="guild-check-head">
                      <strong>{g.name || "未命名伺服器"}</strong>
                      {g.ready ? (
                        <span className="badge badge-ok">已就緒</span>
                      ) : (
                        <span className="badge badge-neutral">尚未就緒</span>
                      )}
                      {g.is_private && (
                        <span className="badge badge-info">背景目前為私人伺服器</span>
                      )}
                    </div>
                    <span className="field-hint mono guild-check-id">{g.id}</span>
                    <div className="guild-check-options">
                      <label className="checkbox-option">
                        <input
                          type="checkbox"
                          checked={allowed}
                          disabled={saving}
                          aria-label={`將 ${g.name} 加入伺服器白名單`}
                          onChange={(e) => toggleAllowedGuild(g.id, e.target.checked)}
                        />
                        <span>加入白名單（允許伺服器內 @Bot 提及）</span>
                      </label>
                      <label className={`checkbox-option${allowed ? "" : " is-disabled"}`}>
                        <input
                          type="checkbox"
                          checked={isPrivate}
                          disabled={!allowed || saving}
                          aria-label={`將 ${g.name} 設為僅限本人私人伺服器（免頻道隱私攔截）`}
                          onChange={(e) => togglePrivateGuild(g.id, e.target.checked)}
                        />
                        <span>設為僅限本人私人伺服器（免頻道隱私攔截）</span>
                      </label>
                    </div>
                    {!allowed && (
                      <span className="field-hint">
                        需先勾選「加入白名單」，才能設為私人伺服器（豁免頻道隱私攔截）。
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {extraAllowedIds.length > 0 && (
            <div className="field">
              <span className="field-label-text">白名單內、但 Bot 尚未回報的伺服器 ID</span>
              <ul className="guild-check-list" aria-label="尚未回報的伺服器">
                {extraAllowedIds.map((id) => (
                  <li key={id} className="guild-check-item">
                    <div className="guild-check-head">
                      <span className="mono">{id}</span>
                      <span className="badge badge-neutral">尚未加入或尚未連線</span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={saving}
                        aria-label={`將伺服器 ${id} 移出白名單`}
                        onClick={() => handleRemoveAllowedGuild(id)}
                      >
                        移出白名單
                      </button>
                    </div>
                    <label className="checkbox-option">
                      <input
                        type="checkbox"
                        checked={privateGuildIds.includes(id)}
                        disabled={saving}
                        onChange={(e) => togglePrivateGuild(id, e.target.checked)}
                      />
                      <span>設為僅限本人私人伺服器（免頻道隱私攔截）</span>
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {orphanPrivateIds.length > 0 && (
            <div className="field">
              <span className="field-label-text">
                不在白名單中的私人伺服器 ID（儲存後一併移除）
              </span>
              <div className="chip-list">
                {orphanPrivateIds.map((id) => (
                  <span key={id} className="chip mono">
                    {id}
                    <button
                      type="button"
                      aria-label={`移除不在白名單中的私人伺服器 ${id}`}
                      onClick={() => togglePrivateGuild(id, false)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="field">
            <label htmlFor="set-guild-id">手動新增伺服器 ID</label>
            <div className="password-row">
              <input
                id="set-guild-id"
                name="allowed_guild_ids"
                type="text"
                inputMode="numeric"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="17–20 位 Discord 伺服器 ID"
                value={guildId}
                disabled={saving}
                onChange={(e) => setGuildId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleAddGuild();
                  }
                }}
              />
              <button type="button" className="btn" disabled={saving} onClick={handleAddGuild}>
                <Plus size={16} aria-hidden="true" />
                加入白名單
              </button>
            </div>
            <span className="field-hint">
              用於 Bot 尚未加入或尚未回報的伺服器（先加入白名單，待 Bot 加入後生效）。目前白名單{" "}
              {allowedGuildIds.length} / {MAX_GUILDS} 個。
            </span>
          </div>
        </fieldset>

        <div className="field">
          <label htmlFor="set-new-sender">Owner 白名單（Trusted Sender IDs）</label>
          <div className="password-row">
            <input
              id="set-new-sender"
              name="new_sender_id"
              type="text"
              inputMode="numeric"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="輸入 17–20 位 Discord User ID"
              value={newSenderId}
              onChange={(e) => setNewSenderId(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleAddSender();
                }
              }}
            />
            <button type="button" className="btn" onClick={handleAddSender}>
              <Plus size={16} aria-hidden="true" />
              新增
            </button>
          </div>
          <div className="chip-list" aria-label="已允許的 Owner 使用者 ID 列表">
            {trustedIds.length === 0 ? (
              <span className="field-hint">目前尚無 Owner（Bot 將拒絕所有訊息）。</span>
            ) : (
              trustedIds.map((id) => (
                <span key={id} className="chip mono">
                  {id}
                  <button
                    type="button"
                    aria-label={`移除使用者 ${id}`}
                    onClick={() => handleRemoveSender(id)}
                  >
                    ×
                  </button>
                </span>
              ))
            )}
          </div>
          <span className="field-hint">
            只有 Owner 可以私訊 Bot 及使用 <span className="mono">!人設</span> 切換人設，且不受冷卻與每日上限限制。
          </span>
        </div>

        <div className="field">
          <label htmlFor="set-api-port">本機 HTTP API 埠號（127.0.0.1）</label>
          <input
            id="set-api-port"
            name="api_port"
            type="text"
            inputMode="numeric"
            value={apiPort}
            onChange={(e) => setApiPort(e.target.value)}
          />
          <span className="field-hint">填 0 由系統自動分配可用埠號，或指定 1024–65535（變更後自動重綁）。</span>
        </div>

        <label className="checkbox-option">
          <input
            type="checkbox"
            name="autostart_bot"
            checked={autostartBot}
            onChange={(e) => setAutostartBot(e.target.checked)}
          />
          <span>
            <strong>啟動 MuseCord 時自動連線 Bot</strong>
            <br />
            <span className="field-hint">當伺服器 ID、Owner 與 Bot Token 皆已就緒時自動啟動。</span>
          </span>
        </label>

        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={saving}>
            儲存權限設定
          </button>
        </div>
      </form>

      <div className="card form-stack" aria-labelledby="invite-card-title">
        <h2 id="invite-card-title" className="card-title">
          <Link2 size={18} aria-hidden="true" />
          產生邀請連結
        </h2>

        {botClientId ? (
          <>
            <p className="field-hint" style={{ margin: 0 }}>
              已自動帶入 Bot 的 Application (Client) ID：
              <span className="mono">{botClientId}</span>。選擇需要的權限後複製連結，或直接於系統瀏覽器開啟邀請頁。
            </p>
            <div className="invite-grid">
              <div className="invite-card">
                <div className="invite-card-head">
                  <strong>純文字權限</strong>
                  <span className="badge badge-neutral mono">68608</span>
                </div>
                <p className="field-hint">
                  檢視頻道 + 傳送訊息 + 讀取訊息歷史；不含語音與音樂權限。
                </p>
                <div className="code-box mono invite-url">{textInviteUrl}</div>
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleCopyInvite(textInviteUrl, "純文字邀請連結")}
                  >
                    <Copy size={14} aria-hidden="true" />
                    複製連結
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleOpenInvite(textInviteUrl)}
                  >
                    <ExternalLink size={14} aria-hidden="true" />
                    在瀏覽器開啟
                  </button>
                </div>
              </div>

              <div className="invite-card">
                <div className="invite-card-head">
                  <strong>文字＋語音音樂權限</strong>
                  <span className="badge badge-info mono">3214336</span>
                </div>
                <p className="field-hint">
                  在純文字權限外再加入 CONNECT + SPEAK，可邀請 Bot
                  進入語音頻道播放 YouTube 音樂。
                </p>
                <div className="code-box mono invite-url">{voiceInviteUrl}</div>
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      void handleCopyInvite(voiceInviteUrl, "文字＋語音音樂邀請連結")
                    }
                  >
                    <Copy size={14} aria-hidden="true" />
                    複製連結
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleOpenInvite(voiceInviteUrl)}
                  >
                    <ExternalLink size={14} aria-hidden="true" />
                    在瀏覽器開啟
                  </button>
                </div>
              </div>
            </div>
            <span className="field-hint">
              連結已精確帶入 <span className="mono">scope=bot</span> 與{" "}
              <span className="mono">integration_type=0</span>，避免 Discord 出現「No scopes
              were provided.」。Bot 必須已加入要管理的伺服器，才能於上方白名單清單看到它。
            </span>
          </>
        ) : (
          <div className="callout callout-info" role="status" style={{ marginBlockEnd: 0 }}>
            <Info size={18} aria-hidden="true" />
            <div className="callout-body">
              <strong>請先啟動 Bot 並完成連線，才能自動帶入 Application ID</strong>
              <div>
                邀請連結會自動帶入 Bot 的 Application (Client) ID（即 Discord 回報的{" "}
                <span className="mono">bot_user.id</span>）。目前尚未取得 Bot
                帳號資訊；請先至「總覽儀表板」啟動 Bot，或到「首次設定精靈」手動填入
                Application ID 產生邀請連結。
              </div>
            </div>
          </div>
        )}
      </div>

      <form
        className="card form-stack"
        aria-labelledby="access-card-title"
        onSubmit={handleSaveAccess}
        noValidate
      >
        <h2 id="access-card-title" className="card-title">
          <Users size={18} aria-hidden="true" />
          讓其他人使用（同伺服器內）
        </h2>
        <p className="field-hint" style={{ margin: 0 }}>
          預設全部關閉；兩種模式可同時開啟，但僅在伺服器白名單（Allowed Guilds）內 @Bot 時生效。只有 Owner 能私訊 Bot 與切換人設。
        </p>

        <fieldset className="form-stack" style={{ gap: "0.75rem" }}>
          <legend>朋友白名單</legend>
          <label className="checkbox-option">
            <input
              type="checkbox"
              checked={friendsEnabled}
              onChange={(e) => setFriendsEnabled(e.target.checked)}
            />
            <span>
              <strong>啟用朋友白名單</strong>
              <br />
              <span className="field-hint">
                允許清單內的成員在目標伺服器中 @Bot 互動（最多 {MAX_FRIENDS} 人）。
              </span>
            </span>
          </label>

          <div className="field">
            <label htmlFor="set-new-friend">新增朋友 Discord User ID</label>
            <div className="password-row">
              <input
                id="set-new-friend"
                type="text"
                inputMode="numeric"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="17–20 位數字 User ID"
                value={newFriendId}
                onChange={(e) => setNewFriendId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleAddFriend();
                  }
                }}
              />
              <button type="button" className="btn" onClick={handleAddFriend}>
                <Plus size={16} aria-hidden="true" />
                新增
              </button>
            </div>
            <div className="chip-list" aria-label="朋友白名單列表">
              {friendIds.length === 0 ? (
                <span className="field-hint">尚未加入任何朋友 User ID。</span>
              ) : (
                friendIds.map((id) => (
                  <span key={id} className="chip mono">
                    {id}
                    <button
                      type="button"
                      aria-label={`移除朋友 ${id}`}
                      onClick={() => setFriendIds((prev) => prev.filter((x) => x !== id))}
                    >
                      ×
                    </button>
                  </span>
                ))
              )}
            </div>
          </div>
        </fieldset>

        <fieldset className="form-stack" style={{ gap: "0.75rem" }}>
          <legend>公開頻道</legend>
          <label className="checkbox-option">
            <input
              type="checkbox"
              checked={publicEnabled}
              onChange={(e) => setPublicEnabled(e.target.checked)}
            />
            <span>
              <strong>啟用公開頻道模式</strong>
              <br />
              <span className="field-hint">
                該頻道<strong>任何人 @Bot 都會觸發</strong>（最多 {MAX_PUBLIC_CHANNELS} 個頻道）。
              </span>
            </span>
          </label>

          <div className="field">
            <label htmlFor="set-new-channel">新增公開頻道 Channel ID</label>
            <div className="password-row">
              <input
                id="set-new-channel"
                type="text"
                inputMode="numeric"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="對頻道按右鍵 → 複製頻道 ID（17–20 位數字）"
                value={newChannelId}
                onChange={(e) => setNewChannelId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleAddPublicChannel();
                  }
                }}
              />
              <button type="button" className="btn" onClick={handleAddPublicChannel}>
                <Plus size={16} aria-hidden="true" />
                新增
              </button>
            </div>
            <span className="field-hint">
              請複製<strong>頻道本身</strong>的 ID。伺服器 ID 和「文字頻道」「語音頻道」這類<strong>類別標題</strong>的 ID
              都不會生效，類別底下的頻道要逐一加入。
            </span>
            <div className="chip-list" aria-label="公開頻道清單">
              {publicChannelIds.length === 0 ? (
                <span className="field-hint">尚未加入任何公開頻道 ID。</span>
              ) : (
                publicChannelIds.map((id) => (
                  <span key={id} className={`chip mono${publicChannelIssue(id) ? " chip-warn" : ""}`}>
                    {id}
                    <button
                      type="button"
                      aria-label={`移除頻道 ${id}`}
                      onClick={() =>
                        setPublicChannelIds((prev) => prev.filter((x) => x !== id))
                      }
                    >
                      ×
                    </button>
                  </span>
                ))
              )}
            </div>
            {publicChannelIssues.length > 0 && (
              <div className="callout callout-warn" role="status">
                <div className="callout-body">
                  <strong>有 {publicChannelIssues.length} 個 ID 不會生效，請移除後改填頻道 ID</strong>
                  {publicChannelIssues.map((issue) => (
                    <div key={issue.message}>{issue.message}</div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </fieldset>

        <div className="grid-3">
          <div className="field">
            <label htmlFor="set-user-cooldown">每位使用者冷卻（秒，0–3600）</label>
            <input
              id="set-user-cooldown"
              type="text"
              inputMode="numeric"
              value={userCooldown}
              onChange={(e) => setUserCooldown(e.target.value)}
            />
            <span className="field-hint">同一位非 Owner 兩次觸發的最短間隔（預設 30 秒）。</span>
          </div>

          <div className="field">
            <label htmlFor="set-channel-cooldown">公開頻道冷卻（秒，0–600）</label>
            <input
              id="set-channel-cooldown"
              type="text"
              inputMode="numeric"
              value={channelCooldown}
              onChange={(e) => setChannelCooldown(e.target.value)}
            />
            <span className="field-hint">公開頻道內兩次觸發的最短間隔（預設 5 秒）。</span>
          </div>

          <div className="field">
            <label htmlFor="set-daily-limit">每人每日上限（0–1000）</label>
            <input
              id="set-daily-limit"
              type="text"
              inputMode="numeric"
              value={dailyLimit}
              onChange={(e) => setDailyLimit(e.target.value)}
            />
            <span className="field-hint">每位非 Owner 每日次數上限；0 = 不限（預設 50）。</span>
          </div>
        </div>

        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={saving}>
            儲存其他成員使用設定
          </button>
        </div>
      </form>

      <form
        className="card form-stack"
        aria-labelledby="muse-card-title"
        onSubmit={handleSaveMuse}
        noValidate
      >
        <h2 id="muse-card-title" className="card-title">
          <Sparkles size={18} aria-hidden="true" />
          Muse Adapter 設定
        </h2>

        <fieldset>
          <legend>Adapter 類型</legend>
          <div className="radio-group">
            {(
              [
                { value: "relay", label: "Muse 中繼（推薦 — 透過 Cloudflare Worker 與主聊天共用記憶）" },
                { value: "mock", label: "Mock（開發與打包驗證用）" },
                { value: "http_api", label: "HTTP API（REST / OpenAI-compatible）" },
                { value: "http_web", label: "HTTP Web Bridge（授權網頁轉接橋）" },
              ] as const
            ).map((opt) => (
              <label key={opt.value} className="radio-option">
                <input
                  type="radio"
                  name="settings_muse_kind"
                  value={opt.value}
                  checked={museKind === opt.value}
                  onChange={() => setMuseKind(opt.value)}
                />
                <span>{opt.label}</span>
              </label>
            ))}
          </div>
        </fieldset>

        {museKind === "relay" && (
          <div className="callout callout-info" style={{ marginBottom: 0 }}>
            <div className="callout-body">
              <strong>已選擇「Muse 中繼（推薦）」</strong>
              <div>
                請於下方「Muse 中繼（Cloudflare Worker）」卡片填入 Worker 網址、產生中繼金鑰並執行測試；電腦端只會主動連出，不開任何對外埠。
              </div>
            </div>
          </div>
        )}

        {(museKind === "http_api" || museKind === "http_web") && (
          <>
            <div className="field">
              <label htmlFor="set-muse-endpoint">Endpoint URL</label>
              <input
                id="set-muse-endpoint"
                name="muse_endpoint"
                type="url"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="https://... 或 http://127.0.0.1:8080/v1/chat/completions"
                value={museEndpoint}
                onChange={(e) => setMuseEndpoint(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="set-muse-model">Model 名稱（選填）</label>
              <input
                id="set-muse-model"
                name="muse_model"
                type="text"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={museModel}
                onChange={(e) => setMuseModel(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="set-muse-format">請求格式</label>
              <select
                id="set-muse-format"
                name="muse_request_format"
                value={museFormat}
                onChange={(e) => setMuseFormat(e.target.value as MuseRequestFormat)}
              >
                <option value="openai_chat">openai_chat（OpenAI Chat Completions）</option>
                <option value="simple">simple（精簡 JSON）</option>
              </select>
            </div>

            <div className="field">
              <label htmlFor="set-muse-auth">驗證方式</label>
              <select
                id="set-muse-auth"
                name="muse_auth_scheme"
                value={museAuthScheme}
                onChange={(e) => setMuseAuthScheme(e.target.value as MuseAuthScheme)}
              >
                <option value="bearer">Bearer Token</option>
                <option value="header">自訂 Header</option>
                <option value="none">無需驗證</option>
              </select>
            </div>

            {museAuthScheme === "header" && (
              <div className="field">
                <label htmlFor="set-muse-header">驗證 Header 名稱</label>
                <input
                  id="set-muse-header"
                  name="muse_auth_header_name"
                  type="text"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={museAuthHeader}
                  onChange={(e) => setMuseAuthHeader(e.target.value)}
                />
              </div>
            )}
          </>
        )}

        <div className="grid-2" style={{ marginBottom: 0 }}>
          <div className="field">
            <label htmlFor="set-muse-timeout">請求逾時（毫秒，1000–300000）</label>
            <input
              id="set-muse-timeout"
              name="timeout_ms"
              type="text"
              inputMode="numeric"
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="set-muse-retries">失敗重試次數（0–5，僅限連線失敗/5xx）</label>
            <input
              id="set-muse-retries"
              name="max_retries"
              type="text"
              inputMode="numeric"
              value={maxRetries}
              onChange={(e) => setMaxRetries(e.target.value)}
            />
          </div>
        </div>

        {testResult && (
          <div className={`callout ${testResult.ok ? "callout-ok" : "callout-warn"}`} role="status">
            <div className="callout-body">
              <strong>
                測試結果：{testResult.ok ? "通過" : "失敗"}（{testResult.latency_ms} ms）
              </strong>
              <div>{testResult.detail}</div>
            </div>
          </div>
        )}

        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={saving || testing}>
            儲存 Muse 設定
          </button>
          <button type="button" className="btn" disabled={saving || testing} onClick={handleTestMuse}>
            <Check size={16} aria-hidden="true" />
            {testing ? "測試中..." : "儲存並測試連線"}
          </button>
        </div>
      </form>

      <form
        className="card form-stack"
        aria-labelledby="relay-card-title"
        onSubmit={handleSaveRelay}
        noValidate
      >
        <h2 id="relay-card-title" className="card-title">
          <Cloud size={18} aria-hidden="true" />
          Muse 中繼（Cloudflare Worker）
        </h2>

        <div className="callout callout-info" style={{ marginBottom: 0 }}>
          <div className="callout-body">
            <strong>設定三步驟（完整指引見 <span className="mono">docs/muse-relay-setup.md</span>）</strong>
            <ol className="step-list">
              <li>部署 Cloudflare Worker（<span className="mono">relay/</span> 目錄），取得 <span className="mono">https://...workers.dev</span> 網址填入下方。</li>
              <li>點擊「產生中繼金鑰」，分別複製 <span className="mono">DAEMON_TOKEN</span> 與 <span className="mono">MUSE_TOKEN</span> 設定為 Worker 的兩個 secret。</li>
              <li>把 <span className="mono">docs/muse-relay-setup.md</span> 的提示詞與 <span className="mono">MUSE_TOKEN</span> 交給 Muse，即可共用主聊天記憶。</li>
            </ol>
          </div>
        </div>

        <div className="grid-2" style={{ marginBottom: 0 }}>
          <div className="field">
            <label htmlFor="set-relay-url">Worker 網址（僅允許 https://）</label>
            <input
              id="set-relay-url"
              name="relay_url"
              type="url"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="https://musecord-relay.<your-subdomain>.workers.dev"
              value={relayUrl}
              onChange={(e) => setRelayUrl(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="set-relay-poll">輪詢間隔（毫秒，1000–60000）</label>
            <input
              id="set-relay-poll"
              name="relay_poll_ms"
              type="text"
              inputMode="numeric"
              value={relayPollMs}
              onChange={(e) => setRelayPollMs(e.target.value)}
            />
            <span className="field-hint">預設 3000 毫秒（3 秒）。</span>
          </div>
        </div>

        <div className="field">
          <label>
            中繼金鑰（目前狀態：
            {vaultStatus?.has_relay_tokens ? "已安全儲存於 Windows 憑證管理員" : "尚未產生"}）
          </label>
          <div className="btn-row">
            <button
              type="button"
              className="btn"
              disabled={generatingRelay || saving}
              onClick={handleClickGenerateRelayTokens}
            >
              <RefreshCw size={15} aria-hidden="true" />
              {vaultStatus?.has_relay_tokens ? "重新產生中繼金鑰" : "產生中繼金鑰"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={!vaultStatus?.has_relay_tokens || generatingRelay}
              onClick={() => void handleCopyRelayToken("daemon")}
            >
              <Copy size={15} aria-hidden="true" />
              複製 Worker 用 DAEMON_TOKEN（30 秒自動清除）
            </button>
            <button
              type="button"
              className="btn"
              disabled={!vaultStatus?.has_relay_tokens || generatingRelay}
              onClick={() => void handleCopyRelayToken("muse")}
            >
              <Copy size={15} aria-hidden="true" />
              複製 Muse 用 MUSE_TOKEN（30 秒自動清除）
            </button>
          </div>
          <span className="field-hint">
            <span className="mono">DAEMON_TOKEN</span> 僅供 MuseCord 連出到 Worker；
            <span className="mono">MUSE_TOKEN</span> 僅供 Muse 使用，絕不傳給背景服務。
          </span>
        </div>

        {relayTestResult && (
          <div
            className={`callout ${relayTestResult.ok ? "callout-ok" : "callout-warn"}`}
            role="status"
          >
            <div className="callout-body">
              <strong>
                中繼測試結果：{relayTestResult.ok ? "通過" : "失敗"}（{relayTestResult.latency_ms} ms）
              </strong>
              <div>{relayTestResult.detail}</div>
            </div>
          </div>
        )}

        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={saving || relayTesting}>
            儲存中繼設定
          </button>
          <button
            type="button"
            className="btn"
            disabled={saving || relayTesting}
            onClick={() => void handleTestRelay()}
          >
            <Check size={16} aria-hidden="true" />
            {relayTesting ? "測試中..." : "儲存並測試中繼"}
          </button>
        </div>
      </form>

      <FriendFallbackCard config={config} status={status} onConfigUpdated={onConfigUpdated} onToast={onToast} />

      <FileDeliveryCard config={config} status={status} onConfigUpdated={onConfigUpdated} onToast={onToast} />

      <form
        className="card form-stack"
        aria-labelledby="settings-music-title"
        onSubmit={handleSaveMusic}
        noValidate
      >
        <h2 id="settings-music-title" className="card-title">
          <Music size={18} aria-hidden="true" />
          音樂設定
        </h2>
        <p className="field-hint" style={{ margin: 0 }}>
          控制 YouTube 音樂引擎的開關與防濫用上限；儲存後立即套用。播放、佇列與元件安裝請至「音樂」分頁。
        </p>

        <label className="checkbox-option">
          <input
            type="checkbox"
            name="music_enabled"
            checked={musicEnabled}
            disabled={savingMusic}
            onChange={(e) => setMusicEnabled(e.target.checked)}
          />
          <span>
            <strong>啟用音樂功能</strong>
            <br />
            <span className="field-hint">
              關閉後文字 Bot 仍正常運作；「音樂」分頁會顯示已停用與設定引導。
            </span>
          </span>
        </label>

        <div className="grid-3">
          <div className="field">
            <label htmlFor="set-music-default-volume">預設音量（0–100）</label>
            <input
              id="set-music-default-volume"
              name="default_volume"
              type="text"
              inputMode="numeric"
              value={defaultVolume}
              disabled={savingMusic}
              onChange={(e) => setDefaultVolume(e.target.value)}
            />
            <span className="field-hint">新播放工作階段的起始音量（預設 50）。</span>
          </div>

          <div className="field">
            <label htmlFor="set-music-max-queue">佇列上限（1–100）</label>
            <input
              id="set-music-max-queue"
              name="max_queue_size"
              type="text"
              inputMode="numeric"
              value={maxQueueSize}
              disabled={savingMusic}
              onChange={(e) => setMaxQueueSize(e.target.value)}
            />
            <span className="field-hint">待播佇列最多曲目數（預設 50）。</span>
          </div>

          <div className="field">
            <label htmlFor="set-music-max-per-user">每位非 Owner 待播上限（1–50）</label>
            <input
              id="set-music-max-per-user"
              name="max_per_user"
              type="text"
              inputMode="numeric"
              value={maxPerUser}
              disabled={savingMusic}
              onChange={(e) => setMaxPerUser(e.target.value)}
            />
            <span className="field-hint">單一非 Owner 同時待播的曲目上限（預設 10）。</span>
          </div>

          <div className="field">
            <label htmlFor="set-music-max-duration">單曲時長上限（分鐘，1–360）</label>
            <input
              id="set-music-max-duration"
              name="max_duration_minutes"
              type="text"
              inputMode="numeric"
              value={maxDurationMinutes}
              disabled={savingMusic}
              onChange={(e) => setMaxDurationMinutes(e.target.value)}
            />
            <span className="field-hint">超過此長度的曲目會被拒絕（預設 180 分鐘）。</span>
          </div>

          <div className="field">
            <label htmlFor="set-music-idle-disconnect">閒置自動離場（秒，30–1800）</label>
            <input
              id="set-music-idle-disconnect"
              name="idle_disconnect_seconds"
              type="text"
              inputMode="numeric"
              value={idleDisconnectSeconds}
              disabled={savingMusic}
              onChange={(e) => setIdleDisconnectSeconds(e.target.value)}
            />
            <span className="field-hint">無人收聽或佇列播完後自動離開語音頻道（預設 300 秒）。</span>
          </div>
        </div>

        <label className="checkbox-option">
          <input
            type="checkbox"
            name="music_allow_friends"
            checked={allowFriendsMusic}
            disabled={savingMusic}
            onChange={(e) => setAllowFriendsMusic(e.target.checked)}
          />
          <span>
            <strong>允許朋友白名單使用音樂指令</strong>
            <br />
            <span className="field-hint">
              需先於「讓其他人使用」啟用朋友白名單；Owner 永遠可用。
            </span>
          </span>
        </label>

        <label className="checkbox-option">
          <input
            type="checkbox"
            name="music_allow_public"
            checked={allowPublicMusic}
            disabled={savingMusic}
            onChange={(e) => setAllowPublicMusic(e.target.checked)}
          />
          <span>
            <strong>允許公開頻道使用者使用音樂指令</strong>
            <br />
            <span className="field-hint">
              預設關閉；開啟前請確認公開頻道允許任何人點歌與調整播放。
            </span>
          </span>
        </label>

        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={savingMusic}>
            {savingMusic ? "儲存中…" : "儲存音樂設定"}
          </button>
          <span className="field-hint">只會更新 music 設定，不會更動其他設定。</span>
        </div>
      </form>

      <form
        className="card form-stack"
        aria-labelledby="settings-progress-title"
        onSubmit={handleSaveProgress}
        noValidate
      >
        <h2 id="settings-progress-title" className="card-title">
          <Timer size={18} aria-hidden="true" />
          思考進度設定
        </h2>
        <p className="field-hint" style={{ margin: 0 }}>
          控制 Discord 進度佔位訊息與 App 儀表板「即時思考進度」卡片的更新節奏。進度只會顯示階段與安全標籤，不含任何訊息原文。
        </p>

        <label className="checkbox-option">
          <input
            type="checkbox"
            name="discord_placeholder"
            checked={discordPlaceholder}
            disabled={savingProgress}
            onChange={(e) => setDiscordPlaceholder(e.target.checked)}
          />
          <span>
            <strong>在 Discord 顯示原地更新的進度訊息</strong>
            <br />
            <span className="field-hint">
              <span className="mono">discord_placeholder</span>
              ：訊息進入佇列時先發送佔位訊息，完成後原地編輯為正式回覆；若隱私攔截則覆蓋為安全提示（預設開啟）。
            </span>
          </span>
        </label>

        <div className="grid-3">
          <div className="field">
            <label htmlFor="set-progress-interval">進度更新間隔（毫秒，3000–15000）</label>
            <input
              id="set-progress-interval"
              name="update_interval_ms"
              type="text"
              inputMode="numeric"
              value={progressIntervalMs}
              disabled={savingProgress}
              onChange={(e) => setProgressIntervalMs(e.target.value)}
            />
            <span className="field-hint">預設 4000 毫秒；狀態變化時仍會即時更新。</span>
          </div>

          <div className="field">
            <label htmlFor="set-progress-slow">慢速提示門檻（秒，15–300）</label>
            <input
              id="set-progress-slow"
              name="slow_threshold_seconds"
              type="text"
              inputMode="numeric"
              value={slowThresholdSeconds}
              disabled={savingProgress}
              onChange={(e) => setSlowThresholdSeconds(e.target.value)}
            />
            <span className="field-hint">
              預設 60 秒；超過後顯示「處理較久，仍在等待中」。
            </span>
          </div>

          <div className="field">
            <label htmlFor="set-progress-final-mode">正式回覆方式</label>
            <select
              id="set-progress-final-mode"
              name="final_reply_mode"
              value={finalReplyMode}
              disabled={savingProgress}
              onChange={(e) => setFinalReplyMode(e.target.value as "edit" | "repost")}
            >
              <option value="edit">原地覆蓋進度訊息（不另外提醒）</option>
              <option value="repost">另發一則回覆並提醒我，再刪除進度訊息</option>
            </select>
            <span className="field-hint">
              Discord 編輯訊息不會發出通知，所以「原地覆蓋」時等完回覆不會收到提醒；需要提醒請選「另發回覆」。
            </span>
          </div>
        </div>

        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={savingProgress}>
            {savingProgress ? "儲存中…" : "儲存進度設定"}
          </button>
          <span className="field-hint">只會更新 progress 設定，不會更動其他設定。</span>
        </div>
      </form>

      <div className="card form-stack">
        <h2 className="card-title">
          <KeyRound size={18} aria-hidden="true" />
          Windows 憑證金庫（不回顯明文）
        </h2>

        <form className="field" onSubmit={handleUpdateDiscordToken}>
          <label htmlFor="vault-discord-token">
            Discord Bot Token（目前：{vaultStatus?.has_discord_bot_token ? "已設定" : "未設定"}）
          </label>
          <div className="password-row">
            <input
              id="vault-discord-token"
              name="discord_bot_token"
              type="password"
              autoComplete="new-password"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="輸入新的 Discord Bot Token（固定遮罩，送出後立即清空）"
              value={discordTokenInput}
              onChange={(e) => setDiscordTokenInput(e.target.value)}
            />
            <button type="submit" className="btn btn-primary" disabled={saving}>
              更新 Token
            </button>
          </div>
        </form>

        <form className="field" onSubmit={handleUpdateMuseKey}>
          <label htmlFor="vault-muse-key">
            Muse API Key（目前：{vaultStatus?.has_muse_api_key ? "已設定" : "未設定"}）
          </label>
          <div className="password-row">
            <input
              id="vault-muse-key"
              name="muse_api_key"
              type={showMuseKey ? "text" : "password"}
              autoComplete="new-password"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="輸入新的 Muse API Key（送出後立即清空）"
              value={museKeyInput}
              onChange={(e) => setMuseKeyInput(e.target.value)}
            />
            <button
              type="button"
              className="btn"
              aria-pressed={showMuseKey}
              aria-label={showMuseKey ? "隱藏 Muse API Key" : "顯示 Muse API Key"}
              onClick={() => setShowMuseKey((v) => !v)}
            >
              {showMuseKey ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              更新 Key
            </button>
            {vaultStatus?.has_muse_api_key && (
              <button
                type="button"
                className="btn btn-danger"
                disabled={saving}
                onClick={handleClearMuseKey}
              >
                <Trash2 size={15} aria-hidden="true" />
                清除
              </button>
            )}
          </div>
        </form>

        <div className="field">
          <label>本機 HTTP API Bearer Token</label>
          <div className="btn-row">
            <button type="button" className="btn" onClick={handleCopyLocalToken}>
              <Copy size={15} aria-hidden="true" />
              複製本機 API Token 至剪貼簿（30 秒後自動清除）
            </button>
          </div>
          <span className="field-hint">
            首次啟動自動產生的 256-bit 隨機金鑰，供 Muse 呼叫本機 <span className="mono">POST /reply</span> 與 <span className="mono">/typing</span> 使用。
          </span>
        </div>
      </div>

      <div className="card form-stack" aria-labelledby="update-card-title">
        <h2 id="update-card-title" className="card-title">
          <Download size={18} aria-hidden="true" />
          更新
        </h2>

        <dl className="kv-list">
          <dt>目前版本</dt>
          <dd className="mono">v{updateCheck?.current || paths?.app_version || appVersion}</dd>
          <dt>上次檢查時間</dt>
          <dd className="mono">
            {updateSettings?.last_check_at
              ? (() => {
                  try {
                    return new Date(updateSettings.last_check_at).toLocaleString("zh-TW", {
                      hour12: false,
                    });
                  } catch {
                    return updateSettings.last_check_at;
                  }
                })()
              : "尚未檢查"}
          </dd>
        </dl>

        <div className="btn-row">
          <button
            type="button"
            className="btn"
            disabled={
              !isTauriRuntime() ||
              checkingUpdate ||
              updateState?.phase === "checking" ||
              updateState?.phase === "downloading" ||
              updateState?.phase === "installing"
            }
            onClick={async () => {
              setCheckingUpdate(true);
              setUpdateErrorText(null);
              try {
                const res = await api.checkUpdate();
                onUpdateCheckResult(res);
                if (res.available && res.version) {
                  onToast("info", "發現新版本", `可更新至 v${res.version}。`);
                } else {
                  onToast("ok", "目前已是最新版本", `目前版本 v${res.current} 已為最新。`);
                }
              } catch (err) {
                const msg = String(err);
                setUpdateErrorText(msg);
              } finally {
                setCheckingUpdate(false);
                api
                  .getUpdateSettings()
                  .then(onUpdateSettingsChanged)
                  .catch(() => undefined);
              }
            }}
          >
            <RefreshCw size={15} aria-hidden="true" />
            {checkingUpdate || updateState?.phase === "checking" ? "檢查中..." : "檢查更新"}
          </button>

          {(updateCheck?.available || updateState?.phase === "ready") &&
            updateState?.phase !== "downloading" &&
            updateState?.phase !== "waiting_idle" &&
            updateState?.phase !== "installing" && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={async () => {
                  setUpdateErrorText(null);
                  try {
                    await api.installUpdate(false);
                  } catch (err) {
                    const msg = String(err);
                    setUpdateErrorText(msg);
                    onToast("error", "啟動更新失敗", msg);
                  }
                }}
              >
                <Download size={15} aria-hidden="true" />
                立即更新
              </button>
            )}

          {updateState?.phase === "waiting_idle" && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={async () => {
                try {
                  await api.installUpdate(true);
                } catch (err) {
                  onToast("error", "啟動更新失敗", String(err));
                }
              }}
            >
              <Download size={15} aria-hidden="true" />
              現在就更新
            </button>
          )}
        </div>

        {(updateState?.phase === "error" || updateErrorText) && (
          <div className="callout callout-warn" role="status" style={{ marginBottom: 0 }}>
            <div className="callout-body">
              <strong>無法取得或套用更新</strong>
              <div>{updateState?.phase === "error" ? updateState.message : updateErrorText}</div>
            </div>
          </div>
        )}

        {updateCheck && !updateCheck.available && updateState?.phase === "idle" && !updateErrorText && (
          <div className="callout callout-ok" role="status" style={{ marginBottom: 0 }}>
            <div className="callout-body">
              <strong>目前已是最新版本</strong>
              <div>您正在使用 MuseCord v{updateCheck.current}。</div>
            </div>
          </div>
        )}

        {(updateCheck?.available ||
          updateState?.phase === "ready" ||
          updateState?.phase === "downloading" ||
          updateState?.phase === "waiting_idle" ||
          updateState?.phase === "installing") && (
          <div className="update-release-box">
            <div className="update-release-header">
              <strong>
                新版本 v{updateState?.version ?? updateCheck?.version ?? "—"}
              </strong>
              {updateCheck?.date && (
                <span className="field-hint mono">{updateCheck.date}</span>
              )}
            </div>

            {updateCheck?.notes && (
              <pre className="update-notes">{updateCheck.notes}</pre>
            )}

            {updateState?.phase === "downloading" && (
              <div className="update-progress-wrap">
                <div className="update-progress-row">
                  <span>正在下載更新檔並驗證簽章…</span>
                  <span className="mono">
                    {Math.round((updateState.progress ?? 0) * 100)}%
                  </span>
                </div>
                <progress
                  className="update-progress"
                  max={100}
                  value={Math.round((updateState.progress ?? 0) * 100)}
                  aria-label="更新下載進度"
                />
              </div>
            )}

            {updateState?.phase === "waiting_idle" && (
              <p className="field-hint" style={{ margin: "0.4rem 0 0", color: "var(--text)" }}>
                {updateState.message ||
                  "更新檔已下載完成，正在等待 Bot 連續兩次偵測空閒後自動安裝並重新啟動…"}
              </p>
            )}

            {updateState?.phase === "installing" && (
              <p className="field-hint" style={{ margin: "0.4rem 0 0", color: "var(--text)" }}>
                {updateState.message || "正在關閉背景服務並啟動安裝程式…"}
              </p>
            )}
          </div>
        )}

        <label className="checkbox-option">
          <input
            type="checkbox"
            checked={updateSettings?.auto_update ?? true}
            disabled={!isTauriRuntime() || savingUpdateSettings}
            onChange={async (e) => {
              const nextVal = e.target.checked;
              setSavingUpdateSettings(true);
              try {
                const saved = await api.setUpdateSettings(nextVal);
                onUpdateSettingsChanged(saved);
                onToast(
                  "ok",
                  "已更新自動更新設定",
                  nextVal
                    ? "已開啟自動更新，將於背景檢查並在 Bot 空閒時自動安裝。"
                    : "已關閉自動更新，之後僅會檢查並通知新版本。"
                );
              } catch (err) {
                onToast("error", "儲存自動更新設定失敗", String(err));
              } finally {
                setSavingUpdateSettings(false);
              }
            }}
          />
          <span>
            <strong>自動更新</strong>
            <br />
            <span className="field-hint">
              啟動時與每 6 小時檢查，背景下載，Bot 空閒時才安裝並重新啟動
            </span>
          </span>
        </label>
      </div>

      <AutostartCard onToast={onToast} />

      <div className="card form-stack" aria-labelledby="install-card-title">
        <h2 id="install-card-title" className="card-title">
          <HardDrive size={18} aria-hidden="true" />
          安裝位置與解除安裝
        </h2>

        <dl className="path-list">
          <dt>程式安裝位置</dt>
          <dd className="mono">{paths?.install_dir || "—"}</dd>
          <dt>資料位置（設定、資料庫、日誌）</dt>
          <dd className="mono">{paths?.data_dir || "—"}</dd>
        </dl>
        <span className="field-hint">
          安裝位置在執行安裝程式時的「選擇安裝資料夾」步驟決定；想換位置，請解除安裝後重新安裝並選擇新資料夾（勾選保留資料即可沿用原本設定）。
          資料固定存放在上面的資料位置，與程式分開，升級或重新安裝都不會影響。
        </span>

        <div className="btn-row">
          <button
            type="button"
            className="btn"
            onClick={() => {
              api.openLogsDir().catch((err) => onToast("error", "無法開啟資料夾", String(err)));
            }}
          >
            開啟日誌資料夾
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={!paths?.uninstaller_available}
            title={paths?.uninstaller_available ? undefined : "開發模式或可攜版無法從這裡解除安裝"}
            onClick={() => {
              setDeleteDataOnUninstall(false);
              uninstallDialogRef.current?.showModal();
            }}
          >
            <Trash2 size={15} aria-hidden="true" />
            解除安裝 MuseCord…
          </button>
        </div>
      </div>

      <dialog
        ref={accessDialogRef}
        className="confirm-dialog"
        aria-labelledby="access-dialog-title"
        aria-describedby="access-dialog-desc"
        onCancel={() => setPendingAccess(null)}
      >
        <h3 id="access-dialog-title">確認開放其他成員使用 Bot？</h3>
        <div id="access-dialog-desc" className="form-stack" style={{ gap: "0.55rem", marginBottom: "1rem" }}>
          <p style={{ margin: 0 }}>
            <strong>隱私風險提醒：</strong>Discord 上的 Muse 與你的主聊天共用記憶。MuseCord 會告訴 Muse 對方身分並要求不得透露私人資料，但<strong>無法從技術上強制擋住</strong>。
          </p>
          <ul className="checklist" style={{ margin: 0 }}>
            <li>只有你能私訊 Bot 及切換人設（<span className="mono">!人設</span>）。</li>
            <li>其他成員僅能在目標伺服器內 @Bot 觸發，並套用每位使用者冷卻、公開頻道冷卻與每人每日上限。</li>
          </ul>
        </div>
        <div className="btn-row" style={{ justifyContent: "flex-end" }}>
          <button
            type="button"
            className="btn"
            autoFocus
            disabled={saving}
            onClick={() => {
              setPendingAccess(null);
              accessDialogRef.current?.close();
            }}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || !pendingAccess}
            onClick={() => {
              if (pendingAccess) void commitAccessConfig(pendingAccess);
            }}
          >
            我了解風險，確認開啟
          </button>
        </div>
      </dialog>

      <dialog
        ref={relayOverwriteDialogRef}
        className="confirm-dialog"
        aria-labelledby="relay-overwrite-title"
        aria-describedby="relay-overwrite-desc"
      >
        <h3 id="relay-overwrite-title">確定要覆寫現有的中繼金鑰？</h3>
        <p id="relay-overwrite-desc">
          重新產生會覆寫 Windows 憑證管理員中的 <span className="mono">DAEMON_TOKEN</span> 與{" "}
          <span className="mono">MUSE_TOKEN</span>，<strong>原本部署在 Cloudflare Worker 與提供給 Muse 的舊金鑰將立即失效</strong>，需要同步更新兩端。
        </p>
        <div className="btn-row" style={{ justifyContent: "flex-end" }}>
          <button
            type="button"
            className="btn"
            autoFocus
            disabled={generatingRelay}
            onClick={() => relayOverwriteDialogRef.current?.close()}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={generatingRelay}
            onClick={() => void performGenerateRelayTokens(true)}
          >
            {generatingRelay ? "產生中…" : "確認覆寫金鑰"}
          </button>
        </div>
      </dialog>

      <dialog
        ref={uninstallDialogRef}
        className="confirm-dialog"
        aria-labelledby="uninstall-dialog-title"
        aria-describedby="uninstall-dialog-desc"
        onCancel={(e) => {
          if (uninstalling) e.preventDefault();
        }}
      >
        <h3 id="uninstall-dialog-title">解除安裝 MuseCord？</h3>
        <p id="uninstall-dialog-desc">
          MuseCord 會停止 Bot、關閉背景服務並結束程式，接著開啟 Windows 解除安裝程式。
          你仍可在解除安裝程式的確認頁取消。
        </p>
        <label className="checkbox-option">
          <input
            type="checkbox"
            disabled={uninstalling}
            checked={deleteDataOnUninstall}
            onChange={(e) => setDeleteDataOnUninstall(e.target.checked)}
          />
          <span>
            <strong>同時刪除我的資料</strong>
            <br />
            <span className="field-hint">
              設定、資料庫、日誌、敏感詞金庫與下載的音樂元件，以及 Windows
              憑證管理員中的 Bot Token、Muse API Key、本機 API Token
              與中繼金鑰。不勾選則保留，重新安裝後可直接沿用。
            </span>
          </span>
        </label>
        <div className="btn-row" style={{ justifyContent: "flex-end", marginTop: "1rem" }}>
          <button
            type="button"
            className="btn"
            autoFocus
            disabled={uninstalling}
            onClick={() => uninstallDialogRef.current?.close()}
          >
            取消
          </button>
          <button type="button" className="btn btn-danger" disabled={uninstalling} onClick={handleUninstall}>
            {uninstalling ? "正在關閉…" : "結束並解除安裝"}
          </button>
        </div>
      </dialog>
    </section>
  );
}
