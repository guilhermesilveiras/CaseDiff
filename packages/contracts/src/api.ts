import { z } from "zod";
import { runStateSchema } from "./execution.js";
import { recordingsSchema } from "./recordings.js";
import { reportSchema } from "./report.js";
import { id } from "./shared.js";
import { suiteSchema } from "./suite.js";

const count = z.int().nonnegative();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const createdAt = z.iso.datetime();
export const projectInput = z
  .strictObject({ name: z.string().trim().min(1).max(120) })
  .meta({ examples: [{ name: "Structured extraction" }] });
export const project = projectInput.extend({ projectId: id, createdAt });
export const version = z.strictObject({
  versionId: hash,
  suiteId: id,
  revision: count.positive(),
  name: z.string(),
  caseCount: count,
  contentHash: hash,
  createdAt,
});
export const details = version.extend({
  suite: suiteSchema,
  prompts: recordingsSchema.shape.prompts,
});
export const projectPath = z.strictObject({ projectId: id });
export const versionPath = projectPath.extend({ versionId: hash });
export const runPath = projectPath.extend({ runId: id });
export const replayPath = runPath.extend({ replayId: id });
export const pagination = z.strictObject({
  cursor: z
    .string()
    .regex(/^[\w-]{1,256}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const runQuery = pagination.extend({ versionId: hash.optional() });
export function page<T extends z.ZodType>(item: T) {
  return z.strictObject({ items: z.array(item), nextCursor: z.string().nullable() });
}

export const selection = z.strictObject({
  strategy: z.enum(["risk", "random", "full"]),
  seed: count.max(0xffffffff),
  budget: count,
  changedTags: z.array(id).max(100),
});
export const configuration = selection
  .extend({ versionId: hash, provider: z.literal("fixture") })
  .meta({
    examples: [
      {
        versionId: "a".repeat(64),
        provider: "fixture",
        strategy: "risk",
        seed: 42,
        budget: 17,
        changedTags: ["geography", "currency"],
      },
    ],
  });
export const confirmation = configuration.extend({ planHash: hash });
export const requestHeaders = z.object({
  "idempotency-key": z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
});
export const receipt = z.strictObject({ runId: id, statusUrl: z.string() });
const choice = z.strictObject({
  caseId: id,
  reason: z.enum(["CRITICAL", "FULL", "HISTORY", "TAGS", "ID_ORDER", "EXPLORATION", "RANDOM"]),
  matchedTags: z.array(id).readonly(),
  previouslyFailed: z.boolean(),
});
export const plan = selection.extend({
  policyVersion: z.literal(1),
  suiteId: id,
  revision: count.positive(),
  totalCases: count,
  historyRunId: id.nullable(),
  changedTags: z.array(id).readonly(),
  plannedCalls: count,
  unusedCalls: count,
  selected: z.array(choice).readonly(),
});
export const preview = z.strictObject({
  versionId: hash,
  provider: z.literal("fixture"),
  evaluatorVersion: z.literal(1),
  prompts: recordingsSchema.shape.prompts,
  planHash: hash,
  plan,
});
export const progress = runStateSchema
  .safeExtend({
    runId: id,
    versionId: hash,
    createdAt,
    eligible: z.boolean(),
    historyRunId: id.nullable(),
    plannedCalls: count,
    tasksPrepared: count.default(0),
    modelCalls: count,
    costMicrosUsd: count.nullable(),
  })
  .strict()
  .refine(
    (value) =>
      value.total === value.plannedCalls &&
      (value.tasksPrepared === 0 || value.tasksPrepared === value.total) &&
      (!value.eligible || value.status === "FINISHED"),
    "Progress is inconsistent with the frozen plan",
  );
const fraction = z.number().min(0).max(1);
const detection = z.strictObject({ found: count, total: count, rate: fraction.nullable() });
export const savedReplay = z.strictObject({
  replayId: id,
  createdAt,
  result: z.strictObject({
    formatVersion: z.literal(1),
    referenceRunId: id,
    plan,
    summary: reportSchema.shape.summary.unwrap(),
    verdict: reportSchema.shape.verdict,
    coverage: fraction,
    detection,
    optionalDetection: detection,
    missed: z.array(
      z.strictObject({
        caseId: id,
        fields: z.array(z.strictObject({ name: id, critical: z.boolean() })),
      }),
    ),
    avoidableCalls: count,
    newCalls: z.literal(0),
    cost: z.null(),
  }),
});
export const failure = z.strictObject({ error: z.string(), requiredCalls: count.optional() });

export type Configuration = z.infer<typeof configuration>;
export type Confirmation = z.infer<typeof confirmation>;
export type PageQuery = z.infer<typeof runQuery>;
export type Selection = z.infer<typeof selection>;
export type Progress = z.infer<typeof progress>;
export type Preview = z.infer<typeof preview>;
