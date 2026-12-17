import { once } from "node:events";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { ControlledTaskQueue, firebaseQueue, taskKey } from "@casediff/adapters/queue";
import type { DispatchTask } from "@casediff/contracts";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFunctions } from "firebase-admin/functions";
import { describe, expect, it, vi } from "vitest";

const a: DispatchTask = { projectId: "demo", runId: "run-1", caseId: "first", side: "a" };
const b: DispatchTask = { ...a, side: "b" };
const next = { ...a, caseId: "next" };

describe("queue identity", () => {
  it("names tasks by project, run, case and side without ambiguous separators", () => {
    const keys = [a, b, next, { ...a, runId: "run-2" }, { ...a, projectId: "other" }].map(taskKey);
    expect(new Set(keys).size).toBe(5);
    expect(taskKey({ side: "a", caseId: "first", runId: "run-1", projectId: "demo" })).toBe(
      keys[0],
    );
    expect(taskKey({ ...a, projectId: "demo-run", runId: "1" })).not.toBe(keys[0]);
    expect(keys[0]).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects extra fields before either adapter accepts the payload", async () => {
    const enqueue = vi.fn(async () => {});
    const local = new ControlledTaskQueue();
    const unsafe = { ...a, prompt: "private" };
    await expect(local.enqueue(unsafe)).rejects.toThrow();
    await expect(firebaseQueue({ enqueue }).enqueue(unsafe)).rejects.toThrow();
    expect(enqueue).not.toHaveBeenCalled();
    expect(local.pending).toBe(0);
  });
});

describe("controlled delivery", () => {
  it("deduplicates concurrent publication and keeps a copy through acknowledgment", async () => {
    const queue = new ControlledTaskQueue();
    const input = { ...a };
    expect(await Promise.all([queue.enqueue(input), queue.enqueue(a)])).toEqual([
      "ENQUEUED",
      "DUPLICATE",
    ]);
    input.caseId = "changed";
    const delivery = queue.take();
    expect(delivery?.task).toEqual(a);
    expect(await queue.enqueue(a)).toBe("DUPLICATE");
    delivery?.ack();
    expect(await queue.enqueue(a)).toBe("DUPLICATE");
    expect(queue.take()).toBeUndefined();
    expect(queue.inFlight).toBe(0);
  });

  it("allows B before A and keeps both in flight even when the rate window ends", async () => {
    const queue = new ControlledTaskQueue();
    for (const task of [a, b, next]) await queue.enqueue(task);
    const first = queue.take(b);
    expect(first?.task).toEqual(b);
    expect(queue.take()?.task).toEqual(a);
    queue.advanceBy(1000);
    expect(queue.take()).toBeUndefined();
    expect(queue.inFlight).toBe(2);
    first?.ack();
    expect(queue.take()?.task).toEqual(next);
  });

  it("applies a rolling rate limit across runs even when handlers finish immediately", async () => {
    const queue = new ControlledTaskQueue();
    for (const task of [a, b, { ...a, runId: "other" }]) await queue.enqueue(task);
    queue.take()?.ack();
    queue.advanceBy(500);
    queue.take()?.ack();
    queue.advanceBy(499);
    expect(queue.take()).toBeUndefined();
    queue.advanceBy(1);
    expect(queue.take()?.task.runId).toBe("other");
  });

  it("backs off from the failure, releases capacity and stops after three deliveries", async () => {
    const queue = new ControlledTaskQueue();
    await queue.enqueue(a);
    await queue.enqueue(b);
    const first = queue.take(a);
    expect(first?.attempt).toBe(1);
    queue.advanceBy(1500);
    expect(first?.retry()).toBe("RETRY");
    expect(queue.inFlight).toBe(0);
    expect(queue.take(a)).toBeUndefined();
    expect(queue.take()?.task).toEqual(b);
    queue.advanceBy(999);
    expect(queue.take(a)).toBeUndefined();
    queue.advanceBy(1);
    const second = queue.take(a);
    expect(second?.attempt).toBe(2);
    expect(second?.retry()).toBe("RETRY");
    queue.advanceBy(1999);
    expect(queue.take(a)).toBeUndefined();
    queue.advanceBy(1);
    const third = queue.take(a);
    expect(third?.attempt).toBe(3);
    expect(third?.retry()).toBe("EXHAUSTED");
    queue.advanceBy(60_000);
    expect(queue.take(a)).toBeUndefined();
    expect(queue.pending).toBe(0);
    expect(await queue.enqueue(a)).toBe("DUPLICATE");
  });

  it("isolates a redelivery after a lost acknowledgment from the old delivery", async () => {
    const queue = new ControlledTaskQueue();
    await queue.enqueue(a);
    const old = queue.take();
    if (!old) throw new Error("Expected first delivery");
    old.task.side = "b";
    old.retry();
    queue.advanceBy(1000);
    const current = queue.take();
    expect(current?.task).toEqual(a);
    expect(() => old.ack()).toThrow(/settled/i);
    expect(queue.inFlight).toBe(1);
    current?.ack();
    expect(() => current?.retry()).toThrow(/settled/i);
    expect(queue.inFlight).toBe(0);
    expect(queue.take()).toBeUndefined();
  });

  it("keeps virtual time monotonic and finite", () => {
    const queue = new ControlledTaskQueue();
    for (const ms of [-1, NaN, Infinity, 0.1]) expect(() => queue.advanceBy(ms)).toThrow();
  });
});

it("sends the four identifiers and only treats Firebase task-already-exists as a duplicate", async () => {
  const unavailable = new Error("offline");
  const enqueue = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce({ code: "functions/task-already-exists" })
    .mockRejectedValueOnce(unavailable);
  const queue = firebaseQueue({ enqueue });
  expect(await queue.enqueue(b)).toBe("ENQUEUED");
  expect(enqueue).toHaveBeenCalledWith(b, { id: taskKey(b) });
  expect(await queue.enqueue(b)).toBe("DUPLICATE");
  await expect(queue.enqueue(b)).rejects.toBe(unavailable);
});

it("submits a named task through Firebase Admin and only absorbs the duplicate response", async () => {
  // Exercise the real SDK at the HTTP boundary. Never create a cloud queue in CI.
  const calls: { path: string | undefined; body: unknown }[] = [];
  const server = createServer(async (request, response) => {
    calls.push({ path: request.url, body: await json(request) });
    const status = calls.length === 1 ? 200 : calls.length === 2 ? 409 : 403;
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify(status === 200 ? {} : { error: { code: status, message: "rejected" } }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a local port");
  vi.stubEnv("CLOUD_TASKS_EMULATOR_HOST", `127.0.0.1:${address.port}`);
  const app = initializeApp(
    { projectId: "demo-casediff", serviceAccountId: "queue@example.com" },
    "queue-test",
  );
  try {
    const queue = firebaseQueue(getFunctions(app).taskQueue<DispatchTask>("evaluateSide"));
    expect(await queue.enqueue(b)).toBe("ENQUEUED");
    expect(await queue.enqueue(b)).toBe("DUPLICATE");
    await expect(queue.enqueue(b)).rejects.toThrow();
    expect(calls).toHaveLength(3);
    const path = "/projects/demo-casediff/locations/us-central1/queues/evaluateSide/tasks";
    for (const call of calls) {
      expect(call).toMatchObject({
        path,
        body: {
          task: {
            name: `${path.slice(1)}/${taskKey(b)}`,
            httpRequest: { body: Buffer.from(JSON.stringify({ data: b })).toString("base64") },
          },
        },
      });
    }
  } finally {
    vi.unstubAllEnvs();
    server.close();
    await deleteApp(app);
  }
});
