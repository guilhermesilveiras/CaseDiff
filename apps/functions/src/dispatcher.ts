import {
  type DispatchTask,
  dispatchTaskSchema,
  runStateSchema,
  type TaskQueue,
} from "@casediff/contracts";
import { plan as planSchema, runPath } from "@casediff/contracts/api";
import { dispatchTasks, InvalidDispatchPlan, itemId } from "@casediff/core";
import { type DocumentData, type Firestore, Timestamp } from "firebase-admin/firestore";

type DispatchResult = "PREPARED" | "DUPLICATE" | "INACTIVE" | "EXPIRED" | "INVALID" | "MISSING";
type RunPath = Pick<DispatchTask, "projectId" | "runId">;

function plannedTasks(scope: RunPath, data: DocumentData) {
  const parsed = planSchema.safeParse(data.plan);
  if (!parsed.success) return null;
  const { selected, plannedCalls, budget } = parsed.data;
  if (data.total !== data.plannedCalls || plannedCalls !== data.total || plannedCalls > budget)
    return null;
  try {
    return dispatchTasks(scope, selected, plannedCalls);
  } catch (error) {
    if (error instanceof InvalidDispatchPlan) return null;
    throw error;
  }
}

/** Use the event as a notification. The database decides which work is still current. */
export async function dispatchCreatedRun(
  db: Firestore,
  path: RunPath,
  now: () => number = Date.now,
): Promise<DispatchResult> {
  const scope = runPath.safeParse(path);
  if (!scope.success) return "INVALID";
  const { projectId, runId } = scope.data;
  const run = db.doc(`projects/${projectId}/runs/${runId}`);
  return db.runTransaction(async (tx) => {
    const data = (await tx.get(run)).data();
    if (!data) return "MISSING";
    const state = runStateSchema.safeParse(data);
    if (!state.success || data.runId !== runId) return "INVALID";
    const { status, total } = state.data;
    if (status !== "QUEUED") return "INACTIVE";
    if (data.tasksPrepared === total) return "DUPLICATE";
    if ((data.tasksPrepared ?? 0) !== 0 || !(data.deadline instanceof Timestamp)) return "INVALID";
    if (now() >= data.deadline.toMillis()) return "EXPIRED";

    const tasks = plannedTasks(scope.data, data);
    if (!tasks) return "INVALID";
    const items = await tx.get(run.collection("items").select("caseId", "side", "status"));
    const byId = new Map(items.docs.map((doc) => [doc.id, doc.data()]));
    if (byId.size !== tasks.length) return "INVALID";
    for (const task of tasks) {
      const item = byId.get(itemId(task));
      if (item?.caseId !== task.caseId || item.side !== task.side || item.status !== "PENDING")
        return "INVALID";
    }

    // This outbox is the durable handoff to the queue. Never send an
    // external request inside a transaction callback that Firestore may replay.
    for (const task of tasks) tx.create(run.collection("dispatches").doc(itemId(task)), task);
    tx.update(run, { tasksPrepared: tasks.length });
    return "PREPARED";
  });
}

export class InvalidOutbox extends Error {
  constructor() {
    super("Inconsistent run outbox");
  }
}

/** Publication can fail after any enqueue, even after the receiver accepted it.
 * Replay the immutable batch with the same task names, including on a RUNNING run. */
export async function publishRunTasks(
  db: Firestore,
  path: RunPath,
  queue: TaskQueue,
  now: () => number = Date.now,
) {
  const { projectId, runId } = runPath.parse(path);
  const run = db.doc(`projects/${projectId}/runs/${runId}`);
  const data = (await run.get()).data();
  if (!data || data.status === "FINISHED" || !data.tasksPrepared) return null;
  if (
    data.runId !== runId ||
    !runStateSchema.safeParse(data).success ||
    data.tasksPrepared !== data.total ||
    !(data.deadline instanceof Timestamp)
  )
    throw new InvalidOutbox();
  const deadline = data.deadline.toMillis();
  if (now() >= deadline) return null;

  const expected = plannedTasks({ projectId, runId }, data);
  if (!expected) throw new InvalidOutbox();
  const ids = new Set(expected.map(itemId));
  const snapshot = await run.collection("dispatches").get();
  if (snapshot.size !== ids.size) throw new InvalidOutbox();
  const tasks = snapshot.docs.map((doc) => {
    const parsed = dispatchTaskSchema.safeParse(doc.data());
    if (
      !parsed.success ||
      parsed.data.projectId !== projectId ||
      parsed.data.runId !== runId ||
      itemId(parsed.data) !== doc.id ||
      !ids.has(doc.id)
    )
      throw new InvalidOutbox();
    return parsed.data;
  });

  const count = { enqueued: 0, duplicates: 0 };
  for (const task of tasks) {
    if (now() >= deadline) break;
    if ((await queue.enqueue(task)) === "ENQUEUED") count.enqueued++;
    else count.duplicates++;
  }
  return count;
}
