import { Buffer } from "node:buffer";
import { z } from "zod";
import { boundedText, fieldNames, id, limits, scalar, uniqueKeys, version } from "./shared.js";

const fieldType = z.enum(["string", "number", "boolean"]);
const property = z.strictObject({
  type: z.union([fieldType, z.tuple([fieldType, z.literal("null")])]),
});

// A small JSON Schema subset keeps comparisons unambiguous across providers.
const outputSchema = z
  .strictObject({
    type: z.literal("object"),
    properties: z.record(id, property),
    required: fieldNames,
    additionalProperties: z.literal(false),
  })
  .superRefine(({ properties, required }, ctx) => {
    const keys = Object.keys(properties);
    if (!keys.length || keys.length > limits.fields) {
      ctx.addIssue({ code: "custom", path: ["properties"], message: "Expected 1 to 20 fields" });
    }
    if (keys.length !== required.length || keys.some((key) => !required.includes(key))) {
      ctx.addIssue({
        code: "custom",
        path: ["required"],
        message: "Require every declared field exactly once",
      });
    }
  });

type OutputSchema = z.infer<typeof outputSchema>;
export type Scalar = z.infer<typeof scalar>;
export type Output = Record<string, Scalar>;

type OutputCheck =
  | { ok: true; values: Output }
  | { ok: false; code: "NOT_OBJECT" }
  | { ok: false; code: "MISSING_FIELD" | "UNEXPECTED_FIELD" | "TYPE_MISMATCH"; field: string };

function matches(value: unknown, type: z.infer<typeof property>["type"]): value is Scalar {
  if (value === null) return Array.isArray(type);
  if (typeof value === "number" && !Number.isFinite(value)) return false;
  return typeof value === (Array.isArray(type) ? type[0] : type);
}

// References and received outputs follow exactly the same flat-object contract.
export function checkOutput(schema: OutputSchema, input: unknown): OutputCheck {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, code: "NOT_OBJECT" };
  }
  const values: Output = {};
  for (const [field, { type }] of Object.entries(schema.properties)) {
    if (!Object.hasOwn(input, field)) return { ok: false, code: "MISSING_FIELD", field };
    const value: unknown = Reflect.get(input, field);
    if (!matches(value, type)) return { ok: false, code: "TYPE_MISMATCH", field };
    values[field] = value;
  }
  for (const field of Object.keys(input)) {
    if (!Object.hasOwn(schema.properties, field))
      return { ok: false, code: "UNEXPECTED_FIELD", field };
  }
  return { ok: true, values };
}

const testCase = z.strictObject({
  id,
  input: boundedText(limits.inputBytes).refine((s) => s.trim().length > 0, "Empty input"),
  tags: z.array(id),
  expected: z
    .record(id, scalar)
    .refine(
      (value) => Buffer.byteLength(JSON.stringify(value)) <= limits.expectedBytes,
      "Expected values exceed 8 KiB",
    ),
  criticalFields: fieldNames,
});

export const suiteSchema = z
  .strictObject({
    ...version,
    name: z.string().trim().min(1).max(120),
    schema: outputSchema,
    cases: z
      .array(testCase)
      .min(1)
      .max(limits.cases)
      .refine((items) => uniqueKeys(items.map((item) => item.id)), "Duplicate case ID"),
  })
  .superRefine(({ schema, cases }, ctx) => {
    const fields = schema.properties;
    for (const [index, item] of cases.entries()) {
      const check = checkOutput(schema, item.expected);
      if (!check.ok) {
        const path = ["cases", index, "expected"];
        if ("field" in check) path.push(check.field);
        ctx.addIssue({ code: "custom", path, message: check.code });
      }
      for (const [position, key] of item.criticalFields.entries()) {
        if (!Object.hasOwn(fields, key)) {
          ctx.addIssue({
            code: "custom",
            path: ["cases", index, "criticalFields", position],
            message: `Unknown critical field: ${key}`,
          });
        }
      }
    }
  });

export type Suite = z.infer<typeof suiteSchema>;
