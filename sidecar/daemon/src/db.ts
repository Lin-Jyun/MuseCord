import { DatabaseSync } from 'node:sqlite';

export type ReplyStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'unknown' | 'blocked_privacy';

export interface InboundRecord {
  source_message_id: string;
  channel_id: string;
  guild_id: string | null;
  author_id: string;
  is_dm: boolean;
  trust_scope: 'owner' | 'friend' | 'public';
  received_at: string;
  placeholder_message_id?: string | null;
}

export interface ReplyRecord {
  source_message_id: string;
  chunk_index: number;
  nonce: string;
  channel_id: string;
  status: ReplyStatus;
  reply_message_id: string | null;
  http_status: number | null;
  error_code: string | null;
  content: string | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
}

export interface AuditRecord {
  source_message_id: string;
  chunk_index: number;
  channel_id: string;
  status: ReplyStatus;
  reply_message_id: string | null;
  http_status: number | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  duration_ms: number | null;
}

export type FileDeliveryStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'unknown' | 'blocked' | 'declined';

/** What the log page shows: metadata only. */
export interface FileDeliveryRecord {
  source_message_id: string;
  status: FileDeliveryStatus;
  file_count: number;
  total_bytes: number;
  error_code: string | null;
  created_at: string;
  updated_at: string;
}

export interface FileDeliveryRow extends FileDeliveryRecord {
  author_id: string;
  nonce: string;
  /** Muse's text and the file list (JSON); both are NULL once the delivery is finished. */
  content: string | null;
  files: string | null;
  /** The progress message to turn into the result; cleared once that has happened, or can no longer be tried safely. */
  placeholder_message_id: string | null;
}

export interface GatewayState {
  session_id: string | null;
  resume_gateway_url: string | null;
  last_seq: number | null;
}

export type MemoryScope = 'owner_private' | 'guild_safe';
export type MemorySource = 'manual' | 'discord_cmd' | 'proposed';
export type MemoryStatus = 'approved' | 'pending' | 'disabled';

export interface MemoryRecord {
  id: string;
  scope: MemoryScope;
  content: string;
  source: MemorySource;
  status: MemoryStatus;
  created_at: string;
  updated_at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS gateway_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  session_id TEXT,
  resume_gateway_url TEXT,
  last_seq INTEGER,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS inbound_messages (
  source_message_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  guild_id TEXT,
  author_id TEXT NOT NULL,
  is_dm INTEGER NOT NULL,
  trust_scope TEXT NOT NULL,
  received_at TEXT NOT NULL,
  placeholder_message_id TEXT
);
CREATE TABLE IF NOT EXISTS reply_records (
  source_message_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  nonce TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  status TEXT NOT NULL,
  reply_message_id TEXT,
  http_status INTEGER,
  error_code TEXT,
  content TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sent_at TEXT,
  PRIMARY KEY (source_message_id, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_reply_status ON reply_records(status);
-- Trusted messages waiting to be pushed to the Worker relay (content deleted once pushed).
CREATE TABLE IF NOT EXISTS relay_queue (
  source_message_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reply_updated ON reply_records(updated_at);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
CREATE TABLE IF NOT EXISTS music_tool_call_executions (
  source_message_id TEXT NOT NULL,
  tool_call_index INTEGER NOT NULL,
  executed_at TEXT NOT NULL,
  PRIMARY KEY (source_message_id, tool_call_index)
);
CREATE TABLE IF NOT EXISTS file_deliveries (
  source_message_id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL,
  status TEXT NOT NULL,
  nonce TEXT NOT NULL,
  content TEXT,
  files TEXT,
  file_count INTEGER NOT NULL,
  total_bytes INTEGER NOT NULL,
  placeholder_message_id TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const now = () => new Date().toISOString();

type Row = Record<string, unknown>;

function toReply(r: Row): ReplyRecord {
  return {
    source_message_id: String(r.source_message_id),
    chunk_index: Number(r.chunk_index),
    nonce: String(r.nonce),
    channel_id: String(r.channel_id),
    status: r.status as ReplyStatus,
    reply_message_id: (r.reply_message_id as string | null) ?? null,
    http_status: r.http_status == null ? null : Number(r.http_status),
    error_code: (r.error_code as string | null) ?? null,
    content: (r.content as string | null) ?? null,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    sent_at: (r.sent_at as string | null) ?? null,
  };
}

function toFileDelivery(r: Row): FileDeliveryRow {
  return {
    source_message_id: String(r.source_message_id),
    author_id: String(r.author_id),
    status: r.status as FileDeliveryStatus,
    nonce: String(r.nonce),
    content: (r.content as string | null) ?? null,
    files: (r.files as string | null) ?? null,
    file_count: Number(r.file_count),
    total_bytes: Number(r.total_bytes),
    placeholder_message_id: (r.placeholder_message_id as string | null) ?? null,
    error_code: (r.error_code as string | null) ?? null,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}

function toMemory(r: Row): MemoryRecord {
  return {
    id: String(r.id),
    scope: r.scope as MemoryScope,
    content: String(r.content),
    source: r.source as MemorySource,
    status: r.status as MemoryStatus,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}

export function toAudit(r: ReplyRecord): AuditRecord {
  return {
    source_message_id: r.source_message_id,
    chunk_index: r.chunk_index,
    channel_id: r.channel_id,
    status: r.status,
    reply_message_id: r.reply_message_id,
    http_status: r.http_status,
    error_code: r.error_code,
    created_at: r.created_at,
    updated_at: r.updated_at,
    duration_ms: r.sent_at ? Date.parse(r.sent_at) - Date.parse(r.created_at) : null,
  };
}

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    // FULL: a reply marked 'sending' must survive a crash so it can become 'unknown'.
    this.db.exec('PRAGMA synchronous = FULL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    // v0.2.x databases predate the placeholder column.
    const cols = this.db.prepare(`PRAGMA table_info(inbound_messages)`).all() as Row[];
    if (!cols.some((c) => String(c.name) === 'placeholder_message_id')) {
      this.db.exec(`ALTER TABLE inbound_messages ADD COLUMN placeholder_message_id TEXT`);
    }
  }

  close(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch { /* ignore */ }
    this.db.close();
  }

  // ---------- gateway state ----------
  getGatewayState(): GatewayState {
    const r = this.db.prepare('SELECT session_id, resume_gateway_url, last_seq FROM gateway_state WHERE id = 1').get() as Row | undefined;
    return {
      session_id: (r?.session_id as string | null) ?? null,
      resume_gateway_url: (r?.resume_gateway_url as string | null) ?? null,
      last_seq: r?.last_seq == null ? null : Number(r.last_seq),
    };
  }

  saveGatewayState(s: GatewayState): void {
    this.db
      .prepare(
        `INSERT INTO gateway_state (id, session_id, resume_gateway_url, last_seq, updated_at) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, resume_gateway_url=excluded.resume_gateway_url,
         last_seq=excluded.last_seq, updated_at=excluded.updated_at`,
      )
      .run(s.session_id, s.resume_gateway_url, s.last_seq, now());
  }

  // ---------- inbound (dedupe) ----------
  /** Returns false if this message id was already recorded (RESUME replay / duplicate). */
  insertInbound(rec: InboundRecord): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO inbound_messages (source_message_id, channel_id, guild_id, author_id, is_dm, trust_scope, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(rec.source_message_id, rec.channel_id, rec.guild_id, rec.author_id, rec.is_dm ? 1 : 0, rec.trust_scope, rec.received_at);
    return Number(res.changes) === 1;
  }

  getInbound(id: string): InboundRecord | null {
    const r = this.db.prepare('SELECT * FROM inbound_messages WHERE source_message_id = ?').get(id) as Row | undefined;
    if (!r) return null;
    return {
      source_message_id: String(r.source_message_id),
      channel_id: String(r.channel_id),
      guild_id: (r.guild_id as string | null) ?? null,
      author_id: String(r.author_id),
      is_dm: Number(r.is_dm) === 1,
      trust_scope: r.trust_scope as InboundRecord['trust_scope'],
      received_at: String(r.received_at),
      placeholder_message_id: (r.placeholder_message_id as string | null) ?? null,
    };
  }

  setPlaceholder(sourceId: string, messageId: string): void {
    this.db.prepare('UPDATE inbound_messages SET placeholder_message_id = ? WHERE source_message_id = ?').run(messageId, sourceId);
  }

  getPlaceholder(sourceId: string): string | null {
    const r = this.db.prepare('SELECT placeholder_message_id FROM inbound_messages WHERE source_message_id = ?').get(sourceId) as Row | undefined;
    return (r?.placeholder_message_id as string | null) ?? null;
  }

  clearPlaceholder(sourceId: string): void {
    this.db.prepare('UPDATE inbound_messages SET placeholder_message_id = NULL WHERE source_message_id = ?').run(sourceId);
  }

  // ---------- replies ----------
  getReplies(sourceId: string): ReplyRecord[] {
    return (this.db.prepare('SELECT * FROM reply_records WHERE source_message_id = ? ORDER BY chunk_index').all(sourceId) as Row[]).map(toReply);
  }

  getReply(sourceId: string, idx: number): ReplyRecord | null {
    const r = this.db.prepare('SELECT * FROM reply_records WHERE source_message_id = ? AND chunk_index = ?').get(sourceId, idx) as Row | undefined;
    return r ? toReply(r) : null;
  }

  /** Atomically create all chunk rows as 'queued'. Returns false if rows already exist (idempotent). */
  enqueueChunks(sourceId: string, channelId: string, chunks: Array<{ content: string; nonce: string }>): boolean {
    const ts = now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const exists = this.db.prepare('SELECT 1 FROM reply_records WHERE source_message_id = ? LIMIT 1').get(sourceId);
      if (exists) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const ins = this.db.prepare(
        `INSERT INTO reply_records (source_message_id, chunk_index, nonce, channel_id, status, content, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`,
      );
      chunks.forEach((c, i) => ins.run(sourceId, i, c.nonce, channelId, c.content, ts, ts));
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Write-ahead: must be durable BEFORE the Discord POST is issued. */
  markSending(sourceId: string, idx: number): void {
    this.db.prepare(`UPDATE reply_records SET status='sending', updated_at=? WHERE source_message_id=? AND chunk_index=?`).run(now(), sourceId, idx);
  }

  markSent(sourceId: string, idx: number, replyId: string, httpStatus: number): void {
    const ts = now();
    this.db
      .prepare(
        `UPDATE reply_records SET status='sent', reply_message_id=?, http_status=?, error_code=NULL, content=NULL, updated_at=?, sent_at=?
         WHERE source_message_id=? AND chunk_index=?`,
      )
      .run(replyId, httpStatus, ts, ts, sourceId, idx);
  }

  /** Record a privacy-blocked reply: metadata only, never the original content. */
  markBlockedPrivacy(sourceId: string, channelId: string, replyMessageId: string | null, httpStatus: number | null, category: string): void {
    const ts = now();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO reply_records
         (source_message_id, chunk_index, nonce, channel_id, status, reply_message_id, http_status, error_code, content, created_at, updated_at, sent_at)
         VALUES (?, 0, '', ?, 'blocked_privacy', ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(sourceId, channelId, replyMessageId, httpStatus, category, ts, ts, ts);
  }

  markFailed(sourceId: string, idx: number, httpStatus: number | null, errorCode: string): void {
    this.db
      .prepare(`UPDATE reply_records SET status='failed', http_status=?, error_code=?, updated_at=? WHERE source_message_id=? AND chunk_index=?`)
      .run(httpStatus, errorCode, now(), sourceId, idx);
  }

  /** User confirmed this chunk is dealt with: settle it and drop the stored content. */
  markHandled(sourceId: string, idx: number): void {
    this.db
      .prepare(`UPDATE reply_records SET status='failed', error_code='manually_resolved', content=NULL, updated_at=? WHERE source_message_id=? AND chunk_index=?`)
      .run(now(), sourceId, idx);
  }

  markUnknown(sourceId: string, idx: number, errorCode: string, httpStatus: number | null = null): void {
    this.db
      .prepare(`UPDATE reply_records SET status='unknown', http_status=?, error_code=?, updated_at=? WHERE source_message_id=? AND chunk_index=?`)
      .run(httpStatus, errorCode, now(), sourceId, idx);
  }

  /** Manual retry: only allowed while the content is still stored (unknown keeps it). */
  requeue(sourceId: string, idx: number): void {
    this.db
      .prepare(`UPDATE reply_records SET status='queued', error_code=NULL, http_status=NULL, updated_at=? WHERE source_message_id=? AND chunk_index=?`)
      .run(now(), sourceId, idx);
  }

  cancelQueuedAfter(sourceId: string, idx: number): void {
    this.db
      .prepare(
        `UPDATE reply_records SET status='failed', error_code='cancelled', content=NULL, updated_at=?
         WHERE source_message_id=? AND chunk_index>? AND status='queued'`,
      )
      .run(now(), sourceId, idx);
  }

  /** Crash recovery: anything left in 'sending' may or may not have reached Discord. */
  recoverSendingToUnknown(): number {
    const res = this.db
      .prepare(`UPDATE reply_records SET status='unknown', error_code='interrupted', updated_at=? WHERE status='sending'`)
      .run(now());
    return Number(res.changes);
  }

  /** Sources that still have queued chunks (resumable once the predecessor chain is 'sent'). */
  sourcesWithQueued(): string[] {
    return (this.db.prepare(`SELECT DISTINCT source_message_id FROM reply_records WHERE status='queued'`).all() as Row[]).map((r) =>
      String(r.source_message_id),
    );
  }

  listAudit(limit: number, status?: ReplyStatus): AuditRecord[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM reply_records WHERE status = ? ORDER BY updated_at DESC LIMIT ?').all(status, limit)
      : this.db.prepare('SELECT * FROM reply_records ORDER BY updated_at DESC LIMIT ?').all(limit);
    return (rows as Row[]).map(toReply).map(toAudit);
  }

  countByStatus(): Record<ReplyStatus, number> {
    const out: Record<ReplyStatus, number> = { queued: 0, sending: 0, sent: 0, failed: 0, unknown: 0, blocked_privacy: 0 };
    for (const r of this.db.prepare('SELECT status, COUNT(*) AS n FROM reply_records GROUP BY status').all() as Row[]) {
      out[r.status as ReplyStatus] = Number(r.n);
    }
    return out;
  }

  // ---------- file deliveries ----------
  /** Returns false if this message already has a delivery (the relay repeats items until acknowledged). */
  insertFileDelivery(rec: Omit<FileDeliveryRow, 'created_at' | 'updated_at'>): boolean {
    const ts = now();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO file_deliveries
         (source_message_id, author_id, status, nonce, content, files, file_count, total_bytes, placeholder_message_id, error_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.source_message_id, rec.author_id, rec.status, rec.nonce, rec.content, rec.files,
        rec.file_count, rec.total_bytes, rec.placeholder_message_id, rec.error_code, ts, ts,
      );
    return Number(res.changes) === 1;
  }

  getFileDelivery(sourceId: string): FileDeliveryRow | null {
    const r = this.db.prepare('SELECT * FROM file_deliveries WHERE source_message_id = ?').get(sourceId) as Row | undefined;
    return r ? toFileDelivery(r) : null;
  }

  fileDeliveriesIn(status: 'queued' | 'sending'): FileDeliveryRow[] {
    return (this.db.prepare('SELECT * FROM file_deliveries WHERE status = ? ORDER BY created_at').all(status) as Row[]).map(toFileDelivery);
  }

  /** Finished, but the asking message was not updated before the app closed. */
  fileDeliveriesToReport(): FileDeliveryRow[] {
    return (this.db
      .prepare(`SELECT * FROM file_deliveries WHERE placeholder_message_id IS NOT NULL AND status NOT IN ('queued','sending')`)
      .all() as Row[]).map(toFileDelivery);
  }

  /** Write-ahead: must be durable BEFORE the Discord POST is issued. */
  markFileSending(sourceId: string): void {
    this.db.prepare(`UPDATE file_deliveries SET status='sending', updated_at=? WHERE source_message_id=?`).run(now(), sourceId);
  }

  /** Final state: Muse's text and the file names are dropped. */
  settleFileDelivery(sourceId: string, status: Exclude<FileDeliveryStatus, 'queued' | 'sending'>, errorCode: string | null): void {
    this.db
      .prepare('UPDATE file_deliveries SET status=?, error_code=?, content=NULL, files=NULL, updated_at=? WHERE source_message_id=?')
      .run(status, errorCode, now(), sourceId);
  }

  /** Deliberately leaves `updated_at` alone: it is when the delivery ended. */
  setFilePlaceholder(sourceId: string, messageId: string | null): void {
    this.db.prepare('UPDATE file_deliveries SET placeholder_message_id = ? WHERE source_message_id = ?').run(messageId, sourceId);
  }

  fileDeliveriesPending(): number {
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM file_deliveries WHERE status IN ('queued','sending')`).get() as Row).n);
  }

  listFileDeliveries(limit: number): FileDeliveryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT source_message_id, status, file_count, total_bytes, error_code, created_at, updated_at
         FROM file_deliveries ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(limit) as Row[];
    return rows.map((r) => ({
      source_message_id: String(r.source_message_id),
      status: r.status as FileDeliveryStatus,
      file_count: Number(r.file_count),
      total_bytes: Number(r.total_bytes),
      error_code: (r.error_code as string | null) ?? null,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    }));
  }

  // ---------- relay queue ----------
  relayEnqueue(sourceId: string, payload: string): void {
    this.db.prepare('INSERT OR IGNORE INTO relay_queue (source_message_id, payload, created_at) VALUES (?, ?, ?)').run(sourceId, payload, now());
  }

  relayPeek(limit: number): Array<{ source_message_id: string; payload: string }> {
    return (this.db.prepare('SELECT source_message_id, payload FROM relay_queue ORDER BY created_at LIMIT ?').all(limit) as Row[]).map((r) => ({
      source_message_id: String(r.source_message_id),
      payload: String(r.payload),
    }));
  }

  relayDelete(ids: string[]): void {
    const del = this.db.prepare('DELETE FROM relay_queue WHERE source_message_id = ?');
    for (const id of ids) del.run(id);
  }

  relayPendingCount(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM relay_queue').get() as Row).n);
  }

  // ---------- curated memories ----------
  listMemories(filter: { scope?: MemoryScope; status?: MemoryStatus; limit?: number } = {}): MemoryRecord[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.scope) {
      where.push('scope = ?');
      args.push(filter.scope);
    }
    if (filter.status) {
      where.push('status = ?');
      args.push(filter.status);
    }
    const limit = Math.min(500, Math.max(1, filter.limit ?? 500));
    const rows = this.db
      .prepare(`SELECT * FROM memories ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ${limit}`)
      .all(...(args as never[])) as Row[];
    return rows.map(toMemory);
  }

  getMemory(id: string): MemoryRecord | null {
    const r = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as Row | undefined;
    return r ? toMemory(r) : null;
  }

  countMemories(status?: MemoryStatus): number {
    const r = status
      ? (this.db.prepare('SELECT COUNT(*) AS n FROM memories WHERE status = ?').get(status) as Row)
      : (this.db.prepare('SELECT COUNT(*) AS n FROM memories').get() as Row);
    return Number(r?.n ?? 0);
  }

  createMemory(rec: MemoryRecord): MemoryRecord {
    this.db
      .prepare(
        `INSERT INTO memories (id, scope, content, source, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(rec.id, rec.scope, rec.content, rec.source, rec.status, rec.created_at, rec.updated_at);
    return this.getMemory(rec.id)!;
  }

  updateMemory(id: string, patch: { scope?: MemoryScope; content?: string; status?: MemoryStatus }): MemoryRecord | null {
    const cur = this.getMemory(id);
    if (!cur) return null;
    const next = {
      scope: patch.scope ?? cur.scope,
      content: patch.content ?? cur.content,
      status: patch.status ?? cur.status,
    };
    this.db
      .prepare('UPDATE memories SET scope = ?, content = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(next.scope, next.content, next.status, now(), id);
    return this.getMemory(id);
  }

  deleteMemory(id: string): boolean {
    const res = this.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ---------- music tool_call idempotency (SPEC v3.2 §6.4 / §6.5) ----------
  /** Atomically claim (source_message_id, tool_call_index). Returns false if already executed. */
  claimMusicToolCall(sourceMessageId: string, toolCallIndex: number): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO music_tool_call_executions (source_message_id, tool_call_index, executed_at)
         VALUES (?, ?, ?)`,
      )
      .run(sourceMessageId, toolCallIndex, now());
    return Number(res.changes) === 1;
  }

  hasMusicToolCall(sourceMessageId: string, toolCallIndex: number): boolean {
    const r = this.db
      .prepare('SELECT 1 FROM music_tool_call_executions WHERE source_message_id = ? AND tool_call_index = ?')
      .get(sourceMessageId, toolCallIndex);
    return Boolean(r);
  }

  /** Retention: drop inbound context and settled reply metadata older than `days`. */
  prune(days = 30): void {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    this.db.prepare('DELETE FROM inbound_messages WHERE received_at < ?').run(cutoff);
    this.db.prepare(`DELETE FROM reply_records WHERE updated_at < ? AND status IN ('sent','failed','blocked_privacy')`).run(cutoff);
    this.db.prepare('DELETE FROM music_tool_call_executions WHERE executed_at < ?').run(cutoff);
    this.db.prepare(`DELETE FROM file_deliveries WHERE updated_at < ? AND status NOT IN ('queued','sending')`).run(cutoff);
    // Messages Muse never picked up within a day are not worth delivering late.
    this.db.prepare('DELETE FROM relay_queue WHERE created_at < ?').run(new Date(Date.now() - 86_400_000).toISOString());
  }
}
