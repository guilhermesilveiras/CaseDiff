import { type DispatchTask, runStateSchema } from "@casediff/contracts";
import { plan as planSchema, runPath } from "@casediff/contracts/api";
import { dispatchTasks, InvalidDispatchPlan, itemId } from "@casediff/core";
import { type Firestore, Timestamp } from "firebase-admin/firestore";

type DispatchResult = "PREPARED" | "DUPLICATE" | "INACTIVE" | "EXPIRED" | "INVALID" | "MISSING";

/** Use the event as a notification. The database decides which work is still current. */
export async function dispatchCreatedRun(
  db: Firestore,
  path: { projectId: string; runId: string },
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

    const parsed = planSchema.safeParse(data.plan);
    if (!parsed.success) return "INVALID";
    const { selected, plannedCalls, budget } = parsed.data;
    if (total !== data.plannedCalls || plannedCalls !== total || plannedCalls > budget)
      return "INVALID";
    let tasks: DispatchTask[];
    try {
      tasks = dispatchTasks({ projectId, runId }, selected, plannedCalls);
    } catch (error) {
      if (error instanceof InvalidDispatchPlan) return "INVALID";
      throw error;
    }
    const items = await tx.get(run.collection("items").select("caseId", "side", "status"));
    const byId = new Map(items.docs.map((doc) => [doc.id, doc.data()]));
    if (byId.size !== tasks.length) return "INVALID";
    for (const task of tasks) {
      const item = byId.get(itemId(task));
      if (item?.caseId !== task.caseId || item.side !== task.side || item.status !== "PENDING")
        return "INVALID";
    }

    // This outbox is the durable handoff to the future queue. Never send an
    // external request inside a transaction callback that Firestore may replay.
    for (const task of tasks) tx.create(run.collection("dispatches").doc(itemId(task)), task);
    tx.update(run, { tasksPrepared: tasks.length });
    return "PREPARED";
  });
}
