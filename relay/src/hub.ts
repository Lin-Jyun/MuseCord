/**
 * Relay hub logic (runs inside a SQLite-backed Durable Object; tested in Node with node:sqlite).
 *
 *  daemon ──POST /daemon/inbox──▶ inbox ──POST /muse/claim──▶ Muse
 *  daemon ◀─GET /daemon/outbox─── outbox ◀─POST /muse/reply, /muse/progress── Muse
 *
 * Only the first reply per source message is accepted (409 afterwards). Trusted message content
 * lives here only until it is handled, and never longer than 24 hours.
 *
 * Structured outbox items (progress / admin_result) are serialized into the existing
 * `outbox.content` column; reply tool_calls live in a nullable `outbox.tool_calls` column added by a
 * safe ALTER migration. Legacy readers ignore unknown types and extra fields.
 */
import { isDiscordAttachmentUrl } from './image.ts';

export interface SqlCursor { toArray(): Record<string, unknown>[] }
export interface SqlLike { exec(query: string, ...bindings: unknown[]): SqlCursor }

export const LIMITS = {
  batch: 50,
  payloadBytes: 32_768,
  replyChars: 20_000,
  claimMax: 10,
  leaseMin: 15,
  leaseMax: 600,
  maxAttempts: 5,
  progressLabelChars: 60,
  adminDetailChars: 4000,
  adminTargetChars: 500,
  adminUnclaimedMs: 600_000,
  adminLeaseMs: 120_000,
  adminMaxAttempts: 3,
  memoryProposals: 3,
  memoryProposalChars: 500,
  imagesPerMessage: 4,
  imageFetchesPerImage: 5,
  imageFetchesPerWindow: 60,
  imageWindowMs: 600_000,
};

/** Relay protocol advertised by GET /daemon/health so a newer daemon can detect an old Worker. */
export const PROTOCOL_VERSION = 3;
export const FEATURES = ['progress', 'memory_admin', 'tool_calls', 'memory_proposals', 'image_proxy'] as const;

/** Shape returned by GET /daemon/outbox (fields depend on `type`). */
export interface RelayOutboxItem {
  id: number;
  type: string;
  source_message_id: string;
  /** reply text for `reply` items. */
  content?: string;
  /** optional structured music tool calls for `reply` items. */
  tool_calls?: MuseToolCall[];
  /** progress stage: claimed | thinking | searching | drafting. */
  stage?: string;
  /** optional safe progress label (≤60 chars) for `progress` items. */
  label?: string;
  /** admin task success flag for `admin_result` items. */
  ok?: boolean;
  /** optional admin result detail (≤2000 chars). */
  detail?: string;
  /** optional JSON-serializable admin result payload. */
  data?: unknown;
  /** optional AI memory proposals for `reply` items (the daemon decides whether to keep them). */
  memory_proposals?: MemoryProposal[];
}

export interface MemoryProposal {
  content: string;
  scope_hint?: 'owner_private' | 'guild_safe';
}

export type MuseToolCallName = 'music.play' | 'music.pause' | 'music.resume' | 'music.skip' | 'music.stop' | 'music.volume';
export interface MuseToolCall {
  name: MuseToolCallName;
  args: Record<string, unknown>;
}

const SNOWFLAKE = /^\d{17,20}$/;
/** memory_admin request ids live in their own queue and can never collide with Discord snowflakes. */
const ADMIN_REQUEST_ID = /^adm_[A-Za-z0-9-]{8,64}$/;
const ADMIN_ACTIONS = new Set(['list', 'forget', 'sync_policy']);
const PROGRESS_STAGES = new Set(['thinking', 'searching', 'drafting']);
const TOOL_CALL_NAMES = new Set<string>([
  'music.play',
  'music.pause',
  'music.resume',
  'music.skip',
  'music.stop',
  'music.volume',
]);
const MAX_TOOL_CALLS = 10;
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function jsonSafe(value: unknown, seen: Set<object>): boolean {
  if (value === null) return true;
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false; // undefined / function / symbol / bigint
  if (seen.has(value)) return false; // circular reference
  seen.add(value);
  let ok = true;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!jsonSafe(item, seen)) {
        ok = false;
        break;
      }
    }
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      ok = false; // Date / Map / class instances are not plain JSON
    } else {
      for (const item of Object.values(value as Record<string, unknown>)) {
        if (!jsonSafe(item, seen)) {
          ok = false;
          break;
        }
      }
    }
  }
  seen.delete(value);
  return ok;
}

function isJsonSerializable(value: unknown): boolean {
  try {
    return value !== undefined && jsonSafe(value, new Set<object>());
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Validate and normalize the optional reply tool_calls array; throws 400 when malformed. */
function validateToolCalls(raw: unknown): MuseToolCall[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new HubError(400, 'tool_calls must be an array');
  if (raw.length > MAX_TOOL_CALLS) throw new HubError(400, 'tool_calls allows at most 10 items');
  const calls: MuseToolCall[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) throw new HubError(400, 'invalid tool_call');
    const name = item.name;
    if (typeof name !== 'string' || !TOOL_CALL_NAMES.has(name)) throw new HubError(400, 'invalid tool_call name');
    if (!isPlainObject(item.args)) throw new HubError(400, 'tool_call args must be a plain object');
    if (!isJsonSerializable(item.args)) throw new HubError(400, 'tool_call args must be JSON-serializable');
    calls.push({ name: name as MuseToolCallName, args: item.args });
  }
  return calls.length > 0 ? calls : undefined;
}

function parseStoredToolCalls(raw: unknown): MuseToolCall[] | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as MuseToolCall[]) : undefined;
  } catch {
    return undefined;
  }
}

/** Validate optional reply memory_proposals; throws 400 when malformed. */
function validateMemoryProposals(raw: unknown): MemoryProposal[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new HubError(400, 'memory_proposals must be an array');
  if (raw.length > LIMITS.memoryProposals) throw new HubError(400, `memory_proposals allows at most ${LIMITS.memoryProposals} items`);
  const out: MemoryProposal[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) throw new HubError(400, 'invalid memory_proposal');
    const content = item.content;
    if (typeof content !== 'string' || !content.trim()) throw new HubError(400, 'memory_proposal content required');
    if ([...content].length > LIMITS.memoryProposalChars) throw new HubError(400, 'memory_proposal content too long');
    const hint = item.scope_hint ?? item.scope;
    if (hint !== undefined && hint !== 'owner_private' && hint !== 'guild_safe') throw new HubError(400, 'invalid memory_proposal scope_hint');
    out.push({ content: content.trim(), ...(hint !== undefined ? { scope_hint: hint as MemoryProposal['scope_hint'] } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

function parseStoredProposals(raw: unknown): MemoryProposal[] | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as MemoryProposal[]) : undefined;
  } catch {
    return undefined;
  }
}

/** Replace signed Discord links with relay paths, so Muse only ever talks to this Worker. */
function withImagePaths(msg: Record<string, unknown>, id: string): Record<string, unknown> {
  if (!Array.isArray(msg.attachments)) return msg;
  const attachments = msg.attachments.slice(0, LIMITS.imagesPerMessage).flatMap((a: unknown, n) => {
    if (!isPlainObject(a) || !isDiscordAttachmentUrl(a.url)) return [];
    const { url: _hidden, ...rest } = a;
    return [{ ...rest, imagePath: `/muse/image?id=${id}&n=${n}` }];
  });
  return { ...msg, attachments };
}

export class HubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class Hub {
  private readonly sql: SqlLike;
  private readonly now: () => number;

  constructor(sql: SqlLike, now: () => number = () => Date.now()) {
    this.sql = sql;
    this.now = now;
    sql.exec(`CREATE TABLE IF NOT EXISTS inbox (
      source_message_id TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      status TEXT NOT NULL,          -- pending | claimed | done | expired
      claim_until INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,            -- reply | typing | progress | admin_result | ack | expired
      source_message_id TEXT NOT NULL,
      content TEXT,                  -- reply text, or JSON for progress / admin_result
      tool_calls TEXT,               -- JSON tool_calls array for reply items (added in v0.3.0)
      memory_proposals TEXT,         -- JSON memory_proposals array for reply items (added in v0.3.0)
      created_at INTEGER NOT NULL
    )`);
    // Safe migrations for Durable Objects created before these columns existed.
    for (const col of ['tool_calls', 'memory_proposals']) {
      try {
        sql.exec(`SELECT ${col} FROM outbox LIMIT 0`).toArray();
      } catch {
        sql.exec(`ALTER TABLE outbox ADD COLUMN ${col} TEXT`);
      }
    }
    // memory_admin tasks never share the chat inbox: old watchers claim every inbox row as chat,
    // and the inbox is keyed by Discord snowflakes.
    sql.exec(`CREATE TABLE IF NOT EXISTS admin_queue (
      request_id TEXT PRIMARY KEY,
      action TEXT NOT NULL,          -- list | forget | sync_policy
      target TEXT,
      policy TEXT,                   -- JSON snapshot of the daemon's memory policy
      status TEXT NOT NULL,          -- pending | claimed | done | expired
      claim_until INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS replied (source_message_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`);
    // One row per image download (ids only, never links); backs the download limits.
    sql.exec(`CREATE TABLE IF NOT EXISTS image_fetches (source_message_id TEXT NOT NULL, idx INTEGER NOT NULL, created_at INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
  }

  private rows(q: string, ...b: unknown[]) {
    return this.sql.exec(q, ...b).toArray();
  }

  /** Retention; runs at the start of every entry point so no idle period can stretch it past 24h. */
  cleanup(): void {
    const t = this.now();
    this.sql.exec(`DELETE FROM inbox WHERE status IN ('done','expired') AND created_at < ?`, t - 3_600_000);
    this.sql.exec(`DELETE FROM inbox WHERE created_at < ?`, t - 86_400_000);
    this.sql.exec(`DELETE FROM outbox WHERE created_at < ?`, t - 86_400_000);
    this.sql.exec(`DELETE FROM replied WHERE created_at < ?`, t - 7 * 86_400_000);
    this.sql.exec(`DELETE FROM image_fetches WHERE created_at < ?`, t - 86_400_000);
    this.expireAdminTasks(t);
    this.sql.exec(`DELETE FROM admin_queue WHERE status IN ('done','expired') AND created_at < ?`, t - 3_600_000);
  }

  /** Unclaimed for 10 minutes (old watcher) or out of attempts: report a failure to the App. */
  private expireAdminTasks(t: number): void {
    this.sql.exec(`UPDATE admin_queue SET status = 'pending', claim_until = NULL WHERE status = 'claimed' AND claim_until < ? AND attempts < ?`, t, LIMITS.adminMaxAttempts);
    const stale = this.rows(
      `SELECT request_id, attempts FROM admin_queue
       WHERE (status = 'pending' AND created_at < ?) OR (status = 'claimed' AND claim_until < ? AND attempts >= ?)`,
      t - LIMITS.adminUnclaimedMs, t, LIMITS.adminMaxAttempts,
    );
    for (const r of stale) {
      const id = String(r.request_id);
      const neverClaimed = Number(r.attempts) === 0;
      const detail = neverClaimed
        ? 'Muse watcher 尚未支援雲端記憶治理（10 分鐘內沒有領取），請依 docs/muse-relay-setup.md 更新 Muse 提示詞。'
        : 'Muse watcher 多次領取後仍未回報結果，任務已逾時。';
      this.sql.exec(`UPDATE admin_queue SET status = 'expired', target = NULL, policy = NULL WHERE request_id = ?`, id);
      this.sql.exec(
        `INSERT INTO outbox (type, source_message_id, content, created_at) VALUES ('admin_result', ?, ?, ?)`,
        id, JSON.stringify({ ok: false, detail, data: { code: neverClaimed ? 'not_supported' : 'timeout' } }), t,
      );
    }
  }

  // ------------------------------------------------------------------ daemon side
  /**
   * Validate the whole batch before writing anything. Oversized items are reported in `rejected`
   * (never a whole-batch error) so one bad message cannot block the daemon's queue.
   */
  daemonInbox(body: unknown): { accepted: string[]; duplicates: string[]; rejected: string[] } {
    this.cleanup();
    const msgs = (body as { messages?: unknown })?.messages;
    if (!Array.isArray(msgs) || msgs.length === 0 || msgs.length > LIMITS.batch) throw new HubError(400, 'messages must be 1-50 items');
    const items: Array<{ id: string; payload: string }> = [];
    const rejected: string[] = [];
    for (const m of msgs) {
      const id = (m as { messageId?: unknown })?.messageId;
      if (typeof id !== 'string' || !SNOWFLAKE.test(id)) throw new HubError(400, 'invalid messageId');
      if ((m as { kind?: unknown })?.kind === 'memory_admin') throw new HubError(400, 'memory_admin tasks must use POST /daemon/admin');
      const payload = JSON.stringify(m);
      if (new TextEncoder().encode(payload).length > LIMITS.payloadBytes) rejected.push(id);
      else items.push({ id, payload });
    }
    const accepted: string[] = [];
    const duplicates: string[] = [];
    for (const { id, payload } of items) {
      if (this.rows(`SELECT 1 FROM inbox WHERE source_message_id = ?`, id).length > 0) {
        duplicates.push(id);
        continue;
      }
      this.sql.exec(`INSERT INTO inbox (source_message_id, payload, status, attempts, created_at) VALUES (?, ?, 'pending', 0, ?)`, id, payload, this.now());
      accepted.push(id);
    }
    return { accepted, duplicates, rejected };
  }

  daemonOutbox(limit: number): { items: RelayOutboxItem[] } {
    this.cleanup();
    const n = Math.min(Math.max(1, Number.isInteger(limit) ? limit : 20), 50);
    const items = this.rows(`SELECT id, type, source_message_id, content, tool_calls, memory_proposals FROM outbox ORDER BY id LIMIT ?`, n).map((r): RelayOutboxItem => {
      const id = Number(r.id);
      const type = String(r.type);
      const source_message_id = String(r.source_message_id);
      if (type === 'progress') {
        const parsed = parseJsonObject(r.content);
        const rawStage = parsed?.stage;
        const rawLabel = parsed?.label;
        const stage = typeof rawStage === 'string' ? rawStage : 'claimed';
        const label = typeof rawLabel === 'string' ? rawLabel : undefined;
        return { id, type, source_message_id, stage, ...(label !== undefined ? { label } : {}) };
      }
      if (type === 'admin_result') {
        const parsed = parseJsonObject(r.content);
        const rawDetail = parsed?.detail;
        const detail = typeof rawDetail === 'string' ? rawDetail : undefined;
        const hasData = parsed !== null && Object.prototype.hasOwnProperty.call(parsed, 'data');
        return {
          id,
          type,
          source_message_id,
          ok: parsed?.ok === true,
          ...(detail !== undefined ? { detail } : {}),
          ...(hasData ? { data: parsed!.data } : {}),
        };
      }
      const toolCalls = type === 'reply' ? parseStoredToolCalls(r.tool_calls) : undefined;
      const proposals = type === 'reply' ? parseStoredProposals(r.memory_proposals) : undefined;
      return {
        id,
        type,
        source_message_id,
        ...(r.content != null ? { content: String(r.content) } : {}),
        ...(toolCalls !== undefined ? { tool_calls: toolCalls } : {}),
        ...(proposals !== undefined ? { memory_proposals: proposals } : {}),
      };
    });
    return { items };
  }

  daemonAck(body: unknown): { acked: number } {
    this.cleanup();
    const ids = (body as { ids?: unknown })?.ids;
    if (!Array.isArray(ids) || ids.length > 100 || !ids.every((x) => Number.isInteger(x))) throw new HubError(400, 'ids must be ≤100 integers');
    for (const id of ids) this.sql.exec(`DELETE FROM outbox WHERE id = ?`, id);
    return { acked: ids.length };
  }

  /** Queue an Owner-initiated memory_admin task from the MuseCord App (separate from chat). */
  daemonAdmin(body: unknown): { ok: true; request_id: string; duplicate: boolean } {
    this.cleanup();
    const b = (body ?? {}) as { request_id?: unknown; action?: unknown; target?: unknown; policy?: unknown };
    const id = b.request_id;
    if (typeof id !== 'string' || !ADMIN_REQUEST_ID.test(id)) throw new HubError(400, 'invalid request_id');
    if (typeof b.action !== 'string' || !ADMIN_ACTIONS.has(b.action)) throw new HubError(400, 'invalid action');
    let target: string | null = null;
    if (b.action === 'forget') {
      if (typeof b.target !== 'string' || !b.target.trim()) throw new HubError(400, 'forget requires target');
      if (b.target.length > LIMITS.adminTargetChars) throw new HubError(400, 'target too long');
      target = b.target.trim();
    } else if (b.target !== undefined) {
      throw new HubError(400, 'target is only allowed for forget');
    }
    if (b.policy !== undefined && (!isPlainObject(b.policy) || !isJsonSerializable(b.policy))) throw new HubError(400, 'policy must be a plain object');
    if (this.rows(`SELECT 1 FROM admin_queue WHERE request_id = ?`, id).length > 0) return { ok: true, request_id: id, duplicate: true };
    this.sql.exec(
      `INSERT INTO admin_queue (request_id, action, target, policy, status, attempts, created_at) VALUES (?, ?, ?, ?, 'pending', 0, ?)`,
      id, b.action, target, b.policy !== undefined ? JSON.stringify(b.policy) : null, this.now(),
    );
    return { ok: true, request_id: id, duplicate: false };
  }

  health(): {
    ok: true;
    protocol_version: number;
    features: string[];
    inbox_pending: number;
    inbox_claimed: number;
    admin_pending: number;
    outbox: number;
    muse_last_seen_at: string | null;
  } {
    this.cleanup();
    const count = (q: string) => Number(this.rows(q)[0]?.n ?? 0);
    const seen = this.rows(`SELECT v FROM meta WHERE k = 'muse_last_seen'`)[0]?.v;
    return {
      ok: true,
      protocol_version: PROTOCOL_VERSION,
      features: [...FEATURES],
      admin_pending: count(`SELECT COUNT(*) AS n FROM admin_queue WHERE status = 'pending'`),
      inbox_pending: count(`SELECT COUNT(*) AS n FROM inbox WHERE status = 'pending'`),
      inbox_claimed: count(`SELECT COUNT(*) AS n FROM inbox WHERE status = 'claimed'`),
      outbox: count(`SELECT COUNT(*) AS n FROM outbox`),
      muse_last_seen_at: typeof seen === 'string' ? new Date(Number(seen)).toISOString() : null,
    };
  }

  // ------------------------------------------------------------------ Muse side
  private touchMuse() {
    this.sql.exec(`INSERT INTO meta (k, v) VALUES ('muse_last_seen', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, String(this.now()));
  }

  /** Lease up to `max` pending messages. Expired leases return to pending; after 5 attempts a message expires. */
  museClaim(body: unknown): { messages: unknown[] } {
    const b = (body ?? {}) as { max?: unknown; lease_seconds?: unknown };
    const max = Math.min(Math.max(1, Number.isInteger(b.max) ? (b.max as number) : 5), LIMITS.claimMax);
    const lease = Math.min(Math.max(LIMITS.leaseMin, Number.isInteger(b.lease_seconds) ? (b.lease_seconds as number) : 120), LIMITS.leaseMax);
    this.cleanup();
    const t = this.now();
    this.touchMuse();
    const newlyExpired = this.rows(
      `SELECT source_message_id FROM inbox WHERE status = 'claimed' AND claim_until < ? AND attempts >= ?`,
      t, LIMITS.maxAttempts,
    );
    this.sql.exec(`UPDATE inbox SET status = 'expired', payload = '{}' WHERE status = 'claimed' AND claim_until < ? AND attempts >= ?`, t, LIMITS.maxAttempts);
    for (const r of newlyExpired) {
      const id = String(r.source_message_id);
      const already = this.rows(`SELECT 1 FROM outbox WHERE type = 'expired' AND source_message_id = ?`, id).length > 0;
      if (!already) {
        this.sql.exec(`INSERT INTO outbox (type, source_message_id, created_at) VALUES ('expired', ?, ?)`, id, t);
      }
    }
    this.sql.exec(`UPDATE inbox SET status = 'pending', claim_until = NULL WHERE status = 'claimed' AND claim_until < ?`, t);
    const rows = this.rows(`SELECT source_message_id, payload, attempts FROM inbox WHERE status = 'pending' ORDER BY created_at LIMIT ?`, max);
    for (const r of rows) {
      const id = String(r.source_message_id);
      this.sql.exec(`UPDATE inbox SET status = 'claimed', claim_until = ?, attempts = attempts + 1 WHERE source_message_id = ?`, t + lease * 1000, id);
      // One latest unpulled progress item per source; replacing keeps the outbox bounded.
      this.sql.exec(`DELETE FROM outbox WHERE source_message_id = ? AND type = 'progress'`, id);
      this.sql.exec(
        `INSERT INTO outbox (type, source_message_id, content, created_at) VALUES ('progress', ?, ?, ?)`,
        id, JSON.stringify({ stage: 'claimed' }), t,
      );
    }
    return {
      messages: rows.map((r) => ({ ...withImagePaths(JSON.parse(String(r.payload)), String(r.source_message_id)), claim: { attempt: Number(r.attempts) + 1, lease_until: new Date(t + lease * 1000).toISOString() } })),
    };
  }

  private requireKnown(id: unknown): { id: string; status: string; payload: string } {
    this.cleanup();
    if (typeof id !== 'string' || !SNOWFLAKE.test(id)) throw new HubError(400, 'invalid source_message_id');
    const row = this.rows(`SELECT status, payload FROM inbox WHERE source_message_id = ?`, id)[0];
    if (!row) throw new HubError(404, 'unknown source_message_id');
    return { id, status: String(row.status), payload: String(row.payload ?? '{}') };
  }

  /**
   * Authorize one image download: only while Muse holds a live lease on the message, only links
   * MuseCord attached to it, and within the download limits. Returns the link to the Worker, never to Muse.
   */
  museImage(body: unknown): { url: string } {
    const b = (body ?? {}) as { source_message_id?: unknown; index?: unknown };
    const { id, status, payload } = this.requireKnown(b.source_message_id);
    const index = b.index;
    if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= LIMITS.imagesPerMessage) throw new HubError(400, 'invalid image index');
    if (status === 'done' || status === 'expired') throw new HubError(410, 'message already handled');
    const t = this.now();
    if (this.rows(`SELECT 1 FROM inbox WHERE source_message_id = ? AND status = 'claimed' AND claim_until >= ?`, id, t).length === 0) {
      throw new HubError(409, 'message is not claimed');
    }
    const list = parseJsonObject(payload)?.attachments;
    const url = Array.isArray(list) ? (list[index as number] as { url?: unknown } | undefined)?.url : undefined;
    if (!isDiscordAttachmentUrl(url)) throw new HubError(404, 'no such image');
    const count = (where: string, ...args: unknown[]) => Number(this.rows(`SELECT COUNT(*) AS n FROM image_fetches WHERE ${where}`, ...args)[0].n);
    if (count('source_message_id = ? AND idx = ?', id, index) >= LIMITS.imageFetchesPerImage) throw new HubError(429, 'image downloaded too many times');
    if (count('created_at > ?', t - LIMITS.imageWindowMs) >= LIMITS.imageFetchesPerWindow) throw new HubError(429, 'too many image downloads, try later');
    this.sql.exec(`INSERT INTO image_fetches (source_message_id, idx, created_at) VALUES (?, ?, ?)`, id, index, t);
    this.touchMuse();
    return { url };
  }

  museReply(body: unknown): { ok: true } {
    const b = (body ?? {}) as { source_message_id?: unknown; content?: unknown; tool_calls?: unknown; memory_proposals?: unknown };
    const { id, status } = this.requireKnown(b.source_message_id);
    const toolCalls = validateToolCalls(b.tool_calls);
    const proposals = validateMemoryProposals(b.memory_proposals);
    if (b.content !== undefined && typeof b.content !== 'string') throw new HubError(400, 'content must be a string');
    const content = (b.content as string | undefined) ?? '';
    if (content.length > LIMITS.replyChars) throw new HubError(413, 'content too long');
    if (!content.trim() && !toolCalls && !proposals) throw new HubError(400, 'content required');
    this.touchMuse();
    // `replied` covers both replies and acks: a late reply after ack/another reply is refused.
    if (status === 'done' || this.rows(`SELECT 1 FROM replied WHERE source_message_id = ?`, id).length > 0) throw new HubError(409, 'already handled');
    if (status === 'expired') throw new HubError(410, 'expired');
    const t = this.now();
    this.sql.exec(`INSERT INTO replied (source_message_id, created_at) VALUES (?, ?)`, id, t);
    this.sql.exec(`DELETE FROM outbox WHERE source_message_id = ? AND type = 'progress'`, id);
    this.sql.exec(
      `INSERT INTO outbox (type, source_message_id, content, tool_calls, memory_proposals, created_at) VALUES ('reply', ?, ?, ?, ?, ?)`,
      id, content, toolCalls ? JSON.stringify(toolCalls) : null, proposals ? JSON.stringify(proposals) : null, t,
    );
    this.sql.exec(`UPDATE inbox SET status = 'done', payload = '{}' WHERE source_message_id = ?`, id); // drop content
    return { ok: true };
  }

  museTyping(body: unknown): { ok: true } {
    const { id, status } = this.requireKnown((body as { source_message_id?: unknown })?.source_message_id);
    this.touchMuse();
    if (status === 'done' || status === 'expired') return { ok: true }; // nothing to type for
    const pending = this.rows(`SELECT 1 FROM outbox WHERE type = 'typing' AND source_message_id = ?`, id).length > 0;
    if (!pending) this.sql.exec(`INSERT INTO outbox (type, source_message_id, created_at) VALUES ('typing', ?, ?)`, id, this.now());
    return { ok: true };
  }

  /** Update Muse's live thinking progress for a claimed inbox message (latest unpulled only). */
  museProgress(body: unknown): { ok: true } {
    const b = (body ?? {}) as { source_message_id?: unknown; stage?: unknown; label?: unknown };
    const { id, status } = this.requireKnown(b.source_message_id);
    const stage = b.stage;
    if (typeof stage !== 'string' || !PROGRESS_STAGES.has(stage)) throw new HubError(400, 'invalid stage');
    let label: string | undefined;
    if (b.label !== undefined) {
      if (typeof b.label !== 'string') throw new HubError(400, 'label must be a string');
      label = b.label.trim().replace(CONTROL_CHARS, '').trim();
      if (label.length > LIMITS.progressLabelChars) throw new HubError(400, 'label too long');
      if (label === '') label = undefined;
    }
    this.touchMuse();
    if (status === 'done' || status === 'expired') return { ok: true }; // nothing to show for handled messages
    this.sql.exec(`DELETE FROM outbox WHERE source_message_id = ? AND type = 'progress'`, id);
    this.sql.exec(
      `INSERT INTO outbox (type, source_message_id, content, created_at) VALUES ('progress', ?, ?, ?)`,
      id, JSON.stringify(label !== undefined ? { stage, label } : { stage }), this.now(),
    );
    return { ok: true };
  }

  /** Lease pending memory_admin tasks (only watchers that know /muse/admin/claim ever see them). */
  museAdminClaim(body: unknown): { tasks: unknown[] } {
    const b = (body ?? {}) as { max?: unknown };
    const max = Math.min(Math.max(1, Number.isInteger(b.max) ? (b.max as number) : 5), LIMITS.claimMax);
    this.cleanup();
    const t = this.now();
    this.touchMuse();
    const rows = this.rows(`SELECT request_id, action, target, policy, attempts FROM admin_queue WHERE status = 'pending' ORDER BY created_at LIMIT ?`, max);
    for (const r of rows) {
      this.sql.exec(`UPDATE admin_queue SET status = 'claimed', claim_until = ?, attempts = attempts + 1 WHERE request_id = ?`, t + LIMITS.adminLeaseMs, r.request_id);
    }
    return {
      tasks: rows.map((r) => ({
        kind: 'memory_admin',
        request_id: String(r.request_id),
        action: String(r.action),
        ...(r.target != null ? { target: String(r.target) } : {}),
        policy: parseJsonObject(r.policy) ?? {},
        claim: { attempt: Number(r.attempts) + 1, lease_until: new Date(t + LIMITS.adminLeaseMs).toISOString() },
      })),
    };
  }

  /** Store the result of a memory_admin task for the MuseCord App (never sent to Discord). */
  museAdminResult(body: unknown): { ok: true } {
    const b = (body ?? {}) as { request_id?: unknown; ok?: unknown; detail?: unknown; summary?: unknown; data?: unknown };
    this.cleanup();
    const id = b.request_id;
    if (typeof id !== 'string' || !ADMIN_REQUEST_ID.test(id)) throw new HubError(400, 'invalid request_id');
    const row = this.rows(`SELECT status FROM admin_queue WHERE request_id = ?`, id)[0];
    if (!row) throw new HubError(404, 'unknown request_id');
    const status = String(row.status);
    if (status === 'done') throw new HubError(409, 'already handled');
    if (status === 'expired') throw new HubError(410, 'expired');
    if (typeof b.ok !== 'boolean') throw new HubError(400, 'ok must be boolean');
    const rawDetail = b.detail ?? b.summary;
    if (rawDetail !== undefined) {
      if (typeof rawDetail !== 'string') throw new HubError(400, 'detail must be a string');
      if (rawDetail.length > LIMITS.adminDetailChars) throw new HubError(400, 'detail too long');
    }
    if (b.data !== undefined && !isJsonSerializable(b.data)) throw new HubError(400, 'data must be JSON-serializable');
    this.touchMuse();
    const stored: { ok: boolean; detail?: string; data?: unknown } = { ok: b.ok as boolean };
    if (rawDetail !== undefined) stored.detail = rawDetail as string;
    if (b.data !== undefined) stored.data = b.data;
    const t = this.now();
    this.sql.exec(`INSERT INTO outbox (type, source_message_id, content, created_at) VALUES ('admin_result', ?, ?, ?)`, id, JSON.stringify(stored), t);
    this.sql.exec(`UPDATE admin_queue SET status = 'done', target = NULL, policy = NULL WHERE request_id = ?`, id);
    return { ok: true };
  }

  /** Muse decided not to reply. */
  museAck(body: unknown): { ok: true } {
    const { id } = this.requireKnown((body as { source_message_id?: unknown })?.source_message_id);
    this.touchMuse();
    // Already replied: never emit an `ack` (the daemon would delete a final reply's placeholder/message).
    if (this.rows(`SELECT 1 FROM replied WHERE source_message_id = ?`, id).length > 0) return { ok: true };
    const t = this.now();
    this.sql.exec(`INSERT OR IGNORE INTO replied (source_message_id, created_at) VALUES (?, ?)`, id, t);
    this.sql.exec(`UPDATE inbox SET status = 'done', payload = '{}' WHERE source_message_id = ?`, id);
    this.sql.exec(`DELETE FROM outbox WHERE source_message_id = ? AND type = 'progress'`, id);
    this.sql.exec(`INSERT INTO outbox (type, source_message_id, created_at) VALUES ('ack', ?, ?)`, id, t);
    return { ok: true };
  }
}
