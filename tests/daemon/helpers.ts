import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SocketLike } from '../../sidecar/daemon/src/gateway.ts';

export const FAKE_BOT_TOKEN = ['MTIzNDU2Nzg5MDEyMzQ1Njc4OTA', 'GabcDE', 'abcdefghijklmnopqrstuvwxyz0123456789AB'].join('.');
export const FAKE_API_TOKEN = 'a'.repeat(16) + 'b'.repeat(16) + 'c'.repeat(16) + 'd'.repeat(16);
export const FAKE_MUSE_KEY = 'sk-test-museKEY1234567890abcdef';

export const BOT_ID = '100000000000000001';
export const OWNER_ID = '200000000000000002';
export const STRANGER_ID = '300000000000000003';
export const GUILD_ID = '400000000000000004';
export const OTHER_GUILD_ID = '500000000000000005';
export const CHANNEL_ID = '600000000000000006';

let tmpRoot: string | null = null;

const remove = (dir: string) => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* still open: a later run removes it */ }
};

function running(pid: number): boolean {
  try { return process.kill(pid, 0); } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * A new folder that disappears with this process. All of them lie in one folder named after the
 * process, so that the next run can remove what a killed process or an open database left behind.
 */
export function tmpDir(prefix = 'dir-'): string {
  if (!tmpRoot) {
    for (const name of fs.readdirSync(os.tmpdir())) {
      const pid = /^musecord-test-(\d+)-/.exec(name)?.[1];
      if (pid && !running(Number(pid))) remove(path.join(os.tmpdir(), name));
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `musecord-test-${process.pid}-`));
    process.on('exit', () => remove(root));
    tmpRoot = root;
  }
  return fs.mkdtempSync(path.join(tmpRoot, prefix));
}

export type FetchCall = { url: string; init: RequestInit; body: any };
export type FetchHandler = (call: FetchCall) => Response | Promise<Response>;

/** A fetch stub that records calls and delegates to a handler. */
export function fakeFetch(handler: FetchHandler) {
  const calls: FetchCall[] = [];
  const fn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    let body: any = undefined;
    if (typeof init.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const call = { url, init, body };
    calls.push(call);
    if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return handler(call);
  }) as typeof fetch;
  return { fn, calls };
}

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** Fake Gateway socket driven by the test. */
export class FakeSocket implements SocketLike {
  readonly sent: any[] = [];
  closedWith: number | null = null;
  private listeners: Record<string, Array<(ev: any) => void>> = {};
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number) {
    this.closedWith = code ?? 1000;
  }
  addEventListener(type: string, fn: (ev: any) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  /** Server → client payload. */
  push(p: unknown) {
    for (const fn of this.listeners.message ?? []) fn({ data: JSON.stringify(p) });
  }
  serverClose(code: number) {
    for (const fn of this.listeners.close ?? []) fn({ code });
  }
  ops(): number[] {
    return this.sent.map((p) => p.op);
  }
}

export function socketFactory() {
  const sockets: FakeSocket[] = [];
  const create = (url: string) => {
    const s = new FakeSocket(url);
    sockets.push(s);
    return s;
  };
  return { sockets, create, last: () => sockets[sockets.length - 1] };
}

export function scanDir(dir: string): string {
  let all = '';
  if (!fs.existsSync(dir)) return all;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile()) all += fs.readFileSync(p, 'utf8');
  }
  return all;
}

export function message(over: Record<string, any> = {}) {
  return {
    id: over.id ?? String(700000000000000000n + BigInt(Math.floor(Math.random() * 1e9))),
    channel_id: CHANNEL_ID,
    guild_id: GUILD_ID,
    type: 0,
    content: `<@${BOT_ID}> 你好`,
    author: { id: OWNER_ID, username: 'owner' },
    mentions: [{ id: BOT_ID }],
    timestamp: new Date().toISOString(),
    ...over,
  };
}
