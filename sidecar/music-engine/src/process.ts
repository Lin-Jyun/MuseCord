import { spawn } from 'node:child_process';
import type { StdioOptions } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';

export type StdioKind = 'ignore' | 'pipe';

export interface SpawnOptions {
  shell: false;
  windowsHide: true;
  stdio: [StdioKind, StdioKind, StdioKind];
}

/** Minimal child-process surface used by the engine (real ChildProcess and test fakes both fit). */
export interface ChildProcessLike extends EventEmitter {
  readonly pid?: number | undefined;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly exitCode: number | null;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: string | symbol, listener: (...args: any[]) => void): this;
}

export type SpawnFn = (exe: string, args: readonly string[], options: SpawnOptions) => ChildProcessLike;

/** The one and only real spawn wrapper: explicit exe + argument array, never a shell. */
export function defaultSpawn(exe: string, args: readonly string[], options: SpawnOptions): ChildProcessLike {
  const child = spawn(exe, [...args], {
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: false,
    stdio: [...options.stdio] as StdioOptions,
  });
  return child as unknown as ChildProcessLike;
}

export function ignoreStdio(): SpawnOptions {
  return { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] };
}

export function pipedStdio(): SpawnOptions {
  return { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
}

/**
 * Owns spawning and tree-killing of external tools. On Windows a killed ffmpeg/yt-dlp can leave
 * behind grandchildren, so `taskkill /PID <pid> /T /F` is used in addition to `child.kill`.
 */
export class ProcessRunner {
  readonly spawnFn: SpawnFn;
  readonly platform: NodeJS.Platform;
  private readonly killed = new WeakSet<object>();

  constructor(spawnFn: SpawnFn = defaultSpawn, platform: NodeJS.Platform = process.platform) {
    this.spawnFn = spawnFn;
    this.platform = platform;
  }

  spawn(exe: string, args: readonly string[], options: SpawnOptions): ChildProcessLike {
    return this.spawnFn(exe, args, options);
  }

  killTree(child: ChildProcessLike | null | undefined): void {
    if (!child) return;
    if (this.killed.has(child)) return;
    this.killed.add(child);
    if (child.exitCode !== null) return;

    const directKill = (): void => {
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    };

    const pid = child.pid;
    if (this.platform === 'win32' && typeof pid === 'number' && pid > 0) {
      // On Windows, let `taskkill /T /F` walk and terminate the process tree (e.g. yt-dlp + deno)
      // BEFORE falling back to TerminateProcess (`child.kill`), otherwise killing the parent first
      // prevents taskkill from finding and killing grandchildren.
      let fallbackDone = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const runFallback = (): void => {
        if (fallbackDone) return;
        fallbackDone = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        directKill();
      };
      try {
        const killer = this.spawnFn('taskkill', ['/PID', String(pid), '/T', '/F'], ignoreStdio());
        timer = setTimeout(runFallback, 500);
        timer.unref?.();
        killer.on('close', runFallback);
        killer.on('error', runFallback);
        return;
      } catch {
        /* taskkill spawn failed: fall through to direct kill immediately */
      }
    }
    directKill();
  }
}
