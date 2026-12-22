import { EngineError } from './errors.ts';
import { MusicEngine } from './engine.ts';
import { waitForStreamReady } from './stream-ready.ts';
import { RpcPeer } from './protocol.ts';
import { DEFAULT_JOIN_TIMEOUT_MS, DiscordVoiceBackend } from './voice-impl.ts';
import type { GatewayVoiceStateParams, LogFn, LogLevel } from './types.ts';

/**
 * MuseCord music-engine entry point (v0.3.0).
 *
 * stdin/stdout: NDJSON protocol only (see README.md / src/types.ts).
 * stderr: human-readable logs (never raw configure lines or voice server payloads).
 *
 * Environment overrides:
 *   MUSECORD_MUSIC_ENGINE_LOG_LEVEL=debug|info|warn|error   (default info)
 *   MUSECORD_MUSIC_ENGINE_RESOLVE_TIMEOUT_MS=<ms>           (default 25000, yt-dlp resolve)
 *   MUSECORD_MUSIC_ENGINE_JOIN_TIMEOUT_MS=<ms>              (default 15000, voice connect)
 *   MUSECORD_MUSIC_ENGINE_REQUEST_TIMEOUT_MS=<ms>           (default 8000, engine->daemon requests)
 */

const LEVEL_RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function createLogger(): LogFn {
  const requested = (process.env.MUSECORD_MUSIC_ENGINE_LOG_LEVEL ?? 'info').toLowerCase();
  const minRank = LEVEL_RANK[requested as LogLevel] ?? LEVEL_RANK.info;
  return (level, message) => {
    if (LEVEL_RANK[level] < minRank) return;
    try {
      process.stderr.write(`[music-engine ${new Date().toISOString()}] ${level.toUpperCase()} ${message}\n`);
    } catch {
      /* stderr closed; nothing sensible left to do */
    }
  };
}

/** Daemon's response to `gateway.voice_state_update`: true / {ok:true} means "sent", anything else failed. */
export function gatewayResultOk(result: unknown): boolean {
  if (result === true) return true;
  if (result !== null && typeof result === 'object' && (result as { ok?: unknown }).ok === true) return true;
  return false;
}

async function main(): Promise<void> {
  const log = createLogger();

  // stdout is protocol-only: route stray console output to the (filtered) stderr logger.
  console.log = (...args: unknown[]) => log('info', args.map(String).join(' '));
  console.info = console.log;
  console.debug = (...args: unknown[]) => log('debug', args.map(String).join(' '));
  console.warn = (...args: unknown[]) => log('warn', args.map(String).join(' '));
  console.error = (...args: unknown[]) => log('error', args.map(String).join(' '));

  const resolveTimeoutMs = envInt('MUSECORD_MUSIC_ENGINE_RESOLVE_TIMEOUT_MS', 25_000);
  const joinTimeoutMs = envInt('MUSECORD_MUSIC_ENGINE_JOIN_TIMEOUT_MS', DEFAULT_JOIN_TIMEOUT_MS);
  const requestTimeoutMs = envInt('MUSECORD_MUSIC_ENGINE_REQUEST_TIMEOUT_MS', 8000);

  let shuttingDown = false;
  let peer!: RpcPeer;
  let engine!: MusicEngine;

  const backend = new DiscordVoiceBackend({
    log,
    joinTimeoutMs,
    transport: {
      sendVoiceState: async (params: GatewayVoiceStateParams): Promise<boolean> => {
        try {
          const result = await peer.request('gateway.voice_state_update', params, requestTimeoutMs);
          return gatewayResultOk(result);
        } catch (err) {
          log('warn', `gateway.voice_state_update 請求失敗：${err instanceof Error ? err.message : 'unknown'}`);
          return false;
        }
      },
      canSend: () => peer.writable,
      log,
    },
  });

  const shutdown = (code: number, reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', `關閉音樂引擎（${reason}）`);
    try {
      engine.shutdown();
    } catch (err) {
      log('warn', `shutdown 時發生錯誤：${err instanceof Error ? err.message : 'unknown'}`);
    }
    try {
      peer.close();
    } catch {
      /* ignore */
    }
    // Give the final leave request / taskkill / state event a brief moment to flush, then exit.
    const timer = setTimeout(() => process.exit(code), 250);
    (timer as { unref?: () => void }).unref?.();
  };

  engine = new MusicEngine({
    backend,
    log,
    emit: (event) => {
      peer.notify(event.event, event.data);
    },
    resolveTimeoutMs,
    streamProbe: (url, signal) => waitForStreamReady(url, { signal }),
  });

  const handlers: Record<string, (params: unknown) => unknown> = {
    configure: (params) => engine.configure(params),
    'music.state': () => engine.getState(),
    'music.play': (params) => engine.play(params),
    'music.pause': () => engine.pause(),
    'music.resume': () => engine.resume(),
    'music.skip': () => engine.skip(),
    'music.stop': () => engine.stop(),
    'music.volume': (params) => engine.setVolume(params),
    'music.remove': (params) => engine.remove(params),
    'music.clear': () => engine.clear(),
    'theater.now': () => engine.theaterNow(),
    'theater.source': (params) => engine.theaterSource(params),
    shutdown: () => {
      shutdown(0, 'rpc_shutdown');
      return { ok: true };
    },
    ping: () => ({ ok: true, pong: true }),
  };

  peer = new RpcPeer({
    input: process.stdin,
    output: process.stdout,
    requestTimeoutMs,
    log,
    onRequest: (method, params) => {
      const handler = handlers[method];
      if (!handler) throw new EngineError('METHOD_NOT_FOUND', `未知的方法：${method}`);
      return handler(params);
    },
    onEvent: (event, data) => {
      switch (event) {
        case 'voice.state':
        case 'gateway.on_voice_state_update':
          engine.handleVoiceState(data);
          break;
        case 'voice.server':
        case 'gateway.on_voice_server_update':
          engine.handleVoiceServer(data);
          break;
        case 'voice.snapshot':
          engine.handleVoiceSnapshot(data);
          break;
        case 'gateway.session_reset':
          engine.handleSessionReset();
          break;
        default:
          log('debug', `忽略未知事件：${event}`);
      }
    },
    onClose: (reason) => shutdown(0, reason),
  });

  process.on('uncaughtException', (err) => {
    log('error', `uncaughtException：${err.stack ?? err.message}`);
    shutdown(1, 'uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    // Keep the process alive (stdin still owns the lifetime), but surface the bug on stderr.
    log('error', `unhandledRejection：${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
  });
  process.on('SIGINT', () => shutdown(0, 'SIGINT'));
  process.on('SIGTERM', () => shutdown(0, 'SIGTERM'));
  process.on('SIGHUP', () => shutdown(0, 'SIGHUP'));

  peer.start();
  log('info', `音樂引擎啟動（pid ${process.pid}，node ${process.version}）`);
  peer.notify('engine.ready', { pid: process.pid, node: process.version });
}

main().catch((err: unknown) => {
  try {
    process.stderr.write(`[music-engine] FATAL ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  } catch {
    /* ignore */
  }
  process.exit(1);
});
