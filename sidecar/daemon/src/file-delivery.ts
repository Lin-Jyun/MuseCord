import { createHash, randomBytes } from 'node:crypto';
import type { FileDeliveryRow, FileDeliveryStatus, Store } from './db.ts';
import type { DiscordRest } from './discord-rest.ts';
import type { Logger } from './logger.ts';
import type { PrivacyCategory } from './privacy.ts';
import type { ProgressManager } from './progress.ts';
import { FileMismatchError, RelayError, type RelayClient, type RelayFile } from './relay-client.ts';

/** What Muse is offered per message, and what is accepted back. */
export const FILE_TERMS = { max_files: 5, max_total_bytes: 20_971_520, extensions: null, work_minutes: 30 } as const;
const MAX_CONTENT_CHARS = 1800;
const MAX_AGE_MS = 86_400_000;
const RETRY_MS = 30_000;

type FinalStatus = Exclude<FileDeliveryStatus, 'queued' | 'sending'>;

export interface FileDeliveryDeps {
  store: Store;
  rest: Pick<DiscordRest, 'openDm' | 'createFileMessage'>;
  relay: Pick<RelayClient, 'downloadFile' | 'filesDone'>;
  progress: Pick<ProgressManager, 'setStage' | 'waitReady' | 'finish'>;
  logger: Logger;
  /** The switch is on and this account is still a trusted sender. */
  isAllowed: (authorId: string) => boolean;
  hasBotToken: () => boolean;
  /** The outbound privacy check, as for an Owner DM. */
  checkPrivacy: (text: string) => PrivacyCategory | null;
  onBlocked: (sourceId: string, category: PrivacyCategory) => void;
  onChange: () => void;
  retryMs?: number;
}

function validFiles(content: string, files: RelayFile[]): boolean {
  return (
    content.length <= MAX_CONTENT_CHARS &&
    files.length >= 1 &&
    files.length <= FILE_TERMS.max_files &&
    files.every((f) =>
      typeof f?.id === 'string' && /^f_[0-9a-f-]{36}$/.test(f.id) &&
      typeof f.name === 'string' && f.name.length > 0 && f.name.length <= 255 &&
      Number.isSafeInteger(f.size) && f.size > 0 &&
      typeof f.sha256 === 'string' && /^[0-9a-f]{64}$/.test(f.sha256)) &&
    totalBytes(files) <= FILE_TERMS.max_total_bytes
  );
}

const totalBytes = (files: RelayFile[]) => files.reduce((n, f) => n + (Number.isSafeInteger(f?.size) && f.size > 0 ? f.size : 0), 0);

function resultText(status: FinalStatus, code: string | null): string {
  switch (status) {
    case 'sent': return '📬 檔案已私訊給你。';
    case 'unknown': return '⚠️ 不確定檔案有沒有送到，請先看私訊；沒收到的話請再說一次。';
    case 'blocked': return '⚠️ 這份檔案可能含有私人資訊，已自動攔下，沒有送出。';
    case 'declined': return '這份檔案沒有送出。';
    case 'failed':
      return code === 'dm_closed'
        ? '📪 檔案做好了，但我沒辦法私訊你。請開啟「允許來自伺服器成員的私人訊息」後再說一次。'
        : '⚠️ 檔案傳送失敗，請再說一次。';
  }
}

/**
 * Takes the files Muse uploaded to the relay and sends them to the DM of the person who asked.
 *   queued → sending → sent | failed | unknown      (blocked / declined: never sent)
 * The recipient comes only from `inbound_messages`. Files stay in memory, one delivery at a time,
 * apart from the relay loop so text replies keep flowing. As with replies, `unknown` is never resent.
 */
export class FileDeliveryService {
  private readonly o: FileDeliveryDeps;
  /** Earliest next attempt per delivery; absent = now. */
  private readonly retryAt = new Map<string, number>();
  private readonly work = new Set<Promise<void>>();
  /** Results Discord has not taken yet: the timer of the next try. */
  private readonly unreported = new Map<string, ReturnType<typeof setTimeout>>();
  /** Repeated tries under way. Not `work`: the row keeps them safe, so they never count as busy. */
  private readonly reporting = new Set<Promise<void>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private delivering = false;
  private stopped = false;

  constructor(o: FileDeliveryDeps) {
    this.o = o;
  }

  get active(): boolean {
    return this.work.size > 0 || this.o.store.fileDeliveriesPending() > 0;
  }

  /** Durable and idempotent before returning: the relay item is acknowledged right after. */
  accept(sourceId: string, content: string, files: RelayFile[]): void {
    const { store, logger } = this.o;
    if (store.getFileDelivery(sourceId)) return;
    const inbound = store.getInbound(sourceId);
    if (!inbound) {
      logger.warn('收到不明訊息的檔案，不傳送', { source_message_id: sourceId });
      this.track(this.releaseFiles(sourceId));
      return;
    }
    let final: { status: FinalStatus; code: string | null } | null = null;
    let blocked: PrivacyCategory | null = null;
    if (!validFiles(content, files)) final = { status: 'failed', code: 'invalid_files' };
    else if (inbound.trust_scope !== 'owner' || !this.o.isAllowed(inbound.author_id)) final = { status: 'declined', code: null };
    else {
      // Checked before anything is stored, one text at a time so digits of two names never add up to a card number.
      for (const text of [content, ...files.map((f) => f.name)]) blocked ??= this.o.checkPrivacy(text);
      if (blocked) final = { status: 'blocked', code: blocked };
    }
    const row = {
      source_message_id: sourceId,
      author_id: inbound.author_id,
      status: final?.status ?? ('queued' as const),
      nonce: randomBytes(12).toString('base64url'),
      content: final ? null : content,
      files: final ? null : JSON.stringify(files.map(({ id, name, size, sha256 }) => ({ id, name, size, sha256 }))),
      file_count: files.length,
      total_bytes: totalBytes(files),
      placeholder_message_id: store.getPlaceholder(sourceId),
      error_code: final?.code ?? null,
    };
    if (!store.insertFileDelivery(row)) return;
    logger.info('收到 Muse 的檔案', { source_message_id: sourceId, status: row.status, count: row.file_count, bytes: row.total_bytes });
    if (blocked) this.o.onBlocked(sourceId, blocked);
    if (final) this.track(this.announce(sourceId));
    else {
      this.o.progress.setStage(sourceId, 'sending_file');
      this.pump();
    }
    this.o.onChange();
  }

  /** After bootstrap: settle what the last run left behind, then continue. */
  resume(): void {
    for (const row of this.o.store.fileDeliveriesToReport()) this.track(this.announce(row.source_message_id));
    for (const row of this.o.store.fileDeliveriesIn('sending')) this.track(this.settle(row.source_message_id, 'unknown', 'interrupted'));
    this.pump();
  }

  /** The switch, the trusted accounts or a key may have changed: look at everything again now. */
  settingsChanged(): void {
    this.retryAt.clear();
    for (const id of [...this.unreported.keys()]) this.reportAgain(id);
    this.pump();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const t of this.unreported.values()) clearTimeout(t);
    this.unreported.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all([...this.work, ...this.reporting]), new Promise<void>((r) => { timer = setTimeout(r, 3000); })]);
    clearTimeout(timer);
  }

  private track(p: Promise<void>, set = this.work): void {
    const run: Promise<void> = p
      .catch((err) => this.o.logger.error('處理檔案傳送時發生錯誤', { reason: (err as Error).name }))
      .then(() => {
        set.delete(run);
        if (!this.stopped) this.o.onChange();
      });
    set.add(run);
  }

  private pump(): void {
    if (this.delivering || this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const queued = this.o.store.fileDeliveriesIn('queued');
    if (queued.length === 0) return;
    const due = (r: FileDeliveryRow) => this.retryAt.get(r.source_message_id) ?? 0;
    const next = queued.find((r) => due(r) <= Date.now());
    if (!next) {
      this.timer = setTimeout(() => this.pump(), Math.max(1, Math.min(...queued.map(due)) - Date.now()));
      this.timer.unref?.();
      return;
    }
    const id = next.source_message_id;
    this.delivering = true;
    // Settling removes this entry; whatever else happens, even an unexpected error, means waiting.
    this.retryAt.set(id, 0);
    this.track(this.deliver(next).finally(() => {
      this.delivering = false;
      if (this.retryAt.has(id)) this.retryAt.set(id, Date.now() + (this.o.retryMs ?? RETRY_MS));
      this.pump();
    }));
  }

  /** One attempt. Returning without settling leaves the row `queued` for the next one. */
  private async deliver(row: FileDeliveryRow): Promise<void> {
    const { store, rest, logger } = this.o;
    const id = row.source_message_id;
    const inbound = store.getInbound(id);
    if (Date.now() - Date.parse(row.created_at) > MAX_AGE_MS) return this.settle(id, 'failed', 'expired');
    if (!inbound || inbound.trust_scope !== 'owner' || !this.o.isAllowed(inbound.author_id)) return this.settle(id, 'declined', null);
    if (!this.o.hasBotToken()) return;

    const files: Array<{ name: string; data: Uint8Array }> = [];
    for (const f of JSON.parse(row.files ?? '[]') as RelayFile[]) {
      if (this.stopped) return;
      try {
        const data = await this.o.relay.downloadFile(f.id, f.size);
        if (createHash('sha256').update(data).digest('hex') !== f.sha256) throw new FileMismatchError();
        files.push({ name: f.name, data });
      } catch (err) {
        if (this.stopped) return;
        if (err instanceof FileMismatchError) return this.settle(id, 'failed', 'file_mismatch');
        const status = err instanceof RelayError ? err.status : null;
        if (status === 404) return this.settle(id, 'failed', 'file_missing');
        logger.warn('從中繼下載檔案失敗，稍後重試', { source_message_id: id, status });
        return;
      }
    }

    let channelId = inbound.channel_id;
    if (!inbound.is_dm) {
      const dm = await rest.openDm(inbound.author_id);
      if (dm.kind !== 'ok') {
        if (dm.status === 403) return this.settle(id, 'failed', 'dm_closed');
        if (dm.kind === 'failed' && dm.status !== null && dm.status !== 429) return this.settle(id, 'failed', dm.code);
        logger.warn('開啟私訊頻道失敗，稍後重試', { source_message_id: id, code: dm.code }); // nothing was sent
        return;
      }
      channelId = dm.channelId;
    }

    // Everything above took time. From here to the POST nothing may be awaited.
    if (this.stopped) return;
    if (!this.o.isAllowed(inbound.author_id)) return this.settle(id, 'declined', null);
    store.markFileSending(id);
    this.o.onChange();
    const outcome = await rest.createFileMessage(channelId, {
      content: row.content ?? '',
      nonce: row.nonce,
      replyToMessageId: inbound.is_dm ? id : undefined,
      files,
    }, () => this.o.isAllowed(inbound.author_id)).catch(() => ({ kind: 'unknown' as const, status: null, code: 'internal' }));
    if (outcome.kind === 'sent') return this.settle(id, 'sent', null);
    if (outcome.code === 'cancelled') return this.settle(id, 'declined', null);
    return this.settle(id, outcome.kind, outcome.status === 403 ? 'dm_closed' : outcome.code);
  }

  private settle(sourceId: string, status: FinalStatus, code: string | null): Promise<void> {
    this.o.store.settleFileDelivery(sourceId, status, code);
    this.retryAt.delete(sourceId);
    this.o.logger.info('檔案傳送結束', { source_message_id: sourceId, status, code });
    this.o.onChange();
    return this.announce(sourceId);
  }

  /** Tell the person who asked, and let the relay delete the files. */
  private async announce(sourceId: string): Promise<void> {
    try {
      await this.report(sourceId);
    } finally {
      await this.releaseFiles(sourceId);
    }
  }

  /** One try to show the result. While Discord does not take it, the next one is scheduled. */
  private async report(sourceId: string): Promise<void> {
    const { store, progress, logger } = this.o;
    await progress.waitReady(sourceId);
    const row = store.getFileDelivery(sourceId);
    if (!row) return;
    // ProgressManager forgets the message after each try and after a restart; this row must not.
    const messageId = store.getPlaceholder(sourceId) ?? row.placeholder_message_id;
    if (messageId) store.setPlaceholder(sourceId, messageId);
    store.setFilePlaceholder(sourceId, messageId);
    const status = row.status as FinalStatus;
    const text = status === 'sent' && store.getInbound(sourceId)?.is_dm ? null : resultText(status, row.error_code);
    // Forgotten before a new post, so that a crash during it cannot lead to a second one.
    const done = await progress.finish(sourceId, text, () => store.setFilePlaceholder(sourceId, null));
    const givenUp = !done && Date.now() - Date.parse(row.updated_at) > MAX_AGE_MS;
    store.setFilePlaceholder(sourceId, done || givenUp ? null : messageId);
    if (givenUp) logger.warn('一直無法顯示檔案傳送結果，不再重試', { source_message_id: sourceId });
    if (done || givenUp || this.stopped) return;
    const timer = setTimeout(() => this.reportAgain(sourceId), this.o.retryMs ?? RETRY_MS);
    timer.unref?.();
    this.unreported.set(sourceId, timer);
  }

  private reportAgain(sourceId: string): void {
    clearTimeout(this.unreported.get(sourceId));
    this.unreported.delete(sourceId);
    this.track(this.report(sourceId), this.reporting);
  }

  private async releaseFiles(sourceId: string): Promise<void> {
    try {
      await this.o.relay.filesDone(sourceId);
    } catch (err) {
      // The relay deletes them by itself after 24 hours.
      this.o.logger.warn('通知中繼刪除檔案失敗', { source_message_id: sourceId, status: err instanceof RelayError ? err.status : null });
    }
  }
}
