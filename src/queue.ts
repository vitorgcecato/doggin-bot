interface Job {
  owner?: string;
  chat?: string;
  run: () => Promise<void>;
}

export class Queue {
  readonly #waiting: Job[] = [];
  readonly #owners = new Map<string, number>();
  readonly #runningOwners = new Set<string>();
  readonly #chats = new Map<string, number>();
  readonly #idleListeners = new Set<() => void>();
  #working = 0;

  constructor(
    private readonly workers: number,
    private readonly maxWaiting: number,
    private readonly onError: (error: unknown) => void,
    private readonly maxPerChat = Infinity,
    private readonly maxPerOwner = 1,
  ) {}

  get size() {
    return { running: this.#working, waiting: this.#waiting.length };
  }

  add(job: Job) {
    const owned = job.owner === undefined ? 0 : this.#owners.get(job.owner) ?? 0;
    if (owned >= this.maxPerOwner) return 'owner_full';
    const canStart = this.#working < this.workers && this.#ownerIsAvailable(job);
    if (!canStart && this.#waiting.length >= this.maxWaiting) return 'full';
    if (job.chat !== undefined) {
      const active = this.#chats.get(job.chat) ?? 0;
      if (active >= this.maxPerChat) return 'chat_full';
      this.#chats.set(job.chat, active + 1);
    }
    this.#waiting.push(job);
    if (job.owner !== undefined) this.#owners.set(job.owner, owned + 1);
    this.#start();
    return 'accepted';
  }

  #ownerIsAvailable(job: Job) {
    return job.owner === undefined || !this.#runningOwners.has(job.owner);
  }

  #start() {
    while (this.#working < this.workers && this.#waiting.length) {
      const next = this.#waiting.findIndex(job => this.#ownerIsAvailable(job));
      if (next === -1) return;
      const [job] = this.#waiting.splice(next, 1);
      this.#working += 1;
      if (job.owner !== undefined) this.#runningOwners.add(job.owner);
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
      if (job.owner !== undefined) {
        this.#runningOwners.delete(job.owner);
        const pending = (this.#owners.get(job.owner) ?? 1) - 1;
        if (pending === 0) this.#owners.delete(job.owner);
        else this.#owners.set(job.owner, pending);
      }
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
