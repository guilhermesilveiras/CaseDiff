import { type Fixture, type Report, reportSchema, type Summary } from "@casediff/contracts";
import { compareCase } from "./compare.js";
import { decide } from "./decision.js";

export { dispatchTasks, InvalidDispatchPlan, itemId } from "./dispatcher.js";
export {
  type ExecutionEvent,
  type ItemResponse,
  initialRun,
  pendingItem,
  terminalResponse,
  transition,
} from "./execution.js";

export { historyFromReport, type Replay, replay } from "./replay.js";
export {
  createPlan,
  type History,
  InsufficientBudget,
  type PlanningSuite,
  type PlanOptions,
  planningMetadata,
  policyVersion,
  type SelectionPlan,
  type Strategy,
} from "./selection.js";

export interface EvaluationOptions {
  runId: string;
  caseIds?: readonly string[];
}

export type EvaluationReport = Report & { summary: Summary };

/** Evaluate a validated fixture. The caller supplies the run identity and optional manual subset. */
export function evaluate(
  { suite, recordings }: Fixture,
  options: EvaluationOptions,
): EvaluationReport {
  const cases = new Map(suite.cases.map((item) => [item.id, item]));
  const pairs = new Map(recordings.pairs.map((pair) => [pair.caseId, pair]));
  const ids = options.caseIds ?? [...cases.keys()];
  if (!ids.length || new Set(ids).size !== ids.length) {
    throw new Error("Select at least one case and do not repeat IDs");
  }

  const results = ids.toSorted().map((id) => {
    const item = cases.get(id);
    const pair = pairs.get(id);
    if (!item) throw new Error(`Unknown case ID: ${id}`);
    if (!pair) throw new Error(`Missing recordings for case: ${id}`);
    return compareCase(suite.schema, item, pair);
  });
  const totalCases = suite.cases.length;
  const report: EvaluationReport = {
    formatVersion: 1,
    suiteId: suite.suiteId,
    revision: suite.revision,
    runId: options.runId,
    totalCases,
    results,
    ...decide(results, totalCases),
  };
  reportSchema.parse(report);
  return report;
}
