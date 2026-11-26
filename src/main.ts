import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import type { ConnectionState, BaileysEventMap, WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';
import qr from 'qrcode-terminal';
import { Doggin } from './bot.js';
import { readConfig } from './config.js';
import { checkMediaTools } from './media.js';
import { lockSession, Store } from './store.js';

const terminalReasons = new Set([
  DisconnectReason.loggedOut, DisconnectReason.forbidden, DisconnectReason.connectionReplaced,
  DisconnectReason.multideviceMismatch,
]);

function statusCode(error: Error | undefined) {
  const value = (error as { output?: { statusCode?: unknown } } | undefined)?.output?.statusCode;
  return typeof value === 'number' ? value : undefined;
}

async function runConnection(
  socket: WASocket,
  bot: Doggin,
  saveCreds: () => Promise<void>,
  stop: AbortSignal,
  trace: (message: string) => void,
) {
  const active = new AbortController();
  let wasConnected = false;
  let saves = Promise.resolve();
  const finished = Promise.withResolvers<number | undefined>();

  const onUpdate = (update: Partial<ConnectionState>) => {
    if (update.qr) {
      trace('Escaneie o QR em WhatsApp > Aparelhos conectados.');
      qr.generate(update.qr, { small: true });
    }
    if (update.connection === 'open') {
      wasConnected = true;
      trace('Doggin conectado.');
    }
    if (update.connection === 'close') finished.resolve(statusCode(update.lastDisconnect?.error));
  };
  const onMessages = ({ messages, type }: BaileysEventMap['messages.upsert']) => {
    if (type !== 'notify') return;
    for (const message of messages) {
      void bot.receive(socket, message, active.signal).catch(() => {
        if (!active.signal.aborted) console.error('Falha ao receber um comando.');
      });
    }
  };
  const onCreds = () => {
    saves = saves.then(saveCreds).catch(() => console.error('O Doggin não conseguiu salvar a sessão.'));
  };
  const onStop = () => finished.resolve(undefined);

  socket.ev.on('connection.update', onUpdate);
  socket.ev.on('messages.upsert', onMessages);
  socket.ev.on('creds.update', onCreds);
  stop.addEventListener('abort', onStop, { once: true });
  if (stop.aborted) onStop();
  try {
    const code = await finished.promise;
    return { code, wasConnected };
  } finally {
    active.abort();
    stop.removeEventListener('abort', onStop);
    socket.ev.off('connection.update', onUpdate);
    socket.ev.off('messages.upsert', onMessages);
    socket.ev.off('creds.update', onCreds);
    socket.end(undefined);
    await saves;
  }
}

async function main() {
  process.umask(0o077);
  const config = readConfig();
  await checkMediaTools(config);
  const session = join(config.dataDir, 'session');
  await mkdir(session, { recursive: true, mode: 0o700 });
  const lock = lockSession(join(config.dataDir, 'session-lock.sqlite'));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await startBot(config, session, controller.signal);
  } finally {
    lock.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

async function startBot(config: ReturnType<typeof readConfig>, session: string, stop: AbortSignal) {
  const store = new Store(join(config.dataDir, 'doggin.sqlite'));
  const bot = new Doggin(config, store);
  try {
    store.recover();
    const auth = await useMultiFileAuthState(session);
    const logger = pino({ level: 'silent' });
    let backoff = 1_000;
    while (!stop.aborted) {
      const socket = makeWASocket({
        auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, logger) },
        browser: Browsers.ubuntu('Chrome'),
        logger,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        connectTimeoutMs: 20_000,
        defaultQueryTimeoutMs: 20_000,
      });
      const { code, wasConnected } = await runConnection(socket, bot, auth.saveCreds, stop, console.log);
      if (stop.aborted) break;
      if (terminalReasons.has(code ?? 0)) {
        console.error('O WhatsApp encerrou a sessão (' + code + '). Confira os aparelhos vinculados e reinicie o Doggin.');
        break;
      }
      if (wasConnected) backoff = 1_000;
      const wait = code === DisconnectReason.restartRequired ? 500 : backoff;
      console.log('Reconectando em ' + wait / 1000 + ' s.');
      try {
        await delay(wait, undefined, { signal: stop });
      } catch (error) {
        if (!stop.aborted) throw error;
      }
      backoff = Math.min(backoff * 2, 60_000);
    }
  } finally {
    await bot.idle();
    store.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message.split('\n')[0] : 'O Doggin não conseguiu iniciar.');
  process.exitCode = 1;
});
