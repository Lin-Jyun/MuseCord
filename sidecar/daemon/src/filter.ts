import type { DiscordAttachment } from './attachments.ts';

/** Minimal subset of a Discord MESSAGE_CREATE payload that the filter reads. */
export interface DiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  type?: number;
  content?: string;
  webhook_id?: string;
  author: { id: string; username?: string; global_name?: string | null; bot?: boolean };
  member?: { nick?: string | null };
  mentions?: Array<{ id: string }>;
  attachments?: DiscordAttachment[];
  timestamp?: string;
}

export type TrustScope = 'owner' | 'friend' | 'public';

export interface FilterContext {
  botUserId: string | null;
  /** Multi-guild allowlist (v0.3.0). */
  allowedGuildIds?: ReadonlySet<string>;
  /** Legacy single-guild field kept for callers/tests; merged into the allowlist. */
  allowedGuildId?: string | null;
  trustedSenderIds: ReadonlySet<string>;
  /** Friend allowlist (only when access.friends.enabled). */
  friendIds?: ReadonlySet<string>;
  /** Public channels (only when access.public_channels.enabled). */
  publicChannelIds?: ReadonlySet<string>;
}

export type DropReason =
  | 'not_configured'
  | 'self'
  | 'bot'
  | 'webhook'
  | 'unsupported_type'
  | 'guild_not_allowed'
  | 'untrusted_sender'
  | 'not_mentioned'
  | 'no_content';

export type FilterDecision =
  | { accept: true; isDM: boolean; trustScope: TrustScope; content: string; authorDisplayName: string }
  | { accept: false; reason: DropReason };

const ALLOWED_TYPES = new Set([0, 19]); // DEFAULT, REPLY

/**
 * Single-Guild + Trusted Sender guard (default deny). Runs before anything is stored,
 * forwarded to Muse, or logged with content.
 */
export function evaluateMessage(msg: DiscordMessage, ctx: FilterContext): FilterDecision {
  const allowedGuildIds =
    ctx.allowedGuildIds ??
    (ctx.allowedGuildId ? new Set([ctx.allowedGuildId]) : new Set<string>());
  if (!ctx.botUserId || allowedGuildIds.size === 0 || ctx.trustedSenderIds.size === 0) {
    return { accept: false, reason: 'not_configured' };
  }
  if (msg.author?.id === ctx.botUserId) return { accept: false, reason: 'self' };
  if (msg.author?.bot) return { accept: false, reason: 'bot' };
  if (msg.webhook_id) return { accept: false, reason: 'webhook' };
  if (!ALLOWED_TYPES.has(msg.type ?? 0)) return { accept: false, reason: 'unsupported_type' };

  const isDM = !msg.guild_id;
  if (!isDM && !allowedGuildIds.has(msg.guild_id!)) return { accept: false, reason: 'guild_not_allowed' };
  const authorId = msg.author?.id;
  if (!authorId) return { accept: false, reason: 'untrusted_sender' };

  // Owner → friend allowlist → public channel → drop. Only the owner may DM the bot.
  let trustScope: TrustScope;
  if (ctx.trustedSenderIds.has(authorId)) trustScope = 'owner';
  else if (isDM) return { accept: false, reason: 'untrusted_sender' };
  else if (ctx.friendIds?.has(authorId)) trustScope = 'friend';
  else if (ctx.publicChannelIds?.has(msg.channel_id)) trustScope = 'public';
  else return { accept: false, reason: 'untrusted_sender' };

  if (!isDM) {
    const mentioned = (msg.mentions ?? []).some((m) => m.id === ctx.botUserId);
    if (!mentioned) return { accept: false, reason: 'not_mentioned' };
  }

  const mentionRe = new RegExp(`<@!?${ctx.botUserId}>`, 'g');
  const content = (msg.content ?? '').replace(mentionRe, '').trim();
  // Text may be empty when files are attached; the daemon decides which of them are usable images.
  if (!content && !msg.attachments?.length) return { accept: false, reason: 'no_content' };

  const authorDisplayName = msg.member?.nick || msg.author.global_name || msg.author.username || msg.author.id;
  return { accept: true, isDM, trustScope, content, authorDisplayName };
}
