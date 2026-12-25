import fs from 'node:fs';
import path from 'node:path';
import { LocalApi } from './api.ts';
import { FILE_ONLY_PROMPT, IMAGE_ONLY_PROMPT, OLD_WORKER_NOTICE, selectAttachments, selectImages } from './attachments.ts';
import { ConfigError, type Config, type ConfigStore } from './config.ts';
import type { InboundRecord, ReplyStatus, Store } from './db.ts';
import { DiscordRest, TokenRejectedError } from './discord-rest.ts';
import { requestSummary } from './file-approval.ts';
import { FILE_TERMS, FileDeliveryService, GUEST_FILE_TERMS, GUEST_TOTAL_DAILY } from './file-delivery.ts';
import { scanFiles } from './file-scan.ts';
import { evaluateMessage, type DiscordMessage, type DropReason } from './filter.ts';
import { FATAL_CLOSE_CODES, GatewayClient, type GatewayStatus, type SocketLike } from './gateway.ts';
import { ReplyService, ResolveError } from './idempotency.ts';
import { IpcError } from './ipc.ts';
import { registerSecret, type Logger } from './logger.ts';
import { createAdapter, MuseError, type MuseAdapter, type MuseInboundMessage } from './muse-http.ts';
import { conversationKey, RateLimiter } from './access.ts';
import { parseFriendCommand, type FriendCommand } from './friend-commands.ts';
import { announcement, builtinById, findPersona, parsePersonaCommand, personaList, type Persona } from './persona.ts';
import { RelayClient } from './relay-client.ts';
import { AttachmentFingerprints, areaFolder, OWNER_FOLDER, OWNER_PERSON } from './storage.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { MemoryManager, parseMemoryCommand, type MemoryCommand, type MemoryCommandContext } from './memory.ts';
import { ProgressManager } from './progress.ts';
import { MusicManager, type MusicActionResult, type MusicManagerDeps, type MusicState } from './music.ts';
import { TheaterClient } from './theater.ts';
import { formatMusicQueue, musicInviteUrl, parseMusicCommand, type MusicCommand } from './music-commands.ts';
import {
  drawPrivacyContext,
  scanPrivacy,
  type PrivacyCategory,
  type PrivacyContext,
} from './privacy.ts';
import { setPrivacyKeywords } from './logger.ts';

export const DAEMON_VERSION = '0.7.1';

export interface Secrets {
  discord_bot_token: string | null;
  local_api_token: string;
  muse_api_key: string | null;
  relay_daemon_token: string | null;
  theater_token: string | null;
  privacy_keywords: string[];
}

export type BotState = 'stopped' | 'connecting' | 'ready' | 'reconnecting' | 'fatal';

export interface DaemonOptions {
  dataDir: string;
  logger: Logger;
  store: Store;
  config: ConfigStore;
  emit: (event: string, data: unknown) => void;
  fetchImpl?: typeof fetch;
  createSocket?: (url: string) => SocketLike;
  restBaseUrl?: string;
  /** Concurrent Muse calls. */
  concurrency?: number;
  statusThrottleMs?: number;
  typingIntervalMs?: number;
  /** Pause between attempts to fetch files from the relay. */
  fileRetryMs?: number;
  scanFiles?: typeof scanFiles;
  /** Longest check of one delivery, in ms. */
  fileScanLimits?: { owner: number; guest: number };
  musicEngineCommand?: string[];
  musicEngineSpawn?: MusicManagerDeps['spawnImpl'];
  musicBinDir?: string;
  theaterSocket?: (url: string, token: string) => SocketLike;
}

const REPLY_STATUSES: ReplyStatus[] = ['queued', 'sending', 'sent', 'failed', 'unknown', 'blocked_privacy'];

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export class Daemon {
  private secrets: Secrets | null = null;
  private readonly rest: DiscordRest;
  private readonly memory: MemoryManager;
  private readonly progress: ProgressManager;
  private readonly replies: ReplyService;
  private readonly api: LocalApi;
  private adapter: MuseAdapter;
  private gateway: GatewayClient | null = null;
  private preflight = false;
  /** In-flight connect (token preflight + gateway start). IPC calls never await it. */
  starting: Promise<void> | null = null;

  private fatal: { code: number | string; message: string } | null = null;
  private latency: number | null = null;
  private botUser: { id: string; username: string } | null = null;
  private readonly guilds = new Map<string, { name: string; ready: boolean; member_count?: number }>();
  /** Channel categories (type 4) by ID: lets the UI flag IDs that can never match a message. */
  private readonly categories = new Map<string, { guild_id: string; name: string }>();
  private readonly warnedGuilds = new Set<string>();
  private museHealth: { ok: boolean | null; detail: string | null } = { ok: null, detail: null };
  private readonly counters = { accepted: 0, dropped: 0, rate_limited: 0, privacy_blocked: 0 };
  private readonly acceptedByScope = { owner: 0, friend: 0, public: 0 };
  private readonly limiter = new RateLimiter();
  private readonly relay: RelayClient;
  private readonly files: FileDeliveryService;
  private readonly attachmentPrints: AttachmentFingerprints;
  private readonly music: MusicManager;
  private readonly theater: TheaterClient;
  private readonly pendingMemoryAdmin = new Map<string, { action: 'list' | 'forget' | 'sync_policy' }>();
  /** Latest Discord voice states per guild/user, bridged to the music subprocess. */
  private readonly voiceStates = new Map<string, {
    guild_id: string | null;
    channel_id: string | null;
    user_id: string;
    bot?: boolean;
    session_id?: string | null;
    self_mute?: boolean;
    self_deaf?: boolean;
  }>();
  /** Channel of the owner's most recent message: where UI-triggered persona announcements go. */
  private lastOwnerChannelId: string | null = null;
  readonly dropReasons: Partial<Record<DropReason, number>> = {};

  private readonly inflight = new Set<AbortController>();
  private readonly queue: Array<() => Promise<void>> = [];
  private running = 0;
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStatusAt = 0;
  private readonly recoveredUnknown: number;
  private closed = false;
  private startGen = 0;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private readonly o: DaemonOptions;

  constructor(o: DaemonOptions) {
    this.o = o;
    this.recoveredUnknown = o.store.recoverSendingToUnknown();
    if (this.recoveredUnknown > 0) o.logger.warn(`啟動時有 ${this.recoveredUnknown} 筆回覆停在 sending，已轉為 unknown`);
    o.store.prune();
    // The daemon lives in the tray for weeks: enforce retention hourly, not just at startup.
    this.pruneTimer = setInterval(() => this.hourly(), 3_600_000);
    this.pruneTimer.unref?.();
    this.rest = new DiscordRest({
      getToken: () => this.secrets?.discord_bot_token ?? null,
      logger: o.logger,
      fetchImpl: o.fetchImpl,
      baseUrl: o.restBaseUrl,
    });
    this.memory = new MemoryManager({ store: o.store, config: o.config, logger: o.logger });
    this.progress = new ProgressManager({
      store: o.store,
      rest: this.rest,
      logger: o.logger,
      getConfig: () => this.cfg,
      getPrivacyKeywords: () => this.secrets?.privacy_keywords ?? [],
      getGuildName: (guildId) => (guildId ? (this.guilds.get(guildId)?.name || null) : null),
      isDiscordReady: () => this.botState() === 'ready',
      scheduleStatus: () => this.scheduleStatus(),
    });
    this.music = new MusicManager({
      logger: o.logger,
      getConfig: () => this.cfg,
      getBotToken: () => this.secrets?.discord_bot_token ?? null,
      getBotUserId: () => this.botUser?.id ?? null,
      getOwnerId: () => this.cfg.trusted_sender_ids[0] ?? null,
      getGuildName: (guildId) => (guildId ? (this.guilds.get(guildId)?.name || null) : null),
      getVoiceStates: () => [...this.voiceStates.values()].map((v) => ({ ...v })),
      sendVoiceState: (payload) => this.gateway?.sendVoiceState(payload) ?? false,
      onState: (state) => {
        this.o.emit('music_state', state);
        this.theater.onMusicState(state);
      },
      scheduleStatus: () => this.scheduleStatus(),
      command: o.musicEngineCommand,
      spawnImpl: o.musicEngineSpawn,
      binDir: o.musicBinDir,
    });
    this.theater = new TheaterClient({
      logger: o.logger,
      getConfig: () => this.cfg.theater,
      getToken: () => this.secrets?.theater_token ?? null,
      now: () => this.music.theaterNow(),
      source: (id, format) => this.music.theaterSource(id, format),
      onChange: () => this.scheduleStatus(),
      fetchImpl: o.fetchImpl,
      createSocket: o.theaterSocket,
    });
    this.replies = new ReplyService(o.store, this.rest, o.logger, {
      onChange: () => this.scheduleStatus(),
      onUnknown: (rec) =>
        this.notify('warn', '有一則回覆狀態不明', `訊息 ${rec.source_message_id} 第 ${rec.chunk_index + 1} 段送出結果不明，MuseCord 不會自動重送。請到「紀錄」頁確認後手動處理。`),
      checkPrivacy: (inbound, content) => this.checkOutboundPrivacy(inbound, content),
      onPrivacyBlocked: (inbound, category) => this.onPrivacyBlocked(inbound, category),
      beforeReply: async (sourceId) => {
        await this.progress.beforeFinalReply(sourceId);
      },
      finalReplyMode: () => this.cfg.progress.final_reply_mode,
      onSettled: (sourceId, status) => {
        if (status === 'sent') this.progress.complete(sourceId);
        else void this.progress.replyFailed(sourceId, status).catch(() => undefined);
      },
    });
    this.api = new LocalApi({
      getApiToken: () => this.secrets?.local_api_token ?? null,
      health: () => this.health(),
      reply: (id, content) => {
        o.store.deleteFileRequest(id);
        return this.replies.reply(id, content);
      },
      typing: async (id) => {
        const inbound = o.store.getInbound(id);
        if (!inbound) return false;
        await this.rest.triggerTyping(inbound.channel_id);
        return true;
      },
      music: (action, body) => this.handleMusicApi(action, body),
      logger: o.logger,
    });
    this.adapter = this.buildAdapter(o.config.get());
    this.relay = new RelayClient({
      store: o.store,
      logger: o.logger,
      fetchImpl: o.fetchImpl,
      getUrl: () => this.cfg.relay.url,
      getToken: () => this.secrets?.relay_daemon_token ?? null,
      isActive: () => this.cfg.muse.kind === 'relay',
      onRejected: (id) => {
        this.o.logger.warn('訊息過大，中繼拒收', { id });
        o.store.deleteFileRequest(id);
        void this.replies.reply(id, '⚠️ 這則訊息太長（加上人設後超過中繼上限），Muse 沒有收到。請縮短後再試一次。').catch(() => undefined);
      },
      getIntervalMs: () => this.cfg.relay.poll_interval_ms,
      friendEnabled: () => this.cfg.relay.fallback.enabled,
      filesEnabled: () => ((f) => f.enabled || f.receive || f.storage)(this.cfg.relay.files),
      onFiles: (id, content, files, memoryProposals, via) => {
        if (via === undefined || via === 'solo') this.keepMemoryProposals(id, memoryProposals);
        this.files.accept(id, content, files, via);
      },
      onReply: async (id, content, toolCalls, memoryProposals, via) => {
        o.store.deleteFileRequest(id); // answered without files
        if (via === 'friend' || via === 'collab') {
          // Holds someone else's words: text only, clearly labelled, and through the same privacy gate.
          await this.deliverMuseResult(id, this.labelled(content, via));
          return;
        }
        this.keepMemoryProposals(id, memoryProposals);
        await this.deliverMuseResult(id, this.labelled(content, via), toolCalls);
      },
      onPrivate: async (id, content, via) => {
        const inbound = o.store.getInbound(id);
        if (!inbound?.storage_mode) {
          this.o.logger.warn('收到不該私訊的文字，不傳送', { source_message_id: id });
          o.store.deleteFileRequest(id);
          if (inbound) await this.progress.ack(id);
          return;
        }
        const usable = content.trim() !== '' && (via === undefined || via === 'collab' || via === 'solo');
        const text = usable ? this.labelled(content, via) : content;
        // Already private: an ordinary reply.
        if (inbound.is_dm && usable) await this.deliverMuseResult(id, text);
        else this.files.acceptText(id, text, usable);
      },
      onTyping: async (id) => {
        const inbound = o.store.getInbound(id);
        if (inbound) await this.rest.triggerTyping(inbound.channel_id);
      },
      onPushed: (ids) => {
        for (const id of ids) {
          if (this.progress.hasTask(id)) this.progress.setStage(id, 'relayed');
        }
      },
      onProgress: (id, stage, label) => {
        if (!this.progress.hasTask(id)) return;
        if (stage === 'claimed' || stage === 'thinking' || stage === 'searching' || stage === 'drafting' || stage === 'making_file') {
          this.progress.setStage(id, stage, label);
        } else if (stage === 'handover' || stage === 'consulting') this.progress.setStage(id, stage);
        else if (stage === 'handback') this.progress.setStage(id, 'relayed');
      },
      onAck: async (id) => {
        o.store.deleteFileRequest(id);
        await this.progress.ack(id);
      },
      onExpired: async (id) => {
        o.store.deleteFileRequest(id);
        await this.progress.expire(id);
      },
      onAdminResult: (id, result) => this.handleMemoryAdminResult(id, result),
      onStatus: () => this.scheduleStatus(),
    });
    this.files = new FileDeliveryService({
      store: o.store,
      rest: this.rest,
      relay: this.relay,
      progress: this.progress,
      logger: o.logger,
      isAllowed: (inbound, privateText) => this.mayReceive(inbound, privateText),
      approveAll: () => this.cfg.relay.files.guest_approval,
      getApprover: () => this.cfg.trusted_sender_ids[0] ?? null,
      getFriendName: () => this.cfg.relay.fallback.friend_name,
      hasBotToken: () => !!this.secrets?.discord_bot_token,
      checkPrivacy: (text, guest) => {
        // For someone else everything is checked, whatever the switch for built-in checks says.
        const r = guest
          ? scanPrivacy(this.withoutOwnLinks(text), { keywords: this.secrets?.privacy_keywords ?? [], builtinPiiBlock: true, personalPiiBlock: true, customKeywords: true })
          : scanPrivacy(this.withoutOwnLinks(text), this.privacyScanOptions('dm', null, 'owner').options);
        return r.blocked ? r.category : null;
      },
      storageOn: () => this.storageOn(),
      guestStorageOn: () => this.storageOn() && this.cfg.relay.files.guest_storage,
      blockedText: () => this.cfg.privacy.blocked_placeholder_text,
      scanFiles: o.scanFiles ?? scanFiles,
      getKeywords: () => this.secrets?.privacy_keywords ?? [],
      onBlocked: (id, category, privateText) => (privateText
        ? this.countPrivacyBlock(id, category, '已攔截一則可能含有私人資訊的私訊', '訊息沒有送出，也沒有保留內容。')
        : this.countPrivacyBlock(id, category, '已攔截一份可能含有私人資訊的檔案', '檔案沒有送出，也沒有保留檔名。')),
      onApprovalNeeded: () => this.notify('info', '有一份檔案等你確認', '請到 Discord 的 MuseCord 私訊查看。'),
      onChange: () => this.scheduleStatus(),
      retryMs: o.fileRetryMs,
      scanLimits: o.fileScanLimits,
    });
    this.attachmentPrints = new AttachmentFingerprints({
      fetchImpl: o.fetchImpl ?? fetch,
      logger: o.logger,
      retryMs: o.fileRetryMs,
      isOn: () => this.storageOn(),
      pending: {
        add: (attachments, since) => o.store.addPendingFingerprints(attachments, since),
        list: () => o.store.pendingFingerprints(),
        remove: (id) => o.store.dropPendingFingerprints(id),
        clear: () => o.store.dropPendingFingerprints(),
      },
      save: (sha256, since) => {
        if (!this.closed && this.storageOn()) o.store.claimFingerprints([sha256], OWNER_PERSON, since);
      },
    });
  }

  // ------------------------------------------------------------------ helpers
  private get cfg(): Config {
    return this.o.config.get();
  }

  private buildAdapter(c: Config): MuseAdapter {
    return createAdapter(c.muse, () => this.secrets?.muse_api_key ?? null, this.o.logger, this.o.fetchImpl);
  }

  private notify(level: 'info' | 'warn' | 'error', title: string, body: string) {
    this.o.emit('notify', { level, title, body });
  }

  private cleanPrivacyKeywords(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const v of raw) {
      if (typeof v !== 'string') continue;
      const k = v.trim();
      if (k.length < 2 || k.length > 100 || out.includes(k)) continue;
      out.push(k);
      if (out.length >= 200) break;
    }
    return out;
  }

  private registerSecrets(): void {
    const s = this.secrets;
    if (!s) return;
    registerSecret(s.discord_bot_token);
    registerSecret(s.local_api_token);
    registerSecret(s.muse_api_key);
    registerSecret(s.relay_daemon_token);
    registerSecret(s.theater_token);
    setPrivacyKeywords(s.privacy_keywords);
  }

  private privacyScanOptions(
    visibility: 'dm' | 'guild_channel' | null,
    guildId: string | null,
    trustScope?: 'owner' | 'friend' | 'public',
  ) {
    const c = this.cfg;
    // Mandatory (SPEC v3.2 §2.1): the only exemption is the Owner's own message in a private guild.
    const protectedGuild =
      visibility === 'guild_channel' &&
      !!guildId &&
      (!c.privacy.private_guild_ids.includes(guildId) || trustScope !== 'owner');
    return {
      protectedGuild,
      options: {
        keywords: this.secrets?.privacy_keywords ?? [],
        builtinPiiBlock: c.privacy.builtin_pii_block,
        personalPiiBlock: protectedGuild && c.privacy.builtin_pii_block,
        customKeywords: protectedGuild,
      },
    };
  }

  /** Links MuseCord itself adds hold Discord IDs, which can pass for card numbers (about one in ten does). */
  private withoutOwnLinks(content: string): string {
    let out = content;
    if (this.botUser?.id) out = out.replaceAll(musicInviteUrl(this.botUser.id), ' ');
    const app = this.cfg.theater.app_id;
    if (app) out = out.replace(new RegExp(`https://discord\\.com/activities/${app}\\?custom_id=[a-f0-9]{32}(?![a-z0-9])`, 'g'), ' ');
    return out;
  }

  private checkOutboundPrivacy(
    inbound: { is_dm: boolean; guild_id: string | null; trust_scope?: 'owner' | 'friend' | 'public' },
    content: string,
  ) {
    const { options } = this.privacyScanOptions(inbound.is_dm ? 'dm' : 'guild_channel', inbound.guild_id, inbound.trust_scope);
    const search = scanPrivacy(this.withoutOwnLinks(content), options);
    return search.blocked ? { block: true as const, category: search.category } : { block: false as const };
  }

  private countPrivacyBlock(sourceId: string, category: string, title: string, body: string) {
    this.counters.privacy_blocked++;
    // Only metadata is ever logged: never the keyword, matched text or reply content.
    this.o.logger.warn('回覆已由隱私閘門攔截', { source_message_id: sourceId, category });
    if (this.cfg.privacy.notify_tray_on_block) this.notify('warn', title, body);
    this.scheduleStatus();
  }

  private async onPrivacyBlocked(
    inbound: { source_message_id: string; is_dm: boolean; guild_id: string | null },
    category: PrivacyCategory,
  ) {
    this.countPrivacyBlock(inbound.source_message_id, category, '已攔截一則含受保護資訊的公開回覆', '已自動改為安全提示，未顯示原文。');
    try {
      return await this.progress.block(inbound.source_message_id, this.cfg.privacy.blocked_placeholder_text);
    } catch (err) {
      this.o.logger.warn('發送隱私安全提示失敗', { source_message_id: inbound.source_message_id, reason: (err as Error).name });
      this.progress.complete(inbound.source_message_id);
      return { replyMessageId: null, httpStatus: null };
    }
  }

  /** Who took part in a `!協作` answer, or answered in the Owner's place. */
  private labelled(content: string, via?: string): string {
    const friend = this.cfg.relay.fallback.friend_name;
    if (via === 'friend') return `（由${friend}的 Muse 代答）\n${content}`;
    if (via === 'collab') return `（和${friend}的 Muse 一起回答）\n${content}`;
    return via === 'solo' && content.trim() ? `（${friend}的 Muse 沒有回應，以下是單獨回答）\n${content}` : content;
  }

  /** Public for tests: what a program that runs for weeks has to do now and then. */
  hourly(): void {
    try {
      this.o.store.prune();
      if (this.secrets) this.attachmentPrints.resume();
    } catch (err) {
      this.o.logger.warn('清理過期資料失敗', err);
    }
  }

  private storageOn(): boolean {
    return this.cfg.muse.kind === 'relay' && this.cfg.relay.files.storage;
  }

  /** Memories Muse suggested along with a relay reply; the memory policy decides whether they are kept. */
  private keepMemoryProposals(sourceId: string, proposals?: Array<{ content: string; scope_hint?: string }>) {
    const inbound = this.o.store.getInbound(sourceId);
    if (!inbound || !proposals?.length) return;
    const policy = this.memory.buildPolicy({
      trustScope: inbound.trust_scope,
      visibility: inbound.is_dm ? 'dm' : 'guild_channel',
      guildId: inbound.guild_id,
    });
    const added = this.memory.proposeFromAi({ trustScope: inbound.trust_scope, allowWrite: policy.allowWrite }, proposals);
    if (added.length) this.scheduleStatus();
  }

  private requireBootstrap() {
    if (!this.secrets) throw new IpcError('not_bootstrapped', '請先送出 bootstrap');
  }

  private scheduleStatus() {
    if (this.closed) return;
    const throttle = this.o.statusThrottleMs ?? 500;
    const since = Date.now() - this.lastStatusAt;
    const fire = () => {
      this.statusTimer = null;
      this.lastStatusAt = Date.now();
      this.o.emit('status', this.status());
    };
    if (this.statusTimer) return;
    if (since >= throttle) fire();
    else this.statusTimer = setTimeout(fire, throttle - since);
  }

  private botState(): BotState {
    if (this.fatal) return 'fatal';
    if (this.preflight) return 'connecting';
    const s: GatewayStatus = this.gateway?.state ?? 'stopped';
    return s;
  }

  private missingConfig(): string[] {
    const c = this.cfg;
    const missing: string[] = [];
    if (!this.secrets?.discord_bot_token) missing.push('Bot Token');
    if (c.allowed_guild_ids.length === 0) missing.push('伺服器 ID');
    if (c.trusted_sender_ids.length === 0) missing.push('你的 Discord User ID（Trusted Sender）');
    return missing;
  }

  private targetGuildReady(): boolean {
    return this.cfg.allowed_guild_ids.some((id) => this.guilds.get(id)?.ready === true);
  }

  private joinedGuildsStatus() {
    const c = this.cfg;
    const allowed = new Set(c.allowed_guild_ids);
    const priv = new Set(c.privacy.private_guild_ids);
    return [...this.guilds.entries()]
      .map(([id, g]) => ({
        id,
        name: g.name || id,
        ready: g.ready,
        allowed: allowed.has(id),
        is_private: priv.has(id),
        member_count: g.member_count ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  private setCategories(guildId: string, channels: unknown[]) {
    this.dropCategories(guildId);
    for (const ch of channels) this.trackCategory(guildId, ch);
  }

  private trackCategory(guildId: string, ch: any) {
    if (ch?.type !== 4 || typeof ch.id !== 'string') return;
    this.categories.set(ch.id, { guild_id: guildId, name: typeof ch.name === 'string' ? ch.name : '' });
  }

  private dropCategories(guildId: string) {
    for (const [id, c] of this.categories) if (c.guild_id === guildId) this.categories.delete(id);
  }

  /** RESUME brings no GUILD_CREATE. Only feeds UI hints, so failures are not fatal. */
  private async loadCategories(guildId: string, stale: () => boolean) {
    try {
      const channels = await this.rest.get<unknown>(`/guilds/${guildId}/channels`, 0);
      if (stale() || !this.guilds.has(guildId) || !Array.isArray(channels)) return;
      this.setCategories(guildId, channels);
      this.scheduleStatus();
    } catch (err) {
      if (!stale()) this.o.logger.debug('取得頻道類別失敗，略過誤填提示', err);
    }
  }

  health() {
    return {
      status: 'ok',
      gateway_ready: this.botState() === 'ready',
      target_guild_ready: this.targetGuildReady(),
      guild_count: this.guilds.size,
      music_status: this.musicStatus(),
    };
  }

  status() {
    const c = this.cfg;
    const counts = this.o.store.countByStatus();
    return {
      daemon_version: DAEMON_VERSION,
      bot: this.botState(),
      fatal: this.fatal,
      latency_ms: this.latency,
      guild_count: this.guilds.size,
      target_guild_ready: this.targetGuildReady(),
      bot_user: this.botUser,
      configured: {
        has_token: !!this.secrets?.discord_bot_token,
        has_guild: c.allowed_guild_ids.length > 0,
        has_trusted_sender: c.trusted_sender_ids.length > 0,
      },
      muse: { kind: c.muse.kind, ok: this.museHealth.ok, detail: this.museHealth.detail },
      api: { port: this.api.boundPort },
      counters: {
        accepted: this.counters.accepted,
        dropped: this.counters.dropped,
        replies_sent: counts.sent,
        unknown_pending: counts.unknown,
        failed: counts.failed,
        rate_limited: this.counters.rate_limited,
        privacy_blocked: this.counters.privacy_blocked,
        accepted_by_scope: { ...this.acceptedByScope },
      },
      persona: ((p) => (p ? { id: p.id, name: p.name, emoji: p.emoji } : null))(this.activePersona()),
      relay: this.relay.status(),
      joined_guilds: this.joinedGuildsStatus(),
      channel_categories: [...this.categories].map(([id, c]) => ({ id, ...c })),
      active_tasks: this.progress.activeTasks(),
      memory: this.memory.status(),
      busy:
        this.running > 0 ||
        this.queue.length > 0 ||
        counts.queued + counts.sending > 0 ||
        this.files.active ||
        (c.muse.kind === 'relay' && this.o.store.relayPendingCount() > 0),
      music_status: this.musicStatus(),
      theater: this.theater.status(),
    };
  }

  // ------------------------------------------------------------------ IPC methods
  async bootstrap(params: Record<string, unknown>) {
    if (this.secrets) throw new IpcError('invalid_params', '已經 bootstrap 過了；請改用 secrets.update');
    const s = params.secrets;
    if (!isObj(s) || typeof s.local_api_token !== 'string' || s.local_api_token.length < 32) {
      throw new IpcError('invalid_params', 'bootstrap 需要 secrets.local_api_token（至少 32 字元）');
    }
    this.secrets = {
      local_api_token: s.local_api_token,
      discord_bot_token: typeof s.discord_bot_token === 'string' && s.discord_bot_token ? s.discord_bot_token : null,
      muse_api_key: typeof s.muse_api_key === 'string' && s.muse_api_key ? s.muse_api_key : null,
      relay_daemon_token: typeof s.relay_daemon_token === 'string' && s.relay_daemon_token ? s.relay_daemon_token : null,
      theater_token: typeof s.theater_token === 'string' && s.theater_token ? s.theater_token : null,
      privacy_keywords: this.cleanPrivacyKeywords(s.privacy_keywords),
    };
    this.registerSecrets();
    this.files.resume();
    this.attachmentPrints.resume();
    this.relay.start();
    this.music.sync();

    await this.startApi(this.cfg.api.port);
    if (this.recoveredUnknown > 0) {
      this.notify('warn', '有回覆狀態不明', `上次關閉時有 ${this.recoveredUnknown} 則回覆尚未確認是否送達，已標記為 unknown，請到「紀錄」頁處理。`);
    }
    void this.museHealthCheck();
    if (this.secrets.discord_bot_token) void this.replies.resumeQueued().catch((e) => this.o.logger.error('續送 queued 回覆失敗', e));
    if (this.cfg.autostart_bot && this.missingConfig().length === 0) this.startBot();
    this.scheduleStatus();
    return { ok: true, version: DAEMON_VERSION };
  }

  async updateSecrets(params: Record<string, unknown>) {
    this.requireBootstrap();
    const s = params.secrets;
    if (!isObj(s)) throw new IpcError('invalid_params', '需要 secrets 物件');
    const cur = this.secrets!;
    const oldToken = cur.discord_bot_token;
    if ('discord_bot_token' in s) cur.discord_bot_token = typeof s.discord_bot_token === 'string' && s.discord_bot_token ? s.discord_bot_token : null;
    if ('muse_api_key' in s) cur.muse_api_key = typeof s.muse_api_key === 'string' && s.muse_api_key ? s.muse_api_key : null;
    if ('relay_daemon_token' in s) {
      cur.relay_daemon_token = typeof s.relay_daemon_token === 'string' && s.relay_daemon_token ? s.relay_daemon_token : null;
      this.relay.kick();
    }
    if ('theater_token' in s) cur.theater_token = typeof s.theater_token === 'string' && s.theater_token ? s.theater_token : null;
    if ('local_api_token' in s) {
      if (typeof s.local_api_token !== 'string' || s.local_api_token.length < 32) throw new IpcError('invalid_params', 'local_api_token 至少 32 字元');
      cur.local_api_token = s.local_api_token;
    }
    if ('privacy_keywords' in s) {
      cur.privacy_keywords = this.cleanPrivacyKeywords(s.privacy_keywords);
    }
    this.registerSecrets();
    if (cur.discord_bot_token !== oldToken) {
      this.fatal = null;
      const wasRunning = !!this.starting || (this.gateway && this.botState() !== 'stopped');
      if (wasRunning) {
        this.stopBot();
        if (cur.discord_bot_token) this.startBot();
      }
    }
    if (this.secrets) this.music.sync();
    this.theater.reconfigure();
    this.files.settingsChanged();
    void this.museHealthCheck();
    this.scheduleStatus();
    return { ok: true };
  }

  getConfig() {
    return this.cfg;
  }

  async setConfig(params: Record<string, unknown>) {
    const before = this.cfg;
    let next: Config;
    try {
      next = this.o.config.set(params.config);
    } catch (err) {
      if (err instanceof ConfigError) throw new IpcError('invalid_params', err.message);
      throw err;
    }
    if (JSON.stringify(before.muse) !== JSON.stringify(next.muse)) {
      this.adapter = this.buildAdapter(next);
      this.museHealth = { ok: null, detail: null };
      void this.museHealthCheck();
    }
    if (JSON.stringify(before.relay) !== JSON.stringify(next.relay) || before.muse.kind !== next.muse.kind) {
      this.relay.recheckWorker();
      this.relay.kick();
    }
    if (this.secrets) this.files.settingsChanged();
    if (this.secrets) this.music.sync();
    if (JSON.stringify(before.theater) !== JSON.stringify(next.theater)) this.theater.reconfigure();
    if (this.secrets && before.api.port !== next.api.port) {
      await this.api.close();
      await this.startApi(next.api.port);
    }
    this.scheduleStatus();
    return next;
  }

  /**
   * Validate config and kick off the connection in the background. Returns immediately so the shell's
   * IPC timeouts (bootstrap 15s, bot.start 20s) never depend on network latency or retries.
   */
  startBot() {
    this.requireBootstrap();
    const missing = this.missingConfig();
    if (missing.length) throw new IpcError('not_configured', `尚未完成設定：${missing.join('、')}`);
    if (this.starting || (this.gateway && !['stopped', 'fatal'].includes(this.gateway.state))) return { ok: true };
    this.fatal = null;
    this.preflight = true;
    this.scheduleStatus();
    const p: Promise<void> = this.connectBot()
      .catch((err) => this.o.logger.error('啟動 Bot 失敗', err))
      .finally(() => {
        if (this.starting === p) this.starting = null; // a newer start may own the slot
      });
    this.starting = p;
    return { ok: true };
  }

  private async connectBot(): Promise<void> {
    const gen = ++this.startGen;
    const stale = () => gen !== this.startGen || this.closed; // bot.stop / shutdown during preflight

    // 1) Validate the token and learn our own user id. This must happen before connecting: after a
    //    crash the gateway RESUMEs, and Discord replays missed MESSAGE_CREATEs *before* RESUMED without
    //    ever re-sending READY — the trust filter needs botUser for those replayed messages.
    try {
      const me = await this.rest.get<{ id?: string; username?: string }>('/users/@me', 2);
      if (stale()) return;
      if (typeof me.id === 'string') this.botUser = { id: me.id, username: String(me.username ?? '') };
    } catch (err) {
      if (stale()) return;
      if (err instanceof TokenRejectedError) {
        this.preflight = false;
        this.setFatal(4004, FATAL_CLOSE_CODES[4004]);
        return;
      }
      this.o.logger.warn('取得 Bot 使用者資訊失敗', err);
    }

    // 2) If we will RESUME, READY/GUILD_CREATE will not arrive: learn guild membership via REST.
    //    If that is not possible, drop the session so a fresh IDENTIFY delivers READY.
    const saved = this.o.store.getGatewayState();
    if (saved.session_id && saved.last_seq !== null) {
      let resumable = false;
      if (this.botUser) {
        try {
          const guilds = await this.rest.get<Array<{ id?: string; name?: string }>>('/users/@me/guilds', 2);
          if (stale()) return;
          this.guilds.clear();
          for (const g of Array.isArray(guilds) ? guilds : []) {
            if (typeof g.id === 'string') this.guilds.set(g.id, { name: typeof g.name === 'string' ? g.name : '', ready: true });
          }
          this.categories.clear();
          for (const id of this.cfg.allowed_guild_ids) if (this.guilds.has(id)) void this.loadCategories(id, stale);
          resumable = true;
        } catch (err) {
          if (stale()) return;
          this.o.logger.warn('取得伺服器清單失敗，改用完整 IDENTIFY', err);
        }
      }
      if (!resumable) this.o.store.saveGatewayState({ session_id: null, resume_gateway_url: null, last_seq: null });
    }

    // 3) Gateway URL (falls back to the default on failure).
    let gatewayUrl: string | undefined;
    try {
      const info = await this.rest.get<{ url?: string }>('/gateway/bot', 2);
      if (typeof info.url === 'string' && info.url.startsWith('wss://')) gatewayUrl = info.url;
    } catch (err) {
      if (stale()) return;
      if (err instanceof TokenRejectedError) {
        this.preflight = false;
        this.setFatal(4004, FATAL_CLOSE_CODES[4004]);
        return;
      }
      this.o.logger.warn('取得 Gateway URL 失敗，改用預設值', err);
    }
    if (stale()) return;
    this.preflight = false;
    const gw = new GatewayClient({
      token: this.secrets!.discord_bot_token!,
      logger: this.o.logger,
      store: { load: () => this.o.store.getGatewayState(), save: (s) => this.o.store.saveGatewayState(s) },
      gatewayUrl,
      createSocket: this.o.createSocket,
    });
    gw.on('status', () => this.scheduleStatus());
    gw.on('latency', (ms: number) => {
      this.latency = ms;
      this.scheduleStatus();
    });
    // The client has already stopped itself; just surface it (never call back into the client here).
    gw.on('fatal', ({ code, message }: { code: number; message: string }) => this.reportFatal(code, message));
    gw.on('ready', (d: any) => this.onReady(d));
    gw.on('dispatch', (t: string, d: any) => this.onDispatch(t, d));
    this.gateway = gw;
    gw.start();
  }

  stopBot() {
    this.requireBootstrap();
    this.startGen++; // cancels an in-flight preflight
    this.starting = null;
    this.gateway?.stop();
    this.gateway?.removeAllListeners();
    this.gateway = null;
    this.preflight = false;
    this.fatal = null;
    this.latency = null;
    this.guilds.clear();
    this.categories.clear();
    this.botUser = null;
    this.voiceStates.clear();
    void this.music.action('stop').catch(() => undefined);
    for (const ac of this.inflight) ac.abort();
    this.progress.reset();
    this.scheduleStatus();
    return { ok: true };
  }

  restartBot() {
    this.stopBot();
    return this.startBot();
  }

  async museTest() {
    this.requireBootstrap();
    if (this.cfg.muse.kind === 'relay') return this.relay.test();
    const started = Date.now();
    const input: MuseInboundMessage = {
      messageId: '0',
      channelId: '0',
      guildId: null,
      authorId: this.cfg.trusted_sender_ids[0] ?? '0',
      authorDisplayName: 'MuseCord',
      isDM: true,
      trustScope: 'owner',
      conversationKey: 'owner',
      content: '這是 MuseCord 的連線測試訊息，請簡短回覆。',
      timestamp: new Date().toISOString(),
      persona: this.personaForAi(),
      visibility: 'dm',
      privacyContext: { redactPersonalInfo: false, reason: 'dm' },
      memoryPolicy: { allowRead: true, allowWrite: true, writeMode: this.cfg.memory.write_policy, injectEntries: [] },
    };
    try {
      const r = await this.adapter.send(input, AbortSignal.timeout(this.cfg.muse.timeout_ms + 1000));
      const detail = r.deferred ? 'Muse 已接受（非同步回覆模式）' : `回覆：${r.text.slice(0, 80)}`;
      this.museHealth = { ok: true, detail };
      return { ok: true, detail, latency_ms: Date.now() - started };
    } catch (err) {
      const detail = err instanceof MuseError ? err.message : '測試失敗';
      this.museHealth = { ok: false, detail };
      return { ok: false, detail, latency_ms: Date.now() - started };
    } finally {
      this.scheduleStatus();
    }
  }

  auditList(params: Record<string, unknown>) {
    const limit = Math.min(500, Math.max(1, Number.isInteger(params.limit) ? (params.limit as number) : 100));
    const status = params.status;
    if (status !== undefined && !REPLY_STATUSES.includes(status as ReplyStatus)) throw new IpcError('invalid_params', 'status 無效');
    return {
      records: this.o.store.listAudit(limit, status as ReplyStatus | undefined),
      file_deliveries: this.o.store.listFileDeliveries(limit),
    };
  }

  async auditResolve(params: Record<string, unknown>) {
    this.requireBootstrap();
    const { source_message_id: id, chunk_index: idx, action } = params;
    if (typeof id !== 'string' || !Number.isInteger(idx) || (action !== 'mark_handled' && action !== 'retry')) {
      throw new IpcError('invalid_params', '需要 source_message_id、chunk_index 與 action（mark_handled / retry）');
    }
    try {
      const rec = await this.replies.resolve(id, idx as number, action);
      const { content: _c, nonce: _n, sent_at: _s, ...rest } = rec;
      return {
        ok: true,
        record: { ...rest, duration_ms: rec.sent_at ? Date.parse(rec.sent_at) - Date.parse(rec.created_at) : null },
      };
    } catch (err) {
      if (err instanceof ResolveError) throw new IpcError('invalid_params', err.message);
      throw err;
    }
  }

  async shutdown() {
    if (this.closed) return;
    this.closed = true;
    this.startGen++;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.progress.dispose();
    this.theater.stop();
    await this.music.shutdown();
    for (const ac of this.inflight) ac.abort();
    this.attachmentPrints.stop();
    const filesStopped = this.files.stop(); // before the relay, whose stop aborts a running download
    this.relay.stop();
    this.gateway?.stop();
    this.gateway = null;
    await this.api.close();
    // Let an in-flight Discord POST record its outcome before the caller closes SQLite.
    await Promise.all([this.replies.waitIdle(3000), filesStopped]);
    try { fs.rmSync(path.join(this.o.dataDir, 'runtime.json'), { force: true }); } catch { /* ignore */ }
  }

  // ------------------------------------------------------------------ internals
  private async startApi(port: number) {
    let bound: number;
    try {
      bound = await this.api.listen(port);
    } catch (err) {
      if (port === 0) throw err;
      this.o.logger.warn(`本機 API 埠 ${port} 無法使用，改用隨機埠`, err);
      this.notify('warn', '本機 API 埠被占用', `埠 ${port} 無法使用，已改用隨機埠。`);
      bound = await this.api.listen(0);
    }
    const runtime = { api_port: bound, pid: process.pid, started_at: new Date().toISOString() };
    const file = path.join(this.o.dataDir, 'runtime.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify(runtime, null, 2));
    fs.renameSync(file + '.tmp', file);
    this.o.logger.info(`本機 API 監聽 127.0.0.1:${bound}`);
  }

  private async museHealthCheck() {
    try {
      const h = await this.adapter.healthCheck();
      // Only overwrite a real test result when config itself is broken.
      if (this.museHealth.ok === null || !h.ok) this.museHealth = { ok: h.ok ? null : false, detail: h.detail ?? null };
    } catch { /* ignore */ }
    this.scheduleStatus();
  }

  /** Fatal detected outside the gateway client (e.g. REST says the token is invalid). */
  private setFatal(code: number | string, message: string) {
    this.gateway?.failFatal();
    this.reportFatal(code, message);
  }

  private reportFatal(code: number | string, message: string) {
    this.fatal = { code, message };
    this.notify('error', 'Discord 連線已停止', message);
    this.scheduleStatus();
  }

  private onReady(d: any) {
    this.botUser = d?.user ? { id: String(d.user.id), username: String(d.user.username ?? '') } : null;
    this.guilds.clear();
    this.categories.clear();
    this.voiceStates.clear();
    for (const g of Array.isArray(d?.guilds) ? d.guilds : []) {
      this.guilds.set(String(g.id), {
        name: typeof g.name === 'string' ? g.name : '',
        ready: g.unavailable !== true,
      });
    }
    // The engine needs bot_user_id (from READY) to filter voice handshake events.
    this.music.sync();
    // Notify music-engine after fresh IDENTIFY so any active voice session re-sends op 4.
    this.music.onGatewaySessionReset();
    this.scheduleStatus();
  }

  private onDispatch(t: string, d: any) {
    switch (t) {
      case 'GUILD_CREATE': {
        const id = String(d?.id);
        this.guilds.set(id, {
          name: typeof d?.name === 'string' ? d.name : (this.guilds.get(id)?.name ?? ''),
          ready: true,
          ...(Number.isInteger(d?.member_count) ? { member_count: d.member_count as number } : {}),
        });
        if (Array.isArray(d?.channels)) this.setCategories(id, d.channels);
        if (Array.isArray(d?.voice_states)) {
          const botByUser = new Map<string, boolean>();
          if (Array.isArray(d?.members)) {
            for (const m of d.members) {
              const uid = typeof m?.user?.id === 'string' ? m.user.id : null;
              if (uid) botByUser.set(uid, m?.user?.bot === true);
            }
          }
          for (const key of [...this.voiceStates.keys()]) {
            if (key.startsWith(`${id}:`)) this.voiceStates.delete(key);
          }
          for (const vs of d.voice_states) {
            const uid = typeof vs?.user_id === 'string' ? vs.user_id : null;
            const cid = typeof vs?.channel_id === 'string' && vs.channel_id ? vs.channel_id : null;
            if (!uid || !cid) continue;
            this.voiceStates.set(`${id}:${uid}`, {
              guild_id: id,
              channel_id: cid,
              user_id: uid,
              bot: vs?.member?.user?.bot === true || vs?.bot === true || botByUser.get(uid) === true || uid === this.botUser?.id,
              session_id: typeof vs?.session_id === 'string' ? vs.session_id : null,
              self_mute: vs?.self_mute === true,
              self_deaf: vs?.self_deaf === true,
            });
          }
          this.music.pushVoiceSnapshot();
        }
        if (!this.cfg.allowed_guild_ids.includes(id) && !this.warnedGuilds.has(id)) {
          this.warnedGuilds.add(id);
          this.o.logger.warn('Bot 也在非目標伺服器中，該伺服器的訊息會被忽略', { guild: id });
          this.notify('info', 'Bot 位於其他伺服器', `Bot 也加入了伺服器 ${id}，MuseCord 只會回應設定的目標伺服器，其他伺服器訊息一律忽略。`);
        }
        this.scheduleStatus();
        break;
      }
      case 'GUILD_UPDATE': {
        const id = String(d?.id);
        const existing = this.guilds.get(id);
        if (existing) {
          if (typeof d?.name === 'string') existing.name = d.name;
          this.guilds.set(id, existing);
        } else if (typeof d?.name === 'string') {
          this.guilds.set(id, { name: d.name, ready: true });
        }
        this.scheduleStatus();
        break;
      }
      case 'GUILD_DELETE': {
        const id = String(d?.id);
        if (d?.unavailable === true) {
          const existing = this.guilds.get(id);
          if (existing) this.guilds.set(id, { ...existing, ready: false });
        } else {
          this.guilds.delete(id);
          this.dropCategories(id);
          if (this.cfg.allowed_guild_ids.includes(id)) {
            this.notify('warn', 'Bot 已離開目標伺服器', `Bot 已被移出伺服器 ${id}，請重新邀請。`);
          }
        }
        this.scheduleStatus();
        break;
      }
      case 'CHANNEL_CREATE':
      case 'CHANNEL_UPDATE': {
        if (d?.type !== 4) break;
        this.trackCategory(String(d.guild_id), d);
        this.scheduleStatus();
        break;
      }
      case 'CHANNEL_DELETE': {
        if (this.categories.delete(String(d?.id))) this.scheduleStatus();
        break;
      }
      case 'VOICE_STATE_UPDATE': {
        const guildId = typeof d?.guild_id === 'string' ? d.guild_id : null;
        const userId = typeof d?.user_id === 'string' ? d.user_id : null;
        if (guildId && userId) {
          const key = `${guildId}:${userId}`;
          if (!d.channel_id) {
            this.voiceStates.delete(key);
          } else {
            const prevBot = this.voiceStates.get(key)?.bot;
            const isBot =
              d?.member?.user?.bot === true ||
              d?.bot === true ||
              userId === this.botUser?.id ||
              (d?.member === undefined && prevBot === true);
            this.voiceStates.set(key, {
              guild_id: guildId,
              channel_id: typeof d.channel_id === 'string' ? d.channel_id : null,
              user_id: userId,
              bot: isBot,
              session_id: typeof d.session_id === 'string' ? d.session_id : null,
              self_mute: d.self_mute === true,
              self_deaf: d.self_deaf === true,
            });
          }
        }
        this.onMusicVoiceState(d);
        break;
      }
      case 'VOICE_SERVER_UPDATE': {
        this.onMusicVoiceServer(d);
        break;
      }
      case 'INTERACTION_CREATE':
        this.files.onInteraction(d);
        break;
      case 'MESSAGE_CREATE':
        this.onMessage(d as DiscordMessage);
        break;
    }
  }

  /** Public for tests: run a MESSAGE_CREATE payload through the trust boundary. */
  onMessage(msg: DiscordMessage) {
    const c = this.cfg;
    const decision = evaluateMessage(msg, {
      botUserId: this.botUser?.id ?? null,
      allowedGuildIds: new Set(c.allowed_guild_ids),
      trustedSenderIds: new Set(c.trusted_sender_ids),
      friendIds: c.access.friends.enabled ? new Set(c.access.friends.user_ids) : undefined,
      publicChannelIds: c.access.public_channels.enabled ? new Set(c.access.public_channels.channel_ids) : undefined,
    });
    if (!decision.accept) {
      this.counters.dropped++;
      this.dropReasons[decision.reason] = (this.dropReasons[decision.reason] ?? 0) + 1;
      this.scheduleStatus();
      return; // nothing stored, nothing logged about content
    }
    // Dedupe before rate limiting so a RESUME replay never consumes someone's quota.
    if (this.o.store.getInbound(msg.id)) {
      this.o.logger.info('重複的入站訊息（RESUME 重送），已忽略', { id: msg.id });
      return;
    }
    const rate = this.limiter.take(decision.trustScope, msg.author.id, msg.channel_id, c.access);
    if (!rate.ok) {
      this.counters.rate_limited++;
      this.scheduleStatus();
      return; // silent: no reply, no AI call, nothing stored
    }
    const inserted = this.o.store.insertInbound({
      source_message_id: msg.id,
      channel_id: msg.channel_id,
      guild_id: msg.guild_id ?? null,
      author_id: msg.author.id,
      is_dm: decision.isDM,
      trust_scope: decision.trustScope,
      received_at: new Date().toISOString(),
    });
    if (!inserted) return;
    this.counters.accepted++;
    this.acceptedByScope[decision.trustScope]++;
    this.scheduleStatus();

    const visibility = decision.isDM ? 'dm' : 'guild_channel';
    if (decision.trustScope === 'owner') {
      this.lastOwnerChannelId = msg.channel_id;
      const cmd = parsePersonaCommand(decision.content);
      if (cmd) {
        this.enqueue(() => this.handlePersonaCommand(msg.id, cmd));
        return;
      }
      const memCmd = parseMemoryCommand(decision.content);
      if (memCmd) {
        this.enqueue(() => this.handleMemoryCommand(msg.id, memCmd, { visibility, guildId: msg.guild_id ?? null }));
        return;
      }
    }
    const musicCmd = parseMusicCommand(decision.content);
    if (musicCmd) {
      this.enqueue(() => this.handleMusicCommand(msg.id, musicCmd, decision.trustScope, decision.authorDisplayName));
      return;
    }

    let friendCmd = parseFriendCommand(decision.content);
    const collabTyped = friendCmd?.kind === 'collab';
    // Guests: `!協作` only while the friend's Muse is set up; `!私密` means nothing (they are never handed over).
    if (decision.trustScope !== 'owner' && (friendCmd?.kind !== 'collab' || !c.relay.fallback.enabled)) friendCmd = null;
    if (friendCmd) {
      const closed = decision.trustScope !== 'owner' && !c.relay.fallback.collab_guests;
      const problem = closed ? '⚠️ `!協作` 目前只開放給 Bot 的主人使用。' : this.friendCommandProblem(friendCmd, msg);
      if (problem) {
        this.enqueue(async () => void (await this.replies.reply(msg.id, problem)));
        return;
      }
      decision.content = friendCmd.text;
    }

    const { images, files, notices } = this.pickAttachments(msg, decision.trustScope);
    if (!decision.content && images.length + files.length === 0) {
      const reason = notices.join('；') || '沒有可以查看的圖片';
      this.enqueue(async () => void (await this.replies.reply(msg.id, `⚠️ ${reason}。`)));
      return;
    }
    let content = decision.content || (files.length ? FILE_ONLY_PROMPT : IMAGE_ONLY_PROMPT);
    if (notices.length) content += `\n\n（MuseCord 註記：${notices.join('；')}。請在回覆中告訴對方。）`;

    const privacyContext = drawPrivacyContext(
      visibility,
      msg.guild_id ?? null,
      decision.trustScope,
      c.privacy.private_guild_ids,
    );
    const memoryPolicy = this.memory.buildPolicy({ trustScope: decision.trustScope, visibility, guildId: msg.guild_id ?? null });
    const input: MuseInboundMessage = {
      messageId: msg.id,
      channelId: msg.channel_id,
      guildId: msg.guild_id ?? null,
      authorId: msg.author.id,
      authorDisplayName: decision.authorDisplayName,
      isDM: decision.isDM,
      trustScope: decision.trustScope,
      conversationKey: conversationKey(decision.trustScope, msg.author.id, msg.channel_id),
      content,
      ...(images.length ? { attachments: images } : {}),
      ...(files.length ? { fileAttachments: files } : {}),
      timestamp: msg.timestamp ?? new Date().toISOString(),
      persona: this.personaForAi(),
      visibility,
      privacyContext,
      memoryPolicy,
      ...this.friendTermsFor(friendCmd?.kind ?? null, decision, msg),
      // Guests who type `!協作` while it is switched off are only chatting.
      ...(collabTyped && (!friendCmd || !this.relay.collabFilesSupported) ? {} : this.fileTermsFor(decision.trustScope, msg.author.id)),
    };
    if (decision.trustScope !== 'owner' && input.fileDelivery && !('denied' in input.fileDelivery)) {
      // The Owner is shown this when asked to confirm; deleted as soon as the request is settled.
      const { name, request } = requestSummary(decision.authorDisplayName, decision.content);
      this.o.store.saveFileRequest(msg.id, name, request);
    }
    this.offerStorage(input, friendCmd?.kind === 'collab');
    this.progress.start({
      sourceId: msg.id,
      channelId: msg.channel_id,
      guildId: msg.guild_id ?? null,
      trustScope: decision.trustScope,
      visibility,
      persona: input.persona,
    });
    if (c.muse.kind === 'relay') {
      // Muse picks it up from the Worker; show a typing hint so the sender knows it arrived.
      void this.rest.triggerTyping(input.channelId);
      this.relay.enqueue(input);
      if (decision.trustScope === 'owner' && this.storageOn()) this.attachmentPrints.add([...images, ...files]);
      return;
    }
    this.enqueue(() => this.handleInbound(input));
  }

  /** Images for everyone let in; other files only from the Owner, through a Worker known to pass them on. */
  private pickAttachments(msg: DiscordMessage, trustScope: string) {
    const c = this.cfg;
    if (c.muse.kind !== 'relay' || !c.relay.files.receive || trustScope !== 'owner') return selectImages(msg.attachments);
    const supported = this.relay.receiveSupported;
    if (supported) return selectAttachments(msg.attachments);
    return supported === false ? selectAttachments(msg.attachments, OLD_WORKER_NOTICE) : selectImages(msg.attachments);
  }

  /** Files for this message. For `!協作` the Worker narrows them once the friend's words are in it. */
  private fileTermsFor(trustScope: string, authorId: string): Pick<MuseInboundMessage, 'fileDelivery'> {
    const c = this.cfg;
    const f = c.relay.files;
    if (c.muse.kind !== 'relay' || !f.enabled || !this.relay.filesSupported) return {};
    if (trustScope === 'owner') return { fileDelivery: { ...FILE_TERMS } };
    if (!f.allow_guests || !this.relay.guestFilesSupported) return {};
    const since = new Date(Date.now() - 86_400_000).toISOString();
    const { store } = this.o;
    if (store.countGuestDeliveries(since, authorId) >= f.guest_daily_limit || store.countGuestDeliveries(since) >= GUEST_TOTAL_DAILY) {
      return { fileDelivery: { denied: 'daily_limit' } };
    }
    return { fileDelivery: { ...GUEST_FILE_TERMS } };
  }

  /** Tell Muse which folder this person's files belong in, and remember that it was told. */
  private offerStorage(input: MuseInboundMessage, collab: boolean): void {
    if (!this.storageOn() || !this.relay.storageSupported) return;
    const owner = input.trustScope === 'owner';
    if (!owner && (!this.cfg.relay.files.guest_storage || !input.fileDelivery || 'denied' in input.fileDelivery)) return;
    const { store } = this.o;
    const folder = owner ? OWNER_FOLDER : store.memberArea(input.authorId, () => areaFolder(input.authorId, input.authorDisplayName));
    // With the friend's words in it, a request may only add to the folder.
    input.storage = { folder, mode: collab ? 'save_only' : owner ? 'full' : 'own' };
    store.setStorageMode(input.messageId, input.storage.mode);
  }

  /** IPC files.clear_fingerprints: earlier files are no longer recognised, for good or ill. */
  clearFingerprints() {
    this.attachmentPrints.cancel();
    return { ok: true as const, deleted: this.o.store.clearFingerprints() };
  }

  /** Asked again at every step of a delivery: switches and lists may change while it waits. */
  private mayReceive(inbound: InboundRecord, privateText: boolean): boolean {
    const c = this.cfg;
    if (inbound.trust_scope === 'owner') {
      // A list of stored files is a text: it needs storage, not the switch for sending files.
      return c.trusted_sender_ids.includes(inbound.author_id) && (privateText ? this.storageOn() : c.relay.files.enabled);
    }
    if (!c.relay.files.enabled) return false;
    const { friends, public_channels: pub } = c.access;
    return (
      c.relay.files.allow_guests &&
      !!inbound.guild_id && c.allowed_guild_ids.includes(inbound.guild_id) &&
      ((friends.enabled && friends.user_ids.includes(inbound.author_id)) || (pub.enabled && pub.channel_ids.includes(inbound.channel_id)))
    );
  }

  /** Why `!協作` / `!私密` cannot run as typed, or null when it can. */
  private friendCommandProblem(cmd: FriendCommand, msg: DiscordMessage): string | null {
    const files = !!msg.attachments?.length;
    if (cmd.kind === 'private') return cmd.text || files ? null : '用法：`!私密 <問題>`，這則訊息不會轉給朋友的 Muse。';
    const c = this.cfg;
    if (files) return '⚠️ `!協作` 目前只支援文字，請拿掉附件再試一次。';
    if (!cmd.text) return '用法：`!協作 <問題>`，會先請教朋友的 Muse，再由你的 Muse 整合答案。';
    if (c.muse.kind !== 'relay' || !c.relay.fallback.enabled) return '⚠️ 尚未啟用朋友的 Muse，請到 MuseCord「權限與連線設定 → 朋友的 Muse 代答」設定。';
    if (!this.relay.collabSupported) return '⚠️ 中繼的 Worker 版本太舊，還不能使用 `!協作`。請在 relay/ 目錄重新部署。';
    return null;
  }

  /**
   * Only the Owner's own text messages may go to a friend's Muse, plus guests' `!協作` once opened.
   * DMs need the setting or an explicit `!協作`; `!私密` always keeps a message home.
   */
  private friendTermsFor(
    cmd: FriendCommand['kind'] | null,
    d: { trustScope: string; isDM: boolean },
    msg: DiscordMessage,
  ): Pick<MuseInboundMessage, 'fallback' | 'collab'> {
    const c = this.cfg;
    const f = c.relay.fallback;
    const terms = { wait_seconds: f.wait_seconds, daily_limit: f.daily_limit };
    // Guests share the friend's quota but may only use half of it, so the Owner's backup still works.
    if (cmd === 'collab') return { collab: d.trustScope === 'owner' ? terms : { ...terms, daily_limit: Math.max(1, Math.floor(f.daily_limit / 2)) } };
    if (cmd === 'private') return {};
    if (c.muse.kind !== 'relay' || !f.enabled || !this.relay.friendSupported) return {};
    if (d.trustScope !== 'owner' || (d.isDM && !f.allow_dm) || msg.attachments?.length) return {};
    return { fallback: terms };
  }

  /**
   * Deliver one Muse answer: the privacy gate runs BEFORE any tool call, so a reply that will be
   * blocked (SPEC v3.2 §2.2) never triggers music.play & co.
   */
  private async deliverMuseResult(
    sourceId: string,
    content: string,
    toolCalls?: Array<{ name: string; args: Record<string, unknown> }>,
  ): Promise<void> {
    const inbound = this.o.store.getInbound(sourceId);
    if (inbound && content.trim() && this.checkOutboundPrivacy(inbound, content).block) {
      if (toolCalls?.length) this.o.logger.info('回覆遭隱私閘門攔截，略過音樂工具呼叫', { source_message_id: sourceId, count: toolCalls.length });
      await this.replies.reply(sourceId, content); // ReplyService performs the hard block + safe text
      return;
    }
    let toolRes: { details: string[]; notices: string[]; played?: boolean } = { details: [], notices: [] };
    if (toolCalls?.length && inbound) {
      toolRes = await this.executeMusicTools(sourceId, toolCalls, inbound.trust_scope);
    }
    const baseText = content.trim();
    let text: string;
    if (baseText) {
      text = toolRes.notices.length ? `${content}\n\n⚠️ ${toolRes.notices.join('\n')}` : content;
    } else {
      text = toolRes.details.join('\n');
    }
    if (toolRes.played) text = this.withTheaterLink(text);
    if (text.trim()) await this.replies.reply(sourceId, text);
    else {
      this.o.logger.info('Muse 回傳空白內容，未回覆', { id: sourceId });
      await this.progress.ack(sourceId).catch(() => undefined);
    }
  }

  private withTheaterLink(text: string): string {
    const link = this.theater.link();
    return link ? `${text}\n🎬 一起看畫面：${link}` : text;
  }

  private async handleMemoryCommand(sourceId: string, cmd: MemoryCommand, ctx: MemoryCommandContext) {
    const text = this.memory.handleCommand(cmd, ctx);
    this.scheduleStatus();
    await this.replies.reply(sourceId, text);
  }

  private async handleMusicCommand(
    sourceId: string,
    cmd: MusicCommand,
    trustScope: 'owner' | 'friend' | 'public',
    authorName: string,
  ) {
    const c = this.cfg;
    const inbound = this.o.store.getInbound(sourceId);
    if (!inbound) return;
    const allowed =
      trustScope === 'owner' ||
      (trustScope === 'friend' ? c.music.allow_friends && c.access.friends.enabled : c.music.allow_public);
    if (!allowed) {
      await this.replies.reply(sourceId, '⚠️ 目前沒有使用音樂功能的權限。');
      return;
    }
    let text: string;
    if (cmd.kind === 'play') {
      if (!cmd.query) {
        text = '請輸入歌名或 YouTube 網址，例如：`!play 周杰倫 晴天`。';
      } else {
        const res = await this.music.play(
          { query: cmd.query, guild_id: inbound.guild_id ?? undefined },
          {
            id: inbound.author_id,
            name: authorName,
            trust_scope: trustScope,
            guild_id: inbound.guild_id,
            isDM: inbound.is_dm,
            allowLastStateFallback: false,
          },
        );
        if (res.ok) {
          text = this.withTheaterLink(res.detail || '🎵 已交給音樂引擎處理。');
        } else {
          const detail = res.detail || '無法播放這首歌';
          const needsVoiceInvite = /語音|權限|連線|說話|voice|connect|speak/i.test(detail) && !/其他伺服器播放中/.test(detail);
          const invite =
            needsVoiceInvite && this.botUser?.id
              ? `\n若 Bot 尚未加入語音或缺少「連線／說話」權限，請使用文字＋語音邀請連結：${musicInviteUrl(this.botUser.id)}`
              : '';
          text = `⚠️ ${detail}${invite}`;
        }
      }
    } else if (cmd.kind === 'queue') {
      const state = await this.music.state();
      if (state.music_status === 'deps_missing') {
        text = '⚠️ 尚未下載音樂元件，請到 MuseCord App 的「音樂」分頁安裝 yt-dlp、ffmpeg 與 deno。';
      } else if (state.music_status === 'disabled') {
        text = '⚠️ 音樂功能已在設定中停用。';
      } else {
        text = formatMusicQueue(state);
      }
    } else if (cmd.kind === 'volume') {
      if (cmd.volume === null) {
        text = '請輸入 0–100 的音量，例如：`!volume 50`。';
      } else {
        const res = await this.music.action('volume', { volume: cmd.volume }, { trust_scope: trustScope, guild_id: inbound.guild_id });
        text = res.ok ? res.detail || `🔊 音量已調整為 ${cmd.volume}%。` : `⚠️ ${res.detail || '調整音量失敗。'}`;
      }
    } else {
      const res = await this.music.action(cmd.kind, {}, { trust_scope: trustScope, guild_id: inbound.guild_id });
      if (res.ok) {
        const fallback: Record<string, string> = {
          pause: '⏸️ 已暫停播放。',
          resume: '▶️ 已繼續播放。',
          skip: '⏭️ 已跳過目前歌曲。',
          stop: '⏹️ 已停止播放並離開語音頻道。',
        };
        text = res.detail || fallback[cmd.kind] || '已執行音樂操作。';
      } else {
        text = `⚠️ ${res.detail || '音樂操作失敗。'}`;
      }
    }
    this.scheduleStatus();
    await this.replies.reply(sourceId, text);
  }

  // ------------------------------------------------------------------ personas
  private activePersona(): Persona | null {
    const c = this.cfg;
    return c.personas.find((p) => p.id === c.active_persona_id) ?? null;
  }

  private personaForAi(): MuseInboundMessage['persona'] {
    const p = this.activePersona();
    return p ? { id: p.id, name: p.name, emoji: p.emoji, prompt: p.prompt } : null;
  }

  private async handlePersonaCommand(sourceId: string, cmd: NonNullable<ReturnType<typeof parsePersonaCommand>>) {
    const c = this.cfg;
    let text: string;
    if (cmd.kind === 'list') {
      text = personaList(c.personas, c.active_persona_id);
    } else if (cmd.kind === 'reset') {
      this.o.config.set({ active_persona_id: null });
      text = announcement(null);
    } else {
      const target = findPersona(c.personas, cmd.query);
      if (!target) {
        text = `找不到人設「${cmd.query.slice(0, 40)}」。\n\n${personaList(c.personas, c.active_persona_id)}`;
      } else {
        this.o.config.set({ active_persona_id: target.id });
        text = announcement(target);
      }
    }
    this.scheduleStatus();
    await this.replies.reply(sourceId, text);
  }

  /** IPC persona.activate: switch and (optionally) announce in the owner's most recent channel. */
  async personaActivate(params: Record<string, unknown>) {
    const id = params.id;
    if (id !== null && typeof id !== 'string') throw new IpcError('invalid_params', 'id 必須是人設 id 或 null');
    const c = this.cfg;
    const target = id === null ? null : c.personas.find((p) => p.id === id);
    if (id !== null && !target) throw new IpcError('invalid_params', `找不到人設「${String(id)}」`);
    this.o.config.set({ active_persona_id: target ? target.id : null });
    this.scheduleStatus();
    const wantAnnounce = typeof params.announce === 'boolean' ? params.announce : c.announce_on_switch;
    let announced = false;
    if (wantAnnounce && this.lastOwnerChannelId && this.secrets?.discord_bot_token && this.botState() === 'ready') {
      const r = await this.rest.createMessage(this.lastOwnerChannelId, {
        content: announcement(target ?? null),
        nonce: randomBytes(12).toString('base64url'),
      });
      announced = r.kind === 'sent';
      if (!announced) this.o.logger.warn('人設切換公告送出失敗', { code: r.kind === 'sent' ? '' : r.code });
    }
    return { ok: true, persona: target ?? null, announced };
  }

  personaReset(params: Record<string, unknown>) {
    const id = params.id;
    const preset = typeof id === 'string' ? builtinById(id) : undefined;
    if (!preset) throw new IpcError('invalid_params', '只有內建人設可以還原預設');
    const personas = this.cfg.personas.map((p) => (p.id === preset.id ? { ...preset } : p));
    return this.setConfig({ config: { personas } });
  }

  relayTest() {
    this.requireBootstrap();
    return this.relay.test();
  }

  // ------------------------------------------------------------------ memories (IPC)
  memoryList(params: Record<string, unknown>) {
    try {
      return this.memory.list(params);
    } catch (err) {
      throw new IpcError('invalid_params', (err as Error).message);
    }
  }

  memoryCreate(params: Record<string, unknown>) {
    try {
      const rec = this.memory.create(params);
      this.scheduleStatus();
      return rec;
    } catch (err) {
      throw new IpcError('invalid_params', (err as Error).message);
    }
  }

  memoryUpdate(params: Record<string, unknown>) {
    try {
      const rec = this.memory.update(params);
      this.scheduleStatus();
      return rec;
    } catch (err) {
      throw new IpcError('invalid_params', (err as Error).message);
    }
  }

  memoryDelete(params: Record<string, unknown>) {
    try {
      const res = this.memory.delete(params);
      this.scheduleStatus();
      return res;
    } catch (err) {
      throw new IpcError('invalid_params', (err as Error).message);
    }
  }

  async memoryCloudAction(params: Record<string, unknown>) {
    this.requireBootstrap();
    const action = params.action;
    if (action !== 'list' && action !== 'forget' && action !== 'sync_policy') {
      throw new IpcError('invalid_params', 'action 必須是 list / forget / sync_policy');
    }
    let target: string | undefined;
    if (action === 'forget') {
      if (typeof params.target !== 'string' || !params.target.trim() || params.target.length > 500) {
        throw new IpcError('invalid_params', 'forget 需要提供要遺忘的目標描述（1–500 字）');
      }
      target = params.target.trim();
    }
    if (!this.relay.configured) {
      throw new IpcError('not_configured', '尚未設定 Muse 中繼（請先填寫 Worker 網址並產生 DAEMON_TOKEN）');
    }
    // Own id space (never a Discord snowflake): the Worker keeps admin tasks in a separate queue.
    const requestId = `adm_${randomUUID()}`;
    this.pendingMemoryAdmin.set(requestId, { action });
    try {
      await this.relay.sendMemoryAdmin({
        request_id: requestId,
        action,
        target,
        policy: { ...this.cfg.memory, effective_write_policy: this.cfg.memory.locked ? 'readonly' : this.cfg.memory.write_policy },
      });
    } catch (err) {
      this.pendingMemoryAdmin.delete(requestId);
      throw new IpcError('internal', `無法送出記憶管理任務：${(err as Error).message}`);
    }
    return { ok: true as const, request_id: requestId };
  }

  private handleMemoryAdminResult(requestId: string, result: { ok: boolean; detail?: string; data?: unknown }) {
    const pending = this.pendingMemoryAdmin.get(requestId);
    this.pendingMemoryAdmin.delete(requestId);
    this.o.emit('memory_admin_result', {
      request_id: requestId,
      action: pending?.action ?? null,
      ok: result.ok,
      detail: result.detail ?? (result.ok ? '已完成' : '雲端 Muse 回報失敗'),
      data: result.data ?? null,
      at: new Date().toISOString(),
    });
  }

  // ------------------------------------------------------------------ music
  async musicState(): Promise<MusicState> {
    return this.music.state();
  }

  async musicPlay(params: Record<string, unknown>): Promise<MusicActionResult> {
    this.requireBootstrap();
    const query = typeof params.query === 'string' ? params.query.trim() : '';
    if (!query) throw new IpcError('invalid_params', '請輸入歌名或 YouTube 網址');
    const ownerId = this.cfg.trusted_sender_ids[0] ?? 'owner';
    return this.music.play(params, { id: ownerId, name: 'Owner', trust_scope: 'owner', allowLastStateFallback: true });
  }

  async musicAction(action: string, params: Record<string, unknown>): Promise<MusicActionResult> {
    this.requireBootstrap();
    if (action === 'volume') {
      const v = params.volume;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100) {
        throw new IpcError('invalid_params', '音量必須介於 0–100 的整數');
      }
      return this.music.action('volume', { volume: v });
    }
    if (action === 'remove') {
      const idx = params.index;
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) {
        throw new IpcError('invalid_params', '要移除的佇列索引無效');
      }
      return this.music.action('remove', { index: idx });
    }
    return this.music.action(action, params);
  }

  private musicStatus(): 'disabled' | 'deps_missing' | 'idle' | 'playing' | 'paused' | 'error' {
    return this.music.statusText();
  }

  private async handleMusicApi(action: string, body: Record<string, unknown>): Promise<unknown> {
    this.requireBootstrap();
    if (action === 'state') return this.music.state();
    if (action === 'play') {
      const query = [body.query, body.keyword, body.url].find((v) => typeof v === 'string') as string | undefined;
      if (!query || !query.trim()) return { ok: false, detail: '請輸入歌名或 YouTube 網址', state: await this.music.state() };
      const scope = body.trust_scope === 'friend' || body.trust_scope === 'public' ? body.trust_scope : 'owner';
      const requestedBy =
        typeof body.requested_by === 'string' && body.requested_by
          ? body.requested_by
          : scope === 'owner'
            ? (this.cfg.trusted_sender_ids[0] ?? 'owner')
            : '';
      return this.music.play(
        {
          query,
          guild_id: typeof body.guild_id === 'string' ? body.guild_id : undefined,
          channel_id: typeof body.channel_id === 'string' ? body.channel_id : undefined,
        },
        {
          id: requestedBy,
          name: typeof body.requester_name === 'string' ? body.requester_name : scope === 'owner' ? 'Owner' : undefined,
          trust_scope: scope,
          guild_id: typeof body.guild_id === 'string' ? body.guild_id : null,
          allowLastStateFallback: scope === 'owner',
        },
      );
    }
    return this.music.action(action, body);
  }

  /**
   * Public idempotent entry point for executing Muse music `tool_calls` (SPEC v3.2 §6.4).
   * Deduplicates by `(source_message_id, tool_call_index)` in SQLite `music_tool_call_executions`.
   */
  async executeMusicTools(
    sourceId: string,
    calls: Array<{ name: string; args: Record<string, unknown> }>,
    scope: 'owner' | 'friend' | 'public',
  ): Promise<{ details: string[]; notices: string[]; executed: number; skipped: number; played?: boolean }> {
    const inbound = this.o.store.getInbound(sourceId);
    if (!inbound) return { details: [], notices: [], executed: 0, skipped: 0 };
    return this.music.executeToolCalls(
      {
        sourceMessageId: sourceId,
        authorId: inbound.author_id,
        trustScope: scope,
        guildId: inbound.guild_id,
        isDM: inbound.is_dm,
      },
      calls,
      (src, idx) => this.o.store.claimMusicToolCall(src, idx),
    );
  }

  private onMusicVoiceState(data: unknown): void {
    this.music.voiceEvent('voice.state', data);
  }

  private onMusicVoiceServer(data: unknown): void {
    this.music.voiceEvent('voice.server', data);
  }

  private enqueue(job: () => Promise<void>) {
    this.queue.push(job);
    this.pump();
  }

  private pump() {
    const max = this.o.concurrency ?? 2;
    while (this.running < max && this.queue.length) {
      const job = this.queue.shift()!;
      this.running++;
      job()
        .catch((err) => this.o.logger.error('處理訊息失敗', err))
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }

  /** Resolves when all queued inbound work has finished (tests). */
  async idle(): Promise<void> {
    while (this.running > 0 || this.queue.length > 0) await new Promise((r) => setTimeout(r, 5));
  }

  private async handleInbound(input: MuseInboundMessage) {
    const ac = new AbortController();
    this.inflight.add(ac);
    this.progress.setStage(input.messageId, 'thinking');
    void this.rest.triggerTyping(input.channelId);
    const typing = setInterval(() => void this.rest.triggerTyping(input.channelId), this.o.typingIntervalMs ?? 8000);
    try {
      const result = await this.adapter.send(input, ac.signal);
      if (result.memoryProposals?.length) {
        const added = this.memory.proposeFromAi(
          { trustScope: input.trustScope, allowWrite: input.memoryPolicy.allowWrite },
          result.memoryProposals,
        );
        if (added.length) this.scheduleStatus();
      }
      if (result.deferred && !result.toolCalls?.length) return; // Muse will POST /reply later
      if (result.toolCalls?.length) this.o.logger.info('Muse 要求執行音樂工具呼叫', { count: result.toolCalls.length });
      if (result.deferred) {
        // Tool calls without a reply yet: the privacy gate has nothing to judge, run them now.
        await this.executeMusicTools(input.messageId, result.toolCalls!, input.trustScope);
        return;
      }
      await this.deliverMuseResult(input.messageId, result.text, result.toolCalls);
      if (this.museHealth.ok !== true) {
        this.museHealth = { ok: true, detail: '最近一次呼叫成功' };
        this.scheduleStatus();
      }
    } catch (err) {
      if (ac.signal.aborted) return;
      const me = err instanceof MuseError ? err : null;
      this.o.logger.warn('Muse 呼叫失敗', { id: input.messageId, code: me?.code ?? 'internal' });
      this.museHealth = { ok: false, detail: me?.message ?? 'Muse 呼叫失敗' };
      this.scheduleStatus();
      if (me?.needsUserAction) this.notify('warn', 'Muse 需要你處理', me.message);
      await this.replies.reply(input.messageId, `⚠️ Muse 暫時無法回應：${me?.message ?? '內部錯誤'}`).catch(() => undefined);
    } finally {
      clearInterval(typing);
      this.inflight.delete(ac);
    }
  }
}
