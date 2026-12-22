import { randomBytes } from 'node:crypto';
import type { TheaterConfig } from './config.ts';
import type { SocketLike } from './gateway.ts';
import type { Logger } from './logger.ts';
import type { MusicState } from './music.ts';

export type VideoFormat = 'mp4' | 'webm';

export interface TheaterNow {
  track: { id: string; title: string; duration_seconds: number | null; thumbnail_url: string | null; formats: VideoFormat[] };
  position_ms: number;
  paused: boolean;
}

export interface TheaterStatus {
  enabled: boolean;
  connected: boolean;
  viewers: number;
  error: string | null;
}

export interface TheaterDeps {
  logger: Logger;
  getConfig: () => TheaterConfig;
  getToken: () => string | null;
  now: () => Promise<TheaterNow | null>;
  source: (trackId: string, format: VideoFormat) => Promise<{ url: string; user_agent: string | null }>;
  onChange: () => void;
  fetchImpl?: typeof fetch;
  createSocket?: (url: string, token: string) => SocketLike;
  /** Shortened by tests. */
  tickMs?: number;
  idleCloseMs?: number;
  retryMs?: number;
}

interface Source {
  url: string;
  user_agent: string | null;
  ok: boolean;
}

type BinarySocket = SocketLike & { binaryType?: string; send(data: string | Uint8Array): void };

const MAX_BLOCK = 1024 * 1024;
const FRAME = 256 * 1024;
const MAX_ACTIVE = 8;
/** YouTube refuses fresh links during a pre-roll window of a few seconds. */
const WARMUP_TRIES = 12;
const DRIFT_MS = 60;

/**
 * Feeds the optional theater Worker: play state plus the video bytes viewers ask for. The desktop only
 * ever dials out, and only while music is in a voice channel. A failure here never affects playback.
 */
export class TheaterClient {
  private readonly d: TheaterDeps;
  private ws: BinarySocket | null = null;
  private open = false;
  private music: MusicState | null = null;
  /** One link key per voice channel for the life of the process, so old links stop working elsewhere. */
  private readonly keys = new Map<string, string>();
  private lastKey: string | null = null;
  private viewers = 0;
  private error: string | null = null;
  private attempts = 0;
  private sent: { sig: string; position: number; at: number; paused: boolean } | null = null;
  private pushing = false;
  private pushAgain = false;
  /** Sources of the current track, looked up on first use. */
  private src: { track: string; formats: Map<VideoFormat, Source> } = { track: '', formats: new Map() };
  private readonly broken = new Set<string>();
  private active = 0;
  private tick: ReturnType<typeof setInterval> | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(deps: TheaterDeps) {
    this.d = deps;
  }

  private ready(): { url: string; appId: string; token: string } | null {
    const c = this.d.getConfig();
    const token = this.d.getToken();
    return !this.stopped && c.enabled && c.url && c.app_id && token ? { url: c.url, appId: c.app_id, token } : null;
  }

  private key(): string | null {
    const m = this.music;
    if (!m?.guild_id || !m.channel_id) return null;
    const room = `${m.guild_id}:${m.channel_id}`;
    let key = this.keys.get(room);
    if (!key) this.keys.set(room, (key = randomBytes(16).toString('hex')));
    return (this.lastKey = key);
  }

  /** Link for the Discord reply; null while the view is off, unusable, or nothing is in a voice channel. */
  link(): string | null {
    const r = this.ready();
    const key = this.key();
    return r && key && !this.error ? `https://discord.com/activities/${r.appId}?custom_id=${key}` : null;
  }

  status(): TheaterStatus {
    return { enabled: this.d.getConfig().enabled, connected: this.open, viewers: this.viewers, error: this.error };
  }

  onMusicState(state: MusicState): void {
    this.music = state;
    if (this.key() && this.ready()) {
      if (this.idle) clearTimeout(this.idle);
      this.idle = null;
      if (this.ws) void this.push();
      else if (!this.retry) this.connect();
    } else if (this.ws && !this.idle) {
      void this.push();
      this.idle = setTimeout(() => this.disconnect(), this.d.idleCloseMs ?? 30_000);
      this.idle.unref?.();
    }
  }

  /** Settings or token changed. */
  reconfigure(): void {
    this.disconnect();
    this.attempts = 0;
    this.error = null;
    if (this.music) this.onMusicState(this.music);
    this.d.onChange();
  }

  stop(): void {
    this.stopped = true;
    this.disconnect();
  }

  private disconnect(): void {
    for (const t of [this.idle, this.retry]) if (t) clearTimeout(t);
    this.idle = this.retry = null;
    const ws = this.ws;
    this.reset();
    try {
      ws?.close(1000);
    } catch { /* already closed */ }
  }

  private reset(): void {
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
    this.ws = null;
    this.sent = null;
    this.viewers = 0;
    const was = this.open;
    this.open = false;
    if (was) this.d.onChange();
  }

  private connect(): void {
    const r = this.ready();
    if (!r) return;
    const url = `${r.url.replace(/^https:/, 'wss:').replace(/\/+$/, '')}/daemon`;
    let ws: BinarySocket;
    try {
      ws = (this.d.createSocket?.(url, r.token) ??
        // Node's WebSocket accepts headers, which keeps the token out of the URL.
        new WebSocket(url, { headers: { authorization: `Bearer ${r.token}` } } as unknown as string[])) as unknown as BinarySocket;
    } catch (err) {
      return this.lost((err as Error).message);
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.open = true;
      this.attempts = 0;
      this.error = null;
      this.d.logger.info('影片畫面已連上 Worker');
      this.tick = setInterval(() => {
        if (this.viewers > 0) void this.push();
      }, this.d.tickMs ?? 1000);
      this.tick.unref?.();
      this.d.onChange();
      void this.push();
    });
    ws.addEventListener('message', (ev) => {
      if (this.ws === ws && typeof ev.data === 'string') this.onMessage(ws, ev.data);
    });
    ws.addEventListener('error', () => { /* 'close' follows */ });
    ws.addEventListener('close', (ev) => {
      if (this.ws === ws) this.lost(`code ${ev.code}`);
    });
  }

  private lost(reason: string): void {
    const wasOpen = this.open;
    this.reset();
    if (!this.ready() || !this.key()) return;
    if (!wasOpen && this.attempts >= 2 && !this.error) {
      this.error = '連不上影片 Worker，請確認網址與 THEATER_TOKEN。';
      this.d.logger.warn('影片畫面連線失敗', { reason });
      this.d.onChange();
    }
    const delay = Math.min(60_000, (this.d.retryMs ?? 1000) * 2 ** this.attempts++);
    this.retry = setTimeout(() => {
      this.retry = null;
      this.connect();
    }, delay);
    this.retry.unref?.();
  }

  private onMessage(ws: BinarySocket, raw: string): void {
    let m: any;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m?.t === 'viewers' && Number.isInteger(m.n)) {
      const grew = m.n > this.viewers;
      this.viewers = m.n;
      this.d.onChange();
      if (grew) void this.push();
    } else if (m?.t === 'get') void this.serve(ws, m);
  }

  /** Sends the state when it changed, or when the audio position moved away from what viewers extrapolate. */
  private async push(): Promise<void> {
    if (this.pushing) {
      this.pushAgain = true;
      return;
    }
    this.pushing = true;
    try {
      do {
        this.pushAgain = false;
        const ws = this.ws;
        const key = this.key();
        const now = key ? await this.d.now().catch(() => null) : null;
        if (!ws || this.ws !== ws || !this.open) return;
        const t = now?.track;
        const state = {
          track: t
            ? { id: t.id, title: t.title, duration: t.duration_seconds, formats: t.formats.filter((f) => !this.broken.has(`${t.id}.${f}`)), thumb: t.thumbnail_url }
            : null,
          paused: now?.paused ?? false,
          // Titles only: who asked for a song is nobody else's business.
          queue: (this.music?.queue ?? []).slice(0, 10).map((q) => ({ title: q.title, duration: q.duration_seconds })),
        };
        const useKey = key ?? this.lastKey;
        if (!useKey) return;
        const sig = JSON.stringify([useKey, state]);
        const position = now?.position_ms ?? 0;
        const at = Date.now();
        const last = this.sent;
        const expected = last ? last.position + (last.paused ? 0 : at - last.at) : 0;
        if (last && last.sig === sig && Math.abs(position - expected) <= DRIFT_MS) continue;
        ws.send(JSON.stringify({ t: 'state', key: useKey, state: { ...state, position_ms: position } }));
        this.sent = { sig, position, at, paused: state.paused || !t };
      } while (this.pushAgain);
    } catch (err) {
      this.d.logger.debug('影片畫面狀態送出失敗', { reason: (err as Error).message });
    } finally {
      this.pushing = false;
    }
  }

  private async serve(ws: BinarySocket, m: any): Promise<void> {
    const { id, track, format, start, end } = m;
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) return;
    const reply = (msg: unknown) => {
      if (this.ws === ws) ws.send(JSON.stringify(msg));
    };
    const valid = typeof track === 'string' && (format === 'mp4' || format === 'webm') && Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start && end - start < MAX_BLOCK;
    if (!valid || this.active >= MAX_ACTIVE) return reply({ t: 'err', id });
    this.active++;
    try {
      const { bytes, total } = await this.download(track, format, start, end);
      for (let off = 0; off < bytes.length; off += FRAME) {
        if (this.ws !== ws) return;
        const part = bytes.subarray(off, off + FRAME);
        const frame = new Uint8Array(part.length + 4);
        new DataView(frame.buffer).setUint32(0, id);
        frame.set(part, 4);
        ws.send(frame);
      }
      reply({ t: 'end', id, total });
    } catch (err) {
      this.d.logger.debug('影片片段讀取失敗', { reason: (err as Error).message });
      try {
        reply({ t: 'err', id });
      } catch { /* closing */ }
    } finally {
      this.active--;
    }
  }

  private async download(track: string, format: VideoFormat, start: number, end: number): Promise<{ bytes: Uint8Array; total: number }> {
    if (this.broken.has(`${track}.${format}`)) throw new Error('video unavailable');
    if (this.src.track !== track) this.src = { track, formats: new Map() };
    const sources = this.src.formats;
    let src = sources.get(format);
    if (!src) sources.set(format, (src = { ...(await this.d.source(track, format)), ok: false }));
    for (let attempt = 1; ; attempt++) {
      const res = await this.get(src.url, { range: `bytes=${start}-${end}`, ...(src.user_agent ? { 'user-agent': src.user_agent } : {}) });
      const total = Number(/^bytes \d+-\d+\/(\d+)$/.exec(res.headers.get('content-range') ?? '')?.[1]);
      if (res.status === 206 && Number.isInteger(total)) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > end - start + 1) throw new Error('oversized block');
        src.ok = true;
        return { bytes, total };
      }
      await res.body?.cancel();
      if (res.status !== 403) throw new Error(`HTTP ${res.status}`);
      if (src.ok || attempt >= WARMUP_TRIES) {
        // Expired or refused for good: viewers fall back to the cover.
        this.broken.add(`${track}.${format}`);
        void this.push();
        throw new Error('HTTP 403');
      }
      await new Promise((r) => setTimeout(r, this.d.retryMs ?? 1000));
      if (this.src.formats !== sources) throw new Error('track changed');
    }
  }

  /** Follows YouTube's own redirects only. */
  private async get(raw: string, headers: Record<string, string>): Promise<Response> {
    let url = raw;
    for (let hop = 0; hop < 4; hop++) {
      const u = new URL(url);
      if (u.protocol !== 'https:' || !u.hostname.endsWith('.googlevideo.com')) throw new Error('unexpected video host');
      const res = await (this.d.fetchImpl ?? fetch)(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
      const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!next) return res;
      await res.body?.cancel();
      url = new URL(next, url).toString();
    }
    throw new Error('too many redirects');
  }
}
