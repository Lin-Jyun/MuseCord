import { randomBytes } from 'node:crypto';
import type { Config } from './config.ts';
import type { Store } from './db.ts';
import type { DiscordRest } from './discord-rest.ts';
import type { TrustScope } from './filter.ts';
import type { Logger } from './logger.ts';
import { sanitizeProgressLabel, type PrivacyScanOptions } from './privacy.ts';

export type TaskStage = 'queued' | 'relayed' | 'claimed' | 'thinking' | 'searching' | 'drafting' | 'handover' | 'consulting' | 'making_file' | 'scanning_file' | 'awaiting_approval' | 'sending_file' | 'sending';

export interface ActiveTask {
  source_message_id: string;
  guild_name: string | null;
  trust_scope: TrustScope;
  visibility: 'dm' | 'guild_channel';
  stage: TaskStage;
  label: string | null;
  persona_name: string | null;
  persona_emoji: string | null;
  started_at: string;
  updated_at: string;
}

interface InternalTask extends ActiveTask {
  channel_id: string;
  guild_id: string | null;
  startedAtMs: number;
  placeholderId: string | null;
  placeholderReady: Promise<void>;
  resolveReady: () => void;
  finalizing: boolean;
  /** Waiting for the Owner may take hours: that text is written once. */
  waitShown: boolean;
  editing: boolean;
  pendingEdit: boolean;
  editPromise: Promise<void> | null;
}

export interface ProgressDeps {
  store: Store;
  rest: Pick<DiscordRest, 'createMessage' | 'editMessage' | 'deleteMessage'>;
  logger: Logger;
  getConfig: () => Config;
  getPrivacyKeywords: () => readonly string[];
  getGuildName: (guildId: string | null) => string | null;
  isDiscordReady: () => boolean;
  scheduleStatus: () => void;
  now?: () => number;
}

const AWAITING_APPROVAL_TEXT = '📬 檔案做好了，等 Bot 的主人確認後私訊給你。';

const newNonce = () => randomBytes(12).toString('base64url');

export class ProgressManager {
  private readonly o: ProgressDeps;
  private readonly tasks = new Map<string, InternalTask>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private readonly now: () => number;

  constructor(o: ProgressDeps) {
    this.o = o;
    this.now = o.now ?? (() => Date.now());
  }

  activeTasks(): ActiveTask[] {
    return [...this.tasks.values()]
      .map((t) => ({
        source_message_id: t.source_message_id,
        guild_name: t.guild_name,
        trust_scope: t.trust_scope,
        visibility: t.visibility,
        stage: t.stage,
        label: t.label,
        persona_name: t.persona_name,
        persona_emoji: t.persona_emoji,
        started_at: t.started_at,
        updated_at: t.updated_at,
      }))
      .sort((a, b) => a.started_at.localeCompare(b.started_at));
  }

  hasTask(sourceId: string): boolean {
    return this.tasks.has(sourceId);
  }

  private privacyOptions(task?: { visibility: 'dm' | 'guild_channel'; guild_id: string | null }): PrivacyScanOptions {
    const c = this.o.getConfig();
    const t = task as InternalTask | undefined;
    const protectedGuild = !!task && this.isProtected(task, t?.trust_scope);
    return {
      keywords: this.o.getPrivacyKeywords(),
      builtinPiiBlock: c.privacy.builtin_pii_block,
      personalPiiBlock: protectedGuild && c.privacy.builtin_pii_block,
      customKeywords: protectedGuild,
    };
  }

  /** Same rule as the daemon's outbound gate: only the Owner's own message in a private guild is exempt. */
  private isProtected(task: { visibility: 'dm' | 'guild_channel'; guild_id: string | null }, trustScope?: TrustScope): boolean {
    if (task.visibility !== 'guild_channel' || !task.guild_id) return false;
    return !this.o.getConfig().privacy.private_guild_ids.includes(task.guild_id) || trustScope !== 'owner';
  }

  start(input: {
    sourceId: string;
    channelId: string;
    guildId: string | null;
    trustScope: TrustScope;
    visibility: 'dm' | 'guild_channel';
    persona: { name: string; emoji: string } | null;
  }): void {
    if (this.disposed || this.tasks.has(input.sourceId)) return;
    let resolveReady!: () => void;
    const placeholderReady = new Promise<void>((r) => (resolveReady = r));
    const startedMs = this.now();
    const startedAt = new Date(startedMs).toISOString();
    const task: InternalTask = {
      source_message_id: input.sourceId,
      channel_id: input.channelId,
      guild_id: input.guildId,
      guild_name: input.visibility === 'dm' ? null : this.o.getGuildName(input.guildId),
      trust_scope: input.trustScope,
      visibility: input.visibility,
      stage: 'queued',
      label: null,
      persona_name: input.persona?.name ?? null,
      persona_emoji: input.persona?.emoji ?? null,
      started_at: startedAt,
      updated_at: startedAt,
      startedAtMs: startedMs,
      placeholderId: null,
      placeholderReady,
      resolveReady,
      finalizing: false,
      waitShown: false,
      editing: false,
      pendingEdit: false,
      editPromise: null,
    };
    this.tasks.set(input.sourceId, task);
    this.o.scheduleStatus();
    const c = this.o.getConfig();
    if (c.progress.discord_placeholder && this.o.isDiscordReady()) {
      void this.createPlaceholder(task);
    } else {
      resolveReady();
    }
    this.scheduleTimer();
  }

  private async createPlaceholder(task: InternalTask): Promise<void> {
    try {
      const text = this.formatText(task, 0);
      const outcome = await this.o.rest.createMessage(task.channel_id, {
        content: text,
        nonce: newNonce(),
        replyToMessageId: task.source_message_id,
        mentionRepliedUser: false,
      });
      if (outcome.kind === 'sent') {
        if (this.tasks.get(task.source_message_id) === task) {
          task.placeholderId = outcome.id;
          this.o.store.setPlaceholder(task.source_message_id, outcome.id);
          if (task.stage !== 'queued' && !task.finalizing) void this.refreshMessage(task.source_message_id);
        }
      } else {
        this.o.logger.warn('進度佔位訊息建立失敗', {
          source_message_id: task.source_message_id,
          status: outcome.status,
          code: outcome.code,
        });
      }
    } catch (err) {
      this.o.logger.warn('進度佔位訊息建立異常', {
        source_message_id: task.source_message_id,
        reason: (err as Error).name,
      });
    } finally {
      task.resolveReady();
    }
  }

  private personaTag(task: InternalTask): string {
    if (!task.persona_name) return 'Muse';
    return task.persona_emoji ? `${task.persona_emoji} ${task.persona_name}` : task.persona_name;
  }

  private formatText(task: InternalTask, elapsedOverride?: number): string {
    const c = this.o.getConfig();
    const seconds = elapsedOverride ?? Math.max(0, Math.floor((this.now() - task.startedAtMs) / 1000));
    const who = this.personaTag(task);
    const friend = c.relay.fallback.friend_name;
    // These stages say what everyone is waiting for; the generic "slow" text would hide that.
    const plain = ['queued', 'relayed', 'handover', 'consulting', 'making_file', 'scanning_file', 'awaiting_approval', 'sending_file'].includes(task.stage);
    const slow = seconds >= c.progress.slow_threshold_seconds && !plain;
    let text: string;
    if (slow) {
      text = `⏳ Muse（${who}）處理較久，仍在等待中…（${seconds} 秒）`;
    } else {
      switch (task.stage) {
        case 'queued':
          text = '⏳ 已收到訊息，正在排隊送往 Muse…';
          break;
        case 'relayed':
          text = `📡 已送達中繼，等待 Muse 領取…（${seconds} 秒）`;
          break;
        case 'claimed':
          text = `🧠 Muse（${who}）已領取訊息，準備思考中…（${seconds} 秒）`;
          break;
        case 'thinking':
          text = `🧠 Muse（${who}）正在思考中…（${seconds} 秒）`;
          break;
        case 'searching':
          text = `🔍 Muse（${who}）正在查資料…（${seconds} 秒）`;
          break;
        case 'drafting':
          text = `✍️ Muse（${who}）正在整理回覆…（${seconds} 秒）`;
          break;
        case 'handover':
          text = `🤝 Muse 還沒回覆，已交給${friend}的 Muse…（${seconds} 秒）`;
          break;
        case 'consulting':
          text = `🤝 正在請教${friend}的 Muse，之後會整合答案…（${seconds} 秒）`;
          break;
        case 'making_file':
          text = `📄 Muse（${who}）正在製作檔案…（${seconds} 秒）`;
          break;
        case 'scanning_file':
          text = `🔎 檔案做好了，正在檢查…（${seconds} 秒）`;
          break;
        case 'awaiting_approval':
          text = AWAITING_APPROVAL_TEXT;
          break;
        case 'sending_file':
          text = `📤 正在私訊檔案…（${seconds} 秒）`;
          break;
        case 'sending':
          text = `📤 正在送出回覆…（${seconds} 秒）`;
          break;
      }
    }
    if (task.label) text += `\n🔎 ${task.label}`;
    return text.slice(0, 1900);
  }

  private async refreshMessage(sourceId: string): Promise<void> {
    const task = this.tasks.get(sourceId);
    if (!task || task.finalizing || !task.placeholderId) return;
    const waiting = task.stage === 'awaiting_approval';
    if (waiting && task.waitShown) return;
    if (task.editing) {
      task.pendingEdit = true;
      return;
    }
    task.editing = true;
    const run = (async () => {
      try {
        const outcome = await this.o.rest.editMessage(task.channel_id, task.placeholderId!, {
          content: this.formatText(task),
          mentionRepliedUser: false,
        });
        if (outcome.kind === 'failed' && outcome.status === 404) {
          task.placeholderId = null;
          this.o.store.clearPlaceholder(sourceId);
        } else if (outcome.kind !== 'sent') {
          this.o.logger.debug('更新進度訊息失敗（略過）', {
            source_message_id: sourceId,
            status: outcome.status,
            code: outcome.code,
          });
        } else if (waiting) task.waitShown = true;
      } catch (err) {
        this.o.logger.debug('更新進度訊息異常（略過）', { source_message_id: sourceId, reason: (err as Error).name });
      } finally {
        task.editing = false;
        task.editPromise = null;
        if (task.pendingEdit && !task.finalizing && this.tasks.get(sourceId) === task) {
          task.pendingEdit = false;
          void this.refreshMessage(sourceId);
        }
      }
    })();
    task.editPromise = run;
    await run;
  }

  setStage(sourceId: string, stage: TaskStage, label?: unknown): void {
    const task = this.tasks.get(sourceId);
    if (!task || task.finalizing) return;
    task.stage = stage;
    const rawLabel = label === undefined || label === null ? null : label;
    if (rawLabel !== null) {
      const protectedGuild = this.isProtected(task, task.trust_scope);
      task.label = sanitizeProgressLabel(rawLabel, protectedGuild, this.privacyOptions(task));
    } else {
      task.label = null;
    }
    task.updated_at = new Date(this.now()).toISOString();
    this.o.scheduleStatus();
    if (stage !== 'sending') void this.refreshMessage(sourceId);
  }

  /** Say that the Owner has to confirm. After a restart there is no task any more, only the message it left. */
  async awaitApproval(sourceId: string): Promise<void> {
    if (this.tasks.has(sourceId)) return this.setStage(sourceId, 'awaiting_approval');
    const channelId = this.o.store.getInbound(sourceId)?.channel_id;
    const placeholderId = this.o.store.getPlaceholder(sourceId);
    if (channelId && placeholderId) await this.o.rest.editMessage(channelId, placeholderId, { content: AWAITING_APPROVAL_TEXT, mentionRepliedUser: false });
  }

  async waitReady(sourceId: string): Promise<void> {
    const task = this.tasks.get(sourceId);
    if (task) await task.placeholderReady;
  }

  /** Wait for in-flight placeholder writes, then forbid further progress edits for this source. */
  async beforeFinalReply(sourceId: string): Promise<void> {
    const task = this.tasks.get(sourceId);
    if (!task) return;
    await task.placeholderReady;
    if (!task.finalizing) {
      task.finalizing = true;
      task.stage = 'sending';
      task.updated_at = new Date(this.now()).toISOString();
      this.o.scheduleStatus();
    }
    while (task.editing && task.editPromise) await task.editPromise;
  }

  private removeTask(sourceId: string): void {
    this.tasks.delete(sourceId);
    this.o.store.clearPlaceholder(sourceId);
    this.o.scheduleStatus();
  }

  /** Final reply was successfully delivered to Discord (placeholder was PATCHed). */
  complete(sourceId: string): void {
    this.removeTask(sourceId);
  }

  private async currentPlaceholder(sourceId: string): Promise<{ task?: InternalTask; channelId: string | null; placeholderId: string | null }> {
    const task = this.tasks.get(sourceId);
    if (task) {
      await this.beforeFinalReply(sourceId);
      return {
        task,
        channelId: task.channel_id,
        placeholderId: task.placeholderId ?? this.o.store.getPlaceholder(sourceId),
      };
    }
    const inbound = this.o.store.getInbound(sourceId);
    return {
      task: undefined,
      channelId: inbound?.channel_id ?? null,
      placeholderId: this.o.store.getPlaceholder(sourceId),
    };
  }

  /**
   * Privacy hard-block path: replace the progress message with the configured safe text (no part of
   * the original reply ever leaves the daemon). Returns the safe message id/status for audit.
   */
  async block(sourceId: string, safeText: string): Promise<{ replyMessageId: string | null; httpStatus: number | null }> {
    const { channelId, placeholderId } = await this.currentPlaceholder(sourceId);
    let messageId: string | null = null;
    let httpStatus: number | null = null;
    if (channelId && placeholderId) {
      const outcome = await this.o.rest.editMessage(channelId, placeholderId, {
        content: safeText,
        mentionRepliedUser: false,
      });
      httpStatus = outcome.status;
      if (outcome.kind === 'sent') messageId = outcome.id;
    }
    if (!messageId && channelId) {
      const outcome = await this.o.rest.createMessage(channelId, {
        content: safeText,
        nonce: newNonce(),
        replyToMessageId: sourceId,
        mentionRepliedUser: false,
      });
      httpStatus = outcome.kind === 'sent' ? outcome.status : outcome.status ?? httpStatus;
      if (outcome.kind === 'sent') messageId = outcome.id;
    }
    this.removeTask(sourceId);
    return { replyMessageId: messageId, httpStatus };
  }

  /** Muse called /muse/ack (no reply): delete the placeholder to leave no ghost message. */
  async ack(sourceId: string): Promise<void> {
    if (this.o.store.getReplies(sourceId).length > 0) {
      // A final reply already exists (or is being finalized): never delete it.
      const task = this.tasks.get(sourceId);
      if (task && !task.finalizing) this.removeTask(sourceId);
      return;
    }
    const { channelId, placeholderId, task } = await this.currentPlaceholder(sourceId);
    if (channelId && placeholderId && task) {
      await this.o.rest.deleteMessage(channelId, placeholderId);
    }
    this.removeTask(sourceId);
  }

  /** Relay watchdog expired the task before Muse answered. */
  async expire(sourceId: string): Promise<void> {
    const { channelId, placeholderId, task } = await this.currentPlaceholder(sourceId);
    const text = '⌛ 這則訊息等待 Muse 處理逾時，尚未產生回覆。請稍後再試一次。';
    if (channelId && placeholderId) {
      await this.o.rest.editMessage(channelId, placeholderId, { content: text, mentionRepliedUser: false });
    } else if (channelId && task) {
      await this.o.rest.createMessage(channelId, {
        content: text,
        nonce: newNonce(),
        replyToMessageId: sourceId,
        mentionRepliedUser: false,
      });
    }
    this.removeTask(sourceId);
  }

  /**
   * File delivery result: always edits in place. `null` just deletes the progress message.
   * Returns false when Discord did not take it and trying again is safe. An edit or delete may be
   * repeated; a new post may not once its outcome is unclear, so `beforePost` runs right before one.
   */
  async finish(sourceId: string, text: string | null, beforePost?: () => void): Promise<boolean> {
    const { channelId, placeholderId } = await this.currentPlaceholder(sourceId);
    let done = true;
    if (channelId && text === null) {
      if (placeholderId) done = (await this.o.rest.deleteMessage(channelId, placeholderId)).ok;
    } else if (channelId && text !== null) {
      const edited = placeholderId
        ? await this.o.rest.editMessage(channelId, placeholderId, { content: text, mentionRepliedUser: false })
        : null;
      if (!edited || (edited.kind === 'failed' && (edited.status === 404 || edited.status === 403))) {
        beforePost?.();
        const posted = await this.o.rest.createMessage(channelId, {
          content: text,
          nonce: newNonce(),
          replyToMessageId: sourceId,
          mentionRepliedUser: false,
        });
        done = posted.kind !== 'failed';
      } else done = edited.kind === 'sent';
    }
    this.removeTask(sourceId);
    return done;
  }

  /** Reply send failed/ambiguous: leave a clear error in the placeholder instead of a stuck progress. */
  async replyFailed(sourceId: string, status: 'failed' | 'unknown'): Promise<void> {
    const task = this.tasks.get(sourceId);
    if (!task) return;
    const replies = this.o.store.getReplies(sourceId);
    if (replies.some((r) => r.chunk_index === 0 && r.status === 'sent')) {
      // Chunk 0 already replaced the placeholder with the real answer; never overwrite it.
      this.removeTask(sourceId);
      return;
    }
    const placeholderId = task.placeholderId ?? this.o.store.getPlaceholder(sourceId);
    if (!task.finalizing) {
      await this.beforeFinalReply(sourceId);
    }
    const pid = task.placeholderId ?? placeholderId;
    if (pid) {
      const text =
        status === 'unknown'
          ? '⚠️ 回覆送出結果不明，已停止自動重送，請到 MuseCord App 的「紀錄」頁確認。'
          : '⚠️ 回覆送出失敗，請稍後再試或改用私訊。';
      await this.o.rest.editMessage(task.channel_id, pid, { content: text, mentionRepliedUser: false }).catch(() => undefined);
    }
    this.removeTask(sourceId);
  }

  private scheduleTimer(): void {
    if (this.disposed || this.timer || this.tasks.size === 0) return;
    const ms = this.o.getConfig().progress.update_interval_ms;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.tick();
    }, ms);
    this.timer.unref?.();
  }

  /** Public for deterministic tests; normally invoked by the interval timer. */
  tick(): void {
    if (this.disposed) return;
    for (const id of [...this.tasks.keys()]) {
      void this.refreshMessage(id);
    }
    this.scheduleTimer();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Stop tracking active tasks (e.g. bot stopped) without disposing the tracker. */
  reset(): void {
    for (const id of [...this.tasks.keys()]) this.o.store.clearPlaceholder(id);
    this.tasks.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.o.scheduleStatus();
  }
}
