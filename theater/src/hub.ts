// Theater logic: one MuseCord ("daemon") socket, many viewers, and a small shared cache of video blocks.
// Kept free of Workers-only imports so it can be tested in Node.

export interface Sock {
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type Format = 'mp4' | 'webm';
const MIME: Record<Format, string> = { mp4: 'video/mp4', webm: 'video/webm' };

export interface TrackInfo {
  /** Unguessable id chosen by MuseCord; knowing it is what grants access to the media routes. */
  id: string;
  title: string;
  duration: number | null;
  formats: Format[];
  thumb: string | null;
}

export interface PlayState {
  track: TrackInfo | null;
  position_ms: number;
  paused: boolean;
  queue: Array<{ title: string; duration: number | null }>;
}

export interface Room {
  key: string;
  /** Activity instances opened through the bot's link; people joining the same instance are let in too. */
  instances: string[];
  state: PlayState | null;
  /** When `state` arrived, to advance the position for late joiners. */
  at: number;
}

export interface HubEnv {
  daemon(): Sock | null;
  viewers(): Sock[];
  save(room: Room | null): void;
  now(): number;
}

export const BLOCK = 1024 * 1024;
export const MAX_VIEWERS = 50;
const MAX_CACHED = 32; // MiB; a Durable Object has 128 MB
const MAX_PENDING = 8;
const MAX_INSTANCES = 50;
const TIMEOUT_MS = 20_000;

const KEY = /^[a-f0-9]{24,64}$/;
const TRACK = /^[a-f0-9]{32}$/;
const INSTANCE = /^[\w.:-]{8,200}$/;

export const CLOSE_DENIED = 4003;
export const CLOSE_FULL = 4008;

export class MediaError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface Pending {
  track: string;
  parts: Uint8Array[];
  size: number;
  length: number;
  resolve: (b: Block) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface Block {
  bytes: Uint8Array;
  /** Size of the whole file. */
  total: number;
}

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
const seconds = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

export function parseState(raw: any): PlayState | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw.track;
  const track: TrackInfo | null =
    t && typeof t === 'object' && typeof t.id === 'string' && TRACK.test(t.id)
      ? { id: t.id, title: text(t.title, 300), duration: seconds(t.duration), formats: Array.isArray(t.formats) ? (['mp4', 'webm'] as const).filter((f) => t.formats.includes(f)) : t.video === true ? ['mp4'] : [], thumb: typeof t.thumb === 'string' ? text(t.thumb, 2000) : null }
      : null;
  return {
    track,
    position_ms: Number.isFinite(raw.position_ms) ? Math.max(0, raw.position_ms) : 0,
    paused: raw.paused === true,
    queue: Array.isArray(raw.queue) ? raw.queue.slice(0, 10).map((q: any) => ({ title: text(q?.title, 300), duration: seconds(q?.duration) })) : [],
  };
}

export class Hub {
  private room: Room | null;
  private readonly env: HubEnv;
  private readonly cache = new Map<string, Block>();
  private readonly inflight = new Map<string, Promise<Block>>();
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  constructor(env: HubEnv, room: Room | null = null) {
    this.env = env;
    this.room = room;
  }

  // ---------------------------------------------------------------- MuseCord side
  onDaemonMessage(data: string | ArrayBuffer): void {
    if (typeof data !== 'string') return this.onChunk(new Uint8Array(data));
    let m: any;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (m?.t === 'state' && typeof m.key === 'string' && KEY.test(m.key)) this.setState(m.key, parseState(m.state));
    else if (m?.t === 'end') this.finish(m.id, m.total);
    else if (m?.t === 'err') this.fail(m.id, new MediaError(502, 'video unavailable'));
  }

  onDaemonClose(): void {
    for (const id of [...this.pending.keys()]) this.fail(id, new MediaError(503, 'MuseCord disconnected'));
    if (!this.room) return;
    this.room = { ...this.room, state: null, at: this.env.now() };
    this.cache.clear();
    this.env.save(this.room);
    this.broadcast();
  }

  private setState(key: string, state: PlayState | null): void {
    const before = this.room;
    const sameRoom = before?.key === key;
    this.room = { key, instances: sameRoom ? before.instances : [], state, at: this.env.now() };
    if (!sameRoom && before) for (const v of this.env.viewers()) v.close(CLOSE_DENIED, 'room changed');
    if (before?.state?.track?.id !== state?.track?.id) this.cache.clear();
    this.env.save(this.room);
    this.broadcast();
  }

  // ---------------------------------------------------------------- viewers
  /** True when the viewer holds the bot's link, or joined an Activity that someone opened with it. */
  admit(key: string | null, instance: string | null): boolean {
    const room = this.room;
    if (!room) return false;
    const inst = instance && INSTANCE.test(instance) ? instance : null;
    if (key !== null && key === room.key) {
      if (inst && !room.instances.includes(inst)) {
        room.instances = [...room.instances, inst].slice(-MAX_INSTANCES);
        this.env.save(room);
      }
      return true;
    }
    return inst !== null && room.instances.includes(inst);
  }

  viewersChanged(): void {
    this.toDaemon({ t: 'viewers', n: this.env.viewers().length });
  }

  snapshot(): string {
    const s = this.room?.state ?? null;
    if (!s) return JSON.stringify({ t: 'state', online: this.env.daemon() !== null, track: null, position_ms: 0, paused: false, queue: [] });
    const elapsed = s.track && !s.paused ? Math.max(0, this.env.now() - this.room!.at) : 0;
    const track = s.track && { id: s.track.id, title: s.track.title, duration: s.track.duration, formats: s.track.formats, thumb: s.track.thumb !== null };
    return JSON.stringify({ t: 'state', online: true, track, position_ms: s.position_ms + elapsed, paused: s.paused, queue: s.queue });
  }

  private broadcast(): void {
    const msg = this.snapshot();
    for (const v of this.env.viewers()) {
      try {
        v.send(msg);
      } catch {
        /* closing */
      }
    }
  }

  // ---------------------------------------------------------------- media
  thumbUrl(track: string): string | null {
    const t = this.room?.state?.track;
    return t && t.id === track ? t.thumb : null;
  }

  /** Answers one Range request with at most one block; browsers simply ask for the next part. */
  async media(track: string, format: Format, range: string | null): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array | null }> {
    const t = this.room?.state?.track;
    if (!t || t.id !== track || !t.formats.includes(format)) throw new MediaError(404, 'no such video');
    const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(range ?? '');
    if (!m || (m[1] === '' && m[2] === '')) throw new MediaError(400, 'range required');
    let start: number;
    let end = Infinity;
    if (m[1] === '') {
      const { total } = await this.block(track, format, 0);
      start = Math.max(0, total - Number(m[2]));
    } else {
      start = Number(m[1]);
      if (m[2] !== '') end = Number(m[2]);
      if (end < start) throw new MediaError(400, 'bad range');
    }
    const known = this.cache.get(`${track}.${format}:0`)?.total;
    if (known !== undefined && start >= known) return { status: 416, headers: { 'content-range': `bytes */${known}` }, body: null };
    const index = Math.floor(start / BLOCK);
    const block = await this.block(track, format, index);
    const offset = index * BLOCK;
    if (start >= offset + block.bytes.length) return { status: 416, headers: { 'content-range': `bytes */${block.total}` }, body: null };
    const last = Math.min(end, offset + block.bytes.length - 1);
    // Block 0 is mostly the file index; reading ahead only pays off once playback is under way.
    if (index > 0 && (index + 1) * BLOCK < block.total) void this.block(track, format, index + 1).catch(() => undefined);
    return {
      status: 206,
      headers: {
        'content-type': MIME[format],
        'accept-ranges': 'bytes',
        'content-length': String(last - start + 1),
        'content-range': `bytes ${start}-${last}/${block.total}`,
        'cache-control': 'private, max-age=600',
        'x-content-type-options': 'nosniff',
      },
      body: block.bytes.subarray(start - offset, last - offset + 1),
    };
  }

  private block(track: string, format: Format, index: number): Promise<Block> {
    const name = `${track}.${format}:${index}`;
    const hit = this.cache.get(name);
    if (hit) {
      this.cache.delete(name); // refresh LRU order
      this.cache.set(name, hit);
      return Promise.resolve(hit);
    }
    const running = this.inflight.get(name);
    if (running) return running;
    const p = this.request(track, format, index).then((b) => {
      if (this.room?.state?.track?.id === track) {
        this.cache.set(name, b);
        // Keep block 0: every new viewer needs the file index.
        for (const k of this.cache.keys()) {
          if (this.cache.size <= MAX_CACHED) break;
          if (!k.endsWith(':0')) this.cache.delete(k);
        }
      }
      return b;
    });
    this.inflight.set(name, p);
    const done = () => this.inflight.delete(name);
    p.then(done, done);
    return p;
  }

  private request(track: string, format: Format, index: number): Promise<Block> {
    if (!this.env.daemon()) return Promise.reject(new MediaError(503, 'MuseCord disconnected'));
    if (this.pending.size >= MAX_PENDING) return Promise.reject(new MediaError(503, 'busy'));
    const id = this.nextId++;
    return new Promise<Block>((resolve, reject) => {
      const timer = setTimeout(() => this.fail(id, new MediaError(504, 'timed out')), TIMEOUT_MS);
      this.pending.set(id, { track, parts: [], size: 0, length: BLOCK, resolve, reject, timer });
      this.toDaemon({ t: 'get', id, track, format, start: index * BLOCK, end: (index + 1) * BLOCK - 1 });
    });
  }

  /** Binary frame: 4-byte big-endian request id, then bytes. */
  private onChunk(frame: Uint8Array): void {
    if (frame.length < 5) return;
    const id = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0);
    const p = this.pending.get(id);
    if (!p) return;
    p.size += frame.length - 4;
    if (p.size > p.length) return this.fail(id, new MediaError(502, 'too much data'));
    p.parts.push(frame.subarray(4));
  }

  private finish(id: number, total: unknown): void {
    const p = this.pending.get(id);
    if (!p) return;
    if (!p.size || typeof total !== 'number' || !Number.isInteger(total) || total < p.size) return this.fail(id, new MediaError(502, 'bad block'));
    clearTimeout(p.timer);
    this.pending.delete(id);
    const bytes = new Uint8Array(p.size);
    let off = 0;
    for (const part of p.parts) {
      bytes.set(part, off);
      off += part.length;
    }
    p.resolve({ bytes, total });
  }

  private fail(id: number, err: Error): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    p.reject(err);
  }

  private toDaemon(msg: unknown): void {
    try {
      this.env.daemon()?.send(JSON.stringify(msg));
    } catch {
      /* closing */
    }
  }
}
