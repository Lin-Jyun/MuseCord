// Cloudflare Worker entry: wires the HTTP router to one SQLite-backed Durable Object.
import { DurableObject } from 'cloudflare:workers';
import type { ExactLength } from './attachment.ts';
import { openStored, storeUpload, type Hasher, type StoredFile } from './files.ts';
import { Hub, HubError, type SqlLike } from './hub.ts';
import { handle, type RouterEnv } from './router.ts';

interface Env extends RouterEnv {
  HUB: DurableObjectNamespace<RelayHub>;
}

/** RPC drops the error class; carry the status in the message. */
function forRpc(err: unknown): unknown {
  return err instanceof HubError ? new Error(`${err.status}|${err.message}`) : err;
}

/** SHA-256 over a stream, computed by the runtime (crypto.subtle would need the whole file at once). */
function streamHasher(): Hasher {
  const stream = new crypto.DigestStream('SHA-256');
  const writer = stream.getWriter();
  return {
    update: (chunk) => writer.write(chunk),
    async hex() {
      await writer.close();
      return [...new Uint8Array(await stream.digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    },
  };
}

/** Gives the response a Content-Length, which the runtime would otherwise drop. */
const fixedLength: ExactLength = (size) => new FixedLengthStream(size);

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
        case 'daemon.filesDone': return this.hub.daemonFilesDone(body);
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
        case 'muse.attachment': return this.hub.museAttachment(body);
        case 'muse.ack': return this.hub.museAck(body);
        case 'friend.claim': return this.hub.friendClaim(body);
        case 'friend.reply': return this.hub.friendReply(body);
        case 'friend.ack': return this.hub.friendAck(body);
        case 'friend.health': return this.hub.friendHealth();
        case 'friend.wake': return this.hub.friendWake();
        default: throw new HubError(404, 'not found');
      }
    } catch (err) {
      throw forRpc(err);
    }
  }
  async putFile(messageId: string, name: string, body: ReadableStream<Uint8Array> | null): Promise<{ ok: true; file_id: string; size: number }> {
    try {
      return await storeUpload(this.hub, messageId, name, body, streamHasher());
    } catch (err) {
      throw forRpc(err);
    }
  }
  getFile(fileId: string): StoredFile {
    try {
      return openStored(this.hub, fileId);
    } catch (err) {
      throw forRpc(err);
    }
  }
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    const stub = env.HUB.get(env.HUB.idFromName('hub'));
    // Streams pass through this Worker untouched: the free plan allows it only 10 ms of CPU per request.
    return handle(req, env, async (op, body, limit) => stub.call(op, body, limit), undefined, {
      put: (messageId, name, body) => stub.putFile(messageId, name, body),
      async get(fileId) {
        const { name, size, body } = await stub.getFile(fileId);
        return { name, size, body: body.pipeThrough(fixedLength(size)) };
      },
    }, fixedLength);
  },
};
