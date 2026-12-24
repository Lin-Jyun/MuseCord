import { createHash } from 'node:crypto';
import { MAX_FILE_BYTES } from './attachments.ts';
import type { PendingFingerprint } from './db.ts';
import type { Logger } from './logger.ts';

export type StorageMode = 'full' | 'own' | 'save_only';
/** The only folder Muse may touch for a message, and what it may do there. */
export interface StorageTerms { folder: string; mode: StorageMode }

export const OWNER_FOLDER = '主人';
/** In `file_fingerprints`: every trusted account. */
export const OWNER_PERSON = 'owner';
/** Up to this size two people can get the very same file by chance, such as today's date as a text file. */
export const CHANCE_BYTES = 4096;
const LABEL_CHARS = 20;

/** A new area. The ID says whose it is; the name is only there for people looking at the folders, and never looks like an ID. */
export function areaFolder(authorId: string, displayName: string): string {
  const name = displayName.normalize('NFC').replace(/[^\p{L}\p{N}_-]|\p{Default_Ignorable_Code_Point}/gu, '').replace(/\p{N}{17,}/gu, '');
  const label = [...name].slice(0, LABEL_CHARS).join('');
  return `成員/${label ? `${label}_` : ''}${authorId}`;
}

const RETRIES = 3;
const DOWNLOAD_MS = 300_000;

/** Trying again cannot help. */
class DeadLink extends Error {}
/** Not the file Discord announced. */
class WrongSize extends Error {}

export interface AttachmentFingerprintDeps {
  fetchImpl: typeof fetch;
  logger: Logger;
  /** The list of what is still to be read. It holds signed links, so entries go as soon as they are done. */
  pending: {
    add: (attachments: ReadonlyArray<{ url: string; size: number }>, since: string) => void;
    list: () => PendingFingerprint[];
    remove: (id: number) => void;
    clear: () => void;
  };
  /** Storage is on. */
  isOn: () => boolean;
  save: (sha256: string, since: string) => void;
  retryMs?: number;
}

/**
 * Fingerprints of the Owner's attachments, so that no copy of them ever goes to someone else. MuseCord
 * reads each file from Discord itself, straight into the hash and one at a time; nothing is kept.
 */
export class AttachmentFingerprints {
  private readonly o: AttachmentFingerprintDeps;
  private abort = new AbortController();
  private last: Promise<void> = Promise.resolve();
  /** Entries this run is working on or has in line. */
  private readonly taken = new Set<number>();

  constructor(o: AttachmentFingerprintDeps) {
    this.o = o;
  }

  /** Links must have been checked before: Discord's file host only. */
  add(attachments: ReadonlyArray<{ url: string; size: number }>): void {
    this.o.pending.add(attachments, new Date().toISOString()); // the time counts, and reading them takes a while
    this.resume();
  }

  /** Go on with everything on the list: after a start, and now and then in case Discord could not be reached. */
  resume(): void {
    if (!this.o.isOn()) return this.o.pending.clear();
    const { signal } = this.abort;
    for (const p of this.o.pending.list()) {
      if (this.taken.has(p.id)) continue;
      this.taken.add(p.id);
      this.last = this.last.then(() => this.take(p, signal)).finally(() => this.taken.delete(p.id));
    }
  }

  /** Stop reading; the list stays for the next start. */
  stop(): void {
    this.abort.abort();
    this.abort = new AbortController();
  }

  /** Forget everything under way. */
  cancel(): void {
    this.stop();
    this.o.pending.clear();
  }

  private async take(p: PendingFingerprint, signal: AbortSignal): Promise<void> {
    let failure: unknown;
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      if (attempt > 0) await pause(this.o.retryMs ?? 30_000, signal);
      if (signal.aborted) return;
      try {
        const sha256 = await this.hash(p.url, p.size, signal);
        if (signal.aborted) return;
        this.o.save(sha256, p.since);
        return this.o.pending.remove(p.id);
      } catch (err) {
        if (signal.aborted) return;
        failure = err;
        // Error texts may quote the signed link: only the kind is logged.
        this.o.logger.warn('計算附件指紋失敗', { attempt: attempt + 1, reason: err instanceof DeadLink || err instanceof WrongSize ? err.message : (err as Error).name });
        if (err instanceof DeadLink) break;
      }
    }
    // Discord could not be reached: the entry stays, and `resume` tries again later.
    if (failure instanceof DeadLink || failure instanceof WrongSize) this.o.pending.remove(p.id);
  }

  private async hash(url: string, size: number, signal: AbortSignal): Promise<string> {
    const res = await this.o.fetchImpl(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_MS)]) });
    const reader = res.body?.getReader();
    const hash = createHash('sha256');
    let got = 0;
    try {
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw new DeadLink(`http_${res.status}`);
      if (res.status !== 200 || !reader) throw new Error('unavailable');
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.length;
        if (got > size || got > MAX_FILE_BYTES) throw new WrongSize('other_size');
        hash.update(value);
      }
      if (got !== size) throw new WrongSize('other_size');
      return hash.digest('hex');
    } finally {
      void reader?.cancel().catch(() => undefined);
    }
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done);
  });
}
