import { z } from "zod";
import { boundedText, id, limits } from "./shared.js";

// The API and the worker share the same progress invariants. A run contains
// two items per chosen case, even when the call budget is odd.
export const runStateSchema = z
  .object({
    status: z.enum(["QUEUED", "RUNNING", "FINISHED"]),
    total: z
      .int()
      .min(2)
      .max(2 * limits.cases)
      .multipleOf(2),
    completed: z.int().nonnegative(),
  })
  .refine(({ status, completed, total }) => {
    switch (status) {
      case "QUEUED":
        return completed === 0;
      case "RUNNING":
        return completed < total;
      case "FINISHED":
        return completed === total;
    }
  }, "Progress is inconsistent with run status");

export const sides = ["a", "b"] as const;
const identity = { caseId: id, side: z.enum(sides) };

// Only routing fields cross the dispatch boundary.
export const dispatchTaskSchema = z.strictObject({ projectId: id, runId: id, ...identity });
export type DispatchTask = z.infer<typeof dispatchTaskSchema>;

/** A producer can submit work without knowing how a consumer receives it. */
export interface TaskQueue {
  enqueue(task: DispatchTask): Promise<"ENQUEUED" | "DUPLICATE">;
}

// Stage 3 terminal records predate attempt IDs. New completions keep the active ID.
const terminal = { ...identity, attemptId: id.optional() };
export const itemStateSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...identity, status: z.literal("PENDING") }),
  z.strictObject({ ...identity, status: z.literal("STARTED"), attemptId: id }),
  z.strictObject({
    ...terminal,
    status: z.literal("RECEIVED"),
    output: boundedText(limits.outputBytes),
  }),
  z.strictObject({ ...terminal, status: z.literal("ERROR"), errorCode: id }),
  z.strictObject({ ...terminal, status: z.literal("UNKNOWN"), errorCode: id }),
]);

export type RunState = z.infer<typeof runStateSchema>;
export type ItemState = z.infer<typeof itemStateSchema>;
