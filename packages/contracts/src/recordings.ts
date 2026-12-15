import { z } from "zod";
import { boundedText, id, limits, uniqueKeys, version } from "./shared.js";
import { suiteSchema } from "./suite.js";

const prompt = boundedText(limits.promptBytes).refine((s) => s.trim().length > 0, "Empty prompt");

// A broken model reply is valid evidence. Preserve its raw text for the evaluator.
const response = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("RECEIVED"), raw: boundedText(limits.outputBytes) }),
  z.strictObject({ status: z.literal("ERROR"), code: id }),
  z.strictObject({ status: z.literal("UNKNOWN"), code: id }),
]);

const pair = z.strictObject({ caseId: id, a: response, b: response });
export const recordingsSchema = z.strictObject({
  ...version,
  prompts: z.strictObject({ a: prompt, b: prompt }),
  pairs: z
    .array(pair)
    .min(1)
    .max(limits.cases)
    .refine((items) => uniqueKeys(items.map((item) => item.caseId)), "Duplicate recording ID"),
});

export const fixtureSchema = z
  .strictObject({
    suite: suiteSchema,
    recordings: recordingsSchema,
  })
  .superRefine(({ suite, recordings }, ctx) => {
    for (const key of ["suiteId", "revision"] as const) {
      if (suite[key] !== recordings[key]) {
        ctx.addIssue({
          code: "custom",
          path: ["recordings", key],
          message: "Does not match the suite",
        });
      }
    }
    const missing = new Set(suite.cases.map((item) => item.id));
    for (const [index, pair] of recordings.pairs.entries()) {
      if (!missing.delete(pair.caseId)) {
        ctx.addIssue({
          code: "custom",
          path: ["recordings", "pairs", index, "caseId"],
          message: "Unexpected recording ID",
        });
      }
    }
    if (missing.size) {
      ctx.addIssue({
        code: "custom",
        path: ["recordings", "pairs"],
        message: `Missing recordings: ${[...missing].join(", ")}`,
      });
    }
  });

export type Recordings = z.infer<typeof recordingsSchema>;
export type Fixture = z.infer<typeof fixtureSchema>;
