interface Job {
  owner?: string;
  chat?: string;
  run: () => Promise<void>;
}

export class Queue {
  readonly #waiting: Job[] = [];
  readonly #owners = new Set<string>();
  readonly #chats = new Map<string, number>();
  readonly #idleListeners = new Set<() => void>();
  #working = 0;

  constructor(
    private readonly workers: number,
    private readonly maxWaiting: number,
    private readonly onError: (error: unknown) => void,
    private readonly maxPerChat = Infinity,
  ) {}

  get size() {
    return { running: this.#working, waiting: this.#waiting.length };
  }

  add(job: Job) {
    if (job.owner !== undefined && this.#owners.has(job.owner)) return 'already_queued';
    if (this.#waiting.length >= this.maxWaiting) return 'full';
    if (job.chat !== undefined) {
      const active = this.#chats.get(job.chat) ?? 0;
      if (active >= this.maxPerChat) return 'chat_full';
      this.#chats.set(job.chat, active + 1);
    }
    this.#waiting.push(job);
    if (job.owner !== undefined) this.#owners.add(job.owner);
    this.#start();
    return 'accepted';
  }

  #start() {
    while (this.#working < this.workers && this.#waiting.length) {
      const job = this.#waiting.shift()!;
      this.#working += 1;
      void this.#run(job);
    }
  }

  async #run(job: Job) {
    try {
      await job.run();
    } catch (error) {
      this.onError(error);
    } finally {
      this.#working -= 1;
      if (job.owner !== undefined) this.#owners.delete(job.owner);
      if (job.chat !== undefined) {
        const active = (this.#chats.get(job.chat) ?? 1) - 1;
        if (active === 0) this.#chats.delete(job.chat);
        else this.#chats.set(job.chat, active);
      }
      this.#start();
      if (this.#working === 0) {
        for (const resolve of this.#idleListeners) resolve();
        this.#idleListeners.clear();
      }
    }
  }

  idle(): Promise<void> {
    if (this.#working === 0) return Promise.resolve();
    return new Promise(resolve => this.#idleListeners.add(resolve));
  }
}
