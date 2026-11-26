interface Job {
  owner?: string;
  run: () => Promise<void>;
}

export class Queue {
  readonly #waiting: Job[] = [];
  readonly #owners = new Set<string>();
  readonly #idleListeners = new Set<() => void>();
  #working = 0;

  constructor(
    private readonly workers: number,
    private readonly maxWaiting: number,
    private readonly onError: (error: unknown) => void,
  ) {}

  get size() {
    return { running: this.#working, waiting: this.#waiting.length };
  }

  add(job: Job) {
    if (job.owner !== undefined && this.#owners.has(job.owner)) return 'already_queued';
    if (this.#waiting.length >= this.maxWaiting) return 'full';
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
