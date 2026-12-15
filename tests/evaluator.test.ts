import { loadFixture } from "@casediff/adapters";
import { type Fixture, type Recordings, reportSchema } from "@casediff/contracts";
import { evaluate } from "@casediff/core";
import { describe, expect, it } from "vitest";

type Reply = Recordings["pairs"][number]["a"];
const received = (raw: string): Reply => ({ status: "RECEIVED", raw });
const answer = (count: number) => received(JSON.stringify({ count }));
const timeout: Reply = { status: "UNKNOWN", code: "TIMEOUT" };
const refused: Reply = { status: "ERROR", code: "REFUSED" };
const run = { runId: "local-test" };

function fixture(a: Reply, b: Reply, critical = false): Fixture {
  const version = { formatVersion: 1, suiteId: "inventory", revision: 1 } as const;
  return {
    suite: {
      ...version,
      name: "Inventory",
      schema: {
        type: "object",
        properties: { count: { type: "number" } },
        required: ["count"],
        additionalProperties: false,
      },
      cases: [
        {
          id: "stock",
          input: "Three items",
          expected: { count: 3 },
          tags: [],
          criticalFields: critical ? ["count"] : [],
        },
      ],
    },
    recordings: {
      ...version,
      prompts: { a: "Count", b: "Count items" },
      pairs: [{ caseId: "stock", a, b }],
    },
  };
}

describe("field transitions", () => {
  it("blocks a critical regression despite tied accuracy", async () => {
    const data = await loadFixture("examples/job-listings");
    const report = evaluate(data, { ...run, caseIds: ["canada-only"] });
    expect(reportSchema.parse(report)).toEqual(report);
    expect(report.verdict).toBe("BLOCK");
    expect(report.summary).toMatchObject({
      correctA: 2,
      correctB: 2,
      evaluatedFields: 3,
      candidateCriticalErrors: 1,
    });
    expect(report.results[0]).toMatchObject({
      caseId: "canada-only",
      status: "COMPARED",
      fields: [
        { name: "remote", outcome: "STABLE" },
        {
          name: "worldwide",
          expected: false,
          a: false,
          b: true,
          critical: true,
          outcome: "REGRESSION",
        },
        { name: "currency", outcome: "IMPROVEMENT" },
      ],
    });
  });

  it.each([
    [3, 3, false, "STABLE", "PASS"],
    [3, 2, false, "REGRESSION", "REVIEW"],
    [2, 3, true, "IMPROVEMENT", "PASS"],
    [2, 1, false, "PERSISTENT_ERROR", "PASS"],
    [2, 2, true, "PERSISTENT_ERROR", "BLOCK"],
    [3, 2, true, "REGRESSION", "BLOCK"],
  ] as const)("scores %i → %i with critical=%s as %s", (a, b, critical, outcome, verdict) => {
    const report = evaluate(fixture(answer(a), answer(b), critical), run);
    expect(report.verdict).toBe(verdict);
    expect(report.summary.outcomes[outcome]).toBe(1);
    expect(report.results[0]).toMatchObject({
      fields: [{ name: "count", expected: 3, a, b, outcome, critical }],
    });
  });
});

describe("evidence and verdict precedence", () => {
  it("blocks a malformed candidate when A is missing", () => {
    const report = evaluate(fixture(timeout, received("invalid")), run);
    expect(report.verdict).toBe("BLOCK");
    expect(report.summary).toMatchObject({
      contractErrors: 1,
      operationalErrors: 1,
      receivedPairs: 0,
    });
  });

  it("keeps operational failures above noncritical regressions", async () => {
    const data = await loadFixture("examples/job-listings");
    for (const pair of data.recordings.pairs) if (pair.caseId === "global") pair.a = refused;
    const report = evaluate(data, { ...run, caseIds: ["brazil-only", "global"] });
    expect(report.verdict).toBe("INCONCLUSIVE");
    expect(report.summary).toMatchObject({ operationalErrors: 1, regressedCases: 1 });
  });

  it.each([
    ["{", "INVALID_JSON"],
    ["null", "NOT_OBJECT"],
    ["[]", "NOT_OBJECT"],
    ["{}", "MISSING_FIELD"],
    ['{"count":3,"extra":true}', "UNEXPECTED_FIELD"],
    ['{"count":"3"}', "TYPE_MISMATCH"],
    ['{"count":null}', "TYPE_MISMATCH"],
    ['{"count":[3]}', "TYPE_MISMATCH"],
    ['{"count":1e400}', "TYPE_MISMATCH"],
  ])("counts one candidate contract failure for %s", (raw, code) => {
    const report = evaluate(fixture(answer(3), received(raw)), run);
    expect(report.verdict).toBe("BLOCK");
    expect(report.summary).toMatchObject({
      plannedCases: 1,
      receivedPairs: 1,
      comparablePairs: 0,
      evaluatedFields: 0,
      contractErrors: 1,
      operationalErrors: 0,
    });
    expect(report.results[0]).toMatchObject({
      status: "UNAVAILABLE",
      issues: [{ side: "b", kind: "CONTRACT", code }],
    });
    expect(report.results[0]).not.toHaveProperty("fields");
  });

  it("retains both operational failures without manufacturing field differences", () => {
    const report = evaluate(fixture(timeout, refused), run);
    expect(report.verdict).toBe("INCONCLUSIVE");
    expect(report.summary).toMatchObject({
      operationalErrors: 2,
      receivedPairs: 0,
      comparablePairs: 0,
    });
    expect(report.results[0]).toEqual({
      caseId: "stock",
      status: "UNAVAILABLE",
      issues: [
        { side: "a", kind: "UNKNOWN", code: "TIMEOUT" },
        { side: "b", kind: "ERROR", code: "REFUSED" },
      ],
    });
  });

  it("does not blame B for a broken baseline", () => {
    expect(evaluate(fixture(received("invalid"), answer(3)), run).verdict).toBe("INCONCLUSIVE");
  });

  it("blocks an observed critical candidate error even if A timed out", () => {
    const report = evaluate(fixture(timeout, answer(1), true), run);
    expect(report.verdict).toBe("BLOCK");
    expect(report.results[0]).toMatchObject({
      status: "UNAVAILABLE",
      candidateCriticalErrors: [{ name: "count", expected: 3, b: 1 }],
    });
    expect(report.summary).toMatchObject({
      candidateCriticalErrors: 1,
      evaluatedFields: 0,
      operationalErrors: 1,
    });
  });

  it("distinguishes a planned subset from an incomplete run", async () => {
    const data = await loadFixture("examples/job-listings");
    const options = { ...run, caseIds: ["global"] };
    expect(evaluate(data, options).verdict).toBe("REVIEW");
    for (const pair of data.recordings.pairs) if (pair.caseId === "global") pair.b = timeout;
    expect(evaluate(data, options).verdict).toBe("INCONCLUSIVE");
    const both = evaluate(data, { ...run, caseIds: ["global", "canada-only"] });
    expect(both.verdict).toBe("BLOCK");
    expect(both.summary).toMatchObject({
      plannedCases: 2,
      receivedPairs: 1,
      comparablePairs: 1,
      operationalErrors: 1,
    });
  });
});

describe("reproducible comparisons", () => {
  it.each([
    { id: "job-listings", size: 24, fields: 72, correctA: 59, correctB: 66, regressedCases: 5 },
    { id: "meeting-notes", size: 12, fields: 48, correctA: 42, correctB: 42, regressedCases: 3 },
  ])(
    "preserves the entire $id report across independent input permutations",
    async ({ id, size, fields, correctA, correctB, regressedCases }) => {
      const data = await loadFixture(`examples/${id}`);
      const snapshot = structuredClone(data);
      const report = evaluate(data, run);
      expect(data).toEqual(snapshot);
      expect(report.verdict).toBe("BLOCK");
      expect(report.totalCases).toBe(size);
      expect(report.summary).toMatchObject({
        plannedCases: size,
        receivedPairs: size,
        comparablePairs: size,
        evaluatedFields: fields,
        correctA,
        correctB,
        regressedCases,
        candidateCriticalErrors: 2,
        outcomes: { REGRESSION: 5, PERSISTENT_ERROR: 1 },
      });
      data.recordings.pairs.reverse();
      expect(evaluate(data, run)).toEqual(report);
      data.suite.cases.reverse();
      expect(evaluate(data, run)).toEqual(report);
    },
  );

  it("trims outside spaces for equality and preserves evidence, including nullable values", async () => {
    const data = await loadFixture("examples/meeting-notes");
    const report = evaluate(data, { ...run, caseIds: ["unscheduled", "spacing"] });
    expect(report.summary.outcomes.STABLE).toBe(8);
    expect(report.results[0]).toMatchObject({
      caseId: "spacing",
      fields: expect.arrayContaining([
        expect.objectContaining({ name: "design_owner", b: " Dee ", outcome: "STABLE" }),
      ]),
    });
  });

  it("does not lowercase or collapse internal whitespace", () => {
    const data = fixture(received('{"count":"Aa b"}'), received('{"count":"aa  b"}'));
    data.suite.schema.properties = { count: { type: "string" } };
    for (const item of data.suite.cases) item.expected = { count: "  Aa b " };
    expect(evaluate(data, run).summary.outcomes.REGRESSION).toBe(1);
  });

  it("rejects invalid plans while preserving the caller's case order", async () => {
    const data = await loadFixture("examples/meeting-notes");
    const ids = ["spacing", "correction"];
    const result = evaluate(data, { ...run, caseIds: ids });
    expect(ids).toEqual(["spacing", "correction"]);
    expect(result.results.map((row) => row.caseId)).toEqual(["correction", "spacing"]);
    for (const caseIds of [[], ["unknown"], ["spacing", "spacing"]]) {
      expect(() => evaluate(data, { ...run, caseIds })).toThrow();
    }
  });
});
