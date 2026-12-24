import { createHash, randomBytes } from 'node:crypto';
import type { FileDeliveryRow, FinalFileStatus, InboundRecord, Store } from './db.ts';
import type { DiscordRest, OpenDmOutcome, SendOutcome } from './discord-rest.ts';
import { approvalMessage, closedApproval, hardFinding, ownerWarning, parsePress, readFindings, type Findings } from './file-approval.ts';
import type { FileFinding, scanFiles } from './file-scan.ts';
import type { Logger } from './logger.ts';
import type { PrivacyCategory } from './privacy.ts';
import type { ProgressManager } from './progress.ts';
import { FileMismatchError, RelayError, type RelayClient, type RelayFile } from './relay-client.ts';
import { CHANCE_BYTES, OWNER_PERSON } from './storage.ts';
import { visibleText } from './visible-text.ts';

/** What Muse is offered per message, and what is accepted back. */
export const FILE_TERMS = { max_files: 5, max_total_bytes: 20_971_520, extensions: null, work_minutes: 30 } as const;
/** The same for everyone but the Owner. */
export const GUEST_FILE_TERMS = {
  max_files: 5,
  max_total_bytes: 20_971_520,
  work_minutes: 10,
  extensions: ['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'md', 'csv', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'mp3', 'wav', 'mp4'],
};
/** All guests together, in 24 hours. */
export const GUEST_TOTAL_DAILY = 20;
const MAX_CONTENT_CHARS = 1800;
const MAX_AGE_MS = 86_400_000;
const APPROVAL_MS = 12 * 3_600_000;
const RETRY_MS = 30_000;
const SCAN_LIMITS = { owner: 30_000, guest: 60_000 };
const AREA_NOTICE = '（這份檔案會保存在主人的 Muse，主人看得到；想刪除可以跟我說。）';
/** Not the text from the settings: that one may suggest a DM, which guests cannot write. */
const GUEST_TEXT_BLOCKED = '⚠️ 這則回覆可能含有私人資訊，已自動攔下，沒有送出。';
const GUEST_FOOTER = '（這裡的訊息我看不到，要修改請回頻道 @我）';

type OutFile = { name: string; data: Uint8Array };

export interface FileDeliveryDeps {
  store: Store;
  rest: Pick<DiscordRest, 'openDm' | 'createMessage' | 'createFileMessage' | 'editMessage' | 'acknowledgePress'>;
  relay: Pick<RelayClient, 'downloadFile' | 'filesDone'>;
  progress: Pick<ProgressManager, 'setStage' | 'waitReady' | 'finish' | 'awaitApproval'>;
  logger: Logger;
  /** The switches are on, and whoever wrote this message may still use them. The Owner's private texts need no files. */
  isAllowed: (inbound: InboundRecord, privateText: boolean) => boolean;
  /** Ask the Owner before every guest file, not only before those the check could not clear. */
  approveAll: () => boolean;
  /** The only account that is asked, and whose button press counts. */
  getApprover: () => string | null;
  /** Who helps with `!協作`. */
  getFriendName: () => string;
  hasBotToken: () => boolean;
  /** The outbound privacy check for this person's DM. */
  checkPrivacy: (text: string, guest: boolean) => PrivacyCategory | null;
  scanFiles: typeof scanFiles;
  getKeywords: () => readonly string[];
  onBlocked: (sourceId: string, category: PrivacyCategory | FileFinding | 'other_person_file', privateText?: boolean) => void;
  /** Shown to the Owner instead of a text that did not pass the privacy check. */
  blockedText: () => string;
  /** New files are fingerprinted; the same for areas of other people. */
  storageOn: () => boolean;
  guestStorageOn: () => boolean;
  /** The Owner has a new message with buttons. */
  onApprovalNeeded: () => void;
  onChange: () => void;
  retryMs?: number;
  scanLimits?: { owner: number; guest: number };
}

/** `listed`: only the types other people may get. */
function validFiles(content: string, files: RelayFile[], listed: boolean): boolean {
  return (
    content.length <= MAX_CONTENT_CHARS &&
    files.length >= 1 &&
    files.length <= FILE_TERMS.max_files &&
    files.every((f) =>
      typeof f?.id === 'string' && /^f_[0-9a-f-]{36}$/.test(f.id) &&
      typeof f.name === 'string' && f.name.length > 0 && f.name.length <= 255 &&
      (!listed || GUEST_FILE_TERMS.extensions.includes(/\.([^.]*)$/.exec(f.name)?.[1]!.toLowerCase() ?? '')) &&
      Number.isSafeInteger(f.size) && f.size > 0 &&
      typeof f.sha256 === 'string' && /^[0-9a-f]{64}$/.test(f.sha256)) &&
    totalBytes(files) <= FILE_TERMS.max_total_bytes
  );
}

const validText = (content: string) => content.trim().length > 0 && content.length <= 2000;

const totalBytes = (files: RelayFile[]) => files.reduce((n, f) => n + (Number.isSafeInteger(f?.size) && f.size > 0 ? f.size : 0), 0);

function resultText(status: FinalFileStatus, code: string | null): string {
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

/** What the relay announced, and what every download is checked against. */
const fileList = (r: FileDeliveryRow) => JSON.parse(r.files ?? '[]') as RelayFile[];
const personOf = (r: { guest: boolean; author_id: string }) => (r.guest ? r.author_id : OWNER_PERSON);
const hasReceived = (holders: Array<{ person: string; sent: boolean }>, person: string) => holders.some((h) => h.person === person && h.sent);
const byChance = (f: RelayFile) => f.size <= CHANCE_BYTES;

const newNonce = () => randomBytes(12).toString('base64url');
/** The same for a private text. */
function textResult(status: FinalFileStatus, code: string | null, blocked: string): string {
  if (status === 'sent') return '📬 已私訊給你。';
  if (status === 'blocked') return blocked;
  return code === 'dm_closed' ? '📪 我沒辦法私訊你。請開啟「允許來自伺服器成員的私人訊息」後再說一次。' : '⚠️ 訊息傳送失敗，請再說一次。';
}

/** Discord did nothing, and may do it later: too many requests, or a Bot token that has to be replaced. */
const PASSING = [401, 429];

/** Nothing is left there to edit. */
const messageGone = (r: SendOutcome) => r.kind === 'failed' && (r.status === 404 || r.status === 403);

/** When the Owner's time to answer is up. */
const waitEnds = (r: FileDeliveryRow) => Date.parse(r.updated_at) + APPROVAL_MS;

/**
 * Takes the files Muse uploaded to the relay, checks them, and sends them to the DM of the person who asked.
 *   queued → sending → sent | failed | unknown      (blocked / declined: never sent)
 *   queued → awaiting_approval → approved → sending   for other people, when the Owner has to confirm
 * The recipient comes only from `inbound_messages`. Files stay in memory, one delivery at a time,
 * apart from the relay loop so text replies keep flowing. As with replies, `unknown` is never resent.
 * A private text (a list of stored files) takes the same way, only without files, check and approval.
 */
export class FileDeliveryService {
  private readonly o: FileDeliveryDeps;
  /** Earliest next attempt per delivery; absent = now. */
  private readonly retryAt = new Map<string, number>();
  private readonly work = new Set<Promise<void>>();
  /** Results Discord has not taken yet, and their next try. */
  private readonly unreported = new Map<string, { timer: ReturnType<typeof setTimeout>; again: () => Promise<void> }>();
  /** Repeated tries under way. Not `work`: the row keeps them safe, so they never count as busy. */
  private readonly reporting = new Set<Promise<void>>();
  /** Refused by the Owner while already `sending`: counts as long as Discord has not taken the files. */
  private readonly refused = new Set<string>();
  /** Waiting for the old first account's message to be closed. */
  private readonly movingOn = new Set<string>();
  private readonly stopping = new AbortController();
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The delivery whose files are in memory. */
  private current: string | null = null;
  private stopped = false;

  constructor(o: FileDeliveryDeps) {
    this.o = o;
  }

  get active(): boolean {
    return this.work.size > 0 || this.o.store.fileDeliveriesPending() > 0;
  }

  /**
   * Durable and idempotent before returning: the relay item is acknowledged right after.
   * `via`: how a `!協作` request was answered; the friend's Muse itself never makes files.
   */
  accept(sourceId: string, content: string, files: RelayFile[], via?: string): void {
    const known = via === undefined || via === 'collab' || via === 'solo';
    this.take(sourceId, content, files, via, (guest, text) => known && validFiles(text, files, guest || via === 'collab'));
  }

  /** The same for a text that belongs in a DM. `usable`: false when it cannot be sent whatever it says. */
  acceptText(sourceId: string, content: string, usable: boolean): void {
    this.take(sourceId, content, null, undefined, (_guest, text) => usable && validText(text));
  }

  private take(sourceId: string, content: string, files: RelayFile[] | null, via: string | undefined, valid: (guest: boolean, content: string) => boolean): void {
    const { store, logger } = this.o;
    if (store.getFileDelivery(sourceId)) return;
    const inbound = store.getInbound(sourceId);
    if (!inbound) {
      logger.warn('收到不明訊息的檔案，不傳送', { source_message_id: sourceId });
      if (files) this.track(this.releaseFiles(sourceId));
      return;
    }
    const guest = inbound.trust_scope !== 'owner';
    let final: { status: FinalFileStatus; code: string | null } | null = null;
    let blocked: PrivacyCategory | null = null;
    if (!valid(guest, content)) final = { status: 'failed', code: files ? 'invalid_files' : 'invalid_text' };
    // A guest's message that was never offered files has no stored request.
    else if (!this.allowed(inbound, !files) || (guest && !store.getFileRequest(sourceId))) final = { status: 'declined', code: null };
    else {
      if (guest) content = visibleText(content);
      if (via) {
        const friend = this.o.getFriendName();
        const line = via === 'collab' ? `（和${friend}的 Muse 一起製作）` : `（${friend}的 Muse 沒有回應，以下是單獨製作）`;
        content = content.trim() ? `${line}\n${content}` : line;
      }
      // Checked before anything is stored, one text at a time so digits of two names never add up to a card number.
      for (const text of [content, ...(files ?? []).map((f) => f.name)]) blocked ??= this.o.checkPrivacy(text, guest);
      if (blocked) final = { status: 'blocked', code: blocked };
    }
    const row = {
      source_message_id: sourceId,
      author_id: inbound.author_id,
      guest,
      kind: files ? 'files' as const : 'text' as const,
      status: final?.status ?? ('queued' as const),
      nonce: newNonce(),
      content: final ? null : content,
      files: final ? null : JSON.stringify((files ?? []).map(({ id, name, size, sha256 }) => ({ id, name, size, sha256 }))),
      file_count: files?.length ?? 0,
      total_bytes: totalBytes(files ?? []),
      placeholder_message_id: store.getPlaceholder(sourceId),
      error_code: final?.code ?? null,
    };
    if (!store.insertFileDelivery(row)) return;
    logger.info(files ? '收到 Muse 的檔案' : '收到要私訊的文字', { source_message_id: sourceId, status: row.status, count: row.file_count, bytes: row.total_bytes });
    // Muse has them by now, whatever becomes of this delivery. Not from a list that is not in order.
    if (files && row.status !== 'failed' && this.o.storageOn()) store.claimFingerprints(files.map((f) => f.sha256), personOf(row));
    if (blocked) this.o.onBlocked(sourceId, blocked, !files);
    if (final) {
      store.deleteFileRequest(sourceId);
      this.track(this.announce(sourceId));
    } else {
      if (files) this.o.progress.setStage(sourceId, guest ? 'scanning_file' : 'sending_file');
      this.pump();
    }
    this.o.onChange();
  }

  /** After bootstrap: settle what the last run left behind, then continue. */
  resume(): void {
    for (const row of this.o.store.fileDeliveriesToReport()) {
      if (row.placeholder_message_id) this.track(this.announce(row.source_message_id));
      if (row.approval_open) this.track(this.closeApproval(row.source_message_id));
    }
    for (const row of this.o.store.fileDeliveriesIn('sending')) this.track(this.settle(row.source_message_id, 'unknown', 'interrupted'));
    this.pump();
  }

  /** The switch, the trusted accounts or a key may have changed: look at everything again now. */
  settingsChanged(): void {
    this.retryAt.clear();
    for (const key of [...this.unreported.keys()]) this.tryAgain(key);
    this.pump();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopping.abort();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const { timer } of this.unreported.values()) clearTimeout(timer);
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

  /** A button in the Owner's DM. Whatever does not match exactly is ignored without an answer. */
  onInteraction(d: unknown): void {
    const press = this.stopped ? null : parsePress(d);
    if (!press || press.userId !== this.o.getApprover()) return;
    const { store, logger } = this.o;
    const id = press.sourceId;
    const row = store.getFileDelivery(id);
    if (!row?.guest || !row.approval_message_id || row.approval_message_id !== press.messageId) return;
    this.track(this.o.rest.acknowledgePress(press.interactionId, press.token), this.reporting);
    logger.info('收到檔案確認按鈕', { source_message_id: id, action: press.action, status: row.status });
    if (this.sweep(row)) return;
    if (press.action === 'send') {
      if (store.advanceFileDelivery(id, 'awaiting_approval', 'approved')) {
        this.retryAt.delete(id); // left over from asking
        this.o.onChange();
        this.pump();
        return;
      }
    } else if (row.status === 'awaiting_approval' || row.status === 'approved') {
      this.track(this.settle(id, 'declined', 'owner_declined'));
      return;
    } else if (row.status === 'sending') {
      this.refused.add(id);
      return;
    }
    if (row.status !== 'approved' && row.status !== 'sending') this.track(this.closeApproval(id), this.reporting);
  }

  /** Ends a wait that is over: 12 hours, or whoever asked may no longer use this. */
  private sweep(row: FileDeliveryRow): boolean {
    if (row.status !== 'awaiting_approval') return false;
    const id = row.source_message_id;
    const inbound = this.o.store.getInbound(id);
    if (!inbound || !this.allowed(inbound, false)) this.track(this.settle(id, 'declined', null));
    else if (waitEnds(row) <= Date.now()) this.track(this.settle(id, 'declined', 'approval_expired'));
    else return false;
    return true;
  }

  private pump(): void {
    if (this.stopped) return;
    const { store } = this.o;
    const waiting = store.fileDeliveriesIn('awaiting_approval').filter((r) => r.source_message_id === this.current || !this.sweep(r));
    const approver = this.o.getApprover();
    for (const r of waiting) {
      const id = r.source_message_id;
      if (approver && r.approval_message_id && r.approval_user_id !== approver && !this.movingOn.has(id) && !this.unreported.has(`approval:${id}`)) {
        this.track(this.handOver(r), this.reporting);
      }
    }
    if (this.current !== null) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // The Owner's own files first: checking someone else's must not hold them up longer than needed.
    const open = [...store.fileDeliveriesIn('queued'), ...store.fileDeliveriesIn('approved'), ...waiting.filter((r) => !r.approval_message_id)]
      .sort((a, b) => Number(a.guest) - Number(b.guest) || a.created_at.localeCompare(b.created_at));
    const due = (r: FileDeliveryRow) => this.retryAt.get(r.source_message_id) ?? 0;
    const next = open.find((r) => due(r) <= Date.now());
    if (!next) {
      const at = Math.min(...open.map(due), ...waiting.map(waitEnds));
      if (at === Infinity) return;
      this.timer = setTimeout(() => this.pump(), Math.max(1, at - Date.now()));
      this.timer.unref?.();
      return;
    }
    const id = next.source_message_id;
    this.current = id;
    // Settling removes this entry; whatever else happens, even an unexpected error, means waiting.
    this.retryAt.set(id, 0);
    this.track(this.deliver(next).finally(() => {
      this.current = null;
      if (this.retryAt.has(id)) this.retryAt.set(id, Date.now() + (this.o.retryMs ?? RETRY_MS));
      this.pump();
    }));
  }

  /** One attempt. Returning without settling leaves the row as it is for the next one. */
  private async deliver(row: FileDeliveryRow): Promise<void> {
    const { store } = this.o;
    const id = row.source_message_id;
    const inbound = store.getInbound(id);
    if (row.status !== 'awaiting_approval' && Date.now() - Date.parse(row.created_at) > MAX_AGE_MS) return this.settle(id, 'failed', 'expired');
    if (!inbound || !this.allowed(inbound, row.kind === 'text')) return this.settle(id, 'declined', null);
    if (this.isSomeoneElses(row)) return this.blockForeign(id);
    if (!this.o.hasBotToken()) return;
    const guest = inbound.trust_scope !== 'owner';
    if (row.kind === 'text') {
      await this.send(row, inbound, null, [row.content]);
      return;
    }

    const files = await this.download(row);
    if (!files || this.stopped) return;
    if (!this.allowed(inbound, false)) return this.settle(id, 'declined', null);

    // Checked once: the hashes in the row tie every later attempt to these very files.
    let findings: Findings;
    if (row.findings !== null) findings = JSON.parse(row.findings) as Findings;
    else {
      findings = await this.check(files, guest);
      if (this.stopped) return;
      store.setFileFindings(id, JSON.stringify(findings));
      this.o.logger.info('檔案檢查完成', { source_message_id: id, findings });
    }
    if (!guest) {
      await this.send(row, inbound, files, [row.content, ownerWarning(findings)]);
      return;
    }

    if (row.status === 'queued') {
      const hard = hardFinding(findings);
      if (hard) {
        this.o.onBlocked(id, hard);
        return this.settle(id, 'blocked', hard);
      }
      if (!this.allowed(inbound, false)) return this.settle(id, 'declined', null);
      if (this.isSomeoneElses(row)) return this.blockForeign(id);
      if (this.mustAsk(row, findings)) {
        if (!store.advanceFileDelivery(id, 'queued', 'awaiting_approval')) return;
        this.o.onChange();
        await this.showWaiting(id);
        return this.askOwner(id, inbound, files, findings);
      }
    }
    if (row.status === 'awaiting_approval') return this.askOwner(id, inbound, files, findings);
    const kept = !!inbound.storage_mode && store.areaNoticeDue(inbound.author_id);
    if (!(await this.send(row, inbound, files, [row.content, kept ? `${AREA_NOTICE}\n${GUEST_FOOTER}` : GUEST_FOOTER], findings))) return;
    if (kept) store.areaNoticeSent(inbound.author_id);
  }

  /** null = try again later, or already settled. */
  private async download(row: FileDeliveryRow): Promise<OutFile[] | null> {
    const id = row.source_message_id;
    const files: OutFile[] = [];
    for (const f of fileList(row)) {
      if (this.stopped) return null;
      try {
        const data = await this.o.relay.downloadFile(f.id, f.size);
        if (createHash('sha256').update(data).digest('hex') !== f.sha256) throw new FileMismatchError();
        files.push({ name: f.name, data });
      } catch (err) {
        if (this.stopped) return null;
        const status = err instanceof RelayError ? err.status : null;
        if (err instanceof FileMismatchError) await this.settle(id, 'failed', 'file_mismatch');
        else if (status === 404) await this.settle(id, 'failed', 'file_missing');
        else this.o.logger.warn('從中繼下載檔案失敗，稍後重試', { source_message_id: id, status });
        return null;
      }
    }
    return files;
  }

  /** Whatever goes wrong, or takes too long, means the files could not be checked. */
  private async check(files: OutFile[], guest: boolean): Promise<Findings> {
    const limit = (this.o.scanLimits ?? SCAN_LIMITS)[guest ? 'guest' : 'owner'];
    const late = new AbortController();
    const signal = AbortSignal.any([late.signal, this.stopping.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cut = new Promise<null>((resolve) => {
      signal.addEventListener('abort', () => resolve(null), { once: true });
      timer = setTimeout(() => late.abort(), limit);
    });
    try {
      // The scanner stops a little earlier by itself, so that what it has found by then still counts.
      const scan = this.o.scanFiles(files, this.o.getKeywords(), { totalTimeoutMs: Math.ceil(limit * 0.95), signal });
      return readFindings((await Promise.race([scan, cut]))?.findings, files.length);
    } catch (err) {
      this.o.logger.warn('檢查檔案時發生錯誤', { reason: (err as Error).name });
      return readFindings(null, files.length);
    } finally {
      clearTimeout(timer);
    }
  }

  private allowed(inbound: InboundRecord, privateText: boolean): boolean {
    if (!this.o.isAllowed(inbound, privateText)) return false;
    if (inbound.trust_scope === 'owner') return true;
    // What Muse sends may come out of the area: with that switched off, it stays where it is.
    return this.o.guestStorageOn() || !(privateText || inbound.storage_mode);
  }

  private mustAsk(row: FileDeliveryRow, findings: Findings): boolean {
    if (this.matches(row).length > 0) return true;
    return !this.isReturning(row) && (this.o.approveAll() || Object.keys(findings).length > 0);
  }

  /**
   * A guest's files that are, byte for byte, the Owner's or another person's. Compared with storage off
   * too: what was stored is still on Muse's computer.
   */
  private matches(row: FileDeliveryRow): RelayFile[] {
    if (!row.guest) return [];
    return fileList(row).filter((f) => {
      const holders = this.o.store.fingerprintHolders(f.sha256);
      return !(byChance(f) && hasReceived(holders, row.author_id)) && holders.some((h) => h.person !== row.author_id);
    });
  }

  /** Not for this person, whatever the Owner says. A small file may match by chance: there the Owner decides. */
  private isSomeoneElses(row: FileDeliveryRow): boolean {
    return this.matches(row).some((f) => !byChance(f));
  }

  /** Nothing but files this very person has been sent before. */
  private isReturning(row: FileDeliveryRow): boolean {
    const files = fileList(row);
    return this.o.guestStorageOn() && files.length > 0 && files.every((f) => hasReceived(this.o.store.fingerprintHolders(f.sha256), row.author_id));
  }

  private blockForeign(id: string): Promise<void> {
    this.o.onBlocked(id, 'other_person_file');
    return this.settle(id, 'blocked', 'other_person_file');
  }

  private async showWaiting(id: string): Promise<void> {
    const { store, progress } = this.o;
    await progress.waitReady(id);
    // Kept with the delivery: hours may pass, and the progress task may be gone by then.
    const messageId = store.getPlaceholder(id) ?? store.getFileDelivery(id)?.placeholder_message_id ?? null;
    if (messageId) store.setPlaceholder(id, messageId);
    store.setFilePlaceholder(id, messageId);
    await progress.awaitApproval(id);
  }

  /** Files, findings and two buttons for the Owner. Tried again until Discord takes it or refuses it for good. */
  private async askOwner(id: string, inbound: InboundRecord, files: OutFile[], findings: Findings): Promise<void> {
    const { store, rest, logger } = this.o;
    const approver = this.o.getApprover();
    if (!approver) return;
    const failed = (r: Exclude<OpenDmOutcome | SendOutcome, { kind: 'ok' | 'sent' }>, passing: number[]) => {
      if (r.status === 403) return this.settle(id, 'declined', 'owner_dm_closed');
      if (r.kind === 'failed' && r.status !== null && !passing.includes(r.status)) return this.settle(id, 'failed', r.code);
      logger.warn('無法請主人確認檔案，稍後重試', { source_message_id: id, status: r.status, code: r.code });
    };
    const dm = await rest.openDm(approver);
    if (dm.kind !== 'ok') return failed(dm, PASSING);
    const row = store.getFileDelivery(id);
    const wanted = () => !this.stopped && this.allowed(inbound, false);
    if (row?.status !== 'awaiting_approval' || !wanted()) return; // the next look at the waiting ones ends it
    const outcome = await rest.createFileMessage(dm.channelId, { ...approvalMessage(row, store.getFileRequest(id), findings, this.matches(row).filter(byChance).length), files }, wanted);
    if (outcome.kind !== 'sent') return failed(outcome, [...PASSING, 404]); // 404: the DM channel is gone, the next attempt opens it again
    store.setFileApproval(id, approver, dm.channelId, outcome.id);
    logger.info('已請主人確認檔案', { source_message_id: id });
    this.o.onApprovalNeeded();
  }

  /** To the person who asked; true once it has arrived. No `files`: a private text. `findings` only for guests' files. */
  private async send(row: FileDeliveryRow, inbound: InboundRecord, files: OutFile[] | null, text: Array<string | null>, findings?: Findings): Promise<boolean> {
    const end = async (status: FinalFileStatus, code: string | null) => {
      await this.settle(row.source_message_id, status, code);
      return status === 'sent';
    };
    const { store, rest, logger } = this.o;
    const id = row.source_message_id;
    if (findings) this.o.progress.setStage(id, 'sending_file');
    let channelId = inbound.channel_id;
    if (!inbound.is_dm) {
      const dm = await rest.openDm(inbound.author_id);
      if (dm.kind !== 'ok') {
        if (dm.status === 403) return end('failed', 'dm_closed');
        if (dm.kind === 'failed' && dm.status !== null && !PASSING.includes(dm.status)) return end('failed', dm.code);
        logger.warn('開啟私訊頻道失敗，稍後重試', { source_message_id: id, code: dm.code }); // nothing was sent
        return false;
      }
      channelId = dm.channelId;
    }

    // Everything above took time. From here to the POST nothing may be awaited.
    if (this.stopped) return false;
    const allowed = () => this.allowed(inbound, row.kind === 'text');
    if (!allowed()) return end('declined', null);
    if (this.isSomeoneElses(row)) {
      await this.blockForeign(id);
      return false;
    }
    // Sent without asking only as long as that is still the rule; otherwise the next attempt asks.
    const cleared = () => !findings || row.status === 'approved' || !this.mustAsk(row, findings);
    if (!cleared()) return false;
    if (!store.advanceFileDelivery(id, row.status, 'sending')) return false; // refused meanwhile
    this.o.onChange();
    const msg = { content: text.filter(Boolean).join('\n\n'), nonce: row.nonce, replyToMessageId: inbound.is_dm ? id : undefined };
    const wanted = () => allowed() && cleared() && !this.refused.has(id) && !this.isSomeoneElses(row);
    const outcome = await (files ? rest.createFileMessage(channelId, { ...msg, files }, wanted) : rest.createMessage(channelId, msg, wanted)).catch(() => ({ kind: 'unknown' as const, status: null, code: 'internal' }));
    if (outcome.kind === 'sent') {
      if (this.o.storageOn()) store.fingerprintsSent(fileList(row).map((f) => f.sha256), personOf(row), row.status === 'approved');
      return end('sent', null);
    }
    if (outcome.code === 'cancelled') {
      if (this.refused.has(id)) return end('declined', 'owner_declined');
      if (!allowed() || !this.isSomeoneElses(row)) return end('declined', null);
      await this.blockForeign(id);
      return false;
    }
    if (outcome.status === 401 || outcome.code === 'missing_token') {
      if (this.refused.has(id)) return end('declined', 'owner_declined');
      logger.warn('Discord 不接受 Bot Token，稍後重試', { source_message_id: id }); // nothing was sent
      store.advanceFileDelivery(id, 'sending', row.status as 'queued' | 'approved');
      return false;
    }
    return end(outcome.kind, outcome.status === 403 ? 'dm_closed' : outcome.code);
  }

  /** The first result counts; everything after it is ignored. */
  private async settle(sourceId: string, status: FinalFileStatus, code: string | null): Promise<void> {
    if (!this.o.store.settleFileDelivery(sourceId, status, code)) return;
    this.retryAt.delete(sourceId);
    this.refused.delete(sourceId);
    this.o.logger.info('檔案傳送結束', { source_message_id: sourceId, status, code });
    this.o.onChange();
    await Promise.all([this.announce(sourceId), this.closeApproval(sourceId)]);
  }

  /**
   * The first trusted account is another one now: close the message the old one has, then ask the new one.
   * Until Discord has taken that, the row still names the old account, so this also resumes after a restart.
   */
  private async handOver(row: FileDeliveryRow): Promise<void> {
    const id = row.source_message_id;
    this.movingOn.add(id);
    try {
      const r = await this.o.rest.editMessage(row.approval_channel_id!, row.approval_message_id!, { content: closedApproval(row, true), components: [] });
      if (r.kind !== 'sent' && !messageGone(r)) {
        this.later(`approval:${id}`, async () => this.pump());
        return;
      }
      // A new nonce: for the old one Discord may hand back the message that was just closed.
      this.o.store.forgetFileApproval(id, row.approval_message_id!, newNonce());
      this.retryAt.delete(id);
    } finally {
      this.movingOn.delete(id);
    }
    this.pump();
  }

  /** Show the result in the Owner's message and take the buttons away. */
  private async closeApproval(sourceId: string): Promise<void> {
    const { store, rest, logger } = this.o;
    const row = store.getFileDelivery(sourceId);
    if (!row?.approval_channel_id || !row.approval_message_id) return;
    const r = await rest.editMessage(row.approval_channel_id, row.approval_message_id, { content: closedApproval(row), components: [] });
    const gone = messageGone(r);
    const givenUp = r.kind !== 'sent' && !gone && Date.now() - Date.parse(row.updated_at) > MAX_AGE_MS;
    if (givenUp) logger.warn('一直無法更新確認訊息，不再重試', { source_message_id: sourceId });
    if (r.kind === 'sent' || gone || givenUp) store.closeFileApproval(sourceId);
    else this.later(`approval:${sourceId}`, () => this.closeApproval(sourceId));
  }

  /** Tell the person who asked, and let the relay delete the files. */
  private async announce(sourceId: string): Promise<void> {
    try {
      await this.report(sourceId);
    } finally {
      if (this.o.store.getFileDelivery(sourceId)?.kind !== 'text') await this.releaseFiles(sourceId);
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
    const status = row.status as FinalFileStatus;
    const text = row.kind === 'text' ? textResult(status, row.error_code, row.guest ? GUEST_TEXT_BLOCKED : this.o.blockedText())
      : status === 'sent' && store.getInbound(sourceId)?.is_dm ? null : resultText(status, row.error_code);
    // Forgotten before a new post, so that a crash during it cannot lead to a second one.
    const done = await progress.finish(sourceId, text, () => store.setFilePlaceholder(sourceId, null));
    const givenUp = !done && Date.now() - Date.parse(row.updated_at) > MAX_AGE_MS;
    store.setFilePlaceholder(sourceId, done || givenUp ? null : messageId);
    if (givenUp) logger.warn('一直無法顯示檔案傳送結果，不再重試', { source_message_id: sourceId });
    if (!done && !givenUp) this.later(sourceId, () => this.report(sourceId));
  }

  private later(key: string, again: () => Promise<void>): void {
    if (this.stopped) return;
    clearTimeout(this.unreported.get(key)?.timer);
    const timer = setTimeout(() => this.tryAgain(key), this.o.retryMs ?? RETRY_MS);
    timer.unref?.();
    this.unreported.set(key, { timer, again });
  }

  private tryAgain(key: string): void {
    const entry = this.unreported.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.unreported.delete(key);
    this.track(entry.again(), this.reporting);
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
