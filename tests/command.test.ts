import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportSchema } from "@casediff/contracts";
import { expect, it } from "vitest";

function run(...args: string[]) {
  return spawnSync(
    process.execPath,
    ["scripts/evaluate.mjs", "examples/job-listings", "--run-id", "command-test", ...args],
    { encoding: "utf8" },
  );
}

it("emits JSON alone on stdout, including a blocking verdict", () => {
  const command = run("--case", "canada-only", "--out", "-");
  expect(command.status).toBe(0);
  const report = reportSchema.parse(JSON.parse(command.stdout));
  expect(report.verdict).toBe("BLOCK");
  expect(report.summary?.plannedCases).toBe(1);
});

it("writes a report once and protects an existing file", async () => {
  const temp = await mkdtemp(join(tmpdir(), "casediff-export-"));
  try {
    const path = join(temp, "local runs", "result.json");
    const command = run("--case", "global", "--case", "on-site", "--out", path);
    expect(command.status).toBe(0);
    expect(command.stdout).toContain("REVIEW");
    const saved = await readFile(path, "utf8");
    const report = reportSchema.parse(JSON.parse(saved));
    expect(report.results.map((item) => item.caseId)).toEqual(["global", "on-site"]);
    expect(run("--out", path).status).toBe(1);
    expect(await readFile(path, "utf8")).toBe(saved);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("returns an execution error for an unknown ID", () => {
  const command = run("--case", "never-existed", "--out", "-");
  expect(command.status).toBe(1);
  expect(command.stdout).toBe("");
  expect(command.stderr).toContain("Unknown case ID");
});
