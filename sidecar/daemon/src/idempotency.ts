import { randomBytes } from 'node:crypto';
import { splitMessage } from './chunk.ts';
import type { InboundRecord, ReplyRecord, ReplyStatus, Store } from './db.ts';
import type { SendOutcome } from './discord-rest.ts';
import type { Logger } from './logger.ts';
import type { PrivacyCategory } from './privacy.ts';

export interface MessageSender {
  createMessage(
    channelId: string,
    msg: { content: string; nonce: string; replyToMessageId?: string; mentionRepliedUser?: boolean },
  ): Promise<SendOutcome>;
  editMessage?(
    channelId: string,
    messageId: string,
    msg: { content: string; mentionRepliedUser?: boolean },
  ): Promise<SendOutcome>;
  deleteMessage?(channelId: string, messageId: string): Promise<unknown>;
}

export interface ChunkResult {
  chunk_index: number;
  status: ReplyStatus;
  reply_message_id: string | null;
}

export class UnknownSourceError extends Error {
  override readonly name = 'UnknownSourceError';
}
export class ResolveError extends Error {
  override readonly name = 'ResolveError';
}

export interface ReplyServiceEvents {
  onUnknown?: (rec: ReplyRecord) => void;
  onChange?: () => void;
  /** Runs once per source before the write-ahead state is created; can hard-block. */
  checkPrivacy?: (inbound: InboundRecord, content: string) => { block: true; category: PrivacyCategory } | { block: false };
  /** Called after a privacy block was detected; must send only the configured safe placeholder. */
  onPrivacyBlocked?: (inbound: InboundRecord, category: PrivacyCategory) => Promise<{ replyMessageId: string | null; httpStatus: number | null }>;
  /** Awaited before the first chunk is sent so an in-flight placeholder creation can settle. */
  beforeReply?: (sourceId: string) => Promise<void>;
  /** Called whenever a drain pass settles (all chunks sent, or first failed/unknown chunk). */
  onSettled?: (sourceId: string, status: 'sent' | 'failed' | 'unknown') => void;
  /**
   * progress.final_reply_mode. 'edit' (default) PATCHes the placeholder in place — Discord never
   * notifies on edits. 'repost' POSTs a pinging reply, then deletes the placeholder.
   */
  finalReplyMode?: () => 'edit' | 'repost';
}

/** Discord nonce: max 25 chars. */
const newNonce = () => randomBytes(12).toString('base64url');

/**
 * Write-ahead reply state machine.
 *   queued → sending → sent | failed | unknown
 * Every transition is committed to SQLite before the next network step. `unknown` is never resent
 * automatically; chunks after a non-`sent` chunk are held back so ordering is never violated.
 */
export class ReplyService {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly store: Store;
  private readonly sender: MessageSender;
  private readonly logger: Logger;
  private readonly events: ReplyServiceEvents;

  constructor(store: Store, sender: MessageSender, logger: Logger, events: ReplyServiceEvents = {}) {
    this.store = store;
    this.sender = sender;
    this.logger = logger;
    this.events = events;
  }

  /** Serialize all work per source message so concurrent /reply calls cannot race. */
  private withLock<T>(sourceId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sourceId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(sourceId, tail);
    void tail.then(() => {
      if (this.locks.get(sourceId) === tail) this.locks.delete(sourceId);
    });
    return run;
  }

  /** Resolve once all per-source work has settled, or after `timeoutMs`. */
  async waitIdle(timeoutMs: number): Promise<void> {
    const pending = [...this.locks.values()];
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((r) => { timer = setTimeout(r, timeoutMs); }),
    ]);
    if (timer) clearTimeout(timer);
  }

  private results(sourceId: string): ChunkResult[] {
    return this.store.getReplies(sourceId).map((r) => ({
      chunk_index: r.chunk_index,
      status: r.status,
      reply_message_id: r.reply_message_id,
    }));
  }

  /**
   * Reply to a previously accepted inbound message. Idempotent per source_message_id: a second call
   * returns the existing state and never issues another Discord POST.
   */
  reply(sourceId: string, content: string): Promise<{ results: ChunkResult[] }> {
    return this.withLock(sourceId, async () => {
      const inbound = this.store.getInbound(sourceId);
      if (!inbound) throw new UnknownSourceError(sourceId);
      if (this.store.getReplies(sourceId).length > 0) {
        this.logger.info('重複的回覆請求已忽略（idempotent）', { sourceId });
        return { results: this.results(sourceId) };
      }
      const privacy = this.events.checkPrivacy?.(inbound, content);
      if (privacy?.block) {
        // Hard gate: never chunk, persist or send any character of the original content.
        const sent = await this.events.onPrivacyBlocked?.(inbound, privacy.category);
        this.store.markBlockedPrivacy(sourceId, inbound.channel_id, sent?.replyMessageId ?? null, sent?.httpStatus ?? null, privacy.category);
        this.events.onChange?.();
        return { results: this.results(sourceId) };
      }
      const chunks = splitMessage(content);
      if (chunks.length === 0) return { results: this.results(sourceId) };
      const created = this.store.enqueueChunks(
        sourceId,
        inbound.channel_id,
        chunks.map((c) => ({ content: c, nonce: newNonce() })),
      );
      if (created) {
        this.events.onChange?.();
        await this.events.beforeReply?.(sourceId);
        await this.drain(sourceId);
      } else {
        this.logger.info('重複的回覆請求已忽略（idempotent）', { sourceId });
      }
      return { results: this.results(sourceId) };
    });
  }

  /** Send queued chunks in order; stop at the first chunk that is not `sent`. Caller holds the lock. */
  private async drain(sourceId: string): Promise<void> {
    for (const rec of this.store.getReplies(sourceId)) {
      if (rec.status === 'sent') continue;
      if (rec.status !== 'queued') return; // failed / unknown / sending blocks later chunks
      if (rec.content == null) {
        this.store.markFailed(sourceId, rec.chunk_index, null, 'content_missing');
        this.events.onSettled?.(sourceId, 'failed');
        return;
      }
      this.store.markSending(sourceId, rec.chunk_index); // write-ahead (synchronous=FULL)
      this.events.onChange?.();
      const placeholderId = rec.chunk_index === 0 ? this.store.getPlaceholder(sourceId) : null;
      const repost = (this.events.finalReplyMode?.() ?? 'edit') === 'repost';
      let outcome: SendOutcome;
      let editedPlaceholder = false;
      if (placeholderId && this.sender.editMessage && !repost) {
        editedPlaceholder = true;
        outcome = await this.sender.editMessage(rec.channel_id, placeholderId, {
          content: rec.content,
          mentionRepliedUser: false,
        });
        if (outcome.kind === 'failed' && (outcome.status === 404 || outcome.status === 403)) {
          // Placeholder deleted (404) or no longer editable (403): degrade to a normal POST reply.
          this.logger.info('無法編輯進度佔位訊息，改以一般回覆送出', { sourceId, status: outcome.status });
          this.store.clearPlaceholder(sourceId);
          editedPlaceholder = false;
          outcome = await this.sender.createMessage(rec.channel_id, {
            content: rec.content,
            nonce: rec.nonce,
            replyToMessageId: sourceId,
          });
        }
      } else {
        outcome = await this.sender.createMessage(rec.channel_id, {
          content: rec.content,
          nonce: rec.nonce,
          replyToMessageId: rec.chunk_index === 0 ? sourceId : undefined,
        });
      }
      if (outcome.kind === 'sent') {
        this.store.markSent(sourceId, rec.chunk_index, outcome.id, outcome.status);
        if (placeholderId && !editedPlaceholder && repost && this.sender.deleteMessage) {
          // Repost mode: the real (pinging) reply is out, remove the progress placeholder.
          await Promise.resolve(this.sender.deleteMessage(rec.channel_id, placeholderId)).catch(() => undefined);
        }
        if (editedPlaceholder || placeholderId) this.store.clearPlaceholder(sourceId);
        this.events.onChange?.();
        continue;
      }
      if (outcome.kind === 'failed') {
        this.store.markFailed(sourceId, rec.chunk_index, outcome.status, outcome.code);
        this.logger.warn('回覆失敗', { sourceId, chunk: rec.chunk_index, code: outcome.code });
        this.events.onSettled?.(sourceId, 'failed');
      } else {
        this.store.markUnknown(sourceId, rec.chunk_index, outcome.code, outcome.status);
        this.logger.warn('回覆結果不明（unknown，不會自動重送）', { sourceId, chunk: rec.chunk_index, code: outcome.code });
        const updated = this.store.getReply(sourceId, rec.chunk_index);
        if (updated) this.events.onUnknown?.(updated);
        this.events.onSettled?.(sourceId, 'unknown');
      }
      this.events.onChange?.();
      return;
    }
    const all = this.store.getReplies(sourceId);
    if (all.length === 0) return;
    if (all.every((r) => r.status === 'sent')) {
      this.events.onSettled?.(sourceId, 'sent');
      return;
    }
    const blocked = all.find((r) => r.status === 'unknown' || r.status === 'failed');
    this.events.onSettled?.(sourceId, blocked?.status === 'unknown' ? 'unknown' : 'failed');
  }

  /** After restart: continue sources whose queued chunks were never attempted. */
  async resumeQueued(): Promise<void> {
    for (const sourceId of this.store.sourcesWithQueued()) {
      await this.withLock(sourceId, () => this.drain(sourceId));
    }
  }

  resolve(sourceId: string, chunkIndex: number, action: 'mark_handled' | 'retry'): Promise<ReplyRecord> {
    return this.withLock(sourceId, async () => {
      const rec = this.store.getReply(sourceId, chunkIndex);
      if (!rec) throw new ResolveError('找不到這筆回覆紀錄');
      if (rec.status !== 'unknown' && rec.status !== 'failed') throw new ResolveError('只有 unknown / failed 狀態可以人工處理');
      if (action === 'mark_handled') {
        this.store.markHandled(sourceId, chunkIndex);
        this.store.cancelQueuedAfter(sourceId, chunkIndex);
      } else {
        if (rec.content == null) throw new ResolveError('此紀錄的內容已清除，無法重試');
        this.store.requeue(sourceId, chunkIndex);
        await this.drain(sourceId);
      }
      this.events.onChange?.();
      return this.store.getReply(sourceId, chunkIndex)!;
    });
  }
}
