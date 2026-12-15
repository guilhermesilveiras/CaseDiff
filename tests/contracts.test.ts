import { fixtureSchema, recordingsSchema, reportSchema, suiteSchema } from "@casediff/contracts";
import { describe, expect, it } from "vitest";

// A third domain catches accidental dependencies on the two public examples.
const header = { formatVersion: 1, suiteId: "delivery", revision: 3 };
const sample = {
  id: "first",
  input: "Three parcels. Express delivery. No city specified.",
  tags: ["shipping"],
  expected: { parcels: 3, express: true, city: null },
  criticalFields: ["parcels"],
};
const suite = {
  ...header,
  name: "Orders",
  schema: {
    type: "object",
    properties: {
      parcels: { type: "number" },
      express: { type: "boolean" },
      city: { type: ["string", "null"] },
    },
    additionalProperties: false,
    required: ["parcels", "express", "city"],
  },
  cases: [sample],
};
const reply = { status: "RECEIVED", raw: JSON.stringify(sample.expected) };
const pair = { caseId: sample.id, a: reply, b: reply };
const recordings = {
  ...header,
  prompts: { a: "Extract details", b: "Extract delivery details" },
  pairs: [pair],
};

describe("suite v1", () => {
  it("accepts a user-defined schema and explicit missing values", () => {
    expect(suiteSchema.parse(suite)).toEqual(suite);
  });

  it.each([
    ["unknown format", { formatVersion: 2 }],
    ["unknown property", { extra: true }],
    ["invalid revision", { revision: 0 }],
    ["empty suite", { cases: [] }],
    ["repeated case ID", { cases: [sample, sample] }],
    ["optional field", { schema: { ...suite.schema, required: ["city"] } }],
    ["undefined field", { schema: { ...suite.schema, required: ["parcels", "express", "other"] } }],
    [
      "duplicate field",
      { schema: { ...suite.schema, required: ["parcels", "express", "city", "city"] } },
    ],
    ["open object", { schema: { ...suite.schema, additionalProperties: true } }],
  ])("rejects %s", (_, changes) => {
    expect(suiteSchema.safeParse({ ...suite, ...changes }).success).toBe(false);
  });

  it.each([
    ["wrong number type", { ...sample.expected, parcels: "3" }],
    ["wrong boolean type", { ...sample.expected, express: "true" }],
    ["unexpected null", { ...sample.expected, parcels: null }],
    ["missing nullable field", { parcels: 3, express: true }],
    ["extra field", { ...sample.expected, price: 0 }],
    ["nested object", { ...sample.expected, city: { name: "Recife" } }],
    ["array", { ...sample.expected, city: ["Recife"] }],
    ["oversized answer", { ...sample.expected, city: "a".repeat(8192) }],
  ])("rejects a reference with %s", (_, expected) => {
    expect(suiteSchema.safeParse({ ...suite, cases: [{ ...sample, expected }] }).success).toBe(
      false,
    );
  });

  it("identifies the case and position of an undeclared critical field", () => {
    const cases = [sample, { ...sample, id: "second", criticalFields: ["price"] }];
    const parsed = suiteSchema.safeParse({ ...suite, cases });
    expect(parsed.error?.issues[0]?.path).toEqual(["cases", 1, "criticalFields", 0]);
  });

  it("rejects whitespace-only input, duplicate critical fields and empty IDs", () => {
    for (const change of [{ input: "   " }, { criticalFields: ["city", "city"] }, { id: "" }]) {
      expect(suiteSchema.safeParse({ ...suite, cases: [{ ...sample, ...change }] }).success).toBe(
        false,
      );
    }
  });

  it("measures decoded text in UTF-8 bytes", () => {
    const parse = (input: string) =>
      suiteSchema.safeParse({ ...suite, cases: [{ ...sample, input }] });
    const boundary = "é".repeat(4096);
    expect(parse(boundary).success).toBe(true);
    expect(parse(`${boundary}a`).success).toBe(false);
  });

  it("allows 50 unique cases and rejects the 51st", () => {
    const cases = Array.from({ length: 50 }, (_, n) => ({ ...sample, id: String(n) }));
    expect(suiteSchema.safeParse({ ...suite, cases }).success).toBe(true);
    expect(suiteSchema.safeParse({ ...suite, cases: [...cases, sample] }).success).toBe(false);
  });

  it.each([
    [0, false],
    [20, true],
    [21, false],
  ] as const)("checks a schema with %i fields", (size, accepted) => {
    const required = Array.from({ length: size }, (_, n) => `field${n}`);
    const properties = Object.fromEntries(required.map((k) => [k, { type: "boolean" }]));
    const expected = Object.fromEntries(required.map((k) => [k, false]));
    const schema = { ...suite.schema, properties, required };
    const cases = [{ ...sample, expected, criticalFields: [] }];
    expect(suiteSchema.safeParse({ ...suite, schema, cases }).success).toBe(accepted);
  });
});

describe("recordings v1", () => {
  it("matches by ID regardless of file order", () => {
    const cases = [sample, { ...sample, id: "second" }];
    const pairs = [{ ...pair, caseId: "second" }, pair];
    const input = { suite: { ...suite, cases }, recordings: { ...recordings, pairs } };
    expect(fixtureSchema.parse(input)).toEqual(input);
  });

  it.each([
    ["different suite", { suiteId: "other" }],
    ["different revision", { revision: 4 }],
    ["unsupported format", { formatVersion: 2 }],
    ["missing side", { pairs: [{ caseId: sample.id, a: reply }] }],
    ["incorrect case", { pairs: [{ ...pair, caseId: "second" }] }],
    ["repeated pair", { pairs: [pair, pair] }],
    ["oversized prompt", { prompts: { a: "🌍".repeat(1025), b: "extract" } }],
    ["oversized reply", { pairs: [{ ...pair, a: { ...reply, raw: "a".repeat(8193) } }] }],
    ["reply without raw text", { pairs: [{ ...pair, a: { status: "RECEIVED" } }] }],
  ])("rejects %s", (_, changes) => {
    expect(
      fixtureSchema.safeParse({ suite, recordings: { ...recordings, ...changes } }).success,
    ).toBe(false);
  });

  it("reports missing pairs by case ID", () => {
    const cases = [sample, { ...sample, id: "missing" }];
    expect(() => fixtureSchema.parse({ suite: { ...suite, cases }, recordings })).toThrow(
      "Missing recordings: missing",
    );
  });

  it("preserves invalid model JSON separately from transport failures", () => {
    const pairs = [
      { ...pair, a: { ...reply, raw: "{broken" }, b: { status: "UNKNOWN", code: "TIMEOUT" } },
    ];
    expect(recordingsSchema.parse({ ...recordings, pairs }).pairs).toEqual(pairs);
  });
});

describe("report v1", () => {
  const field = { name: "parcels", expected: 3, a: 3, b: 2, critical: true, outcome: "REGRESSION" };
  const result = { caseId: "first", status: "COMPARED", fields: [field] };
  const report = { ...header, runId: "run-1", totalCases: 1, verdict: "BLOCK", results: [result] };

  it("keeps field evidence and operational errors distinct", () => {
    expect(reportSchema.parse(report)).toEqual(report);
    const failure = {
      caseId: "second",
      status: "UNAVAILABLE",
      issues: [{ side: "b", kind: "ERROR", code: "PROVIDER" }],
    };
    expect(
      reportSchema.safeParse({ ...report, totalCases: 2, results: [result, failure] }).success,
    ).toBe(true);
    expect(
      reportSchema.safeParse({ ...report, results: [{ ...failure, fields: [field] }] }).success,
    ).toBe(false);
  });

  it.each([
    { formatVersion: 0 },
    { verdict: "OK" },
    { results: [result, result], totalCases: 2 },
    { results: [result, { ...result, caseId: "second" }] },
    { results: [{ ...result, fields: [field, field] }] },
    { results: [{ ...result, fields: [{ ...field, outcome: "INCORRECT" }] }] },
  ])("rejects invalid report shape %#", (changes) => {
    expect(reportSchema.safeParse({ ...report, ...changes }).success).toBe(false);
  });
});
