import { isJidGroup, isLidUser, isPnUser, jidNormalizedUser } from '@whiskeysockets/baileys';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import type { Config } from './config.js';
import { parseCommand } from './config.js';
import { groupAccounts } from './groups.js';
import { convertMedia, MediaError } from './media.js';
import { accountIds, findMedia, loadMedia, mediaReactionKey, messageText, senderIds, transportStatus } from './messages.js';
import type { Activity, Metrics } from './metrics.js';
import { Outbox } from './outbox.js';
import { Queue } from './queue.js';
import { prepareReply } from './replies.js';
import type { Plan, Store } from './store.js';
import { maxPlanDays, validPlanDays } from './store.js';

type Media = NonNullable<ReturnType<typeof findMedia>>;
type ConversionRequest = Pick<Parameters<typeof convertMedia>[1], 'mode' | 'preferQuality'>;
type CommandRequest = {
  chat: string; id: string; group: boolean;
  parsed: NonNullable<ReturnType<typeof parseCommand>>;
  automaticMedia?: Media;
};

function mediaType(media: Media) {
  if (media.type === 'image') return 'image';
  if (media.type === 'video') return media.content.gifPlayback ? 'gif' : 'video';
  if (media.content.mimetype?.split(';')[0] === 'image/gif') return 'gif';
  return media.content.mimetype?.startsWith('image/') ? 'image' : 'video';
}

export class Doggin {
  readonly #queue: Queue;
  readonly #outbox: Outbox;
  readonly #receiving = new Set<Promise<void>>();
  readonly #requests = { accepted: 0, saturated: 0, expired: 0 };
  #operation = new AbortController();

  constructor(private readonly config: Config, private readonly store: Store, private readonly metrics?: Metrics) {
    this.#queue = new Queue(config.workers, config.queueSize,
      () => console.error('Falha ao finalizar uma tarefa.'), config.chatQueueSize, config.userQueueSize);
    this.#outbox = new Outbox(config);
  }

  status() {
    return { incoming: this.#receiving.size, enabled: this.store.isEnabled(), paused: this.store.isPaused(),
      conversion: { ...this.#queue.size, ...this.#requests }, outgoing: this.#outbox.status() };
  }

  setEnabled(enabled: boolean) {
    this.store.setEnabled(enabled);
    if (!enabled) this.#operation.abort();
    else if (this.#operation.signal.aborted) this.#operation = new AbortController();
  }

  sendWhadis(chat: string, isImage: boolean, signal: AbortSignal, deliver: () => Promise<void>) {
    return this.#outbox.send(chat, isImage ? 'media' : 'text', signal, async () => {
      if (!this.store.canSend(chat)) return false;
      await this.#send(deliver);
    });
  }

  async idle() {
    await Promise.allSettled(this.#receiving);
    await this.#queue.idle();
    await this.#outbox.idle();
  }

  async receive(socket: WASocket, incoming: WAMessage, connectionSignal: AbortSignal) {
    const { remoteJid: chat, id, fromMe } = incoming.key;
    if (!chat || !id || connectionSignal.aborted || this.#operation.signal.aborted) return;
    const group = Boolean(isJidGroup(chat));
    if (!group && !isPnUser(chat) && !isLidUser(chat)) return;
    const parsed = parseCommand(messageText(incoming.message), this.config);
    const automaticMedia = !parsed && group && this.store.isMainGroup(chat) ? findMedia(incoming.message, false) : undefined;
    if ((!parsed && !automaticMedia) || !this.store.isEnabled()) return;

    if (this.config.mode === 'test') {
      const ownIds = [socket.user?.id, socket.user?.lid, socket.user?.phoneNumber].map(jidNormalizedUser).filter(Boolean);
      const chatIds = [chat, incoming.key.remoteJidAlt ?? undefined].map(jidNormalizedUser);
      if (group || !fromMe || !chatIds.some(jid => ownIds.includes(jid))) return;
    } else if (fromMe && (!group || parsed?.command !== 'gift')) return;

    if (this.#receiving.size >= this.config.queueSize + this.config.workers + this.config.textQueueSize) {
      this.#requests.saturated += 1;
      return;
    }
    const signal = AbortSignal.any([connectionSignal, this.#operation.signal]);
    const work = this.#handle(socket, incoming, {
      chat, id, group, parsed: parsed ?? { command: 'sticker', args: [] }, automaticMedia,
    }, signal);
    this.#receiving.add(work);
    try {
      await work;
    } finally {
      this.#receiving.delete(work);
    }
  }

  async #handle(socket: WASocket, incoming: WAMessage, request: CommandRequest, signal: AbortSignal) {
    const { chat, id, group, parsed, automaticMedia } = request;
    const access = { free: this.config.freeGroups.has(chat), mainOnly: Boolean(automaticMedia) };
    const { user, lid, phone } = incoming.key.fromMe && parsed.command === 'gift'
      ? await accountIds(socket, socket.user?.id, socket.user?.lid, socket.user?.phoneNumber)
      : await senderIds(socket, incoming, group);
    if (!user || signal.aborted) return;
    if (lid && phone) this.store.rememberIdentity(lid, phone);
    if (!this.store.canSend(user)) return;

    const { command, args } = parsed;
    const testing = this.config.mode === 'test';
    const now = Date.now();
    const canUseChat = (at = Date.now()) => {
      if (command === 'gift') return group && this.store.isAdmin(user);
      return testing || (group ? this.store.groupIsActive(chat, at, access) : this.store.planFor(user, at).name !== 'basic');
    };
    if (!canUseChat(now)) {
      const activating = group && command === 'group' && args.length === 1 && args[0] === 'ativar';
      if (!activating || !this.store.canActivateGroup(chat, user, now)) return;
    }

    const day = this.config.dayFormat.format(now);
    const labels = this.config.labels;
    const destination = group ? chat : user;
    const activity = {
      id: JSON.stringify([chat, id]),
      user, lid, phone, group: group ? chat : undefined, day, at: now,
    };
    if (!testing) this.metrics?.record('command', activity);
    const canReply = () => this.store.canSend(user) && canUseChat();
    const sendText = (content: string | (() => string | undefined), kind: 'text' | 'media' = 'text') =>
      this.#outbox.send(destination, kind, signal, async () => {
        if (!canReply()) return false;
        const text = typeof content === 'string' ? content : content();
        if (!text) return false;
        await this.#send(() => socket.sendMessage(chat, { text, linkPreview: null }, { quoted: incoming }));
        if (!testing) this.metrics?.record('reply', activity);
      });
    const reply = (text: string) => automaticMedia ? Promise.resolve(false) : sendText(text);
    const quota = (date: string) => {
      const remaining = Math.max(0, this.config.freeQuota - this.store.used(user, date));
      return 'Doggin Básico. Você tem ' + remaining + ' de ' + this.config.freeQuota + ' figurinhas disponíveis hoje.' +
        (remaining === 0 ? ' A cota renova à meia-noite.' : '');
    };
    const currentQuota = () => this.store.planFor(user).name === 'basic'
      ? quota(this.config.dayFormat.format(Date.now())) : undefined;

    if (command === 'help') {
      const crop = this.config.prefix + 'crop';
      const sticker = labels.sticker !== crop && this.config.commands.get('crop') === 'sticker'
        ? labels.sticker + ' ou ' + crop : labels.sticker;
      const help = [
        '*Doggin* 🐾',
        this.store.isMainGroup(chat) ? 'O Doggin responde automaticamente às mídias enviadas aqui.'
          : 'Envie uma mídia com o comando na legenda ou responda a uma mídia.',
        sticker + ' · Figurinha quadrada de foto, GIF ou vídeo',
        labels.sound + ' · Figurinha com áudio para vídeos curtos e MP4 para vídeos longos',
        labels.sound + ' video · MP4 com enquadramento original e áudio',
        labels.plan + ' · Seu plano e sua cota',
      ];
      if (labels.gift && group && this.store.isAdmin(user)) help.push(labels.gift + ' all 7 plus · Presenteia os participantes do grupo');
      await reply(help.join('\n'));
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
      const plan = this.store.planFor(user, now);
      const expiry = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeZone: this.config.dayFormat.resolvedOptions().timeZone });
      await reply(plan.name === 'basic'
        ? quota(day) + '\n' + this.config.siteUrl
        : 'Doggin ' + (plan.name === 'pro' ? 'Pro' : 'Plus') + ' ativo até ' + expiry.format(plan.expiresMs) +
          '. Você tem figurinhas ilimitadas.');
      return;
    }
    if (command === 'group') {
      await this.#groupCommand(group, chat, user, args, reply);
      return;
    }
    if (command === 'gift') {
      await this.#giftCommand(socket, chat, user, activity.id, args, reply, signal);
      return;
    }

    const video = command === 'sound' && args.length === 1 && args[0] === 'video';
    if (args.length && !video) {
      await reply('Veja os comandos disponíveis com ' + labels.help + '.');
      return;
    }
    const media = automaticMedia ?? findMedia(incoming.message);
    if (!media) {
      const input = command === 'sound' ? 'um vídeo com áudio' : 'uma foto, GIF ou vídeo';
      await reply('Envie ' + input + ' com ' + labels[command] + ' na legenda ou responda à mídia com o comando.');
      return;
    }

    const key = activity.id;
    const reservation = this.store.reserve(key, user, day, testing ? Infinity : this.config.freeQuota, now);
    if (reservation === 'duplicate' || reservation === 'disabled') return;
    if (reservation === 'quota') {
      await sendText(() => {
        const balance = currentQuota();
        return balance && !automaticMedia ? balance + '\n' + this.config.siteUrl : balance;
      });
      return;
    }
    const reactionKey = mediaReactionKey(socket, incoming, media);
    const react = async (text: '⏳' | '✅' | '⚠️') => !!reactionKey &&
      this.#outbox.send(destination, 'media', signal, async () => {
        if (!canReply() || (text === '⏳' && !this.store.isPending(key))) return false;
        await this.#send(() => socket.sendMessage(chat, { react: { text, key: reactionKey } }));
      }).catch(() => false);
    const mode = command === 'sticker' ? 'sticker' : video ? 'video' : this.config.soundMode;
    const preferQuality = Boolean(automaticMedia) || command === 'sound';
    const queuedAt = performance.now();
    const enqueued = this.#queue.add({
      owner: user,
      chat: destination,
      run: async () => {
        if (!this.store.isPending(key)) return;
        if (!canUseChat()) {
          this.store.cancel(key);
          return;
        }
        if (signal.aborted || performance.now() - queuedAt >= this.config.queueWaitMs) {
          this.store.cancel(key);
          if (!signal.aborted) {
            this.#requests.expired += 1;
            await sendText('O tempo de espera do pedido acabou. Envie a mídia de novo.');
          }
          return;
        }
        const plan = await this.#convert(socket, incoming, media, { mode, preferQuality },
          { chat, destination, key, activity, access }, { react, reply }, signal);
        if (plan === 'basic' && !testing) await sendText(currentQuota, 'media').catch(() => false);
      },
    });
    if (enqueued !== 'accepted') {
      this.#requests.saturated += 1;
      this.store.cancel(key);
      await sendText({
        full: 'A fila está cheia. Tente novamente em instantes.',
        chat_full: 'Esta conversa já tem vários pedidos na fila. Tente de novo em instantes.',
        owner_full: 'Você atingiu o limite de pedidos na fila. Tente de novo quando um terminar.',
      }[enqueued]);
    } else {
      this.#requests.accepted += 1;
    }
  }

  async #giftCommand(socket: WASocket, chat: string, admin: string, id: string, args: string[],
    reply: (text: string) => Promise<boolean>, signal: AbortSignal) {
    const [target, duration, plan] = args;
    const days = Number(duration);
    if (args.length !== 3 || target !== 'all' || !/^\d+$/.test(duration) || !validPlanDays(days)
      || (plan !== 'plus' && plan !== 'pro')) {
      await reply('Use ' + this.config.labels.gift + ' all 7 plus no grupo. Escolha plus ou pro e de 1 a ' + maxPlanDays + ' dias.');
      return;
    }

    const roster = await groupAccounts(socket, chat).catch(() => undefined);
    if (signal.aborted) return;
    if (!roster) {
      await reply('Falha ao consultar a lista de participantes. Tente o comando de novo.');
      return;
    }

    let result: ReturnType<Store['giftGroup']>;
    try {
      result = this.store.giftGroup({ id, admin, plan, days, ...roster });
    } catch {
      await reply('Falha ao aplicar o presente. Tente o comando de novo.');
      return;
    }
    if (result.status === 'unavailable') {
      await reply('A lista do grupo está indisponível. Tente o comando de novo.');
    }
    if (result.status === 'applied') {
      const label = plan === 'plus' ? 'Plus' : 'Pro';
      const period = days + (days === 1 ? ' dia' : ' dias');
      const recipients = result.granted + (result.granted === 1 ? ' participante' : ' participantes');
      const skipped = result.alreadyPro ? ' ' + result.alreadyPro + (result.alreadyPro === 1 ? ' já tinha Pro ativo.' : ' já tinham Pro ativo.') : '';
      await reply('Presente Doggin ' + label + ' de ' + period + ' aplicado a ' + recipients + '.' + skipped);
    }
  }

  async #groupCommand(group: boolean, chat: string, user: string, args: string[], reply: (text: string) => Promise<boolean>) {
    const label = this.config.labels.group;
    if (!group) {
      await reply('Use ' + label + ' dentro do grupo onde o Doggin foi adicionado.');
    } else if (args.length === 1 && args[0] === 'id') {
      await reply(chat);
    } else if (args.length === 1 && args[0] === 'ativar') {
      if (this.store.isMainGroup(chat) || this.config.freeGroups.has(chat)) {
        await reply('Este grupo já tem acesso ao Doggin Básico.');
        return;
      }
      const result = this.store.activateGroup(chat, user);
      if (result === 'disabled') return;
      await reply({
        activated: 'Doggin ativado neste grupo. Cada participante usa a cota do seu plano.',
        active: 'O Doggin já está ativo neste grupo.',
        requires_pro: 'Você precisa do Pro para ativar o Doggin neste grupo.',
      }[result]);
    } else if (args.length === 1 && args[0] === 'desativar') {
      if (this.store.isMainGroup(chat) || this.config.freeGroups.has(chat)) {
        await reply('O acesso deste grupo é definido na configuração do Doggin.');
        return;
      }
      await reply(this.store.deactivateGroup(chat, user)
        ? 'O Doggin foi desativado neste grupo.'
        : 'A desativação fica disponível para a conta que ativou o Doggin.');
    } else {
      await reply(label + ' id · Exibe o ID do grupo\n' +
        label + ' ativar · Reativa o Doggin pela conta que o adicionou\n' +
        label + ' desativar · Desativa o acesso pela conta que o concedeu');
    }
  }

  async #convert(
    socket: WASocket,
    incoming: WAMessage,
    media: Media,
    conversion: ConversionRequest,
    target: { chat: string; destination: string; key: string; activity: Activity; access: { free: boolean; mainOnly: boolean } },
    feedback: { reply: (text: string) => Promise<boolean>; react: (text: '⏳' | '✅' | '⚠️') => Promise<boolean> },
    signal: AbortSignal,
  ): Promise<Plan | undefined> {
    const { chat, destination, key, activity } = target;
    const metrics = this.config.mode === 'production' ? this.metrics : undefined;
    const { react, reply } = feedback;
    // Compartilhe a vaga de envio do worker. O download pode começar enquanto a reação aguarda.
    const processing = react('⏳');
    let sending = false;
    let sentPlan: Plan | undefined;
    try {
      const bytes = await loadMedia(media, this.config.maxInputBytes, signal);
      const inputType = mediaType(media);
      const result = await convertMedia(bytes, { ...conversion, preferAudio: inputType === 'video', signal }, this.config);
      metrics?.record(inputType, activity);
      signal.throwIfAborted();
      if (!this.store.isPending(key)) return;
      const { message, key: { id: messageId } } = await prepareReply(socket, chat, incoming, result);
      await processing;
      signal.throwIfAborted();
      if (!message || !messageId) throw new Error('Mensagem de saída vazia.');
      const delivered = await this.#outbox.send(destination, 'media', signal, async () => {
        const plan = this.store.beginSend(key, {
          ...target.access,
          group: activity.group,
          paidOnly: this.config.mode === 'production' && !activity.group,
        });
        if (!plan) return false;
        sending = true;
        await this.#send(() => socket.relayMessage(chat, message, { messageId }));
        const metric = result.kind === 'soundVideo' ? 'reply' : result.kind === 'soundSticker' ? 'sound_sticker' : 'sticker';
        const sentAt = Date.now();
        this.store.markSent(key, { plan, media: inputType, format: result.kind, at: sentAt });
        sentPlan = plan;
        metrics?.record(metric, { ...activity, at: sentAt, day: this.config.dayFormat.format(sentAt) });
      });
      if (!delivered && !sending) {
        const cancelled = this.store.cancel(key);
        if (cancelled && !signal.aborted) await reply('O pedido não está mais disponível. Envie a mídia de novo.');
      }
    } catch (error) {
      this.store.cancel(key);
      await processing;
      if (signal.aborted) return;
      const message = error instanceof MediaError
        ? error.message
        : sending ? 'O Doggin perdeu a confirmação do envio.' : 'O Doggin não conseguiu preparar a figurinha. Tente novamente.';
      await reply(message).catch(() => console.error('Falha ao avisar sobre um pedido.'));
    } finally {
      if (await processing) await react(sentPlan ? '✅' : '⚠️');
    }
    return sentPlan;
  }

  async #send<T>(send: () => Promise<T>) {
    try {
      return await send();
    } catch (error) {
      if (transportStatus(error) === 429) {
        this.store.setPaused(true);
        console.error('O WhatsApp limitou os envios. Fila pausada para revisão.');
      }
      throw error;
    }
  }
}
