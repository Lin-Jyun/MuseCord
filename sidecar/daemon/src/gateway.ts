import { EventEmitter } from 'node:events';
import type { GatewayState } from './db.ts';
import type { Logger } from './logger.ts';

/**
 * GUILDS | GUILD_VOICE_STATES | GUILD_MESSAGES | DIRECT_MESSAGES = 4737.
 * No MESSAGE_CONTENT (bit 15) or other privileged intent is ever requested.
 */
export const DEFAULT_INTENTS = (1 << 0) | (1 << 7) | (1 << 9) | (1 << 12);
export const DEFAULT_GATEWAY_URL = 'wss://gateway.discord.gg';

export const FATAL_CLOSE_CODES: Record<number, string> = {
  4004: 'Bot Token 驗證失敗（4004）。請到「設定精靈」重新貼上正確的 Bot Token。',
  4010: '無效的 shard 設定（4010）。請回報此問題。',
  4011: '此 Bot 加入的伺服器過多，需要 sharding（4011）。請移除部分伺服器或改用 sharding。',
  4012: '無效的 Gateway API 版本（4012）。請更新 MuseCord。',
  4013: '無效的 intents（4013）。請更新 MuseCord。',
  4014: '未授權的 intents（4014）。請到 Discord Developer Portal → Bot 頁面檢查 Privileged Gateway Intents 設定。',
};

/** Close codes after which the session cannot be resumed. */
const NO_RESUME_CODES = new Set([4007, 4009]);

export type GatewayStatus = 'stopped' | 'connecting' | 'ready' | 'reconnecting' | 'fatal';

/** The subset of the WHATWG WebSocket API we use (Node 24 global WebSocket satisfies it). */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', fn: () => void): void;
  addEventListener(type: 'message', fn: (ev: { data: unknown }) => void): void;
  addEventListener(type: 'close', fn: (ev: { code: number; reason?: string }) => void): void;
  addEventListener(type: 'error', fn: (ev: unknown) => void): void;
}

export interface GatewayStateStore {
  load(): GatewayState;
  save(s: GatewayState): void;
}

export interface GatewayOptions {
  token: string;
  logger: Logger;
  store: GatewayStateStore;
  intents?: number;
  gatewayUrl?: string;
  createSocket?: (url: string) => SocketLike;
  random?: () => number;
  /** Minimum ms between IDENTIFY attempts (Discord allows ~1 per 5s per bucket). */
  identifyIntervalMs?: number;
  /** Reconnect if HELLO does not arrive within this many ms after connecting. */
  helloTimeoutMs?: number;
}

interface Payload {
  op: number;
  d?: any;
  s?: number | null;
  t?: string | null;
}

/**
 * Discord Gateway v10 client: HELLO → heartbeat (jittered, ACK-monitored) → IDENTIFY/RESUME → dispatch.
 * Emits: 'status' (GatewayStatus), 'ready' (READY d), 'resumed', 'dispatch' (t, d), 'fatal' ({code, message}),
 * 'latency' (ms). Payload bodies are never logged (IDENTIFY contains the token).
 */
export class GatewayClient extends EventEmitter {
  private readonly o: Required<GatewayOptions>;
  private ws: SocketLike | null = null;
  private socketGen = 0;
  private status: GatewayStatus = 'stopped';
  private stopping = false;

  private sessionId: string | null = null;
  private resumeUrl: string | null = null;
  private seq: number | null = null;

  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private identifyTimer: ReturnType<typeof setTimeout> | null = null;
  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatInterval = 41_250;
  private awaitingAck = false;
  private lastHeartbeatAt = 0;
  private attempts = 0;
  private lastIdentifyAt = 0;

  constructor(opts: GatewayOptions) {
    super();
    this.o = {
      random: Math.random,
      identifyIntervalMs: 5500,
      helloTimeoutMs: 15_000,
      ...opts,
      // An explicit `undefined` in opts must not wipe these defaults.
      gatewayUrl: opts.gatewayUrl ?? DEFAULT_GATEWAY_URL,
      intents: opts.intents ?? DEFAULT_INTENTS,
      createSocket: opts.createSocket ?? ((url: string) => new WebSocket(url) as unknown as SocketLike),
    };
    const saved = this.o.store.load();
    this.sessionId = saved.session_id;
    this.resumeUrl = saved.resume_gateway_url;
    this.seq = saved.last_seq;
  }

  get state(): GatewayStatus {
    return this.status;
  }

  private setStatus(s: GatewayStatus) {
    if (this.status === s) return;
    this.status = s;
    this.emit('status', s);
  }

  start(): void {
    if (this.status !== 'stopped' && this.status !== 'fatal') return;
    this.stopping = false;
    this.attempts = 0;
    this.setStatus('connecting');
    this.connect();
  }

  /** Graceful stop: close 1000 (invalidates the session — the bot goes offline) and forget the session. */
  stop(): void {
    this.stopping = true;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    this.socketGen++;
    try { ws?.close(1000, 'stop'); } catch { /* ignore */ }
    this.sessionId = null;
    this.resumeUrl = null;
    this.seq = null;
    this.persist(true);
    this.setStatus('stopped');
  }

  private clearTimers() {
    for (const t of [this.heartbeatTimer, this.reconnectTimer, this.identifyTimer, this.helloTimer]) if (t) clearTimeout(t);
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.identifyTimer = null;
    this.helloTimer = null;
  }

  /** Timers tied to one socket (not the reconnect timer). */
  private clearSocketTimers() {
    for (const t of [this.heartbeatTimer, this.identifyTimer, this.helloTimer]) if (t) clearTimeout(t);
    this.heartbeatTimer = null;
    this.identifyTimer = null;
    this.helloTimer = null;
  }

  private canResume(): boolean {
    return !!(this.sessionId && this.seq !== null);
  }

  private connect(): void {
    const base = this.canResume() && this.resumeUrl ? this.resumeUrl : this.o.gatewayUrl;
    const url = `${base.replace(/\/+$/, '')}/?v=10&encoding=json`;
    const gen = ++this.socketGen;
    let ws: SocketLike;
    try {
      ws = this.o.createSocket(url);
    } catch (err) {
      this.o.logger.warn('建立 Gateway 連線失敗', err);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.helloTimer = setTimeout(() => {
      this.helloTimer = null;
      if (gen !== this.socketGen) return;
      this.o.logger.warn('連線後未收到 HELLO，重新連線');
      this.reconnect(4000, false);
    }, this.o.helloTimeoutMs);
    ws.addEventListener('message', (ev) => {
      if (gen !== this.socketGen) return;
      this.onMessage(ev.data);
    });
    ws.addEventListener('close', (ev) => {
      if (gen !== this.socketGen) return;
      this.onClose(ev.code);
    });
    ws.addEventListener('error', () => {
      if (gen !== this.socketGen) return;
      this.o.logger.warn('Gateway socket error');
    });
  }

  private send(p: Payload): boolean {
    if (!this.ws) return false;
    try {
      this.ws.send(JSON.stringify(p));
      return true;
    } catch (err) {
      this.o.logger.warn('Gateway send 失敗', { op: p.op });
      return false;
    }
  }

  /** Bridge a music-engine voice join/leave request through the existing main Gateway socket (op 4). */
  sendVoiceState(payload: {
    guild_id: string;
    channel_id: string | null;
    self_mute?: boolean;
    self_deaf?: boolean;
  }): boolean {
    if (!this.ws || this.status !== 'ready') return false;
    return this.send({
      op: 4,
      d: {
        guild_id: payload.guild_id,
        channel_id: payload.channel_id,
        self_mute: payload.self_mute === true,
        self_deaf: payload.self_deaf === true,
      },
    });
  }

  private onMessage(raw: unknown): void {
    let p: Payload;
    try {
      p = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8'));
    } catch {
      this.o.logger.warn('無法解析 Gateway payload');
      return;
    }
    if (typeof p.s === 'number') {
      this.seq = p.s;
      this.persist(false);
    }
    switch (p.op) {
      case 10: // HELLO
        if (this.helloTimer) clearTimeout(this.helloTimer);
        this.helloTimer = null;
        this.startHeartbeat(Number(p.d?.heartbeat_interval) || 41_250);
        this.identifyOrResume();
        break;
      case 11: // HEARTBEAT ACK
        this.awaitingAck = false;
        this.emit('latency', Date.now() - this.lastHeartbeatAt);
        break;
      case 1: // HEARTBEAT request: beat now and restart the cycle so the next tick waits a full interval for this ACK
        this.sendHeartbeat();
        this.scheduleTick(this.heartbeatInterval);
        break;
      case 7: // RECONNECT
        this.o.logger.info('Gateway 要求重新連線（op 7）');
        this.reconnect(4000, true);
        break;
      case 9: // INVALID SESSION
        this.o.logger.warn(`Invalid Session（可續傳=${p.d === true}）`);
        if (p.d !== true) this.forgetSession();
        this.reconnect(4000, false, 1000 + Math.floor(this.o.random() * 4000));
        break;
      case 0:
        this.onDispatch(p.t ?? '', p.d);
        break;
    }
  }

  private onDispatch(t: string, d: any): void {
    if (t === 'READY') {
      this.sessionId = d?.session_id ?? null;
      this.resumeUrl = d?.resume_gateway_url ?? null;
      this.attempts = 0;
      this.persist(true);
      this.o.logger.info('Gateway READY', { guilds: Array.isArray(d?.guilds) ? d.guilds.length : 0 });
      this.setStatus('ready');
      this.emit('ready', d);
      return;
    }
    if (t === 'RESUMED') {
      this.attempts = 0;
      this.o.logger.info('Gateway RESUMED');
      this.setStatus('ready');
      this.emit('resumed');
      return;
    }
    this.emit('dispatch', t, d);
  }

  private identifyOrResume(): void {
    if (this.canResume()) {
      this.send({ op: 6, d: { token: this.o.token, session_id: this.sessionId, seq: this.seq } });
      return;
    }
    const wait = this.lastIdentifyAt + this.o.identifyIntervalMs - Date.now();
    const doIdentify = () => {
      this.lastIdentifyAt = Date.now();
      this.send({
        op: 2,
        d: {
          token: this.o.token,
          intents: this.o.intents,
          properties: { os: 'windows', browser: 'musecord', device: 'musecord' },
        },
      });
    };
    if (wait > 0) {
      const gen = this.socketGen;
      this.identifyTimer = setTimeout(() => {
        this.identifyTimer = null;
        if (gen === this.socketGen && !this.stopping) doIdentify();
      }, wait);
    } else {
      doIdentify();
    }
  }

  private startHeartbeat(interval: number): void {
    this.heartbeatInterval = interval;
    this.awaitingAck = false;
    this.scheduleTick(Math.floor(interval * this.o.random()));
  }

  private scheduleTick(delay: number): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    const gen = this.socketGen;
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null;
      if (gen !== this.socketGen) return;
      if (this.awaitingAck) {
        // Zombie connection: no ACK since the previous beat.
        this.o.logger.warn('Heartbeat 未收到 ACK，判定殭屍連線，重新連線');
        this.reconnect(4000, true);
        return;
      }
      this.sendHeartbeat();
      this.scheduleTick(this.heartbeatInterval);
    }, delay);
  }

  private sendHeartbeat(): void {
    this.awaitingAck = true;
    this.lastHeartbeatAt = Date.now();
    this.send({ op: 1, d: this.seq });
  }

  private forgetSession(): void {
    this.sessionId = null;
    this.resumeUrl = null;
    this.seq = null;
    this.persist(true);
  }

  /** Drop the current socket (non-1000 code keeps the session resumable) and connect again. */
  private reconnect(code: number, resetAttempts: boolean, delay?: number): void {
    this.clearSocketTimers();
    const ws = this.ws;
    this.ws = null;
    this.socketGen++;
    try { ws?.close(code, 'reconnect'); } catch { /* ignore */ }
    if (resetAttempts) this.attempts = 0;
    this.scheduleReconnect(delay);
  }

  private onClose(code: number): void {
    this.ws = null;
    this.socketGen++;
    this.clearSocketTimers();
    if (this.stopping) return;
    const fatal = FATAL_CLOSE_CODES[code];
    if (fatal) {
      this.o.logger.error(`Gateway fatal close code ${code}，停止重連`);
      this.forgetSession();
      this.setStatus('fatal');
      this.emit('fatal', { code, message: fatal });
      return;
    }
    if (NO_RESUME_CODES.has(code)) this.forgetSession();
    this.o.logger.warn(`Gateway 斷線（code ${code}），準備重連`);
    this.scheduleReconnect();
  }

  /**
   * Enter the fatal state because the owner detected a fatal condition elsewhere (e.g. REST 401).
   * Does NOT emit 'fatal' — the owner already knows, and re-emitting would recurse.
   */
  failFatal(): void {
    this.stopping = true;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    this.socketGen++;
    try { ws?.close(1000, 'fatal'); } catch { /* ignore */ }
    this.setStatus('fatal');
  }

  private scheduleReconnect(delay?: number): void {
    if (this.stopping) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const backoff = delay ?? Math.min(60_000, 1000 * 2 ** this.attempts) + Math.floor(this.o.random() * 1000);
    this.attempts++;
    this.setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopping) this.connect();
    }, backoff);
  }

  /** Persist resume state; seq updates are coalesced to at most one write per second. */
  private persist(immediate: boolean): void {
    const write = () => {
      this.saveTimer = null;
      this.o.store.save({ session_id: this.sessionId, resume_gateway_url: this.resumeUrl, last_seq: this.seq });
    };
    if (immediate) {
      if (this.saveTimer) clearTimeout(this.saveTimer);
      write();
    } else if (!this.saveTimer) {
      this.saveTimer = setTimeout(write, 1000);
    }
  }

  /** Flush pending state without closing (used on shutdown/crash paths). */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.o.store.save({ session_id: this.sessionId, resume_gateway_url: this.resumeUrl, last_seq: this.seq });
    }
  }
}
