import { guestGuard } from './access.ts';
import { imageGuard, type FileAttachment, type ImageAttachment } from './attachments.ts';
import { validateEndpoint, type MemoryWritePolicy, type MuseConfig } from './config.ts';
import type { Logger } from './logger.ts';
import type { MemoryScope } from './db.ts';
import { memoryPrompt } from './memory.ts';
import { privacySystemPrompt, type PrivacyContext } from './privacy.ts';
import type { StorageTerms } from './storage.ts';

export interface MuseInboundMessage {
  messageId: string;
  channelId: string;
  guildId: string | null;
  authorId: string;
  authorDisplayName: string;
  isDM: boolean;
  trustScope: 'owner' | 'friend' | 'public';
  /** Separate conversations per speaker: owner | friend:<id> | public:<channel>:<user>. */
  conversationKey: string;
  content: string;
  /** Images attached to this message (links only). Absent when there are none. */
  attachments?: ImageAttachment[];
  /** Relay only: the Owner's other attachments. The Worker replaces each link with a path of its own. */
  fileAttachments?: FileAttachment[];
  timestamp: string;
  /** Active persona (null = Muse as itself). */
  persona: { id: string; name: string; emoji: string; prompt: string } | null;
  visibility: 'dm' | 'guild_channel';
  privacyContext: PrivacyContext;
  memoryPolicy: {
    allowRead: boolean;
    allowWrite: boolean;
    writeMode: MemoryWritePolicy;
    injectEntries: Array<{ id: string; scope: MemoryScope; content: string }>;
  };
  /** Relay only: a friend's Muse may answer this one. The Worker keeps it to itself. */
  fallback?: { wait_seconds: number; daily_limit: number };
  /** Relay only: `!協作` — ask the friend's Muse first, then let the Owner's Muse merge both answers. */
  collab?: { wait_seconds: number; daily_limit: number };
  /** Relay only: Muse may answer this one with files. `extensions: null` = any type. `denied`: today's files are used up. */
  fileDelivery?: { max_files: number; max_total_bytes: number; extensions: string[] | null; work_minutes: number } | { denied: 'daily_limit' };
  /** Relay only: the folder Muse may keep this person's files in. */
  storage?: StorageTerms;
}

export type MusicToolName = 'music.play' | 'music.pause' | 'music.resume' | 'music.skip' | 'music.stop' | 'music.volume';
const MUSIC_TOOLS = new Set<string>(['music.play', 'music.pause', 'music.resume', 'music.skip', 'music.stop', 'music.volume']);

export interface MuseReplyResult {
  text: string;
  toolCalls?: Array<{ name: MusicToolName; args: Record<string, unknown> }>;
  memoryProposals?: Array<{ scope: MemoryScope; content: string }>;
  /** Muse accepted the message (HTTP 202/204) and will answer later via POST /reply. */
  deferred?: boolean;
}

export interface MuseAdapter {
  readonly kind: 'http_web' | 'http_api' | 'mock';
  healthCheck(): Promise<{ ok: boolean; detail?: string }>;
  send(input: MuseInboundMessage, signal: AbortSignal): Promise<MuseReplyResult>;
}

export class MuseError extends Error {
  readonly code: string;
  readonly status: number | null;
  /** The user must act (re-login, CAPTCHA, rate limit) — do not retry, notify. */
  readonly needsUserAction: boolean;
  constructor(message: string, code: string, status: number | null = null, needsUserAction = false) {
    super(message);
    this.code = code;
    this.status = status;
    this.needsUserAction = needsUserAction;
  }
}

export class MockAdapter implements MuseAdapter {
  readonly kind = 'mock' as const;
  async healthCheck() {
    return { ok: true, detail: 'Mock 模式（不連外）' };
  }
  async send(input: MuseInboundMessage): Promise<MuseReplyResult> {
    const preview = input.content.length > 200 ? input.content.slice(0, 200) + '…' : input.content;
    const who = input.persona ? `${input.persona.emoji} ${input.persona.name}` : 'Mock Muse';
    return { text: `（${who}）收到你的訊息：${preview}` };
  }
}

export interface HttpAdapterOptions {
  config: MuseConfig;
  getApiKey: () => string | null;
  logger: Logger;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const sleepDefault = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function parseToolCalls(raw: unknown): MuseReplyResult['toolCalls'] {
  if (!Array.isArray(raw)) return undefined;
  const out: NonNullable<MuseReplyResult['toolCalls']> = [];
  for (const c of raw) {
    // Accept both {name,args} and OpenAI {function:{name,arguments}}
    const name = c?.name ?? c?.function?.name;
    let args = c?.args ?? c?.function?.arguments ?? {};
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { args = {}; }
    }
    if (typeof name === 'string' && MUSIC_TOOLS.has(name) && args && typeof args === 'object') {
      out.push({ name: name as MusicToolName, args: args as Record<string, unknown> });
    }
  }
  return out.length ? out : undefined;
}

function parseMemoryProposals(raw: unknown): MuseReplyResult['memoryProposals'] {
  if (!Array.isArray(raw)) return undefined;
  const out: NonNullable<MuseReplyResult['memoryProposals']> = [];
  for (const p of raw.slice(0, 20)) {
    if (!p || typeof p !== 'object') continue;
    const scope = (p as Record<string, unknown>).scope;
    const content = (p as Record<string, unknown>).content;
    if ((scope === 'owner_private' || scope === 'guild_safe') && typeof content === 'string' && content.trim()) {
      out.push({ scope, content: content.trim().slice(0, 500) });
    }
  }
  return out.length ? out : undefined;
}

/**
 * HTTP adapter for `http_api` (OpenAI-compatible or simple JSON) and `http_web` (a user-run web bridge
 * speaking the simple JSON format). Redirects are never followed, so Authorization cannot leak to
 * another origin.
 */
export class HttpMuseAdapter implements MuseAdapter {
  readonly kind: 'http_api' | 'http_web';
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly o: HttpAdapterOptions;

  constructor(o: HttpAdapterOptions) {
    this.o = o;
    this.kind = o.config.kind === 'http_web' ? 'http_web' : 'http_api';
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.sleep = o.sleep ?? sleepDefault;
  }

  private get format(): 'openai_chat' | 'simple' {
    return this.kind === 'http_web' ? 'simple' : this.o.config.request_format;
  }

  async healthCheck() {
    try {
      if (!this.o.config.endpoint) return { ok: false, detail: '尚未設定 Muse Endpoint' };
      validateEndpoint(this.o.config.endpoint);
      if (this.o.config.auth_scheme !== 'none' && !this.o.getApiKey()) {
        return { ok: false, detail: '已選擇驗證方式，但尚未設定 Muse API Key' };
      }
      return { ok: true, detail: `${this.kind} → ${new URL(this.o.config.endpoint).host}` };
    } catch (err) {
      return { ok: false, detail: (err as Error).message };
    }
  }

  private buildRequest(input: MuseInboundMessage): { headers: Record<string, string>; body: string } {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    const key = this.o.getApiKey();
    if (this.o.config.auth_scheme === 'bearer' && key) headers['Authorization'] = `Bearer ${key}`;
    if (this.o.config.auth_scheme === 'header' && key) headers[this.o.config.auth_header_name] = key;
    const body =
      this.format === 'openai_chat'
        ? {
            ...(this.o.config.model ? { model: this.o.config.model } : {}),
            messages: [
              ...(input.persona ? [{ role: 'system', content: input.persona.prompt }] : []),
              ...((g) => (g ? [{ role: 'system', content: g }] : []))(guestGuard(input.trustScope, input.authorDisplayName)),
              ...((p) => (p ? [{ role: 'system', content: p }] : []))(
                input.privacyContext ? privacySystemPrompt(input.privacyContext) : null,
              ),
              ...((m) => (m ? [{ role: 'system', content: m }] : []))(memoryPrompt(input.memoryPolicy?.injectEntries ?? [])),
              ...((i) => (i ? [{ role: 'system', content: i }] : []))(imageGuard(input.attachments)),
              {
                role: 'user',
                content: input.attachments?.length
                  ? [
                      { type: 'text', text: input.content },
                      ...input.attachments.map((a) => ({ type: 'image_url', image_url: { url: a.url } })),
                    ]
                  : input.content,
              },
            ],
            user: input.authorId,
            stream: false,
          }
        : { message: input };
    return { headers, body: JSON.stringify(body) };
  }

  private parseResponse(json: any): MuseReplyResult {
    if (this.format === 'openai_chat') {
      const msg = json?.choices?.[0]?.message;
      const text = typeof msg?.content === 'string' ? msg.content : '';
      const toolCalls = parseToolCalls(msg?.tool_calls);
      const memoryProposals = parseMemoryProposals(json?.memory_proposals ?? json?.memoryProposals ?? msg?.memory_proposals);
      if (!text && !toolCalls && !memoryProposals) throw new MuseError('Muse 回應格式不符（缺少 choices[0].message.content）', 'bad_response');
      return { text, toolCalls, memoryProposals };
    }
    if (json?.error === 'captcha' || json?.error === 'login_required') {
      throw new MuseError('Muse 網頁橋接需要你手動處理（登入失效或驗證碼）', String(json.error), null, true);
    }
    const text = [json?.text, json?.reply, json?.content].find((v) => typeof v === 'string') ?? '';
    const toolCalls = parseToolCalls(json?.toolCalls ?? json?.tool_calls);
    const memoryProposals = parseMemoryProposals(json?.memory_proposals ?? json?.memoryProposals);
    if (!text && !toolCalls && !memoryProposals) throw new MuseError('Muse 回應格式不符（需要 text / reply / content 欄位）', 'bad_response');
    return { text, toolCalls, memoryProposals };
  }

  async send(input: MuseInboundMessage, signal: AbortSignal): Promise<MuseReplyResult> {
    const endpoint = this.o.config.endpoint;
    if (!endpoint) throw new MuseError('尚未設定 Muse Endpoint', 'not_configured');
    validateEndpoint(endpoint);
    const { headers, body } = this.buildRequest(input);
    const maxRetries = this.o.config.max_retries;

    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) throw new MuseError('已取消', 'aborted');
      let res: Response;
      try {
        res = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers,
          body,
          redirect: 'manual',
          signal: AbortSignal.any([signal, AbortSignal.timeout(this.o.config.timeout_ms)]),
        });
      } catch (err) {
        const name = (err as Error).name;
        if (signal.aborted) throw new MuseError('已取消', 'aborted');
        if (name === 'TimeoutError') throw new MuseError(`Muse 回應逾時（${this.o.config.timeout_ms / 1000}s）`, 'timeout');
        if (attempt < maxRetries) {
          await this.sleep(500 * 2 ** attempt);
          continue;
        }
        throw new MuseError('無法連線到 Muse', 'network_error');
      }

      if (res.status >= 300 && res.status < 400) {
        throw new MuseError('Muse Endpoint 回傳重新導向；為避免洩漏驗證資訊不會跟隨，請直接填寫最終網址', 'redirect_refused', res.status);
      }
      if (res.status === 202 || res.status === 204) return { text: '', deferred: true };
      if (res.ok) {
        let json: unknown;
        try {
          json = await res.json();
        } catch (err) {
          if (signal.aborted) throw new MuseError('已取消', 'aborted');
          if ((err as Error).name === 'TimeoutError') throw new MuseError(`Muse 回應逾時（${this.o.config.timeout_ms / 1000}s）`, 'timeout');
          throw new MuseError('Muse 回應不是有效的 JSON', 'bad_response', res.status);
        }
        return this.parseResponse(json);
      }
      if (this.kind === 'http_web' && (res.status === 401 || res.status === 403)) {
        throw new MuseError('Muse 網頁橋接登入失效，請手動重新登入', 'login_required', res.status, true);
      }
      if (res.status === 429) {
        throw new MuseError('Muse 回報速率限制（429），請稍後再試', 'rate_limited', 429, this.kind === 'http_web');
      }
      if (res.status >= 400 && res.status < 500) {
        const hint = input.attachments?.length && [400, 415, 422].includes(res.status) ? '；目前的模型或端點可能不支援看圖' : '';
        throw new MuseError(`Muse 拒絕請求（HTTP ${res.status}）${hint}`, `http_${res.status}`, res.status);
      }
      if (attempt < maxRetries) {
        await this.sleep(500 * 2 ** attempt);
        continue;
      }
      throw new MuseError(`Muse 伺服器錯誤（HTTP ${res.status}）`, `http_${res.status}`, res.status);
    }
  }
}

export function createAdapter(config: MuseConfig, getApiKey: () => string | null, logger: Logger, fetchImpl?: typeof fetch): MuseAdapter {
  if (config.kind === 'mock') return new MockAdapter();
  return new HttpMuseAdapter({ config, getApiKey, logger, fetchImpl });
}
