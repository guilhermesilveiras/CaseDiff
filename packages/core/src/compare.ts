import {
  type CaseResult,
  checkOutput,
  type FieldResult,
  type Issue,
  type Output,
  type Recordings,
  type Scalar,
  type Suite,
} from "@casediff/contracts";

type Pair = Recordings["pairs"][number];
type Parsed = { ok: true; values: Output } | { ok: false; issue: Issue };

function parseSide(schema: Suite["schema"], pair: Pair, side: Issue["side"]): Parsed {
  const reply = pair[side];
  if (reply.status !== "RECEIVED") {
    return { ok: false, issue: { side, kind: reply.status, code: reply.code } };
  }
  let data: unknown;
  try {
    data = JSON.parse(reply.raw);
  } catch {
    return { ok: false, issue: { side, kind: "CONTRACT", code: "INVALID_JSON" } };
  }
  const check = checkOutput(schema, data);
  if (check.ok) return check;
  const issue: Issue = { side, kind: "CONTRACT", code: check.code };
  if ("field" in check) issue.field = check.field;
  return { ok: false, issue };
}

function valueAt(output: Output, name: string): Scalar {
  const value = output[name];
  if (value === undefined) throw new Error(`Missing validated field: ${name}`);
  return value;
}

function normalized(value: Scalar): Scalar {
  return typeof value === "string" ? value.trim() : value;
}

export function classify(expected: Scalar, a: Scalar, b: Scalar): FieldResult["outcome"] {
  const reference = normalized(expected);
  const correctA = normalized(a) === reference;
  const correctB = normalized(b) === reference;
  if (correctA) return correctB ? "STABLE" : "REGRESSION";
  return correctB ? "IMPROVEMENT" : "PERSISTENT_ERROR";
}

export function compareCase(
  schema: Suite["schema"],
  item: Suite["cases"][number],
  pair: Pair,
): CaseResult {
  const a = parseSide(schema, pair, "a");
  const b = parseSide(schema, pair, "b");
  const caseId = item.id;
  if (!a.ok || !b.ok) {
    const issues: Issue[] = [];
    if (!a.ok) issues.push(a.issue);
    if (!b.ok) issues.push(b.issue);
    const result: CaseResult = { caseId, status: "UNAVAILABLE", issues };
    // A valid B can still be checked against the reference, but has no transition.
    if (b.ok) {
      const errors = item.criticalFields
        .map((name) => ({
          name,
          expected: valueAt(item.expected, name),
          b: valueAt(b.values, name),
        }))
        .filter((field) => normalized(field.expected) !== normalized(field.b));
      if (errors.length) result.candidateCriticalErrors = errors;
    }
    return result;
  }
  const critical = new Set(item.criticalFields);
  const fields = schema.required.map((name) => {
    const expected = valueAt(item.expected, name);
    const before = valueAt(a.values, name);
    const after = valueAt(b.values, name);
    return {
      name,
      expected,
      a: before,
      b: after,
      critical: critical.has(name),
      outcome: classify(expected, before, after),
    };
  });
  return { caseId, status: "COMPARED", fields };
}
