import type { Readable } from 'node:stream';
import type { AudioPlayer, PlayerSubscription, VoiceConnection } from '@discordjs/voice';
import { EngineError } from './errors.ts';
import { VoiceAdapterBridge } from './adapter.ts';
import type { AdapterTransport } from './adapter.ts';
import { sanitizeToolError } from './commands.ts';
import type { LogFn } from './types.ts';
import type { PlaybackHandle, VoiceBackend, VoiceJoinOptions, VoicePlaybackCallbacks } from './voice-backend.ts';

type VoiceLib = typeof import('@discordjs/voice');

export const DEFAULT_JOIN_TIMEOUT_MS = 15_000;

export interface DiscordVoiceBackendOptions {
  transport: AdapterTransport;
  log?: LogFn;
  joinTimeoutMs?: number;
}

function shortReason(text: string): string {
  return sanitizeToolError(text, 200) ?? 'unknown error';
}

function volumeFactor(volume: number): number {
  if (!Number.isFinite(volume)) return 0.5;
  return Math.min(1, Math.max(0, volume / 100));
}

/**
 * Real voice backend built on @discordjs/voice 0.19.x.
 *
 * - The library is imported lazily so a missing/mis-packaged native module can never prevent the
 *   engine process from starting and answering `music.state`/`configure`.
 * - @discordjs/voice never talks to the Discord Gateway itself: the custom adapter bridges op 4
 *   through the daemon (`gateway.voice_state_update`), and the daemon relays VOICE_STATE_UPDATE and
 *   VOICE_SERVER_UPDATE back as NDJSON events.
 * - DAVE end-to-end encryption is enabled (`daveEncryption: true`) via the bundled @snazzah/davey.
 * - Voice debug logging is always off because raw voice payloads contain the voice token.
 */
export class DiscordVoiceBackend implements VoiceBackend {
  private readonly bridge: VoiceAdapterBridge;
  private readonly log?: LogFn;
  private readonly joinTimeoutMs: number;
  private lib: VoiceLib | null = null;
  private loading: Promise<VoiceLib> | null = null;
  private connection: VoiceConnection | null = null;
  private player: AudioPlayer | null = null;
  private subscription: PlayerSubscription | null = null;
  private currentHandle: PlaybackHandle | null = null;
  private rejectJoin: ((err: Error) => void) | null = null;
  private botUserId: string | null = null;

  constructor(options: DiscordVoiceBackendOptions) {
    this.bridge = new VoiceAdapterBridge(options.transport);
    this.log = options.log;
    this.joinTimeoutMs = options.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
  }

  setBotUserId(id: string | null): void {
    this.botUserId = id;
    this.bridge.setBotUserId(id);
  }

  getBotUserId(): string | null {
    return this.botUserId;
  }

  private async ensureLib(): Promise<VoiceLib> {
    if (this.lib) return this.lib;
    if (!this.loading) {
      this.loading = import('@discordjs/voice')
        .then((mod) => {
          this.lib = mod;
          return mod;
        })
        .catch((err: unknown) => {
          this.loading = null;
          this.log?.('error', `無法載入 @discordjs/voice：${err instanceof Error ? shortReason(err.message) : 'unknown error'}`);
          throw new EngineError('VOICE_ERROR', '無法載入語音引擎元件，請確認音樂元件已正確安裝。');
        });
    }
    return this.loading;
  }

  async join(options: VoiceJoinOptions): Promise<void> {
    const lib = await this.ensureLib();
    // Drop any previous connection without rejecting the join we are about to start.
    this.teardown(false);

    let rejectPendingJoin!: (err: Error) => void;
    const failurePromise = new Promise<never>((_, reject) => {
      let settled = false;
      rejectPendingJoin = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
    });
    failurePromise.catch(() => {}); // silence unhandled rejection if Ready wins the race
    this.rejectJoin = rejectPendingJoin;

    this.bridge.onSendFailure((failure) => {
      if (failure.guildId !== options.guildId) return;
      this.log?.('warn', `gateway.voice_state_update 失敗（${failure.reason}）`);
      this.rejectJoin?.(
        new EngineError('VOICE_ERROR', '無法連線語音頻道：Discord Gateway 未能送出語音狀態更新，請確認 Bot 仍在線上且具備「連線」與「說話」權限。'),
      );
    });

    let connection: VoiceConnection;
    try {
      connection = lib.joinVoiceChannel({
        guildId: options.guildId,
        channelId: options.channelId,
        adapterCreator: this.bridge.createAdapter(options.guildId),
        selfDeaf: options.selfDeaf ?? true,
        selfMute: options.selfMute ?? false,
        daveEncryption: options.daveEncryption ?? true,
        debug: false,
      });
    } catch (err) {
      this.log?.('warn', `joinVoiceChannel 失敗：${err instanceof Error ? shortReason(err.message) : 'unknown error'}`);
      this.bridge.clear();
      this.bridge.onSendFailure(null);
      this.rejectJoin = null;
      throw new EngineError('VOICE_ERROR', '無法連線語音頻道，請確認 Bot 具備「連線」與「說話」權限。');
    }
    this.connection = connection;

    try {
      await Promise.race([
        lib.entersState(connection, lib.VoiceConnectionStatus.Ready, this.joinTimeoutMs),
        failurePromise,
      ]);
    } catch (err) {
      const cancelled = err instanceof EngineError && err.code === 'CANCELLED';
      if (!cancelled) {
        this.log?.('warn', `語音連線失敗：${err instanceof Error ? shortReason(err.message) : 'unknown error'}`);
      }
      try {
        connection.destroy();
      } catch {
        /* ignore */
      }
      if (this.connection === connection) this.connection = null;
      this.bridge.clear();
      this.bridge.onSendFailure(null);
      this.rejectJoin = null;
      if (cancelled) throw err;
      const timedOut = err instanceof Error && /in time|timed? ?out/i.test(err.message);
      throw new EngineError(
        'VOICE_ERROR',
        timedOut
          ? '無法連線語音頻道（連線逾時），請確認 Bot 具備「連線」與「說話」權限，且語音頻道存在。'
          : '無法連線語音頻道，請確認 Bot 具備「連線」與「說話」權限，且語音頻道存在。',
      );
    } finally {
      this.rejectJoin = null;
      this.bridge.onSendFailure(null);
    }
  }

  leave(): void {
    // Cancel a pending join first; its own catch block performs the connection cleanup.
    this.rejectJoin?.(new EngineError('CANCELLED', '已取消語音連線。'));
    this.rejectJoin = null;
    this.teardown(true);
  }

  private teardown(clearBridge: boolean): void {
    const handle = this.currentHandle;
    this.currentHandle = null;
    if (handle) {
      try {
        handle.stop();
      } catch {
        /* ignore */
      }
    }
    const player = this.player;
    this.player = null;
    if (player) {
      try {
        player.stop(true);
      } catch {
        /* ignore */
      }
    }
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) {
      try {
        subscription.unsubscribe();
      } catch {
        /* ignore */
      }
    }
    const connection = this.connection;
    this.connection = null;
    if (connection) {
      try {
        connection.destroy();
      } catch {
        /* ignore */
      }
    }
    if (clearBridge) {
      this.bridge.clear();
      this.bridge.onSendFailure(null);
    }
  }

  play(input: Readable, options: { volume: number } & VoicePlaybackCallbacks): PlaybackHandle {
    const lib = this.lib;
    const connection = this.connection;
    if (!lib || !connection) {
      try {
        input.destroy();
      } catch {
        /* ignore */
      }
      throw new EngineError('VOICE_ERROR', '尚未連線至語音頻道，無法播放。');
    }
    // Replace any previous playback (callbacks of the old one are silenced by handle.stop()).
    const previous = this.currentHandle;
    this.currentHandle = null;
    if (previous) {
      try {
        previous.stop();
      } catch {
        /* ignore */
      }
    }

    const player = lib.createAudioPlayer({
      behaviors: { noSubscriber: lib.NoSubscriberBehavior.Pause, maxMissedFrames: 50 },
      debug: false,
    });
    let resource;
    try {
      resource = lib.createAudioResource(input, { inputType: lib.StreamType.Raw, inlineVolume: true, silencePaddingFrames: 5 });
      resource.volume?.setVolume(volumeFactor(options.volume));
    } catch (err) {
      try {
        input.destroy();
      } catch {
        /* ignore */
      }
      this.log?.('warn', `建立音訊資源失敗：${err instanceof Error ? shortReason(err.message) : 'unknown error'}`);
      throw new EngineError('PLAYBACK_ERROR', '無法建立音訊播放管線，請稍後再試。');
    }

    const subscription = connection.subscribe(player);
    if (!subscription) {
      try {
        input.destroy();
      } catch {
        /* ignore */
      }
      throw new EngineError('VOICE_ERROR', '語音連線已中斷，無法播放。');
    }

    let finished = false;
    const release = (): void => {
      if (this.player === player) {
        this.player = null;
        this.subscription = null;
        this.currentHandle = null;
      }
      try {
        subscription.unsubscribe();
      } catch {
        /* ignore */
      }
      try {
        if (!input.destroyed) input.destroy();
      } catch {
        /* ignore */
      }
    };

    const onStateChange = (_oldState: unknown, newState: { status: string }): void => {
      if (finished) return;
      if (newState.status === lib.AudioPlayerStatus.Playing) {
        options.onPlaying();
      } else if (newState.status === lib.AudioPlayerStatus.Idle) {
        finished = true;
        release();
        options.onEnded();
      }
    };
    const onError = (err: Error): void => {
      if (finished) return;
      this.log?.('warn', `音訊播放器錯誤：${shortReason(err instanceof Error ? err.message : 'unknown error')}`);
      options.onError('播放音訊時發生錯誤，請嘗試下一首。');
    };

    player.on('stateChange', onStateChange);
    player.on('error', onError);
    this.player = player;
    this.subscription = subscription;

    const handle: PlaybackHandle = {
      positionMs: () => resource.playbackDuration,
      pause: () => {
        if (finished) return;
        try {
          player.pause();
        } catch {
          /* ignore */
        }
      },
      resume: () => {
        if (finished) return;
        try {
          player.unpause();
        } catch {
          /* ignore */
        }
      },
      setVolume: (volume: number) => {
        if (finished) return;
        try {
          resource.volume?.setVolume(volumeFactor(volume));
        } catch {
          /* ignore */
        }
      },
      stop: () => {
        if (finished) return;
        finished = true;
        try {
          player.stop(true);
        } catch {
          /* ignore */
        }
        release();
      },
    };
    this.currentHandle = handle;

    try {
      player.play(resource);
    } catch (err) {
      handle.stop();
      this.log?.('warn', `player.play 失敗：${err instanceof Error ? shortReason(err.message) : 'unknown error'}`);
      throw new EngineError('PLAYBACK_ERROR', '無法開始播放，請稍後再試。');
    }
    return handle;
  }

  feedVoiceState(data: unknown): void {
    this.bridge.feedVoiceState(data);
  }

  feedVoiceServer(data: unknown): void {
    this.bridge.feedVoiceServer(data);
  }

  onSessionReset(): boolean {
    const connection = this.connection;
    const lib = this.lib;
    if (!connection || !lib) return false;
    if (connection.state.status === lib.VoiceConnectionStatus.Destroyed) return false;
    try {
      const ok = connection.rejoin();
      this.log?.('info', `收到 gateway.session_reset，已重新觸發語音 op 4（ok=${ok}）`);
      return ok;
    } catch (err) {
      this.log?.('warn', `gateway.session_reset 重新加入語音失敗：${err instanceof Error ? shortReason(err.message) : 'unknown error'}`);
      return false;
    }
  }
}
