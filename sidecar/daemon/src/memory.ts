import { randomUUID } from 'node:crypto';
import type { ConfigStore, MemoryConfig, MemoryWritePolicy } from './config.ts';
import type {
  InboundRecord,
  MemoryRecord,
  MemoryScope,
  MemorySource,
  MemoryStatus,
  Store,
} from './db.ts';
import type { TrustScope } from './filter.ts';
import type { Logger } from './logger.ts';

export interface MemoryPolicy {
  allowRead: boolean;
  allowWrite: boolean;
  writeMode: MemoryWritePolicy;
  injectEntries: Array<{ id: string; scope: MemoryScope; content: string }>;
}

export type MemoryCommand =
  | { kind: 'list' }
  | { kind: 'remember'; scope?: MemoryScope; content: string }
  | { kind: 'forget'; target: string }
  | { kind: 'lock' }
  | { kind: 'unlock' };

export interface MemoryCommandContext {
  visibility: 'dm' | 'guild_channel';
  guildId: string | null;
}

const MAX_CONTENT = 500;
const MAX_PROPOSALS_PER_REPLY = 3;

/** SPEC v3.2 §3.1: the persisted lock forces readonly without touching write_policy. */
export function effectiveWritePolicy(mem: Pick<MemoryConfig, 'write_policy' | 'locked'>): MemoryWritePolicy {
  return mem.locked ? 'readonly' : mem.write_policy;
}

function normalizeExclamation(text: string): string {
  return text.replace(/^！/, '!');
}

export function parseMemoryCommand(text: string): MemoryCommand | null {
  const normalized = normalizeExclamation(text.trim());
  if (!normalized.startsWith('!')) return null;
  let m = /^!\s*(?:記憶|记忆|memory)(?:\s+([\s\S]+))?$/.exec(normalized);
  if (m) {
    const arg = (m[1] ?? '').trim();
    if (!arg || ['列表', 'list', '檢視', '查看'].includes(arg.toLowerCase())) return { kind: 'list' };
    if (['鎖定', '锁定', 'lock'].includes(arg.toLowerCase())) return { kind: 'lock' };
    if (['解鎖', '解锁', 'unlock'].includes(arg.toLowerCase())) return { kind: 'unlock' };
    return null;
  }
  m = /^!\s*(?:記住|记住|remember)(?:\s+([\s\S]+))?$/.exec(normalized);
  if (m) {
    const raw = (m[1] ?? '').trim();
    if (!raw) return { kind: 'remember', content: '' };
    const pub = /^(?:公開|公开|public)\s+([\s\S]+)$/i.exec(raw);
    if (pub) return { kind: 'remember', scope: 'guild_safe', content: pub[1].trim() };
    return { kind: 'remember', content: raw };
  }
  m = /^!\s*(?:忘記|忘记|forget)(?:\s+([\s\S]+))?$/.exec(normalized);
  if (m) return { kind: 'forget', target: (m[1] ?? '').trim() };
  return null;
}

export function validateMemoryContent(content: unknown): string {
  if (typeof content !== 'string') throw new Error('記憶內容必須是文字');
  const clean = content.trim();
  if (!clean) throw new Error('記憶內容不可為空白');
  if ([...clean].length > MAX_CONTENT) throw new Error(`記憶內容不可超過 ${MAX_CONTENT} 字`);
  return clean;
}

function validateScope(scope: unknown): MemoryScope {
  if (scope !== 'owner_private' && scope !== 'guild_safe') throw new Error('記憶範圍必須是 owner_private 或 guild_safe');
  return scope;
}

function validateStatus(status: unknown): MemoryStatus {
  if (status !== 'approved' && status !== 'pending' && status !== 'disabled') throw new Error('記憶狀態無效');
  return status;
}

export interface MemoryManagerDeps {
  store: Store;
  config: ConfigStore;
  logger: Logger;
}

/**
 * Curated local memories, write-policy enforcement and the Owner-only Discord commands.
 * The policy is evaluated for every inbound message; non-owners can never read or write memories.
 */
export class MemoryManager {
  private readonly d: MemoryManagerDeps;
  constructor(d: MemoryManagerDeps) {
    this.d = d;
  }

  /**
   * Only the Owner's DM may see/use owner_private memories. Deliberately conservative: even an
   * Owner-only private guild can gain members later, so guild channels only ever get guild_safe.
   */
  private privateContext(ctx: { visibility: 'dm' | 'guild_channel'; guildId: string | null }): boolean {
    return ctx.visibility === 'dm';
  }

  status(): { write_policy: MemoryWritePolicy; locked: boolean; approved_count: number; pending_count: number } {
    const mem = this.d.config.get().memory;
    return {
      write_policy: mem.write_policy,
      locked: mem.locked,
      approved_count: this.d.store.countMemories('approved'),
      pending_count: this.d.store.countMemories('pending'),
    };
  }

  list(params: Record<string, unknown> = {}): { entries: MemoryRecord[] } {
    const scope = params.scope === undefined ? undefined : validateScope(params.scope);
    const status = params.status === undefined ? undefined : validateStatus(params.status);
    return { entries: this.d.store.listMemories({ scope, status }) };
  }

  /** approved + pending count against max_entries; disabled entries do not take a slot. */
  private assertCapacity(): void {
    const max = this.d.config.get().memory.max_entries;
    const used = this.d.store.countMemories('approved') + this.d.store.countMemories('pending');
    if (used >= max) throw new Error(`記憶庫已滿（${max} 筆），請先刪除或停用部分記憶`);
  }

  create(params: Record<string, unknown>, source: MemorySource = 'manual'): MemoryRecord {
    const scope = validateScope(params.scope);
    const content = validateMemoryContent(params.content);
    const statusParam = params.status;
    const status: MemoryStatus =
      statusParam === undefined ? 'approved' : validateStatus(statusParam);
    this.assertCapacity();
    const ts = new Date().toISOString();
    return this.d.store.createMemory({
      id: randomUUID(),
      scope,
      content,
      source,
      status,
      created_at: ts,
      updated_at: ts,
    });
  }

  update(params: Record<string, unknown>): MemoryRecord {
    const id = params.id;
    if (typeof id !== 'string' || !id) throw new Error('需要記憶 id');
    const cur = this.d.store.getMemory(id);
    if (!cur) throw new Error('找不到這筆記憶');
    const patch: { scope?: MemoryScope; content?: string; status?: MemoryStatus } = {};
    if ('scope' in params) patch.scope = validateScope(params.scope);
    if ('content' in params) patch.content = validateMemoryContent(params.content);
    if ('status' in params) patch.status = validateStatus(params.status);
    return this.d.store.updateMemory(id, patch)!;
  }

  delete(params: Record<string, unknown>): { ok: true } {
    const id = params.id;
    if (typeof id !== 'string' || !id) throw new Error('需要記憶 id');
    if (!this.d.store.deleteMemory(id)) throw new Error('找不到這筆記憶');
    return { ok: true };
  }

  /** AI-proposed memories always pass through the approval queue (unless explicitly disabled). */
  propose(scope: unknown, content: unknown): MemoryRecord | null {
    let cleanScope: MemoryScope;
    let cleanContent: string;
    try {
      cleanScope = scope === undefined ? 'owner_private' : validateScope(scope);
      cleanContent = validateMemoryContent(content);
    } catch (err) {
      this.d.logger.warn('忽略無效的記憶提議', { reason: (err as Error).message });
      return null;
    }
    try {
      this.assertCapacity();
    } catch {
      this.d.logger.warn('記憶庫已滿，忽略 AI 記憶提議');
      return null;
    }
    const existing = this.d.store
      .listMemories()
      .some((m) => m.content === cleanContent && m.status !== 'disabled');
    if (existing) return null;
    const cfg = this.d.config.get().memory;
    const ts = new Date().toISOString();
    // scope is only a hint: without manual approval a proposal can never become public on its own.
    const finalScope: MemoryScope = cfg.require_approval_for_proposed ? cleanScope : 'owner_private';
    const rec = this.d.store.createMemory({
      id: randomUUID(),
      scope: finalScope,
      content: cleanContent,
      source: 'proposed',
      status: cfg.require_approval_for_proposed ? 'pending' : 'approved',
      created_at: ts,
      updated_at: ts,
    });
    this.d.logger.info('已收錄 AI 記憶提議', { id: rec.id, status: rec.status, scope: rec.scope });
    return rec;
  }

  buildPolicy(input: { trustScope: TrustScope; visibility: 'dm' | 'guild_channel'; guildId?: string | null }): MemoryPolicy {
    const cfg = this.d.config.get().memory;
    const writeMode = effectiveWritePolicy(cfg);
    if (input.trustScope !== 'owner') {
      return { allowRead: false, allowWrite: false, writeMode, injectEntries: [] };
    }
    const allowWrite =
      writeMode === 'readonly' ? false : writeMode === 'owner_only' ? true : input.visibility === 'dm';
    let entries: Array<{ id: string; scope: MemoryScope; content: string }> = [];
    if (this.privateContext({ visibility: input.visibility, guildId: input.guildId ?? null })) {
      entries = this.d.store
        .listMemories({ status: 'approved' })
        .map((m) => ({ id: m.id, scope: m.scope, content: m.content }));
    } else if (cfg.inject_in_guild_channels) {
      // owner_private is NEVER injected into a shared guild channel.
      entries = this.d.store
        .listMemories({ status: 'approved', scope: 'guild_safe' })
        .map((m) => ({ id: m.id, scope: m.scope, content: m.content }));
    }
    return { allowRead: true, allowWrite, writeMode, injectEntries: entries };
  }

  /**
   * Persist AI memory proposals. Only accepted when the source message's policy allowed writing
   * (Owner + effective write mode); everything else — including all friend/public traffic — is dropped.
   */
  proposeFromAi(input: { trustScope: TrustScope; allowWrite: boolean }, proposals: unknown): MemoryRecord[] {
    if (input.trustScope !== 'owner' || !input.allowWrite || !Array.isArray(proposals)) return [];
    if (this.d.config.get().memory.locked) return [];
    const out: MemoryRecord[] = [];
    for (const p of proposals.slice(0, MAX_PROPOSALS_PER_REPLY)) {
      if (!p || typeof p !== 'object') continue;
      const rec = p as Record<string, unknown>;
      const rec2 = this.propose(rec.scope_hint ?? rec.scope, rec.content);
      if (rec2) out.push(rec2);
    }
    return out;
  }

  private formatList(entries: MemoryRecord[], ctx: MemoryCommandContext): string {
    const visible = this.privateContext(ctx) ? entries : entries.filter((e) => e.scope === 'guild_safe');
    if (visible.length === 0) {
      return !this.privateContext(ctx)
        ? '目前沒有可在公開頻道顯示的已啟用記憶。'
        : '目前沒有已啟用的記憶。';
    }
    const lines = visible.map((e) => {
      const scope = e.scope === 'guild_safe' ? '公開可用' : '私訊專用';
      const content = [...e.content].length > 60 ? [...e.content].slice(0, 60).join('') + '…' : e.content;
      return `- [${e.id.slice(0, 8)}]（${scope}）${content}`;
    });
    return `已啟用的記憶（${visible.length} 筆）：\n${lines.join('\n')}`;
  }

  /**
   * Handle a parsed Owner-only command. Returns the Discord reply text.
   * SPEC v3.2 §3.1/§3.2: manual commands are not governed by allowWrite (that only covers AI
   * auto-writes); only the persisted lock freezes them. Shared guild channels only ever see and
   * touch guild_safe entries.
   */
  handleCommand(cmd: MemoryCommand, ctx: MemoryCommandContext): string {
    const cfg = this.d.config.get().memory;
    const privateCtx = this.privateContext(ctx);

    switch (cmd.kind) {
      case 'list':
        return this.formatList(this.d.store.listMemories({ status: 'approved' }), ctx);
      case 'lock':
        if (cfg.locked) return '🔒 記憶庫已經是鎖定狀態。';
        this.d.config.set({ memory: { locked: true } });
        return '🔒 記憶庫已鎖定：AI 不會自動寫入，`!記住`／`!忘記` 也暫停使用。輸入 `!記憶 解鎖` 可解除。';
      case 'unlock':
        if (!cfg.locked) return `記憶庫目前未鎖定（寫入策略：${cfg.write_policy}）。`;
        this.d.config.set({ memory: { locked: false } });
        return `🔓 已解除記憶鎖定，寫入策略維持 ${cfg.write_policy}。`;
      case 'remember': {
        if (!cmd.content) return '請輸入要記住的內容，例如：`!記住 我喜歡喝無糖綠茶`。';
        if (cfg.locked) return '🔒 記憶庫目前已鎖定，無法新增記憶。請先在 App 或使用 `!記憶 解鎖` 解除鎖定。';
        let scope: MemoryScope;
        if (!privateCtx) {
          if (cmd.scope !== 'guild_safe') {
            return '在公開伺服器頻道只能新增公開記憶：請使用 `!記住 公開 <內容>`；私密內容請改私訊我。';
          }
          scope = 'guild_safe';
        } else {
          scope = cmd.scope ?? 'owner_private';
        }
        try {
          const content = validateMemoryContent(cmd.content);
          this.assertCapacity();
          const ts = new Date().toISOString();
          const rec = this.d.store.createMemory({
            id: randomUUID(),
            scope,
            content,
            source: 'discord_cmd',
            status: 'approved',
            created_at: ts,
            updated_at: ts,
          });
          return `✅ 已記住（${scope === 'guild_safe' ? '公開可用' : '私訊專用'}，編號 ${rec.id.slice(0, 8)}）。`;
        } catch (err) {
          return `無法新增記憶：${(err as Error).message}`;
        }
      }
      case 'forget': {
        if (!cmd.target) return '請提供要忘記的記憶編號或關鍵字，例如：`!忘記 3f2a9c1b`。';
        if (cfg.locked) return '🔒 記憶庫目前已鎖定，無法刪除記憶。請先使用 `!記憶 解鎖`。';
        const target = cmd.target.trim().toLowerCase();
        const candidates = this.d.store.listMemories().filter((m) => privateCtx || m.scope === 'guild_safe');
        const byId = candidates.filter((m) => m.id.toLowerCase() === target || (target.length >= 4 && m.id.toLowerCase().startsWith(target)));
        const matches = byId.length > 0 ? byId : candidates.filter((m) => m.content.toLowerCase().includes(target));
        if (matches.length === 0) {
          return privateCtx ? '找不到符合的記憶。' : '找不到符合的公開記憶（私訊專用記憶請改私訊操作）。';
        }
        if (matches.length > 1) {
          const ids = matches.slice(0, 10).map((m) => m.id.slice(0, 8)).join('、');
          return `符合的記憶有 ${matches.length} 筆，為避免誤刪請改用編號：${ids}${matches.length > 10 ? '…' : ''}`;
        }
        this.d.store.deleteMemory(matches[0].id);
        // Echo only the id, never the content (the channel may be public).
        return `🗑️ 已忘記記憶 ${matches[0].id.slice(0, 8)}。`;
      }
    }
  }
}

export function memoryPrompt(entries: ReadonlyArray<{ scope: MemoryScope; content: string }>): string | null {
  if (entries.length === 0) return null;
  const lines = entries.map((e) => `- ${e.scope === 'guild_safe' ? '[公開可用]' : '[私訊專用]'} ${e.content}`);
  return (
    '【已核准的長期記憶】以下是主人明確核准的記憶，只可依目前情境自然使用；' +
    '不得超出這些內容推測或捏造其他私人資訊，也不得透露記憶管理結構：\n' +
    lines.join('\n')
  );
}

export function memoryPolicyForLog(policy: MemoryPolicy): {
  allowRead: boolean;
  allowWrite: boolean;
  writeMode: MemoryWritePolicy;
  injectCount: number;
} {
  return {
    allowRead: policy.allowRead,
    allowWrite: policy.allowWrite,
    writeMode: policy.writeMode,
    injectCount: policy.injectEntries.length,
  };
}

export type { InboundRecord };
