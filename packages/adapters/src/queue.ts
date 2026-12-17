import { createHash } from "node:crypto";
import { type DispatchTask, dispatchTaskSchema, type TaskQueue } from "@casediff/contracts";
import type { TaskQueue as FirebaseQueue } from "firebase-admin/functions";

// Shared with the future onTaskDispatched consumer.
export const queueOptions = {
  rateLimits: { maxConcurrentDispatches: 2, maxDispatchesPerSecond: 2 },
  retryConfig: { maxAttempts: 3, minBackoffSeconds: 1, maxBackoffSeconds: 2, maxDoublings: 1 },
} as const;

/** The queue is shared across projects. An item ID alone is only unique inside a run. */
export function taskKey({ projectId, runId, caseId, side }: DispatchTask) {
  return createHash("sha256")
    .update(JSON.stringify([projectId, runId, caseId, side]))
    .digest("hex");
}

export function firebaseQueue(client: Pick<FirebaseQueue<DispatchTask>, "enqueue">): TaskQueue {
  return {
    async enqueue(input) {
      const task = dispatchTaskSchema.parse(input);
      try {
        await client.enqueue(task, { id: taskKey(task) });
        return "ENQUEUED";
      } catch (error) {
        if (
          typeof error === "object" &&
          error &&
          "code" in error &&
          error.code === "functions/task-already-exists"
        )
          return "DUPLICATE";
        throw error;
      }
    },
  };
}

interface Entry {
  task: DispatchTask;
  attempt: number;
  readyAt: number;
}

/** One in-memory queue per test or demo. Only its driver advances time and settles deliveries. */
export class ControlledTaskQueue implements TaskQueue {
  private readonly seen = new Set<string>();
  private readonly waiting = new Map<string, Entry>();
  private now = 0;
  private starts: number[] = [];
  private active = 0;

  get pending() {
    return this.waiting.size;
  }

  get inFlight() {
    return this.active;
  }

  async enqueue(input: DispatchTask) {
    const task = dispatchTaskSchema.parse(input);
    const key = taskKey(task);
    if (this.seen.has(key)) return "DUPLICATE" as const;
    this.seen.add(key);
    this.waiting.set(key, { task, attempt: 1, readyAt: this.now });
    return "ENQUEUED" as const;
  }

  advanceBy(ms: number) {
    if (ms < 0 || !Number.isSafeInteger(ms) || !Number.isSafeInteger(this.now + ms))
      throw new RangeError("Expected a nonnegative whole number of milliseconds");
    this.now += ms;
  }

  private firstReady() {
    for (const [key, entry] of this.waiting) if (entry.readyAt <= this.now) return key;
    return undefined;
  }

  /** An explicit choice lets tests deliver B before A, without bypassing either limit. */
  take(preferred?: DispatchTask) {
    const { rateLimits, retryConfig } = queueOptions;
    if (this.active >= rateLimits.maxConcurrentDispatches) return;
    this.starts = this.starts.filter((start) => start > this.now - 1000);
    if (this.starts.length >= rateLimits.maxDispatchesPerSecond) return;
    const key = preferred ? taskKey(preferred) : this.firstReady();
    if (!key) return;
    const entry = this.waiting.get(key);
    if (!entry || entry.readyAt > this.now) return;
    this.waiting.delete(key);
    this.active++;
    this.starts.push(this.now);

    let settled = false;
    const ack = () => {
      if (settled) throw new Error("Delivery already settled");
      settled = true;
      this.active--;
    };
    const retry = () => {
      ack();
      if (entry.attempt >= retryConfig.maxAttempts) return "EXHAUSTED" as const;
      const delay = Math.min(
        retryConfig.maxBackoffSeconds,
        retryConfig.minBackoffSeconds * 2 ** (entry.attempt - 1),
      );
      this.waiting.set(key, {
        task: entry.task,
        attempt: entry.attempt + 1,
        readyAt: this.now + delay * 1000,
      });
      return "RETRY" as const;
    };
    return { task: { ...entry.task }, attempt: entry.attempt, ack, retry };
  }
}
