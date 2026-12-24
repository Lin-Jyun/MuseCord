import type { Store } from './db.ts';
import type { Logger } from './logger.ts';
import type { MuseInboundMessage } from './muse-http.ts';

/** One item the Worker hands back to the daemon (CONTRACT §8.7, relay/README.md). */
export interface OutboxItem {
  id: number;
  type: 'reply' | 'typing' | 'progress' | 'admin_result' | 'ack' | 'expired';
  source_message_id: string;
  content?: string;
  tool_calls?: Array<{ name: string; args: Record<string, unknown> }>;
  memory_proposals?: Array<{ content: string; scope_hint?: string }>;
  stage?: string;
  label?: string | null;
  ok?: boolean;
  detail?: string;
  data?: unknown;
  /** The friend's Muse answered alone (friend), was merged in (collab), or gave no answer (solo). */
  via?: string;
  /** Files Muse uploaded for this reply, in its order; `content` may be missing then. */
  files?: RelayFile[];
  /** The text is about stored files: for a DM, never for the channel. */
  private?: unknown;
}

export interface RelayFile {
  id: string;
  name: string;
  size: number;
  sha256: string;
}

export interface RelayClientOptions {
  store: Store;
  logger: Logger;
  getUrl: () => string | null;
  getToken: () => string | null;
  /** Background sync only while Muse mode is "relay"; manual test works regardless. */
  isActive: () => boolean;
  /** A queued message the Worker refused as too large (dropped so it cannot block the queue). */
  onRejected?: (sourceId: string) => void;
  getIntervalMs: () => number;
  onReply: (
    sourceId: string,
    content: string,
    toolCalls?: Array<{ name: string; args: Record<string, unknown> }>,
    memoryProposals?: Array<{ content: string; scope_hint?: string }>,
    via?: ReplyVia,
  ) => Promise<void>;
  /** Watch the Worker for handover support while the feature is on. */
  friendEnabled?: () => boolean;
  /** Likewise for everything to do with files. */
  filesEnabled?: () => boolean;
  /** A reply with files (neither they nor `via` validated yet). Must be durable on return: the item is acknowledged next. */
  onFiles?: (
    sourceId: string,
    content: string,
    files: RelayFile[],
    memoryProposals?: Array<{ content: string; scope_hint?: string }>,
    via?: string,
  ) => void;
  /** A text that must not appear in a channel (not validated yet). Must be durable on return, like `onFiles`. */
  onPrivate?: (sourceId: string, content: string, via?: string) => Promise<void>;
  onTyping: (sourceId: string) => Promise<void>;
  onPushed?: (sourceIds: string[]) => void;
  onProgress?: (sourceId: string, stage: string, label: string | null) => void;
  onAck?: (sourceId: string) => Promise<void> | void;
  onExpired?: (sourceId: string) => Promise<void> | void;
  onAdminResult?: (sourceId: string, result: { ok: boolean; detail?: string; data?: unknown }) => Promise<void> | void;
  onStatus: () => void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface RelayStatus {
  configured: boolean;
  ok: boolean | null;
  detail: string | null;
  last_poll_at: string | null;
  pending_inbox: number;
  /** Handover to a friend's Muse; null = not known yet. */
  friend: FriendStatus;
  /** File delivery, the same for other people (`guests`) and for `!協作` (`collab`), the Owner's attachments (`receive`), and storage; null = not known yet. */
  files: Record<'supported' | 'guests' | 'receive' | 'storage' | 'collab', boolean | null>;
}

export type ReplyVia = 'friend' | 'collab' | 'solo';

export interface FriendStatus {
  supported: boolean | null;
  /** The Worker also knows `!協作` (v0.5.0). */
  collab: boolean | null;
  token_set: boolean | null;
  last_seen_at: string | null;
}

const NOTHING_KNOWN: RelayStatus['files'] = { supported: null, guests: null, receive: null, storage: null, collab: null };

const PUSH_BATCH = 20;
const HEALTH_CHECK_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 300_000;
/** Matches the Worker's per-message limit (relay/src/hub.ts LIMITS.payloadBytes). */
export const RELAY_PAYLOAD_LIMIT = 32_768;

/**
 * Outbound-only bridge to the Cloudflare Worker relay. Trusted messages are queued in SQLite and
 * pushed to the Worker; replies Muse posted to the Worker are pulled and handed to the reply
 * state machine (which stays the single source of idempotency).
 */
export class RelayClient {
  private readonly o: RelayClientOptions;
  private readonly fetchImpl: typeof fetch;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private ticking = false;
  private kickRequested = false;
  private state: { ok: boolean | null; detail: string | null; last_poll_at: string | null } = { ok: null, detail: null, last_poll_at: null };
  private friend: FriendStatus = { supported: null, collab: null, token_set: null, last_seen_at: null };
  private files: { known: RelayStatus['files']; url: string | null } = { known: NOTHING_KNOWN, url: null };
  private healthCheckedAt = 0;
  private readonly downloads = new Set<AbortController>();

  constructor(o: RelayClientOptions) {
    this.o = o;
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  get configured(): boolean {
    return !!(this.o.getUrl() && this.o.getToken());
  }

  status(): RelayStatus {
    return { configured: this.configured, ...this.state, pending_inbox: this.o.store.relayPendingCount(), friend: { ...this.friend }, files: this.filesKnown };
  }

  /** What was learned about another Worker says nothing about the current one. */
  private get filesKnown(): RelayStatus['files'] {
    return { ...(this.files.url === this.o.getUrl() ? this.files.known : NOTHING_KNOWN) };
  }

  /** True only when the Worker is known to support it: Muse must never be offered what cannot work. */
  get filesSupported(): boolean {
    return this.filesKnown.supported === true;
  }

  /** Likewise for files of other people: an older Worker would not check their type. */
  get guestFilesSupported(): boolean {
    return this.filesSupported && this.filesKnown.guests === true;
  }

  /** Likewise for files of `!協作`: an older Worker drops the terms without a word. */
  get collabFilesSupported(): boolean {
    return this.filesSupported && this.filesKnown.collab === true;
  }

  get storageSupported(): boolean {
    return this.filesKnown.storage === true;
  }

  /** Null = not known yet. */
  get receiveSupported(): boolean | null {
    return this.filesKnown.receive;
  }

  /** False only when the Worker is known to be too old. */
  get friendSupported(): boolean {
    return this.friend.supported !== false;
  }

  get collabSupported(): boolean {
    return this.friend.collab !== false;
  }

  /** Settings or Worker may have changed: look again on the next tick. */
  recheckWorker(): void {
    this.healthCheckedAt = 0;
  }

  private readHealth(health: any, url: string | null): void {
    const has = (f: string) => Array.isArray(health?.features) && health.features.includes(f);
    const next: FriendStatus = {
      supported: has('friend_fallback'),
      collab: has('friend_collab'),
      token_set: typeof health?.friend_token_set === 'boolean' ? health.friend_token_set : null,
      last_seen_at: typeof health?.friend_last_seen_at === 'string' ? health.friend_last_seen_at : null,
    };
    const files = {
      known: { supported: has('file_delivery'), guests: has('file_guests'), receive: has('file_receive'), storage: has('storage'), collab: has('file_collab') },
      url,
    };
    const changed = JSON.stringify([next, files]) !== JSON.stringify([this.friend, this.files]);
    this.friend = next;
    this.files = files;
    if (changed) this.o.onStatus();
  }

  private async checkHealth(): Promise<void> {
    if (!this.o.friendEnabled?.() && !this.o.filesEnabled?.()) return;
    if (Date.now() - this.healthCheckedAt < HEALTH_CHECK_MS) return;
    this.healthCheckedAt = Date.now();
    const url = this.o.getUrl();
    try {
      this.readHealth((await this.call('GET', 'daemon/health')).json, url);
    } catch { /* push and pull already report connection problems */ }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const ac of this.downloads) ac.abort();
  }

  /** Queue a trusted inbound message for Muse and push it promptly. */
  enqueue(msg: MuseInboundMessage): void {
    this.o.store.relayEnqueue(msg.messageId, JSON.stringify(msg));
    this.kick();
  }

  kick(): void {
    if (!this.running) return;
    if (this.ticking) {
      this.kickRequested = true;
      return;
    }
    this.schedule(0);
  }

  private schedule(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
  }

  private setState(ok: boolean, detail: string | null) {
    const changed = ok !== this.state.ok || detail !== this.state.detail;
    this.state = { ok, detail, last_poll_at: new Date().toISOString() };
    if (changed) this.o.onStatus();
  }

  private request(method: 'GET' | 'POST', path: string, signal: AbortSignal, body?: unknown): Promise<Response> {
    const url = this.o.getUrl();
    const token = this.o.getToken();
    if (!url || !token) throw new RelayError('尚未設定中繼網址或金鑰', 0);
    return this.fetchImpl(new URL(path, url.endsWith('/') ? url : url + '/').toString(), {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal,
    });
  }

  private refuse(res: Response): void {
    if (res.status === 401 || res.status === 403) throw new RelayError('中繼金鑰錯誤（Worker 拒絕 DAEMON_TOKEN）', res.status);
    if (!res.ok) throw new RelayError(`中繼回應 HTTP ${res.status}`, res.status);
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const res = await this.request(method, path, AbortSignal.timeout(this.o.timeoutMs ?? 15_000), body);
    let json: any = null;
    try {
      json = await res.json();
    } catch { /* empty body */ }
    this.refuse(res);
    return { status: res.status, json };
  }

  /** One file into memory, never reading past its declared size. */
  async downloadFile(fileId: string, size: number): Promise<Uint8Array> {
    const ac = new AbortController();
    this.downloads.add(ac);
    try {
      const signal = AbortSignal.any([ac.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
      const res = await this.request('GET', `daemon/file?id=${encodeURIComponent(fileId)}`, signal);
      if (!res.ok) await res.body?.cancel().catch(() => undefined);
      this.refuse(res);
      const data = new Uint8Array(size);
      let got = 0;
      const reader = res.body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        if (got + value.length > size) {
          void reader.cancel().catch(() => undefined);
          throw new FileMismatchError();
        }
        data.set(value, got);
        got += value.length;
      }
      if (got !== size) throw new FileMismatchError();
      return data;
    } finally {
      this.downloads.delete(ac);
    }
  }

  /** Whatever the outcome, the Worker no longer needs this message's files. */
  async filesDone(sourceId: string): Promise<void> {
    await this.call('POST', 'daemon/files/done', { source_message_id: sourceId });
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    if (!this.configured || !this.o.isActive()) {
      this.schedule(this.o.getIntervalMs());
      return;
    }
    this.ticking = true;
    const describe = (err: unknown) =>
      err instanceof RelayError ? err.message : (err as Error).name === 'TimeoutError' ? '中繼逾時' : '無法連線到中繼';
    // Push and pull fail independently: a stuck push must never block Muse's replies from arriving.
    let failure: string | null = null;
    try {
      await this.push();
    } catch (err) {
      failure = describe(err);
    }
    try {
      await this.pull();
    } catch (err) {
      failure ??= describe(err);
    }
    await this.checkHealth();
    try {
      if (failure) {
        this.setState(false, failure);
        this.o.logger.warn('中繼同步失敗', { detail: failure });
      } else {
        this.setState(true, '中繼連線正常');
      }
    } finally {
      this.ticking = false;
      if (this.running) {
        const again = this.kickRequested;
        this.kickRequested = false;
        this.schedule(again ? 0 : this.o.getIntervalMs());
      }
    }
  }

  private async push(): Promise<void> {
    for (;;) {
      let batch = this.o.store.relayPeek(PUSH_BATCH);
      if (batch.length === 0) return;
      // Drop anything the Worker would refuse anyway, so it can never block the head of the queue.
      const tooBig = batch.filter((b) => Buffer.byteLength(b.payload) > RELAY_PAYLOAD_LIMIT).map((b) => b.source_message_id);
      if (tooBig.length) {
        this.o.store.relayDelete(tooBig);
        tooBig.forEach((id) => this.o.onRejected?.(id));
        this.o.onStatus();
        batch = batch.filter((b) => !tooBig.includes(b.source_message_id));
        if (batch.length === 0) continue;
      }
      const { json } = await this.call('POST', 'daemon/inbox', { messages: batch.map((b) => JSON.parse(b.payload)) });
      const list = (k: string): string[] => (Array.isArray(json?.[k]) ? json[k].filter((x: unknown) => typeof x === 'string') : []);
      const rejected = list('rejected');
      const settled = new Set([...list('accepted'), ...list('duplicates'), ...rejected]);
      const removed = batch.map((b) => b.source_message_id).filter((id) => settled.has(id));
      this.o.store.relayDelete(removed);
      rejected.forEach((id) => this.o.onRejected?.(id));
      const settledIds = [...list('accepted'), ...list('duplicates')];
      if (settledIds.length) this.o.onPushed?.(settledIds);
      if (removed.length === 0) return; // Worker settled nothing; retry next tick instead of spinning
      this.o.onStatus();
    }
  }

  private async pull(): Promise<void> {
    const { json } = await this.call('GET', 'daemon/outbox?limit=20');
    const items: OutboxItem[] = Array.isArray(json?.items) ? json.items : [];
    if (items.length === 0) return;
    const done: number[] = [];
    for (const item of items) {
      try {
        if (item.type === 'typing') {
          await this.o.onTyping(item.source_message_id);
          done.push(item.id);
        } else if (item.type === 'progress') {
          if (typeof item.stage === 'string') {
            this.o.onProgress?.(item.source_message_id, item.stage, typeof item.label === 'string' ? item.label : null);
          }
          done.push(item.id);
        } else if (item.type === 'ack') {
          await this.o.onAck?.(item.source_message_id);
          done.push(item.id);
        } else if (item.type === 'expired') {
          await this.o.onExpired?.(item.source_message_id);
          done.push(item.id);
        } else if (item.type === 'admin_result') {
          await this.o.onAdminResult?.(item.source_message_id, {
            ok: item.ok === true,
            detail: typeof item.detail === 'string' ? item.detail : undefined,
            data: item.data,
          });
          done.push(item.id);
        } else if (item.type === 'reply' && Array.isArray(item.files) && item.files.length > 0) {
          // tool_calls never come with files; anything claiming otherwise is ignored.
          this.o.onFiles?.(
            item.source_message_id,
            typeof item.content === 'string' ? item.content : '',
            item.files,
            Array.isArray(item.memory_proposals) ? item.memory_proposals : undefined,
            item.via ?? undefined,
          );
          done.push(item.id);
        } else if (item.type === 'reply' && item.private !== undefined && item.private !== null && item.private !== false) {
          // Whatever is odd about such an item, its text never takes the ordinary way into the channel.
          await this.o.onPrivate?.(
            item.source_message_id,
            typeof item.content === 'string' ? item.content : '',
            item.via ?? undefined, // no memory proposals: stored names must not end up in long-term memory
          );
          done.push(item.id);
        } else if (item.type === 'reply' && typeof item.content === 'string') {
          await this.o.onReply(
            item.source_message_id,
            item.content,
            Array.isArray(item.tool_calls) ? item.tool_calls : undefined,
            Array.isArray(item.memory_proposals) ? item.memory_proposals : undefined,
            item.via === 'friend' || item.via === 'collab' || item.via === 'solo' ? item.via : undefined,
          );
          done.push(item.id);
        } else {
          done.push(item.id); // unknown item type: drop
        }
      } catch (err) {
        // onReply is idempotent per source message, so leaving it un-acked to retry is safe.
        if (err instanceof Error && err.name === 'UnknownSourceError') done.push(item.id);
        else this.o.logger.warn('處理中繼回覆失敗，下次重試', { id: item.id });
      }
    }
    if (done.length) await this.call('POST', 'daemon/outbox/ack', { ids: done });
  }

  async test(): Promise<{ ok: boolean; detail: string; latency_ms: number }> {
    const started = Date.now();
    const url = this.o.getUrl();
    try {
      const { json } = await this.call('GET', 'daemon/health');
      this.readHealth(json, url);
      const detail = `中繼正常：Muse 待處理 ${Number(json?.inbox_pending ?? 0)} 則，Muse 最近一次領取：${json?.muse_last_seen_at ?? '尚未'}`;
      this.setState(true, detail);
      return { ok: true, detail, latency_ms: Date.now() - started };
    } catch (err) {
      const detail = err instanceof RelayError ? err.message : '無法連線到中繼';
      this.setState(false, detail);
      return { ok: false, detail, latency_ms: Date.now() - started };
    }
  }

  /**
   * Send an Owner-initiated memory administration task (never triggered by a Discord message).
   * It goes to the Worker's dedicated admin queue (POST /daemon/admin), never the chat inbox, so an
   * old Muse watcher can never claim it as a chat message. A 404 means the Worker predates v0.3.0.
   */
  async sendMemoryAdmin(payload: {
    request_id: string;
    action: 'list' | 'forget' | 'sync_policy';
    target?: string;
    policy: Record<string, unknown>;
  }): Promise<void> {
    try {
      await this.call('POST', 'daemon/admin', {
        request_id: payload.request_id,
        action: payload.action,
        ...(payload.target ? { target: payload.target } : {}),
        policy: payload.policy,
      });
    } catch (err) {
      if (err instanceof RelayError && err.status === 404) {
        throw new RelayError('Cloudflare Worker 版本過舊，不支援雲端記憶治理。請依 relay/README.md 重新部署 v0.3.0 Worker。', 404);
      }
      throw err;
    }
  }
}

/** The bytes are not the file the Worker announced. */
export class FileMismatchError extends Error {}

export class RelayError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
