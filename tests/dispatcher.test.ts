import { dispatchTaskSchema } from "@casediff/contracts";
import { dispatchTasks, itemId } from "@casediff/core";
import { describe, expect, it } from "vitest";

const scope = { projectId: "project-1", runId: "run-1" };
const selected = [
  { caseId: "first", reason: "CRITICAL", matchedTags: ["private"] },
  { caseId: "last-a", reason: "RANDOM", matchedTags: [] },
];

describe("run dispatcher", () => {
  it("fans out exactly the selected cases into A and B with identifiers only", () => {
    const source = { ...scope, prompts: { a: "private", b: "secret" }, expected: { value: true } };
    const tasks = dispatchTasks(source, selected, 4);
    expect(tasks).toEqual([
      { ...scope, caseId: "first", side: "a" },
      { ...scope, caseId: "first", side: "b" },
      { ...scope, caseId: "last-a", side: "a" },
      { ...scope, caseId: "last-a", side: "b" },
    ]);
    for (const task of tasks) expect(dispatchTaskSchema.parse(task)).toEqual(task);
  });

  it("gives every side a stable key even if the plan arrives in a different order", () => {
    const keys = (cases: typeof selected) => dispatchTasks(scope, cases, 4).map(itemId).sort();
    expect(keys(selected)).toEqual(["first-a", "first-b", "last-a-a", "last-a-b"]);
    expect(keys(selected.toReversed())).toEqual(keys(selected));
  });

  it("keeps the 50-case limit at 100 distinct tasks", () => {
    const cases = Array.from({ length: 50 }, (_, i) => ({ caseId: `case-${i}` }));
    const tasks = dispatchTasks(scope, cases, 100);
    expect(new Set(tasks.map(itemId)).size).toBe(100);
    expect(() => dispatchTasks(scope, [...cases, { caseId: "extra" }], 102)).toThrow(/plan/i);
  });

  it("rejects empty, duplicated or incomplete plans before publishing", () => {
    expect(() => dispatchTasks(scope, [], 0)).toThrow(/plan/i);
    expect(() => dispatchTasks(scope, [...selected, ...selected], 8)).toThrow(/duplicate/i);
    expect(() => dispatchTasks(scope, selected, 3)).toThrow(/plan/i);
    expect(() => dispatchTasks(scope, [{ caseId: "not/an/id" }], 2)).toThrow();
  });

  it("rejects unknown sides and accidental copies of sensitive fields", () => {
    const task = { ...scope, caseId: "first", side: "a" };
    for (const change of [
      { side: "c" },
      { input: "secret" },
      { expected: {} },
      { ownerUid: "user" },
    ]) {
      expect(dispatchTaskSchema.safeParse({ ...task, ...change }).success).toBe(false);
    }
  });
});
