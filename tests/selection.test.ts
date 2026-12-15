import { loadFixture } from "@casediff/adapters";
import type { Fixture } from "@casediff/contracts";
import { createPlan, evaluate, historyFromReport, replay } from "@casediff/core";
import { describe, expect, it } from "vitest";

// One critical regression, one tagged regression and one outside the budget.
function inventory(regressions = [1, 5, 7]): Fixture {
  const version = { formatVersion: 1, suiteId: "stock", revision: 1 } as const;
  const numbers = Array.from({ length: 10 }, (_, i) => i + 1);
  const cases = numbers.map((n) => ({
    id: `batch-${n}`,
    input: `Received ${n} boxes`,
    expected: { boxes: n },
    tags: n === 5 ? ["quantity"] : [],
    criticalFields: n <= 3 ? ["boxes"] : [],
  }));
  const reply = (boxes: number) => ({
    status: "RECEIVED" as const,
    raw: JSON.stringify({ boxes }),
  });
  return {
    suite: {
      ...version,
      name: "Stock",
      schema: {
        type: "object",
        properties: { boxes: { type: "number" } },
        required: ["boxes"],
        additionalProperties: false,
      },
      cases,
    },
    recordings: {
      ...version,
      prompts: { a: "Count boxes", b: "Extract the count" },
      pairs: numbers.map((n) => ({
        caseId: `batch-${n}`,
        a: reply(n),
        b: reply(regressions.includes(n) ? 0 : n),
      })),
    },
  };
}

const settings = { strategy: "risk", budget: 8, seed: 17, changedTags: ["quantity"] } as const;
const mandatory = ["batch-1", "batch-2", "batch-3"];
const source = { runId: "benchmark" };

describe("planning before seeing the experiment", () => {
  it.each(["risk", "random", "full"] as const)("keeps critical cases with %s", (strategy) => {
    const { suite } = inventory();
    const plan = createPlan(suite, { ...settings, strategy, budget: strategy === "full" ? 20 : 9 });
    expect(plan.selected.slice(0, 3).map((item) => item.caseId)).toEqual(mandatory);
    expect(plan.selected.slice(0, 3).every((item) => item.reason === "CRITICAL")).toBe(true);
    expect(plan.plannedCalls).toBe(strategy === "full" ? 20 : 8);
    expect(plan.unusedCalls).toBe(strategy === "full" ? 0 : 1);
    expect(() => createPlan(suite, { ...settings, strategy, budget: 5 })).toThrow(/budget/i);
  });

  it("requires a full budget for full selection and caps surplus at suite size", () => {
    const { suite } = inventory();
    expect(() => createPlan(suite, { ...settings, strategy: "full", budget: 19 })).toThrow(
      /budget/i,
    );
    expect(createPlan(suite, { ...settings, budget: 100 })).toMatchObject({
      plannedCalls: 20,
      unusedCalls: 80,
    });
    expect(
      createPlan(suite, { ...settings, budget: 6 }).selected.map((item) => item.caseId),
    ).toEqual(mandatory);
  });

  it("uses a previous failed candidate before tags, then distinct tag overlap, then ID", () => {
    const data = inventory([8]);
    const history = historyFromReport(data.suite, evaluate(data, { runId: "earlier" }));
    const plan = createPlan(data.suite, { ...settings, budget: 14 }, history);
    expect(plan.selected.slice(3)).toMatchObject([
      { caseId: "batch-8", reason: "HISTORY" },
      { caseId: "batch-5", reason: "TAGS" },
      { caseId: "batch-10", reason: "ID_ORDER" },
      { reason: "EXPLORATION" },
    ]);
    expect(plan.historyRunId).toBe("earlier");
  });

  it("does not double-count repeated tags", () => {
    const { suite } = inventory();
    for (const item of suite.cases) {
      if (item.id === "batch-4") item.tags = ["a", "a", "a"];
      if (item.id === "batch-6") item.tags = ["a", "b"];
    }
    const plan = createPlan(suite, { ...settings, changedTags: ["b", "a", "a"] });
    expect(plan.selected[3]).toMatchObject({ caseId: "batch-6", matchedTags: ["a", "b"] });
  });

  it("ignores outcomes and tag scores when choosing the random control", () => {
    const data = inventory([4, 8]);
    const history = historyFromReport(data.suite, evaluate(data, { runId: "earlier" }));
    const options = { ...settings, strategy: "random" as const, budget: 12 };
    const control = createPlan(data.suite, options);
    const other = createPlan(data.suite, { ...options, changedTags: [] }, history);
    expect(other.historyRunId).toBeNull();
    expect(other.selected.map((row) => row.caseId)).toEqual(
      control.selected.map((row) => row.caseId),
    );
    expect(other.selected.slice(3).every((row) => row.reason === "RANDOM")).toBe(true);
  });

  it("rejects invalid inputs and incompatible history", () => {
    const { suite } = inventory();
    for (const change of [
      { seed: -1 },
      { seed: 2 ** 32 },
      { seed: 0.25 },
      { budget: 8.5 },
      { budget: Infinity },
      { changedTags: [""] },
    ])
      expect(() => createPlan(suite, { ...settings, ...change })).toThrow();
    const history = { suiteId: suite.suiteId, revision: 2, runId: "old", failedCaseIds: [] };
    expect(() => createPlan(suite, settings, history)).toThrow(/history/i);
    const unknown = { ...history, revision: suite.revision, failedCaseIds: ["missing"] };
    expect(() => createPlan(suite, settings, unknown)).toThrow(/history/i);
  });

  it("requires at least one pair when there are no mandatory cases", () => {
    const { suite } = inventory();
    for (const item of suite.cases) item.criticalFields = [];
    expect(() => createPlan(suite, { ...settings, budget: 1 })).toThrow(/need 2 calls/);
    expect(createPlan(suite, { ...settings, budget: 2 }).selected).toMatchObject([
      { caseId: "batch-5", reason: "TAGS" },
    ]);
  });

  it.each(["risk", "random"] as const)(
    "is deterministic across input order for %s and varies by seed",
    (strategy) => {
      const { suite } = inventory();
      const opts = { ...settings, strategy, budget: 12 };
      const plan = createPlan(suite, opts);
      suite.cases.reverse();
      expect(createPlan(suite, opts)).toEqual(plan);
      expect(Object.isFrozen(plan.selected)).toBe(true);
      const draws = Array.from(
        { length: 20 },
        (_, seed) => createPlan(suite, { ...opts, seed }).selected.at(-1)?.caseId,
      );
      expect(new Set(draws).size).toBeGreaterThan(1);
    },
  );

  it("needs only metadata and ignores changes to the current recordings", () => {
    const first = inventory();
    const { suiteId, revision, cases } = first.suite;
    const metadata = {
      suiteId,
      revision,
      cases: cases.map(({ id, tags, criticalFields }) => ({ id, tags, criticalFields })),
    };
    const plan = createPlan(metadata, settings);
    expect(plan).toEqual(createPlan(inventory([2, 6]).suite, settings));
    expect(JSON.stringify(plan)).not.toContain("expected");
    expect(JSON.stringify(plan)).not.toContain("Received");
  });
});

describe("offline replay", () => {
  it("detects two of three using four pairs, with twelve avoidable calls", () => {
    const data = inventory();
    const plan = createPlan(data.suite, settings);
    const result = replay(data.suite, plan, evaluate(data, source));
    expect(result).toMatchObject({
      coverage: 0.4,
      detection: { found: 2, total: 3, rate: 2 / 3 },
      optionalDetection: { found: 1, total: 2, rate: 0.5 },
      missed: [{ caseId: "batch-7", fields: [{ name: "boxes", critical: false }] }],
      avoidableCalls: 12,
      newCalls: 0,
      cost: null,
    });
  });

  it("reports no rate if the full run has no regressions", () => {
    const data = inventory([]);
    const result = replay(data.suite, createPlan(data.suite, settings), evaluate(data, source));
    expect(result.detection).toEqual({ found: 0, total: 0, rate: null });
    expect(result.verdict).toBe("REVIEW");
  });

  it("rejects a partial, unavailable or mismatched reference and history from the current run", () => {
    const data = inventory();
    const plan = createPlan(data.suite, settings);
    const report = evaluate(data, source);
    const partial = evaluate(data, { ...source, caseIds: mandatory });
    expect(() => replay(data.suite, plan, partial)).toThrow();
    expect(() => historyFromReport(data.suite, partial)).toThrow();
    expect(() => replay(data.suite, plan, { ...report, revision: 2 })).toThrow();
    const history = historyFromReport(data.suite, report);
    expect(() => replay(data.suite, createPlan(data.suite, settings, history), report)).toThrow();
    for (const pair of data.recordings.pairs) pair.b = { status: "UNKNOWN", code: "TIMEOUT" };
    expect(() => replay(data.suite, plan, evaluate(data, source))).toThrow();
  });

  it("preserves unknown pair costs without turning them into zeroes", () => {
    const data = inventory();
    const plan = createPlan(data.suite, settings);
    const reference = evaluate(data, source);
    const costs = {
      formatVersion: 1 as const,
      suiteId: "stock",
      revision: 1,
      runId: source.runId,
      source: "SIMULATED" as const,
      pairMicrosUsd: { "batch-1": 12, "batch-2": 0, "batch-3": 8, "batch-5": 10 },
    };
    const measure = () => replay(data.suite, plan, reference, costs).cost;
    expect(measure()).toEqual({ source: "SIMULATED", selectedMicrosUsd: 30, fullMicrosUsd: null });
    expect(
      replay(data.suite, plan, reference, { ...costs, pairMicrosUsd: {} }).cost?.selectedMicrosUsd,
    ).toBeNull();
    for (const change of [
      { runId: "another-run" },
      { pairMicrosUsd: { missing: 0 } },
      { pairMicrosUsd: { "batch-1": -1 } },
      { pairMicrosUsd: { "batch-1": Number.MAX_SAFE_INTEGER } },
    ])
      expect(() => replay(data.suite, plan, reference, { ...costs, ...change })).toThrow();
  });

  it("checks saved outcomes, expectations and critical labels against the suite", () => {
    const data = inventory();
    const plan = createPlan(data.suite, settings);
    const report = evaluate(data, source);
    const result = report.results.find((item) => item.caseId === "batch-1");
    if (result?.status !== "COMPARED" || !result.fields[0]) throw new Error("Missing batch-1");
    const original = result.fields[0];
    for (const change of [{ outcome: "STABLE" as const }, { expected: 0 }, { critical: false }]) {
      result.fields[0] = { ...original, ...change };
      expect(() => replay(data.suite, plan, report)).toThrow(/inconsistent/i);
      expect(() => historyFromReport(data.suite, report)).toThrow(/inconsistent/i);
    }
  });

  it("rejects altered plans that omit critical cases or overspend", () => {
    const data = inventory();
    const plan = createPlan(data.suite, settings);
    const report = evaluate(data, source);
    const selected = plan.selected.map((row) =>
      row.caseId === "batch-1" ? { ...row, caseId: "batch-6" } : row,
    );
    for (const change of [{ selected }, { budget: 6 }, { strategy: "full" as const }])
      expect(() => replay(data.suite, { ...plan, ...change }, report)).toThrow(/plan/i);
  });

  it.each(["job-listings", "meeting-notes"])(
    "never duplicates, overruns budget or drops mandatory cases in %s",
    async (name) => {
      const data = await loadFixture(`examples/${name}`);
      const required = data.suite.cases.filter((c) => c.criticalFields.length).map((c) => c.id);
      const size = data.suite.cases.length;
      const reference = evaluate(data, source);
      for (const strategy of ["risk", "random"] as const) {
        for (let budget = required.length * 2; budget <= size * 2; budget++) {
          const plan = createPlan(data.suite, { strategy, budget, seed: 42 });
          const ids = plan.selected.map((item) => item.caseId);
          expect(ids).toEqual(expect.arrayContaining(required));
          expect(new Set(ids).size).toBe(Math.floor(budget / 2));
          expect(ids.length * 2).toBeLessThanOrEqual(budget);
          if (budget === size * 2)
            expect(replay(data.suite, plan, reference).detection.rate).toBe(1);
        }
      }
    },
  );
});
