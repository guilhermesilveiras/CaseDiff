import { createHash } from "node:crypto";
import { identifierSchema, type Suite } from "@casediff/contracts";

export const policyVersion = 1;

export type PlanningSuite = Pick<Suite, "suiteId" | "revision"> & {
  cases: readonly Pick<Suite["cases"][number], "id" | "tags" | "criticalFields">[];
};

export type History = Readonly<{
  suiteId: string;
  revision: number;
  runId: string;
  failedCaseIds: readonly string[];
}>;

export type Strategy = "full" | "risk" | "random";
export interface PlanOptions {
  strategy: Strategy;
  budget: number;
  seed: number;
  changedTags?: readonly string[];
}
type Reason = "CRITICAL" | "FULL" | "HISTORY" | "TAGS" | "ID_ORDER" | "EXPLORATION" | "RANDOM";
export interface Choice {
  readonly caseId: string;
  readonly reason: Reason;
  readonly matchedTags: readonly string[];
  readonly previouslyFailed: boolean;
}

export class InsufficientBudget extends Error {
  constructor(
    readonly requiredCalls: number,
    budget: number,
  ) {
    super(`Insufficient budget: need ${requiredCalls} calls, got ${budget}`);
  }
}

function compareId(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// A single deterministic permutation supports both exploration and the control.
// Length-delimited IDs are unnecessary because the seed is a decimal integer.
function priority(seed: number, caseId: string) {
  return createHash("sha256").update(`${seed}:${caseId}`).digest("hex");
}

/** Project a suite to the only current-run information available to selectors. */
export function planningMetadata({ suiteId, revision, cases }: Suite): PlanningSuite {
  return {
    suiteId,
    revision,
    cases: cases.map(({ id, tags, criticalFields }) => ({ id, tags, criticalFields })),
  };
}

export function createPlan(suite: PlanningSuite, options: PlanOptions, history?: History) {
  const { strategy, budget, seed } = options;
  if (!["risk", "random", "full"].includes(strategy)) throw new Error("Invalid selection strategy");
  if (!Number.isSafeInteger(budget) || budget < 0)
    throw new Error("Budget must be a nonnegative integer");
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new Error("Seed must be a uint32");
  const ids = new Set(suite.cases.map((item) => item.id));
  if (!ids.size || ids.size !== suite.cases.length) throw new Error("Expected unique case IDs");
  if (
    history &&
    (history.suiteId !== suite.suiteId ||
      history.revision !== suite.revision ||
      history.failedCaseIds.some((id) => !ids.has(id)))
  )
    throw new Error("History does not match this suite");

  const changedTags = Object.freeze([...new Set(options.changedTags)].sort());
  if (changedTags.some((tag) => !identifierSchema.safeParse(tag).success))
    throw new Error("Changed tags must be valid identifiers");
  const changes = new Set(changedTags);
  const prior = strategy === "risk" ? history : undefined;
  const failed = new Set(prior?.failedCaseIds);
  const rows = suite.cases
    .map(({ id, tags, criticalFields }) => ({
      caseId: id,
      mandatory: criticalFields.length > 0,
      matchedTags: Object.freeze([...new Set(tags)].filter((tag) => changes.has(tag)).sort()),
      previouslyFailed: failed.has(id),
      rank: priority(seed, id),
    }))
    .sort((a, b) => compareId(a.caseId, b.caseId));
  const mandatory = rows.filter((row) => row.mandatory);
  const optional = rows.filter((row) => !row.mandatory);
  const minPairs = strategy === "full" ? rows.length : Math.max(1, mandatory.length);
  if (budget < 2 * minPairs) throw new InsufficientBudget(2 * minPairs, budget);
  const slots = Math.min(Math.floor(budget / 2), rows.length) - mandatory.length;
  const selected: Choice[] = [];
  function include(
    { caseId, matchedTags, previouslyFailed }: (typeof rows)[number],
    reason: Reason,
  ) {
    selected.push(Object.freeze({ caseId, reason, matchedTags, previouslyFailed }));
  }
  for (const row of mandatory) include(row, "CRITICAL");
  const byDraw = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
    compareId(a.rank, b.rank) || compareId(a.caseId, b.caseId);
  if (strategy === "risk") {
    const ranked = optional.toSorted(
      (a, b) =>
        Number(b.previouslyFailed) - Number(a.previouslyFailed) ||
        b.matchedTags.length - a.matchedTags.length ||
        compareId(a.caseId, b.caseId),
    );
    const explore = slots >= 2 && slots < optional.length;
    const take = explore ? slots - 1 : slots;
    for (const row of ranked.slice(0, take)) {
      include(row, row.previouslyFailed ? "HISTORY" : row.matchedTags.length ? "TAGS" : "ID_ORDER");
    }
    if (explore) {
      const sample = ranked.slice(take).sort(byDraw)[0];
      if (sample) include(sample, "EXPLORATION");
    }
  } else if (strategy === "random") {
    for (const row of optional.toSorted(byDraw).slice(0, slots)) include(row, "RANDOM");
  } else {
    for (const row of optional) include(row, "FULL");
  }

  const plannedCalls = selected.length * 2;
  return Object.freeze({
    policyVersion,
    suiteId: suite.suiteId,
    revision: suite.revision,
    totalCases: rows.length,
    strategy,
    seed,
    changedTags,
    historyRunId: prior?.runId ?? null,
    budget,
    plannedCalls,
    unusedCalls: budget - plannedCalls,
    selected: Object.freeze(selected),
  });
}

export type SelectionPlan = ReturnType<typeof createPlan>;
