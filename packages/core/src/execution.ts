import {
  type ItemState,
  itemStateSchema,
  type Recordings,
  type RunState,
  runStateSchema,
} from "@casediff/contracts";

export type ItemResponse = Recordings["pairs"][number]["a"];
export type ExecutionEvent =
  | { type: "START"; attemptId: string }
  | { type: "COMPLETE"; attemptId: string; response: ItemResponse }
  | { type: "EXPIRE" };

export function initialRun(total: number): RunState {
  return runStateSchema.parse({ status: "QUEUED", total, completed: 0 });
}

export function pendingItem(caseId: string, side: ItemState["side"]): ItemState {
  return itemStateSchema.parse({ caseId, side, status: "PENDING" });
}

/** Convert stored evidence to the same input used by the offline evaluator. */
export function terminalResponse(item: ItemState): ItemResponse {
  switch (item.status) {
    case "RECEIVED":
      return { status: item.status, raw: item.output };
    case "ERROR":
    case "UNKNOWN":
      return { status: item.status, code: item.errorCode };
    default:
      throw new Error(`No final response for ${item.status}`);
  }
}

/**
 * Apply one event to consistent snapshots of a run and one of its items.
 * The caller checks the clock and commits both returned states atomically.
 * A duplicate or late delivery returns the original objects without a write.
 */
export function transition(run: RunState, item: ItemState, event: ExecutionEvent) {
  runStateSchema.parse(run);
  const ignored = { applied: false, run, item } as const;
  if (item.status !== "PENDING" && item.status !== "STARTED") {
    if (run.completed === 0) throw new Error("Terminal item with no completed work");
    return ignored;
  }
  if (run.status === "FINISHED" || (run.status === "QUEUED" && item.status === "STARTED"))
    throw new Error(`Inconsistent states: ${run.status} run with ${item.status} item`);

  let next: ItemState;
  switch (event.type) {
    case "START":
      if (item.status === "STARTED") return ignored;
      next = { ...item, status: "STARTED", attemptId: event.attemptId };
      break;
    case "COMPLETE": {
      if (item.status === "PENDING") throw new Error("Cannot complete a PENDING item");
      if (event.attemptId !== item.attemptId) return ignored;
      const { response } = event;
      next =
        response.status === "RECEIVED"
          ? { ...item, status: response.status, output: response.raw }
          : { ...item, status: response.status, errorCode: response.code };
      break;
    }
    case "EXPIRE":
      next = {
        ...item,
        status: item.status === "PENDING" ? "ERROR" : "UNKNOWN",
        errorCode: "DEADLINE_EXCEEDED",
      };
      break;
  }
  const completed = run.completed + (next.status === "STARTED" ? 0 : 1);
  const status = completed === run.total ? "FINISHED" : "RUNNING";
  return {
    applied: true,
    run: { status, completed, total: run.total },
    item: itemStateSchema.parse(next),
  } as const;
}
