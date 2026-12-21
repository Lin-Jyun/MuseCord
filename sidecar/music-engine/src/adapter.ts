import type { DiscordGatewayAdapterCreator, DiscordGatewayAdapterLibraryMethods } from '@discordjs/voice';
import type { GatewayVoiceStateParams, LogFn } from './types.ts';

/**
 * Transport used by the custom @discordjs/voice gateway adapter. `sendVoiceState` is wired to the
 * engine -> daemon `gateway.voice_state_update` request (stdout NDJSON); the daemon performs Gateway op 4.
 * Logging must never include voice server payloads (they contain the voice token).
 */
export interface AdapterTransport {
  sendVoiceState(params: GatewayVoiceStateParams): Promise<boolean>;
  /** True while the NDJSON stdout channel is writable. */
  canSend(): boolean;
  log?: LogFn;
}

export interface AdapterSendFailure {
  guildId: string;
  reason: string;
}

/**
 * Bridges @discordjs/voice's adapter contract to the daemon-owned Gateway connection:
 *  - sendPayload(op 4)  -> transport.sendVoiceState(...)
 *  - daemon events      -> methods.onVoiceStateUpdate / methods.onVoiceServerUpdate
 *
 * Only the bot's own VOICE_STATE_UPDATE (matching bot_user_id) is ever forwarded to the voice
 * library; other members' states are consumed by the engine for occupancy tracking only.
 */
export class VoiceAdapterBridge {
  private readonly transport: AdapterTransport;
  private slot: { guildId: string; methods: DiscordGatewayAdapterLibraryMethods } | null = null;
  private botUserId: string | null = null;
  private failureListener: ((failure: AdapterSendFailure) => void) | null = null;

  constructor(transport: AdapterTransport) {
    this.transport = transport;
  }

  setBotUserId(id: string | null): void {
    this.botUserId = id;
  }

  onSendFailure(listener: ((failure: AdapterSendFailure) => void) | null): void {
    this.failureListener = listener;
  }

  get hasAdapter(): boolean {
    return this.slot !== null;
  }

  get activeGuildId(): string | null {
    return this.slot?.guildId ?? null;
  }

  private emitFailure(guildId: string, reason: string): void {
    try {
      this.failureListener?.({ guildId, reason });
    } catch {
      /* listener errors must not break the adapter */
    }
  }

  /**
   * Create an adapter creator bound to one guild. @discordjs/voice invokes the returned function
   * once per VoiceConnection with its library methods.
   */
  createAdapter(guildId: string): DiscordGatewayAdapterCreator {
    const transport = this.transport;
    const creator: DiscordGatewayAdapterCreator = (methods) => {
      const slot = { guildId, methods };
      this.slot = slot;
      return {
        sendPayload: (payload: unknown): boolean => {
          if (!transport.canSend()) return false;
          if (!payload || typeof payload !== 'object') return false;
          const p = payload as { op?: unknown; d?: Record<string, unknown> | null };
          // Only Gateway op 4 (voice state update) is ever forwarded through the daemon bridge.
          if (p.op !== 4 || !p.d || typeof p.d !== 'object') return false;
          if (typeof p.d.guild_id !== 'string' || p.d.guild_id === '') return false;
          const params: GatewayVoiceStateParams = {
            guild_id: p.d.guild_id,
            channel_id: typeof p.d.channel_id === 'string' && p.d.channel_id !== '' ? p.d.channel_id : null,
            self_mute: Boolean(p.d.self_mute),
            self_deaf: Boolean(p.d.self_deaf),
          };
          // Fire-and-forget: the adapter API is synchronous, so report transport writability now
          // and surface asynchronous daemon/gateway failures through onSendFailure listeners.
          void transport.sendVoiceState(params).then(
            (ok) => {
              if (!ok) this.emitFailure(guildId, 'gateway_rejected');
            },
            () => {
              this.emitFailure(guildId, 'gateway_unavailable');
            },
          );
          return true;
        },
        destroy: (): void => {
          if (this.slot === slot) this.slot = null;
        },
      };
    };
    return creator;
  }

  /** Feed one daemon VOICE_STATE_UPDATE to the active adapter if it is the bot's own state. */
  feedVoiceState(data: unknown): boolean {
    const slot = this.slot;
    if (!slot || !this.botUserId) return false;
    if (!data || typeof data !== 'object') return false;
    const d = data as { guild_id?: unknown; user_id?: unknown };
    if (d.guild_id !== slot.guildId || d.user_id !== this.botUserId) return false;
    try {
      slot.methods.onVoiceStateUpdate(data as Parameters<DiscordGatewayAdapterLibraryMethods['onVoiceStateUpdate']>[0]);
      return true;
    } catch (err) {
      this.transport.log?.('warn', `voice.state 轉送失敗：${err instanceof Error ? err.message : 'unknown error'}`);
      return false;
    }
  }

  /** Feed one daemon VOICE_SERVER_UPDATE to the active adapter if it targets the active guild. */
  feedVoiceServer(data: unknown): boolean {
    const slot = this.slot;
    if (!slot) return false;
    if (!data || typeof data !== 'object') return false;
    const d = data as { guild_id?: unknown; endpoint?: unknown };
    if (d.guild_id !== slot.guildId) return false;
    if (typeof d.endpoint !== 'string' && d.endpoint !== null) return false;
    try {
      slot.methods.onVoiceServerUpdate(data as Parameters<DiscordGatewayAdapterLibraryMethods['onVoiceServerUpdate']>[0]);
      return true;
    } catch (err) {
      this.transport.log?.('warn', `voice.server 轉送失敗：${err instanceof Error ? err.message : 'unknown error'}`);
      return false;
    }
  }

  /** Forget the current adapter (new joins always install a fresh one). */
  clear(): void {
    this.slot = null;
  }
}
