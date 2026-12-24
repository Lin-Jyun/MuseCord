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
  /** What Muse may do with stored files for this message; null = nothing. */
  storage_mode?: string | null;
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

/** Files for other people may wait for the Owner in between: `awaiting_approval`, then `approved`. */
export type FileDeliveryStatus = 'queued' | 'awaiting_approval' | 'approved' | 'sending' | 'sent' | 'failed' | 'unknown' | 'blocked' | 'declined';
export type FinalFileStatus = Exclude<FileDeliveryStatus, 'queued' | 'awaiting_approval' | 'approved' | 'sending'>;

/** What the log page shows: metadata only. */
export interface FileDeliveryRecord {
  source_message_id: string;
  /** For someone other than the Owner. */
  guest: boolean;
  /** `text`: a private text, without files. */
  kind: 'files' | 'text';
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
  /** What the check found (JSON, counts only); NULL = not checked yet. */
  findings: string | null;
  /** The message with the buttons: whom it was sent to, and where it is. */
  approval_user_id: string | null;
  approval_channel_id: string | null;
  approval_message_id: string | null;
  /** That message still has its buttons. */
  approval_open: boolean;
}

export type NewFileDelivery = Omit<FileDeliveryRow, 'kind' | 'created_at' | 'updated_at' | 'findings' | 'approval_user_id' | 'approval_channel_id' | 'approval_message_id' | 'approval_open'> & { kind?: FileDeliveryRecord['kind'] };

/** An attachment of the Owner whose fingerprint has not been taken yet. */
export interface PendingFingerprint { id: number; url: string; size: number; since: string }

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
  placeholder_message_id TEXT,
  storage_mode TEXT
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
  updated_at TEXT NOT NULL,
  guest INTEGER NOT NULL DEFAULT 0,
  findings TEXT,
  approval_user_id TEXT,
  approval_channel_id TEXT,
  approval_message_id TEXT,
  approval_open INTEGER NOT NULL DEFAULT 0,
  private_text INTEGER NOT NULL DEFAULT 0
);
-- Everyone's folder on Muse's computer. Set at first use and never changed, whatever the person is called later.
CREATE TABLE IF NOT EXISTS member_areas (
  author_id TEXT PRIMARY KEY,
  folder TEXT NOT NULL,
  created_at TEXT NOT NULL,
  notice_sent INTEGER NOT NULL DEFAULT 0
);
-- Whose files are whose: SHA-256 and a Discord ID, or 'owner'; "sent" = it has reached that person. Never pruned.
CREATE TABLE IF NOT EXISTS file_fingerprints (
  sha256 TEXT NOT NULL,
  person TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (sha256, person)
);
-- The Owner's attachments still to be fingerprinted. Holds signed links: entries go when done, at the latest after 24 hours.
CREATE TABLE IF NOT EXISTS pending_fingerprints (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL,
  size INTEGER NOT NULL,
  since TEXT NOT NULL
);
-- Who asked for what: only for other people's messages that may be answered with files, and only until that is settled.
CREATE TABLE IF NOT EXISTS file_requests (
  source_message_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  request TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;
/** `file_deliveries` rows that are not finished. */
const OPEN_FILES = `('queued','awaiting_approval','approved','sending')`;
const FILE_REQUEST_MS = 86_400_000;
const PENDING_MS = 86_400_000;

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
    guest: Number(r.guest) === 1,
    kind: Number(r.private_text) === 1 ? 'text' : 'files',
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
    findings: (r.findings as string | null) ?? null,
    approval_user_id: (r.approval_user_id as string | null) ?? null,
    approval_channel_id: (r.approval_channel_id as string | null) ?? null,
    approval_message_id: (r.approval_message_id as string | null) ?? null,
    approval_open: Number(r.approval_open) === 1,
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
    // v0.2.x databases predate the placeholder column, v0.6.0 the storage mode.
    this.addColumns('inbound_messages', { placeholder_message_id: 'TEXT', storage_mode: 'TEXT' });
    this.addColumns('file_fingerprints', { sent: 'INTEGER NOT NULL DEFAULT 0' });
    // v0.6.0 databases know no files for other people, except the ones it declined.
    this.addColumns('file_deliveries', {
      findings: 'TEXT', approval_user_id: 'TEXT', approval_channel_id: 'TEXT', approval_message_id: 'TEXT',
      approval_open: 'INTEGER NOT NULL DEFAULT 0', private_text: 'INTEGER NOT NULL DEFAULT 0', guest: 'INTEGER NOT NULL DEFAULT 0',
    }, {
      guest: `UPDATE file_deliveries SET guest = 1 WHERE source_message_id IN (SELECT source_message_id FROM inbound_messages WHERE trust_scope <> 'owner')`,
    });
  }

  /** Add what an older database lacks; `fill` runs together with the column it belongs to. */
  private addColumns(table: string, columns: Record<string, string>, fill: Record<string, string> = {}): void {
    const present = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((c) => String(c.name)));
    for (const [name, type] of Object.entries(columns)) {
      if (present.has(name)) continue;
      this.db.exec(`BEGIN IMMEDIATE; ALTER TABLE ${table} ADD COLUMN ${name} ${type}; ${fill[name] ? `${fill[name]};` : ''} COMMIT;`);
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
      storage_mode: (r.storage_mode as string | null) ?? null,
    };
  }

  setStorageMode(sourceId: string, mode: string): void {
    this.db.prepare('UPDATE inbound_messages SET storage_mode = ? WHERE source_message_id = ?').run(mode, sourceId);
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
  insertFileDelivery(rec: NewFileDelivery): boolean {
    const ts = now();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO file_deliveries
         (source_message_id, author_id, status, nonce, content, files, file_count, total_bytes, placeholder_message_id, error_code, created_at, updated_at, guest, private_text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.source_message_id, rec.author_id, rec.status, rec.nonce, rec.content, rec.files,
        rec.file_count, rec.total_bytes, rec.placeholder_message_id, rec.error_code, ts, ts, rec.guest ? 1 : 0, rec.kind === 'text' ? 1 : 0,
      );
    return Number(res.changes) === 1;
  }

  getFileDelivery(sourceId: string): FileDeliveryRow | null {
    const r = this.db.prepare('SELECT * FROM file_deliveries WHERE source_message_id = ?').get(sourceId) as Row | undefined;
    return r ? toFileDelivery(r) : null;
  }

  fileDeliveriesIn(status: 'queued' | 'awaiting_approval' | 'approved' | 'sending'): FileDeliveryRow[] {
    return (this.db.prepare('SELECT * FROM file_deliveries WHERE status = ? ORDER BY created_at').all(status) as Row[]).map(toFileDelivery);
  }

  /** Finished, but the asking message or the Owner's message with the buttons was not updated before the app closed. */
  fileDeliveriesToReport(): FileDeliveryRow[] {
    return (this.db
      .prepare(`SELECT * FROM file_deliveries WHERE (placeholder_message_id IS NOT NULL OR approval_open = 1) AND status NOT IN ${OPEN_FILES}`)
      .all() as Row[]).map(toFileDelivery);
  }

  /**
   * Move on only from the expected state; false = something else happened first (a refusal, an expiry).
   * `updated_at` is when the new state began. For `sending`: must be durable BEFORE the Discord POST is issued.
   */
  advanceFileDelivery(sourceId: string, from: FileDeliveryStatus, to: 'queued' | 'awaiting_approval' | 'approved' | 'sending'): boolean {
    const res = this.db.prepare('UPDATE file_deliveries SET status=?, updated_at=? WHERE source_message_id=? AND status=?').run(to, now(), sourceId, from);
    return Number(res.changes) === 1;
  }

  /** Final state, set once: Muse's text, the file names and the stored request are dropped. */
  settleFileDelivery(sourceId: string, status: FinalFileStatus, errorCode: string | null): boolean {
    const res = this.db
      .prepare(`UPDATE file_deliveries SET status=?, error_code=?, content=NULL, files=NULL, updated_at=? WHERE source_message_id=? AND status IN ${OPEN_FILES}`)
      .run(status, errorCode, now(), sourceId);
    this.deleteFileRequest(sourceId);
    return Number(res.changes) === 1;
  }

  setFileFindings(sourceId: string, findings: string): void {
    this.db.prepare('UPDATE file_deliveries SET findings=? WHERE source_message_id=?').run(findings, sourceId);
  }

  /** The Owner now has the message with the buttons. */
  setFileApproval(sourceId: string, userId: string, channelId: string, messageId: string): void {
    this.db
      .prepare('UPDATE file_deliveries SET approval_user_id=?, approval_channel_id=?, approval_message_id=?, approval_open=1 WHERE source_message_id=?')
      .run(userId, channelId, messageId, sourceId);
  }

  /** That message no longer counts, and the Owner has to be asked again. */
  forgetFileApproval(sourceId: string, messageId: string, nonce: string): void {
    this.db
      .prepare(
        `UPDATE file_deliveries SET approval_user_id=NULL, approval_channel_id=NULL, approval_message_id=NULL, approval_open=0, nonce=?
         WHERE source_message_id=? AND approval_message_id=? AND status='awaiting_approval'`,
      )
      .run(nonce, sourceId, messageId);
  }

  closeFileApproval(sourceId: string): void {
    this.db.prepare('UPDATE file_deliveries SET approval_open=0 WHERE source_message_id=?').run(sourceId);
  }

  /** Files other people had made since then, whatever became of them; of one person or of all. */
  countGuestDeliveries(since: string, authorId?: string): number {
    const sql = 'SELECT COUNT(*) AS n FROM file_deliveries WHERE guest = 1 AND private_text = 0 AND created_at >= ?';
    const r = authorId === undefined ? this.db.prepare(sql).get(since) : this.db.prepare(`${sql} AND author_id = ?`).get(since, authorId);
    return Number((r as Row).n);
  }

  // ---------- storage ----------
  /** This person's folder; `make` names it the first time. */
  memberArea(authorId: string, make: () => string): string {
    this.db.prepare('INSERT OR IGNORE INTO member_areas (author_id, folder, created_at) VALUES (?, ?, ?)').run(authorId, make(), now());
    return String((this.db.prepare('SELECT folder FROM member_areas WHERE author_id = ?').get(authorId) as Row).folder);
  }

  /** The person has an area and has not been told yet. */
  areaNoticeDue(authorId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM member_areas WHERE author_id = ? AND notice_sent = 0').get(authorId));
  }

  areaNoticeSent(authorId: string): void {
    this.db.prepare('UPDATE member_areas SET notice_sent = 1 WHERE author_id = ?').run(authorId);
  }

  /**
   * These files belong to this person since `at`, unless someone else had them by then: whoever asks for
   * another person's file must not be able to take it away from them. The Owner only has to stand back
   * for files that have reached someone; one that was refused or blocked proves nothing.
   */
  claimFingerprints(hashes: readonly string[], person: string, at = now()): void {
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO file_fingerprints (sha256, person, created_at)
       SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM file_fingerprints WHERE sha256 = ?1 AND person <> ?2 AND created_at <= ?3 AND (sent = 1 OR ?2 <> 'owner'))`,
    );
    for (const h of hashes) ins.run(h, person, at);
  }

  /** They have reached this person. `approved`: the Owner agreed, so they are this person's too, whoever else has them. */
  fingerprintsSent(hashes: readonly string[], person: string, approved: boolean): void {
    if (approved) {
      const ins = this.db.prepare('INSERT OR IGNORE INTO file_fingerprints (sha256, person, created_at) VALUES (?, ?, ?)');
      for (const h of hashes) ins.run(h, person, now());
    } else this.claimFingerprints(hashes, person);
    const mark = this.db.prepare('UPDATE file_fingerprints SET sent = 1 WHERE sha256 = ? AND person = ?');
    // Someone's file that never arrived gives way. The Owner's attachments are not "sent" to anyone, and stay.
    const giveWay = this.db.prepare(
      `DELETE FROM file_fingerprints WHERE sha256 = ?1 AND person NOT IN (?2, 'owner') AND sent = 0
       AND EXISTS (SELECT 1 FROM file_fingerprints WHERE sha256 = ?1 AND person = ?2)`,
    );
    for (const h of hashes) {
      mark.run(h, person);
      giveWay.run(h, person);
    }
  }

  /** Everyone whose file this is. */
  fingerprintHolders(sha256: string): Array<{ person: string; sent: boolean }> {
    return (this.db.prepare('SELECT person, sent FROM file_fingerprints WHERE sha256 = ?').all(sha256) as Row[]).map((r) => ({ person: String(r.person), sent: Number(r.sent) === 1 }));
  }

  addPendingFingerprints(attachments: ReadonlyArray<{ url: string; size: number }>, since: string): void {
    const ins = this.db.prepare('INSERT INTO pending_fingerprints (url, size, since) VALUES (?, ?, ?)');
    for (const a of attachments) ins.run(a.url, a.size, since);
  }

  pendingFingerprints(): PendingFingerprint[] {
    const rows = this.db.prepare('SELECT * FROM pending_fingerprints WHERE since >= ? ORDER BY id').all(new Date(Date.now() - PENDING_MS).toISOString()) as Row[];
    return rows.map((r) => ({ id: Number(r.id), url: String(r.url), size: Number(r.size), since: String(r.since) }));
  }

  /** One entry, or all of them. */
  dropPendingFingerprints(id?: number): void {
    if (id === undefined) this.db.exec('DELETE FROM pending_fingerprints');
    else this.db.prepare('DELETE FROM pending_fingerprints WHERE id = ?').run(id);
  }

  clearFingerprints(): number {
    return Number(this.db.prepare('DELETE FROM file_fingerprints').run().changes);
  }

  // ---------- requests shown to the Owner ----------
  saveFileRequest(sourceId: string, displayName: string, request: string): void {
    this.db.prepare('INSERT OR REPLACE INTO file_requests (source_message_id, display_name, request, created_at) VALUES (?, ?, ?, ?)').run(sourceId, displayName, request, now());
  }

  getFileRequest(sourceId: string): { display_name: string; request: string } | null {
    const r = this.db
      .prepare('SELECT display_name, request FROM file_requests WHERE source_message_id = ? AND created_at >= ?')
      .get(sourceId, new Date(Date.now() - FILE_REQUEST_MS).toISOString()) as Row | undefined;
    return r ? { display_name: String(r.display_name), request: String(r.request) } : null;
  }

  deleteFileRequest(sourceId: string): void {
    this.db.prepare('DELETE FROM file_requests WHERE source_message_id = ?').run(sourceId);
  }

  /** Deliberately leaves `updated_at` alone: it is when the delivery ended. */
  setFilePlaceholder(sourceId: string, messageId: string | null): void {
    this.db.prepare('UPDATE file_deliveries SET placeholder_message_id = ? WHERE source_message_id = ?').run(messageId, sourceId);
  }

  /** Work left to do; waiting for the Owner is not. */
  fileDeliveriesPending(): number {
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM file_deliveries WHERE status IN ('queued','approved','sending')`).get() as Row).n);
  }

  listFileDeliveries(limit: number): FileDeliveryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT source_message_id, guest, private_text, status, file_count, total_bytes, error_code, created_at, updated_at
         FROM file_deliveries ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(limit) as Row[];
    return rows.map((r) => ({
      source_message_id: String(r.source_message_id),
      guest: Number(r.guest) === 1,
      kind: Number(r.private_text) === 1 ? 'text' : 'files',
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
    this.db.prepare(`DELETE FROM file_deliveries WHERE updated_at < ? AND status NOT IN ${OPEN_FILES}`).run(cutoff);
    this.db.prepare('DELETE FROM pending_fingerprints WHERE since < ?').run(new Date(Date.now() - PENDING_MS).toISOString());
    this.db.prepare('DELETE FROM file_requests WHERE created_at < ?').run(new Date(Date.now() - FILE_REQUEST_MS).toISOString());
    // Messages Muse never picked up within a day are not worth delivering late.
    this.db.prepare('DELETE FROM relay_queue WHERE created_at < ?').run(new Date(Date.now() - 86_400_000).toISOString());
  }
}
