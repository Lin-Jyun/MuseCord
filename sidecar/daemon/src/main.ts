import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigStore } from './config.ts';
import { Daemon } from './daemon.ts';
import { Store } from './db.ts';
import { IpcServer } from './ipc.ts';
import { FileLogger } from './logger.ts';
import { scanMain } from './scan-worker.ts';

function parseArgs(argv: string[]): { dataDir: string } {
  const i = argv.indexOf('--data-dir');
  const fromArg = i >= 0 ? argv[i + 1] : undefined;
  const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  return { dataDir: path.resolve(fromArg ?? path.join(base, 'com.musecord.app')) };
}

async function main() {
  const { dataDir } = parseArgs(process.argv.slice(2));
  fs.mkdirSync(dataDir, { recursive: true });
  const logger = new FileLogger({ dir: path.join(dataDir, 'logs'), minLevel: process.env.MUSECORD_DEBUG ? 'debug' : 'info' });

  // stdout is reserved for the IPC protocol: route stray console output to the (redacted) log file.
  console.log = (...a: unknown[]) => logger.info(a.map(String).join(' '));
  console.info = console.log;
  console.debug = (...a: unknown[]) => logger.debug(a.map(String).join(' '));
  console.warn = (...a: unknown[]) => logger.warn(a.map(String).join(' '));
  console.error = (...a: unknown[]) => logger.error(a.map(String).join(' '));

  logger.info(`MuseCord daemon 啟動（pid ${process.pid}，node ${process.version}）`);
  const store = new Store(path.join(dataDir, 'musecord.db'));
  const config = new ConfigStore(dataDir);

  let shuttingDown = false;
  let ipc: IpcServer;
  const daemon = new Daemon({ dataDir, logger, store, config, emit: (event, data) => ipc.emitEvent(event, data) });

  const shutdown = async (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('daemon 關閉中');
    const hardExit = setTimeout(() => process.exit(code), 4000);
    hardExit.unref();
    try {
      await daemon.shutdown();
      store.close();
    } catch (err) {
      logger.error('關閉時發生錯誤', err);
    }
    // Let the final IPC line flush before exiting.
    process.stdout.write('', () => process.exit(code));
  };

  ipc = new IpcServer(process.stdin, process.stdout, logger, () => {
    // Parent closed our stdin (shell exited or crashed): never linger as an orphan.
    void shutdown(0);
  });
  ipc.on('bootstrap', (p) => daemon.bootstrap(p));
  ipc.on('secrets.update', (p) => daemon.updateSecrets(p));
  ipc.on('config.get', () => daemon.getConfig());
  ipc.on('config.set', (p) => daemon.setConfig(p));
  ipc.on('bot.start', () => daemon.startBot());
  ipc.on('bot.stop', () => daemon.stopBot());
  ipc.on('bot.restart', () => daemon.restartBot());
  ipc.on('status.get', () => daemon.status());
  ipc.on('muse.test', () => daemon.museTest());
  ipc.on('audit.list', (p) => daemon.auditList(p));
  ipc.on('audit.resolve', (p) => daemon.auditResolve(p));
  ipc.on('persona.activate', (p) => daemon.personaActivate(p));
  ipc.on('persona.reset', (p) => daemon.personaReset(p));
  ipc.on('relay.test', () => daemon.relayTest());
  ipc.on('memory.list', (p) => daemon.memoryList(p));
  ipc.on('memory.create', (p) => daemon.memoryCreate(p));
  ipc.on('memory.update', (p) => daemon.memoryUpdate(p));
  ipc.on('memory.delete', (p) => daemon.memoryDelete(p));
  ipc.on('memory.cloud_action', (p) => daemon.memoryCloudAction(p));
  ipc.on('files.clear_fingerprints', () => daemon.clearFingerprints());
  ipc.on('music.state', () => daemon.musicState());
  ipc.on('music.play', (p) => daemon.musicPlay(p));
  ipc.on('music.pause', (p) => daemon.musicAction('pause', p));
  ipc.on('music.resume', (p) => daemon.musicAction('resume', p));
  ipc.on('music.skip', (p) => daemon.musicAction('skip', p));
  ipc.on('music.stop', (p) => daemon.musicAction('stop', p));
  ipc.on('music.volume', (p) => daemon.musicAction('volume', p));
  ipc.on('music.remove', (p) => daemon.musicAction('remove', p));
  ipc.on('music.clear', (p) => daemon.musicAction('clear', p));
  ipc.on('shutdown', () => {
    setTimeout(() => void shutdown(0), 20);
    return { ok: true };
  });
  ipc.start();

  process.on('uncaughtException', (err) => {
    logger.error('uncaughtException', err);
    void shutdown(1);
  });
  process.on('unhandledRejection', (err) => logger.error('unhandledRejection', err));
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
}

// The scan process gets no data directory, log, database or IPC.
if (process.argv[2] === '--scan-files') void scanMain();
else main().catch((err) => {
  try {
    process.stderr.write(`MuseCord daemon 無法啟動：${(err as Error)?.message ?? String(err)}\n`);
  } catch { /* ignore */ }
  process.exit(1);
});
