import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from './config.js';
import { Queue } from './queue.js';

type Settings = Pick<Config, 'workers' | 'textQueueSize' | 'sendIntervalMs' | 'chatIntervalMs' | 'queueWaitMs'>;

export class Outbox {
  readonly #queue: Queue;
  readonly #textChats = new Set<string>();
  readonly #chatReady = new Map<string, number>();
  #nextSend = 0;
  #sent = 0;
  #discarded = 0;
  #failed = 0;

  constructor(private readonly config: Settings) {
    // Cada worker de mídia pode ocupar uma vaga, mesmo com as vagas de texto cheias.
    this.#queue = new Queue(1, config.textQueueSize + config.workers - 1,
      () => console.error('Falha ao finalizar um envio.'));
  }

  status() {
    return { ...this.#queue.size, sent: this.#sent, discarded: this.#discarded, failed: this.#failed };
  }

  idle() {
    return this.#queue.idle();
  }

  async send(chat: string, kind: 'text' | 'media', signal: AbortSignal, deliver: () => Promise<boolean | void>) {
    const text = kind === 'text';
    if (signal.aborted || (text && (this.#textChats.has(chat) || this.#textChats.size >= this.config.textQueueSize))) {
      this.#discarded += 1;
      return false;
    }

    const result = Promise.withResolvers<boolean>();
    const deadline = performance.now() + this.config.queueWaitMs;
    if (text) this.#textChats.add(chat);
    try {
      const accepted = this.#queue.add({ run: async () => {
        try {
          const sent = await this.#deliver(chat, signal, deadline, deliver);
          if (sent) this.#sent += 1;
          else this.#discarded += 1;
          result.resolve(sent);
        } catch (error) {
          if (signal.aborted) {
            this.#discarded += 1;
            result.resolve(false);
          } else {
            this.#failed += 1;
            result.reject(error);
          }
        }
      } });
      if (accepted !== 'accepted') {
        this.#discarded += 1;
        return false;
      }
      return await result.promise;
    } finally {
      if (text) this.#textChats.delete(chat);
    }
  }

  async #deliver(chat: string, signal: AbortSignal, deadline: number, send: () => Promise<boolean | void>) {
    const ready = Math.max(this.#nextSend, this.#chatReady.get(chat) ?? 0);
    if (ready >= deadline || signal.aborted) return false;

    let now = performance.now();
    while (now < ready) {
      await delay(Math.ceil(ready - now), undefined, { signal });
      now = performance.now();
    }
    if (now >= deadline || signal.aborted) return false;

    for (const [id, expires] of this.#chatReady) {
      if (expires <= now) this.#chatReady.delete(id);
    }
    this.#chatReady.set(chat, now + this.config.chatIntervalMs);
    this.#nextSend = now + this.config.sendIntervalMs;
    return (await send()) !== false;
  }
}
