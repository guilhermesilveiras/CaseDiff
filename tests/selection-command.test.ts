import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFixture } from "@casediff/adapters";
import { evaluate } from "@casediff/core";
import { expect, it } from "vitest";

const jobs = "examples/job-listings";
const settings = ["--budget", "17", "--tag", "geography", "--tag", "currency", "--seed", "42"];

function run(...args: string[]) {
  return spawnSync(process.execPath, ["scripts/selection.mjs", ...args, "--out", "-"], {
    encoding: "utf8",
  });
}

it("plans without recordings, checks feasibility first and can replay a saved report", async () => {
  const temp = await mkdtemp(join(tmpdir(), "casediff-planning-"));
  try {
    await copyFile(join(jobs, "suite.json"), join(temp, "suite.json"));
    const plan = run("plan", temp, ...settings);
    expect(plan.status).toBe(0);
    const parsed = JSON.parse(plan.stdout);
    expect(parsed).toMatchObject({ strategy: "risk", plannedCalls: 16, unusedCalls: 1 });
    const rejected = run("replay", temp, "--budget", "7");
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("need 8 calls");
    const report = evaluate(await loadFixture(jobs), { runId: "test-reference" });
    const file = join(temp, "report.json");
    await writeFile(file, JSON.stringify(report));
    const saved = run("replay", temp, ...settings, "--reference", file);
    expect(saved.status).toBe(0);
    expect(JSON.parse(saved.stdout).replays).toMatchObject([
      { referenceRunId: report.runId, plan: parsed, newCalls: 0, avoidableCalls: 32 },
      { plan: { strategy: "random", plannedCalls: 16, seed: 42 }, newCalls: 0 },
    ]);
    expect(run("replay", temp, ...settings, "--reference", file, "--history", file).status).toBe(1);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("runs the full control using only recordings", () => {
  const full = run("replay", jobs, "--strategy", "full", "--budget", "48");
  expect(full.status).toBe(0);
  expect(JSON.parse(full.stdout).replays).toMatchObject([
    { detection: { found: 5, total: 5, rate: 1 }, missed: [], avoidableCalls: 0, cost: null },
  ]);
});

it("sums simulated pair prices separately from the call budget", () => {
  const result = run(
    "replay",
    "examples/meeting-notes",
    "--strategy",
    "risk",
    "--budget",
    "12",
    "--tag",
    "correction",
    "--tag",
    "dates",
    "--seed",
    "42",
    "--costs",
    "docs/costs.example.json",
  );
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).replays).toMatchObject([
    {
      coverage: 0.5,
      detection: { found: 1, total: 3 },
      cost: { source: "SIMULATED", selectedMicrosUsd: 1550, fullMicrosUsd: 2600 },
      missed: [{ caseId: "draft-count" }, { caseId: "reverse-order" }],
    },
  ]);
});

it.each([
  ["--strategy", "unknown"],
  ["--budget", "5.3"],
  ["--seed", "1e2"],
  ["--costs", "missing.json"],
])("rejects invalid planning flags %s %s", (flag, value) => {
  const result = run("plan", jobs, ...settings, flag, value);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
});

it("covers both examples and every seed in the benchmark", () => {
  const command = spawnSync(process.execPath, ["scripts/benchmark.mjs", "--out", "-"], {
    encoding: "utf8",
  });
  expect(command.status).toBe(0);
  const result = JSON.parse(command.stdout);
  expect(result.suites).toHaveLength(2);
  for (const suite of result.suites) {
    expect(suite.budgets.map((row: { percent: number }) => row.percent)).toEqual([25, 50, 75, 100]);
    const half = suite.budgets[1].strategies;
    const expected = suite.suiteId === "job-listings" ? [4, 3] : [1, 2];
    expect([half[0].detection.median, half[1].detection.median]).toEqual(expected);
    for (const row of suite.budgets) {
      expect(row.strategies).toHaveLength(2);
      for (const strategy of row.strategies) {
        expect(strategy.trials.map((trial: { seed: number }) => trial.seed)).toEqual(
          Array.from({ length: 20 }, (_, i) => i + 1),
        );
        if (row.percent === 100) expect(strategy.detection.min).toBe(strategy.detection.total);
      }
    }
  }
});
