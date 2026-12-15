import { z } from "zod";
import { id, limits, scalar, uniqueKeys, version } from "./shared.js";

const count = z.int().nonnegative();
const outcomeCounts = z.strictObject({
  STABLE: count,
  REGRESSION: count,
  IMPROVEMENT: count,
  PERSISTENT_ERROR: count,
});
const summary = z.strictObject({
  plannedCases: count,
  receivedPairs: count,
  comparablePairs: count,
  regressedCases: count,
  evaluatedFields: count,
  correctA: count,
  correctB: count,
  outcomes: outcomeCounts,
  candidateCriticalErrors: count,
  contractErrors: count,
  operationalErrors: count,
});

const field = z.strictObject({
  name: id,
  expected: scalar,
  a: scalar,
  b: scalar,
  critical: z.boolean(),
  outcome: outcomeCounts.keyof(),
});

const issue = z.strictObject({
  side: z.enum(["a", "b"]),
  kind: z.enum(["CONTRACT", "ERROR", "UNKNOWN"]),
  code: id,
  field: z.string().optional(),
});

const result = z.discriminatedUnion("status", [
  z.strictObject({
    caseId: id,
    status: z.literal("COMPARED"),
    fields: z
      .array(field)
      .min(1)
      .max(limits.fields)
      .refine((items) => uniqueKeys(items.map((item) => item.name)), "Duplicate field in result"),
  }),
  z.strictObject({
    caseId: id,
    status: z.literal("UNAVAILABLE"),
    // B can violate a critical reference even if A was unavailable.
    candidateCriticalErrors: z
      .array(field.pick({ name: true, expected: true, b: true }))
      .min(1)
      .max(limits.fields)
      .optional(),
    issues: z
      .array(issue)
      .min(1)
      .max(2)
      .refine((items) => uniqueKeys(items.map((item) => item.side)), "Duplicate issue for side"),
  }),
]);

export const reportSchema = z
  .strictObject({
    ...version,
    runId: id,
    verdict: z.enum(["PASS", "BLOCK", "REVIEW", "INCONCLUSIVE"]),
    totalCases: z.int().min(1).max(limits.cases),
    summary: summary.optional(),
    results: z
      .array(result)
      .min(1)
      .max(limits.cases)
      .refine((items) => uniqueKeys(items.map((item) => item.caseId)), "Duplicate case result"),
  })
  .refine((report) => report.results.length <= report.totalCases, {
    path: ["results"],
    message: "More results than cases in suite",
  });

export type Report = z.infer<typeof reportSchema>;
export type Summary = z.infer<typeof summary>;
export type CaseResult = z.infer<typeof result>;
export type FieldResult = z.infer<typeof field>;
export type Issue = z.infer<typeof issue>;
