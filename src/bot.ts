import { isJidGroup, isLidUser, isPnUser, jidNormalizedUser } from '@whiskeysockets/baileys';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import type { Config } from './config.js';
import { parseCommand } from './config.js';
import { convertMedia, MediaError } from './media.js';
import { findMedia, loadMedia, messageText, senderIds } from './messages.js';
import { Outbox } from './outbox.js';
import { Queue } from './queue.js';
import { prepareReply } from './replies.js';
import type { Store } from './store.js';

type Media = NonNullable<ReturnType<typeof findMedia>>;
type Mode = Parameters<typeof convertMedia>[1]['mode'];
type CommandRequest = { chat: string; id: string; group: boolean; parsed: NonNullable<ReturnType<typeof parseCommand>> };

export class Doggin {
  readonly #queue: Queue;
  readonly #outbox: Outbox;
  readonly #receiving = new Set<Promise<void>>();
  readonly #requests = { accepted: 0, saturated: 0, expired: 0 };

  constructor(private readonly config: Config, private readonly store: Store) {
    this.#queue = new Queue(config.workers, config.queueSize, () => console.error('Falha ao finalizar uma tarefa.'));
    this.#outbox = new Outbox(config);
  }

  status() {
    return { incoming: this.#receiving.size, conversion: { ...this.#queue.size, ...this.#requests }, outgoing: this.#outbox.status() };
  }

  async idle() {
    await Promise.allSettled(this.#receiving);
    await this.#queue.idle();
    await this.#outbox.idle();
  }

  async receive(socket: WASocket, incoming: WAMessage, signal: AbortSignal) {
    const { remoteJid: chat, id, fromMe } = incoming.key;
    if (!chat || !id || signal.aborted) return;
    const group = Boolean(isJidGroup(chat));
    if (!group && !isPnUser(chat) && !isLidUser(chat)) return;
    const parsed = parseCommand(messageText(incoming.message), this.config);
    if (!parsed) return;

    if (this.config.mode === 'test') {
      const ownIds = [socket.user?.id, socket.user?.lid, socket.user?.phoneNumber].map(jidNormalizedUser).filter(Boolean);
      const chatIds = [chat, incoming.key.remoteJidAlt ?? undefined].map(jidNormalizedUser);
      if (group || !fromMe || !chatIds.some(jid => ownIds.includes(jid))) return;
    } else if (fromMe) return;

    if (this.#receiving.size >= this.config.queueSize + this.config.workers + this.config.textQueueSize) {
      this.#requests.saturated += 1;
      return;
    }
    const work = this.#handle(socket, incoming, { chat, id, group, parsed }, signal);
    this.#receiving.add(work);
    try {
      await work;
    } finally {
      this.#receiving.delete(work);
    }
  }

  async #handle(socket: WASocket, incoming: WAMessage, request: CommandRequest, signal: AbortSignal) {
    const { chat, id, group, parsed } = request;
    const { user, lid, phone } = await senderIds(socket, incoming, group);
    if (!user || signal.aborted) return;
    if (lid && phone) this.store.rememberIdentity(lid, phone);

    const testing = this.config.mode === 'test';
    const now = Date.now();
    const day = this.config.dayFormat.format(now);
    const expires = this.store.plusUntil(user);
    const labels = this.config.labels;
    const destination = group ? chat : user;
    const reply = (text: string) => this.#outbox.send(destination, 'text', signal, async () => {
      await socket.sendMessage(chat, { text, linkPreview: null }, { quoted: incoming });
    });
    const { command, args } = parsed;

    if (command === 'help') {
      await reply([
        '*Doggin* 🐾',
        'Envie uma mídia com o comando na legenda ou responda a uma mídia.',
        labels.sticker + ' · Figurinha de foto, GIF ou vídeo',
        labels.sound + ' · Figurinha de vídeo com áudio',
        labels.sound + ' video · Reação com áudio em MP4',
        labels.plan + ' · Seu plano e sua cota',
      ].join('\n'));
      return;
    }
    if (command === 'plan') {
      if (!group && args.length === 1 && args[0] === 'id') {
        await reply(user);
        return;
      }
      if (testing) {
        await reply('Doggin em modo de teste. Envie uma mídia para você mesmo com ' + labels.sticker + ' ou ' + labels.sound + '.');
        return;
      }
      const balance = Math.max(0, this.config.freeQuota - this.store.used(user, day));
      const expiry = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeZone: this.config.dayFormat.resolvedOptions().timeZone });
      await reply(expires > now
        ? 'Doggin Plus ativo até ' + expiry.format(expires) + '. Você tem figurinhas ilimitadas.'
        : 'Doggin Free. Você tem ' + balance + ' de ' + this.config.freeQuota + ' figurinhas disponíveis hoje.\n' + this.config.siteUrl);
      return;
    }
    if (command === 'group') {
      await this.#groupCommand(group, chat, user, args, reply);
      return;
    }

    if (!testing && !group && expires <= now) {
      await reply('Criar figurinhas no privado é um recurso do Doggin Plus.\n' + this.config.siteUrl);
      return;
    }
    if (group && !this.config.freeGroups.has(chat) && !this.store.groupIsActive(chat, now)) {
      await reply('Um assinante Plus pode habilitar o Doggin neste grupo com ' + labels.group + ' ativar.');
      return;
    }
    const video = command === 'sound' && args.length === 1 && args[0] === 'video';
    if (args.length && !video) {
      await reply('Veja os comandos disponíveis com ' + labels.help + '.');
      return;
    }
    const media = findMedia(incoming.message);
    if (!media) {
      const input = command === 'sound' ? 'um vídeo com áudio' : 'uma foto, GIF ou vídeo';
      await reply('Envie ' + input + ' com ' + labels[command] + ' na legenda ou responda à mídia com o comando.');
      return;
    }

    const key = JSON.stringify([chat, id]);
    const reservation = this.store.reserve(key, user, day, testing ? Infinity : this.config.freeQuota, now);
    if (reservation === 'duplicate') return;
    if (reservation === 'quota') {
      await reply('Você usou as ' + this.config.freeQuota + ' figurinhas de hoje. A cota do Free renova à meia-noite.\n' + this.config.siteUrl);
      return;
    }
    const mode = command === 'sticker' ? 'sticker' : video ? 'video' : this.config.soundMode;
    const queuedAt = performance.now();
    const enqueued = this.#queue.add({
      owner: user,
      run: async () => {
        if (signal.aborted || performance.now() - queuedAt >= this.config.queueWaitMs) {
          this.store.cancel(key);
          if (!signal.aborted) {
            this.#requests.expired += 1;
            await reply('O tempo de espera do pedido acabou. Envie a mídia de novo.');
          }
          return;
        }
        await this.#convert(socket, incoming, media, mode, { chat, destination, key }, reply, signal);
      },
    });
    if (enqueued !== 'accepted') {
      if (enqueued === 'full') this.#requests.saturated += 1;
      this.store.cancel(key);
      await reply(enqueued === 'full' ? 'A fila está cheia. Tente novamente em instantes.' : 'Seu pedido anterior ainda está na fila.');
    } else {
      this.#requests.accepted += 1;
    }
  }

  async #groupCommand(group: boolean, chat: string, user: string, args: string[], reply: (text: string) => Promise<boolean>) {
    const label = this.config.labels.group;
    if (!group) {
      await reply('Use ' + label + ' dentro do grupo onde o Doggin foi adicionado.');
    } else if (args.length === 1 && args[0] === 'id') {
      await reply(chat);
    } else if (args.length === 1 && args[0] === 'ativar') {
      if (this.config.freeGroups.has(chat)) {
        await reply('Este grupo já tem acesso ao Doggin Free.');
        return;
      }
      const result = this.store.activateGroup(chat, user);
      await reply({
        activated: 'Doggin ativado neste grupo. Cada participante usa a cota do seu plano.',
        active: 'O Doggin já está ativo neste grupo.',
        requires_plus: 'Você precisa do Plus para ativar o Doggin neste grupo.',
      }[result]);
    } else if (args.length === 1 && args[0] === 'desativar') {
      await reply(this.store.deactivateGroup(chat, user)
        ? 'O Doggin foi desativado neste grupo.'
        : 'A desativação fica disponível para a conta que ativou o Doggin.');
    } else {
      await reply(label + ' id · Exibe o ID do grupo\n' +
        label + ' ativar · Habilita o Doggin para assinantes Plus\n' +
        label + ' desativar · Desativa o acesso concedido pelo assinante');
    }
  }

  async #convert(
    socket: WASocket,
    incoming: WAMessage,
    media: Media,
    mode: Mode,
    target: { chat: string; destination: string; key: string },
    reply: (text: string) => Promise<boolean>,
    signal: AbortSignal,
  ) {
    const { chat, destination, key } = target;
    let sending = false;
    try {
      const bytes = await loadMedia(media, this.config.maxInputBytes, signal);
      const result = await convertMedia(bytes, { mode, signal }, this.config);
      signal.throwIfAborted();
      const { message, key: { id: messageId } } = await prepareReply(socket, chat, incoming, result);
      signal.throwIfAborted();
      if (!message || !messageId) throw new Error('Mensagem de saída vazia.');
      const delivered = await this.#outbox.send(destination, 'media', signal, async () => {
        this.store.beginSend(key);
        sending = true;
        await socket.relayMessage(chat, message, { messageId });
        this.store.markSent(key);
      });
      if (!delivered && !sending) {
        this.store.cancel(key);
        if (!signal.aborted) await reply('O tempo de espera para enviar a figurinha acabou. Envie a mídia de novo.');
      }
    } catch (error) {
      this.store.cancel(key);
      if (signal.aborted) return;
      const message = error instanceof MediaError
        ? error.message
        : sending ? 'O Doggin perdeu a confirmação do envio.' : 'O Doggin não conseguiu preparar a figurinha. Tente novamente.';
      await reply(message).catch(() => console.error('Falha ao avisar sobre um pedido.'));
    }
  }
}
