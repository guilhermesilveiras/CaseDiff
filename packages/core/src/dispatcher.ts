import { type DispatchTask, dispatchTaskSchema, limits, sides } from "@casediff/contracts";

export class InvalidDispatchPlan extends Error {}

/** A document key is unique within one run. A and B always have distinct suffixes. */
export function itemId({ caseId, side }: Pick<DispatchTask, "caseId" | "side">) {
  return `${caseId}-${side}`;
}

/** Expand the frozen selection, without access to a provider, suite, clock or queue. */
export function dispatchTasks(
  { projectId, runId }: Pick<DispatchTask, "projectId" | "runId">,
  selected: readonly { caseId: string }[],
  plannedCalls: number,
): DispatchTask[] {
  if (
    !selected.length ||
    selected.length > limits.cases ||
    selected.length * sides.length !== plannedCalls
  )
    throw new InvalidDispatchPlan("Inconsistent dispatch plan");
  if (new Set(selected.map(({ caseId }) => caseId)).size !== selected.length)
    throw new InvalidDispatchPlan("Duplicate case in dispatch plan");
  return selected.flatMap(({ caseId }) =>
    sides.map((side) => dispatchTaskSchema.parse({ projectId, runId, caseId, side })),
  );
}
