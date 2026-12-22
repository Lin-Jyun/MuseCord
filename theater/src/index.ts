// Cloudflare Worker entry: static Activity page + one Durable Object that links MuseCord to its viewers.
import { DurableObject } from 'cloudflare:workers';
import { CLOSE_DENIED, CLOSE_FULL, Hub, MAX_VIEWERS, MediaError, type Room } from './hub.ts';
import { authorized, isCoverUrl, plain, route } from './router.ts';

interface Env {
  THEATER: DurableObjectNamespace<Theater>;
  THEATER_TOKEN?: string;
}

export class Theater extends DurableObject<Env> {
  private hub!: Hub;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    void ctx.blockConcurrencyWhile(async () => {
      const open = (tag: string) => ctx.getWebSockets(tag).filter((ws) => ws.readyState === WebSocket.OPEN);
      this.hub = new Hub(
        {
          daemon: () => open('daemon').at(-1) ?? null,
          viewers: () => open('viewer'),
          save: (room) => ctx.storage.kv.put('room', room),
          now: () => Date.now(),
        },
        ctx.storage.kv.get<Room>('room') ?? null,
      );
    });
  }

  async fetch(req: Request): Promise<Response> {
    const r = route(req.method, new URL(req.url));
    if (r?.kind === 'daemon') {
      const [client, server] = Object.values(new WebSocketPair());
      for (const old of this.ctx.getWebSockets('daemon')) old.close(4000, 'replaced');
      this.ctx.acceptWebSocket(server, ['daemon']);
      this.hub.viewersChanged();
      return new Response(null, { status: 101, webSocket: client });
    }
    if (r?.kind === 'ws') {
      const [client, server] = Object.values(new WebSocketPair());
      const full = this.ctx.getWebSockets('viewer').length >= MAX_VIEWERS;
      if (full || !this.hub.admit(r.key, r.instance)) {
        // Accept then close: browsers hide the reason of a refused upgrade from the page.
        server.accept();
        server.close(full ? CLOSE_FULL : CLOSE_DENIED, full ? 'full' : 'denied');
        return new Response(null, { status: 101, webSocket: client });
      }
      this.ctx.acceptWebSocket(server, ['viewer']);
      server.send(this.hub.snapshot());
      this.hub.viewersChanged();
      return new Response(null, { status: 101, webSocket: client });
    }
    if (r?.kind === 'video') {
      try {
        const m = await this.hub.media(r.track, r.format, req.headers.get('range'));
        return new Response(m.body as BodyInit | null, { status: m.status, headers: m.headers });
      } catch (err) {
        return err instanceof MediaError ? plain(err.status, err.message) : plain(500, 'internal');
      }
    }
    return plain(404, 'not found');
  }

  thumbUrl(track: string): string | null {
    return this.hub.thumbUrl(track);
  }

  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): void {
    if (this.ctx.getTags(ws).includes('daemon')) return this.hub.onDaemonMessage(data);
    // Viewers only listen. Their short playback reports go to `wrangler tail` and nowhere else.
    if (typeof data === 'string' && data.length <= 600) console.log('viewer', data);
  }

  webSocketClose(ws: WebSocket, code: number): void {
    this.gone(ws, code);
  }

  webSocketError(ws: WebSocket): void {
    this.gone(ws, 1011);
  }

  private gone(ws: WebSocket, code: number): void {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      /* already closed */
    }
    if (!this.ctx.getTags(ws).includes('daemon')) this.hub.viewersChanged();
    // A replaced socket closes while its successor is already open.
    else if (!this.ctx.getWebSockets('daemon').some((s) => s !== ws && s.readyState === WebSocket.OPEN)) this.hub.onDaemonClose();
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const r = route(req.method, new URL(req.url));
    if (!r) return plain(404, 'not found');
    const stub = env.THEATER.get(env.THEATER.idFromName('theater'));
    if (r.kind === 'daemon' || r.kind === 'ws') {
      if (r.kind === 'daemon' && !(await authorized(req.headers.get('authorization'), env.THEATER_TOKEN))) return plain(401, 'unauthorized');
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return plain(426, 'websocket required');
      return stub.fetch(req);
    }
    if (r.kind === 'video') return stub.fetch(req);
    const url = await stub.thumbUrl(r.track);
    if (!isCoverUrl(url)) return plain(404, 'not found');
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const type = res.headers.get('content-type') ?? '';
    if (res.status !== 200 || !/^image\/(jpeg|webp|png)$/.test(type)) {
      await res.body?.cancel();
      return plain(502, 'cover unavailable');
    }
    return new Response(res.body, { headers: { 'content-type': type, 'cache-control': 'private, max-age=600', 'x-content-type-options': 'nosniff' } });
  },
};
