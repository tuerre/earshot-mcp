import { randomUUID } from 'node:crypto';

export type JobOutcome =
  | { status: 'done'; text: string }
  | { status: 'error'; message: string }
  | { status: 'running'; jobId: string; elapsedSeconds: number };

type Job = {
  id: string;
  key: string;
  startedAt: number;
  finishedAt?: number;
  outcome?: JobOutcome;
  settled: Promise<void>;
};

/** Background work kept in memory, so no single tool call has to outlast the client's timeout. */
export class JobStore {
  #jobs = new Map<string, Job>();
  #byKey = new Map<string, Job>();
  #abort = new AbortController();
  #waitMs: number;
  #ttlMs: number;

  constructor({ waitMs, ttlMs }: { waitMs: number; ttlMs: number }) {
    this.#waitMs = waitMs;
    this.#ttlMs = ttlMs;
  }

  /** Starts the work, or joins the job already running (or done) for the same key. */
  start(key: string, work: (signal: AbortSignal) => Promise<string>): Promise<JobOutcome> {
    if (this.#abort.signal.aborted) {
      return Promise.resolve({ status: 'error', message: 'The server is shutting down.' });
    }
    this.#prune();
    const existing = this.#byKey.get(key);
    if (existing) return this.#outcome(existing);

    const job = { id: randomUUID(), key, startedAt: Date.now() } as Job;
    // Handle rejection right away so a late failure never crashes the process.
    job.settled = Promise.resolve()
      .then(() => work(this.#abort.signal))
      .then(
        (text) => {
          job.outcome = { status: 'done', text };
        },
        (error: Error) => {
          job.outcome = { status: 'error', message: error.message };
          this.#byKey.delete(key); // errors are retryable
        },
      )
      .then(() => {
        job.finishedAt = Date.now();
      });
    this.#jobs.set(job.id, job);
    this.#byKey.set(key, job);
    return this.#outcome(job);
  }

  async wait(jobId: string): Promise<JobOutcome | undefined> {
    this.#prune();
    const job = this.#jobs.get(jobId);
    return job && this.#outcome(job);
  }

  /** Aborts running work and waits (up to timeoutMs) for its cleanup to finish. */
  async shutdown(timeoutMs: number): Promise<void> {
    this.#abort.abort();
    await this.#raceTimeout(Promise.all([...this.#jobs.values()].map((job) => job.settled)), timeoutMs);
  }

  async #outcome(job: Job): Promise<JobOutcome> {
    if (!job.outcome) await this.#raceTimeout(job.settled, this.#waitMs);
    return (
      job.outcome ?? {
        status: 'running',
        jobId: job.id,
        elapsedSeconds: Math.round((Date.now() - job.startedAt) / 1000),
      }
    );
  }

  async #raceTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([promise, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  }

  #prune(): void {
    for (const job of this.#jobs.values()) {
      if (job.finishedAt === undefined || Date.now() - job.finishedAt <= this.#ttlMs) continue;
      this.#jobs.delete(job.id);
      if (this.#byKey.get(job.key) === job) this.#byKey.delete(job.key);
    }
  }
}
