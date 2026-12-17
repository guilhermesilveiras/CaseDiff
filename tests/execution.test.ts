import {
  type ItemState,
  itemStateSchema,
  type RunState,
  runStateSchema,
} from "@casediff/contracts";
import { progress } from "@casediff/contracts/api";
import { initialRun, pendingItem, terminalResponse, transition } from "@casediff/core";
import { describe, expect, it } from "vitest";

const start = { type: "START", attemptId: "try-1" } as const;
const resolve = {
  type: "COMPLETE",
  attemptId: "try-1",
  response: { status: "RECEIVED", raw: "invalid JSON" },
} as const;
const expire = { type: "EXPIRE" } as const;
const pending = () => pendingItem("example", "a");
const started = () => transition(initialRun(2), pending(), start);

describe("execution lifecycle", () => {
  it("accepts B before A, counts each side once and closes on the final result", () => {
    const queued = initialRun(2);
    expect(queued).toEqual({ status: "QUEUED", total: 2, completed: 0 });
    const a = transition(queued, pending(), start);
    const b = transition(a.run, pendingItem("example", "b"), { type: "START", attemptId: "try-2" });
    expect(b.run).toEqual({ status: "RUNNING", total: 2, completed: 0 });
    const first = transition(b.run, b.item, { ...resolve, attemptId: "try-2" });
    expect(first.run).toEqual({ status: "RUNNING", total: 2, completed: 1 });
    expect(first.item).toMatchObject({ status: "RECEIVED", output: "invalid JSON", side: "b" });
    const duplicate = transition(first.run, first.item, { ...resolve, attemptId: "try-2" });
    expect(duplicate.run).toBe(first.run);
    expect(duplicate.item).toBe(first.item);
    const last = transition(first.run, a.item, resolve);
    expect(last.run).toEqual({ status: "FINISHED", total: 2, completed: 2 });
    expect(queued.status).toBe("QUEUED");
    expect(a.item.status).toBe("STARTED");
  });

  it("rejects a completion before any attempt and inconsistent persisted state", () => {
    expect(() => transition(initialRun(2), pending(), resolve)).toThrow(/PENDING/);
    expect(() => transition(initialRun(2), started().item, resolve)).toThrow(/QUEUED/);
    const closed = { status: "FINISHED", completed: 2, total: 2 } as const;
    expect(() => transition(closed, pending(), start)).toThrow(/FINISHED/);
    const terminal = transition(initialRun(2), pending(), expire).item;
    expect(() => transition(initialRun(2), terminal, start)).toThrow(/Terminal/);
  });

  it("reads legacy terminal evidence but never evaluates unfinished items", () => {
    const legacy = { caseId: "example", side: "a", status: "RECEIVED", output: "{}" };
    expect(terminalResponse(itemStateSchema.parse(legacy))).toEqual({
      status: "RECEIVED",
      raw: "{}",
    });
    expect(() => terminalResponse(pending())).toThrow(/PENDING/);
    expect(() => terminalResponse(started().item)).toThrow(/STARTED/);
    expect(itemStateSchema.safeParse({ ...legacy, status: "STARTED" }).success).toBe(false);
  });

  it("keeps the API and the core consistent on progress and eligibility", () => {
    const view = {
      ...initialRun(2),
      runId: "example",
      versionId: "a".repeat(64),
      createdAt: "2026-01-01T00:00:00.000Z",
      eligible: false,
      historyRunId: null,
      plannedCalls: 2,
      modelCalls: 0,
      costMicrosUsd: null,
    };
    expect(progress.parse(view)).toEqual({ ...view, tasksPrepared: 0 });
    expect(progress.safeParse({ ...view, tasksPrepared: 1 }).success).toBe(false);
    for (const change of [
      { completed: 1 },
      { plannedCalls: 4 },
      { eligible: true },
      { status: "FINISHED" },
    ]) {
      expect(progress.safeParse({ ...view, ...change }).success).toBe(false);
    }
  });

  it("ignores duplicate starts and results for another attempt", () => {
    const { run, item } = started();
    for (const event of [
      start,
      { ...start, attemptId: "another" },
      { ...resolve, attemptId: "another" },
    ]) {
      const next = transition(run, item, event);
      expect(next.applied).toBe(false);
      expect(next.run).toBe(run);
      expect(next.item).toBe(item);
    }
  });

  it.each([
    { status: "RECEIVED", raw: "" },
    { status: "ERROR", code: "REFUSED" },
    { status: "UNKNOWN", code: "TIMEOUT" },
  ] as const)("never overwrites a terminal $status item", (response) => {
    const active = started();
    const result = transition(active.run, active.item, { ...resolve, response });
    expect(result.applied).toBe(true);
    expect(result.run.completed).toBe(1);
    expect(result.item.status).toBe(response.status);
    for (const event of [start, resolve, expire]) {
      const ignored = transition(result.run, result.item, event);
      expect(ignored.applied).toBe(false);
      expect(ignored.item).toBe(result.item);
      expect(ignored.run).toBe(result.run);
    }
  });

  it("distinguishes expiration before and after starting, including a late reply", () => {
    const active = started();
    const unanswered = transition(active.run, active.item, expire);
    expect(unanswered.item).toMatchObject({ status: "UNKNOWN", errorCode: "DEADLINE_EXCEEDED" });
    const skipped = transition(unanswered.run, pendingItem("example", "b"), expire);
    expect(skipped.item).toMatchObject({ status: "ERROR", errorCode: "DEADLINE_EXCEEDED" });
    expect(skipped.run).toMatchObject({ status: "FINISHED", completed: 2 });
    const late = transition(skipped.run, unanswered.item, resolve);
    expect(late.applied).toBe(false);
    expect(late.item).toBe(unanswered.item);
    expect(late.run).toBe(skipped.run);
  });

  it("can close a run that expired while still queued", () => {
    const a = transition(initialRun(2), pending(), expire);
    const b = transition(a.run, pendingItem("example", "b"), expire);
    expect(b.run).toMatchObject({ status: "FINISHED", completed: 2 });
    expect(a.item.status).toBe("ERROR");
    expect(b.item.status).toBe("ERROR");
  });

  it("keeps progress consistent across 100 out-of-order completions and retries", () => {
    let run: RunState = initialRun(100);
    const active: ItemState[] = [];
    for (let i = 0; i < 50; i++) {
      for (const side of ["a", "b"] as const) {
        const next = transition(run, pendingItem(`case-${i}`, side), start);
        run = next.run;
        active.push(next.item);
      }
    }
    for (const [index, item] of active.reverse().entries()) {
      const next = transition(run, item, index % 2 ? expire : resolve);
      run = transition(next.run, next.item, resolve).run;
      expect(run.completed).toBe(index + 1);
      expect(run.status).toBe(index === 99 ? "FINISHED" : "RUNNING");
    }
  });

  it("rejects impossible counters and malformed event data", () => {
    for (const size of [-1, 0, 1, 2.5, 3, 102]) expect(() => initialRun(size)).toThrow();
    for (const [status, completed] of [
      ["QUEUED", 1],
      ["RUNNING", -1],
      ["RUNNING", 2],
      ["FINISHED", 1],
      ["FINISHED", 3],
    ])
      expect(runStateSchema.safeParse({ status, completed, total: 2 }).success).toBe(false);
    expect(() => transition(initialRun(2), pending(), { ...start, attemptId: "" })).toThrow();
    const active = started();
    expect(() =>
      transition(active.run, active.item, {
        ...resolve,
        response: { status: "RECEIVED", raw: "x".repeat(8193) },
      }),
    ).toThrow();
  });
});
