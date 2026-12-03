import { once } from 'node:events';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import makeWASocket, {
  Browsers,
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import type { ConnectionState, BaileysEventMap, WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';
import qr from 'qrcode-terminal';
import { Doggin } from './bot.js';
import { readConfig } from './config.js';
import { Control } from './control.js';
import { Groups } from './groups.js';
import { checkMediaTools } from './media.js';
import { transportStatus } from './messages.js';
import { Metrics } from './metrics.js';
import { lockSession, Store } from './store.js';

const terminalReasons = new Set([
  DisconnectReason.loggedOut, DisconnectReason.forbidden, DisconnectReason.connectionReplaced,
  DisconnectReason.multideviceMismatch, DisconnectReason.badSession, 429,
]);
const maxConnectionFailures = 6;

async function runConnection(
  socket: WASocket,
  bot: Doggin,
  saveCreds: () => Promise<void>,
  stop: AbortSignal,
  trace: (message: string) => void,
  control?: Control,
  groups?: Groups,
) {
  const active = new AbortController();
  let connectedAt: number | undefined;
  let showedQr = false;
  let closed = false;
  let saves = Promise.resolve();
  const finished = Promise.withResolvers<number | 'restricted' | undefined>();

  const onUpdate = (update: Partial<ConnectionState>) => {
    if (update.reachoutTimeLock?.isActive) {
      active.abort();
      finished.resolve('restricted');
      return;
    }
    if (update.qr) {
      showedQr = true;
      control?.setQr(update.qr);
      trace('Escaneie o QR em WhatsApp > Aparelhos conectados.');
      qr.generate(update.qr, { small: true });
    }
    if (update.connection === 'open') {
      connectedAt = performance.now();
      groups?.connect(socket);
      control?.setConnection('connected', socket, active.signal);
      trace('Doggin conectado.');
    }
    if (update.connection === 'close') {
      closed = true;
      active.abort();
      finished.resolve(transportStatus(update.lastDisconnect?.error));
    }
  };
  const onMessages = ({ messages, type }: BaileysEventMap['messages.upsert']) => {
    if (type !== 'notify' || active.signal.aborted || connectedAt === undefined) return;
    for (const message of messages) {
      void bot.receive(socket, message, active.signal).catch(() => {
        if (!active.signal.aborted) console.error('Falha ao receber um comando.');
      });
    }
  };
  const onCreds = () => {
    saves = saves.then(saveCreds).catch(() => console.error('O Doggin não conseguiu salvar a sessão.'));
  };
  const groupError = () => {
    if (!active.signal.aborted) console.error('O Doggin não conseguiu registrar uma alteração de grupo.');
  };
  const onParticipants = (update: BaileysEventMap['group-participants.update']) => {
    void groups?.onParticipants(socket, update, active.signal).catch(groupError);
  };
  const onGroupsCreated = (created: BaileysEventMap['groups.upsert']) => {
    for (const group of created) void groups?.onCreated(socket, group, active.signal).catch(groupError);
  };
  const onStop = () => {
    active.abort();
    finished.resolve(undefined);
  };

  socket.ev.on('connection.update', onUpdate);
  socket.ev.on('messages.upsert', onMessages);
  socket.ev.on('creds.update', onCreds);
  socket.ev.on('group-participants.update', onParticipants);
  socket.ev.on('groups.upsert', onGroupsCreated);
  stop.addEventListener('abort', onStop, { once: true });
  if (stop.aborted) onStop();
  try {
    const code = await finished.promise;
    return {
      code,
      showedQr: showedQr && connectedAt === undefined,
      stable: connectedAt !== undefined && performance.now() - connectedAt >= 60_000,
    };
  } finally {
    active.abort();
    groups?.disconnect(socket);
    control?.setConnection('disconnected');
    stop.removeEventListener('abort', onStop);
    socket.ev.off('connection.update', onUpdate);
    socket.ev.off('messages.upsert', onMessages);
    socket.ev.off('creds.update', onCreds);
    socket.ev.off('group-participants.update', onParticipants);
    socket.ev.off('groups.upsert', onGroupsCreated);
    if (!closed) await socket.end(undefined);
    await saves;
    await bot.idle();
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
  let activity: Metrics | undefined;
  if (config.mode === 'production' && config.metricsDb) {
    try {
      activity = new Metrics(config.metricsDb, join(config.dataDir, 'metrics.key'));
    } catch {
      console.error('Não consegui abrir o banco de métricas. O bot pode continuar atendendo.');
    }
  }
  const bot = new Doggin(config, store, activity);
  const groups = config.mode === 'production' ? new Groups(store) : undefined;
  const control = groups && config.controlSocket ? new Control(config, store, bot, groups) : undefined;
  const metrics = setInterval(() => console.log('Filas do Doggin', JSON.stringify(bot.status())), 60_000);
  metrics.unref();
  const cleanup = setInterval(() => {
    try {
      store.pruneRequests();
      activity?.prune();
    } catch {
      console.error('Não consegui limpar o histórico antigo de pedidos.');
    }
  }, 60 * 60_000);
  cleanup.unref();
  try {
    store.recover();
    if (control && config.controlSocket) await control.start(config.controlSocket);
    activity?.prune();
    let auth = await useMultiFileAuthState(session);
    const logger = pino({ level: 'silent' });
    let failures = 0;
    let version = DEFAULT_CONNECTION_CONFIG.version;
    let checkedWebVersion = false;
    let retriedBadSession = false;
    if (config.mode === 'test') {
      console.log('Modo de teste. Use ' + config.labels.sticker + ' ou ' + config.labels.sound + ' na conversa com você mesmo.');
    }
    while (!stop.aborted) {
      control?.setConnection('connecting');
      const socket = makeWASocket({
        auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, logger) },
        browser: Browsers.ubuntu('Chrome'),
        version,
        logger,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        connectTimeoutMs: 20_000,
        defaultQueryTimeoutMs: 20_000,
        ...(control ? { qrTimeout: 30_000 } : {}),
      });
      const { code, showedQr, stable } = await runConnection(socket, bot, auth.saveCreds, stop, console.log, control, groups);
      if (stop.aborted) break;
      if (stable) {
        checkedWebVersion = false;
        retriedBadSession = false;
      }
      const retryBadSession = Boolean(control) && code === DisconnectReason.badSession && !retriedBadSession;
      if (retryBadSession) retriedBadSession = true;
      const terminal = typeof code === 'number' && terminalReasons.has(code) && !retryBadSession;
      if (control && terminal && (code === DisconnectReason.loggedOut || code === DisconnectReason.badSession)) {
        console.log('O vínculo do WhatsApp foi encerrado. Use Reconectar WhatsApp no painel local.');
        if (!(await control.waitForPairing(stop, 'relink')) || stop.aborted) break;
        try {
          await rm(session, { recursive: true, force: true });
          auth = await useMultiFileAuthState(session);
        } catch {
          console.error('Não consegui preparar os arquivos para vincular o WhatsApp novamente.');
          continue;
        }
        failures = 0;
        checkedWebVersion = false;
        retriedBadSession = false;
        continue;
      }
      if (code === 'restricted' || terminal) {
        if (code === 'restricted' || code === DisconnectReason.forbidden || code === 429) {
          store.setPaused(true);
          control?.setConnection('restricted');
        }
        console.error(code === 'restricted'
          ? 'O WhatsApp sinalizou uma restrição na conta. O Doggin encerrou os envios.'
          : 'O WhatsApp encerrou a sessão (' + code + '). Confira os aparelhos vinculados e reinicie o Doggin.');
        if (control && !stop.aborted) await once(stop, 'abort');
        break;
      }
      if (showedQr && code === DisconnectReason.timedOut) {
        if (control) {
          console.log('O QR expirou. Abra o painel local para gerar outro código.');
          if (await control.waitForPairing(stop)) {
            failures = 0;
            continue;
          }
          break;
        }
        console.error('O tempo do QR acabou. Reinicie o Doggin quando estiver pronto para vincular.');
        break;
      }
      if (code === 405 && !checkedWebVersion) {
        checkedWebVersion = true;
        const signal = AbortSignal.any([stop, AbortSignal.timeout(8_000)]);
        const web = await fetchLatestWaWebVersion({ signal });
        if (stop.aborted) break;
        if (web.isLatest && web.version.join('.') !== version.join('.')) {
          version = web.version;
          console.log('O WhatsApp retornou 405. Tentando com a versão Web ' + version.join('.') + '.');
          continue;
        }
      }
      failures = stable ? 1 : Math.min(failures + 1, maxConnectionFailures);
      let wait = 1000 * 2 ** (failures - 1);
      if (failures === maxConnectionFailures) {
        if (!control) {
          console.error('O Doggin interrompeu as tentativas. Confira a conexão e o vínculo no WhatsApp antes de reiniciar.');
          break;
        }
        checkedWebVersion = false;
        wait = 60_000;
      } else if (retryBadSession) {
        wait = 5_000;
      } else if (code === DisconnectReason.restartRequired && failures === 1) {
        wait = 500;
      }
      console.log('WhatsApp desconectado (' + (code ?? 'sem código') + '). Reconectando em ' + wait / 1000 + ' s.');
      try {
        await delay(wait, undefined, { signal: stop });
      } catch (error) {
        if (!stop.aborted) throw error;
      }
    }
  } finally {
    clearInterval(metrics);
    clearInterval(cleanup);
    await bot.idle();
    await control?.close();
    activity?.close();
    store.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message.split('\n')[0] : 'O Doggin não conseguiu iniciar.');
  process.exitCode = 1;
});
