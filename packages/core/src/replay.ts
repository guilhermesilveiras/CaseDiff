import {
  type CaseResult,
  type Costs,
  checkOutput,
  costsSchema,
  type Report,
  reportSchema,
  type Suite,
} from "@casediff/contracts";
import { classify } from "./compare.js";
import { decide } from "./decision.js";
import { type History, policyVersion, type SelectionPlan } from "./selection.js";

type Compared = Extract<CaseResult, { status: "COMPARED" }>;

/** Verify evidence before using any saved report as a baseline or as prior history. */
function completeResults(suite: Suite, report: Report): Compared[] {
  const { suiteId, revision, totalCases, results } = reportSchema.parse(report);
  if (
    suiteId !== suite.suiteId ||
    revision !== suite.revision ||
    totalCases !== suite.cases.length ||
    results.length !== totalCases
  ) {
    throw new Error("Expected a full report from this suite revision");
  }
  const byId = new Map(suite.cases.map((item) => [item.id, item]));
  return results.map((result) => {
    const item = byId.get(result.caseId);
    if (!item || result.status !== "COMPARED")
      throw new Error(`Missing comparable evidence for ${result.caseId}`);
    for (const side of ["a", "b"] as const) {
      const values = Object.fromEntries(result.fields.map((field) => [field.name, field[side]]));
      if (!checkOutput(suite.schema, values).ok) throw new Error(`Invalid fields in ${item.id}`);
    }
    for (const field of result.fields) {
      if (
        item.expected[field.name] !== field.expected ||
        item.criticalFields.includes(field.name) !== field.critical ||
        classify(field.expected, field.a, field.b) !== field.outcome
      ) {
        throw new Error(`Inconsistent evidence for ${item.id}.${field.name}`);
      }
    }
    return result;
  });
}

export function historyFromReport(suite: Suite, report: Report): History {
  const failed = completeResults(suite, report).filter((result) =>
    result.fields.some(
      (field) => field.outcome === "REGRESSION" || field.outcome === "PERSISTENT_ERROR",
    ),
  );
  return Object.freeze({
    suiteId: suite.suiteId,
    revision: suite.revision,
    runId: report.runId,
    failedCaseIds: Object.freeze(failed.map((row) => row.caseId).sort()),
  });
}

function projection(costs: Costs | undefined, report: Report, selected: Set<string>) {
  if (!costs) return null;
  const { suiteId, revision, runId, source, pairMicrosUsd } = costsSchema.parse(costs);
  const all = new Set(report.results.map((item) => item.caseId));
  if (
    suiteId !== report.suiteId ||
    revision !== report.revision ||
    runId !== report.runId ||
    Object.keys(pairMicrosUsd).some((id) => !all.has(id))
  )
    throw new Error("Costs do not match the reference");
  function sum(ids: Set<string>) {
    let total = 0;
    for (const id of ids) {
      const amount = pairMicrosUsd[id];
      if (!Object.hasOwn(pairMicrosUsd, id) || amount == null) return null;
      total += amount;
    }
    return total;
  }
  return { source, selectedMicrosUsd: sum(selected), fullMicrosUsd: sum(all) };
}

function detection(ids: string[], selected: Set<string>) {
  const total = ids.length;
  const found = ids.filter((id) => selected.has(id)).length;
  return { found, total, rate: total === 0 ? null : found / total };
}

/** Score a frozen plan from a completed reference. There is no provider or file access here. */
export function replay(suite: Suite, plan: SelectionPlan, reference: Report, costs?: Costs) {
  if (plan.historyRunId === reference.runId)
    throw new Error("Current run cannot be used as its own history");
  const rows = completeResults(suite, reference);
  const selected = new Set(plan.selected.map((item) => item.caseId));
  const chosen = rows.filter((item) => selected.has(item.caseId));
  const critical = new Set(
    suite.cases.filter((item) => item.criticalFields.length).map((item) => item.id),
  );
  if (
    plan.policyVersion !== policyVersion ||
    plan.suiteId !== suite.suiteId ||
    plan.revision !== suite.revision ||
    plan.totalCases !== rows.length ||
    !selected.size ||
    chosen.length !== plan.selected.length ||
    plan.plannedCalls !== 2 * chosen.length ||
    !Number.isSafeInteger(plan.budget) ||
    plan.budget < plan.plannedCalls ||
    plan.unusedCalls !== plan.budget - plan.plannedCalls ||
    (plan.strategy === "full" && selected.size !== rows.length) ||
    [...critical].some((id) => !selected.has(id))
  ) {
    throw new Error("Plan does not match the suite or its budget");
  }
  const regressions = rows
    .map((row) => ({
      caseId: row.caseId,
      fields: row.fields
        .filter((f) => f.outcome === "REGRESSION")
        .map(({ name, critical }) => ({ name, critical })),
    }))
    .filter((row) => row.fields.length);
  const ids = regressions.map((row) => row.caseId);
  return {
    formatVersion: 1 as const,
    referenceRunId: reference.runId,
    plan,
    ...decide(chosen, rows.length),
    coverage: chosen.length / rows.length,
    detection: detection(ids, selected),
    optionalDetection: detection(
      ids.filter((id) => !critical.has(id)),
      selected,
    ),
    missed: regressions.filter((row) => !selected.has(row.caseId)),
    avoidableCalls: 2 * (rows.length - chosen.length),
    newCalls: 0 as const,
    cost: projection(costs, reference, selected),
  };
}

export type Replay = ReturnType<typeof replay>;
