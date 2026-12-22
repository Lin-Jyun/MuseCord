import type { Readable } from 'node:stream';

/** Voice backend abstraction: real implementation uses @discordjs/voice; tests inject a fake. */
export interface VoiceJoinOptions {
  guildId: string;
  channelId: string;
  selfMute?: boolean;
  selfDeaf?: boolean;
  daveEncryption?: boolean;
}

export interface VoicePlaybackCallbacks {
  /** The audio player started consuming frames (Buffering -> Playing). */
  onPlaying: () => void;
  /** The resource ended or the player went Idle after playback (not called after stop()). */
  onEnded: () => void;
  /** Player-level error (safe, already user-presentable message). */
  onError: (message: string) => void;
}

export interface PlaybackHandle {
  /** Milliseconds of audio actually sent to Discord so far. */
  positionMs?(): number;
  pause(): void;
  resume(): void;
  /** 0-100 */
  setVolume(volume: number): void;
  stop(): void;
}

export interface VoiceBackend {
  /** Bot's own Discord user id (needed to recognise its VOICE_STATE_UPDATE). */
  setBotUserId(id: string | null): void;
  /** Join the channel and resolve once the voice connection is Ready; reject on failure/timeout/cancel. */
  join(options: VoiceJoinOptions): Promise<void>;
  /** Leave the current channel (also rejects/cancels a pending join) and stop any playback. */
  leave(): void;
  /** Start playing raw PCM (s16le, 48 kHz, stereo) from `input`; replaces any current playback. */
  play(input: Readable, options: { volume: number } & VoicePlaybackCallbacks): PlaybackHandle;
  /** Daemon VOICE_STATE_UPDATE payload; backend filters to the bot's own state + active guild. */
  feedVoiceState(data: unknown): void;
  /** Daemon VOICE_SERVER_UPDATE payload; backend filters to the active guild. */
  feedVoiceServer(data: unknown): void;
  /** Gateway re-IDENTIFY occurred: re-trigger adapter op 4 on the active voice connection. */
  onSessionReset(): boolean;
}
