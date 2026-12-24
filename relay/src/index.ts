// Cloudflare Worker entry: wires the HTTP router to one SQLite-backed Durable Object.
import { DurableObject } from 'cloudflare:workers';
import { Hub, HubError, type SqlLike } from './hub.ts';
import { handle, type RouterEnv } from './router.ts';

interface Env extends RouterEnv {
  HUB: DurableObjectNamespace<RelayHub>;
}

export class RelayHub extends DurableObject<Env> {
  private hub: Hub;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.hub = new Hub(ctx.storage.sql as unknown as SqlLike);
  }
  call(op: string, body: unknown, limit: number): unknown {
    try {
      switch (op) {
        case 'daemon.inbox': return this.hub.daemonInbox(body);
        case 'daemon.outbox': return this.hub.daemonOutbox(limit);
        case 'daemon.ack': return this.hub.daemonAck(body);
        case 'daemon.admin': return this.hub.daemonAdmin(body);
        case 'health': return this.hub.health();
        case 'muse.wake': return this.hub.museWake();
        case 'muse.claim': return this.hub.museClaim(body);
        case 'muse.reply': return this.hub.museReply(body);
        case 'muse.typing': return this.hub.museTyping(body);
        case 'muse.progress': return this.hub.museProgress(body);
        case 'muse.adminClaim': return this.hub.museAdminClaim(body);
        case 'muse.adminResult': return this.hub.museAdminResult(body);
        case 'muse.image': return this.hub.museImage(body);
        case 'muse.ack': return this.hub.museAck(body);
        case 'friend.claim': return this.hub.friendClaim(body);
        case 'friend.reply': return this.hub.friendReply(body);
        case 'friend.ack': return this.hub.friendAck(body);
        case 'friend.health': return this.hub.friendHealth();
        case 'friend.wake': return this.hub.friendWake();
        default: throw new HubError(404, 'not found');
      }
    } catch (err) {
      // RPC drops the error class; carry the status in the message.
      if (err instanceof HubError) throw new Error(`${err.status}|${err.message}`);
      throw err;
    }
  }
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    const stub = env.HUB.get(env.HUB.idFromName('hub'));
    return handle(req, env, async (op, body, limit) => stub.call(op, body, limit));
  },
};
