import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { loadFixture } from "@casediff/adapters";
import { evaluate } from "@casediff/core";

const usage = "Usage: npm run evaluate -- <directory> [--case ID ...] [--run-id ID] [--out FILE|-]";

/** @param {import("@casediff/core").EvaluationReport} report */
function printSummary(report) {
  const { suiteId, revision, totalCases, verdict, results, summary: s } = report;
  const counts = s.outcomes;
  console.log(`${verdict}  ${suiteId} (r${revision})  ${report.runId}`);
  console.log(
    `Cases: ${s.plannedCases}/${totalCases} planned, ${s.receivedPairs} pairs received, ${s.comparablePairs} comparable`,
  );
  console.log(
    s.evaluatedFields
      ? `Fields correct: A ${s.correctA}/${s.evaluatedFields}, B ${s.correctB}/${s.evaluatedFields}`
      : "Fields correct: unavailable (no comparable pairs)",
  );
  console.log(
    `Stable: ${counts.STABLE} | Regressions: ${counts.REGRESSION} | Improvements: ${counts.IMPROVEMENT} | Persistent errors: ${counts.PERSISTENT_ERROR}`,
  );
  console.log(
    `Cases with regressions: ${s.regressedCases} | Cases outside the plan: ${totalCases - s.plannedCases}`,
  );
  console.log(
    `Critical errors in B: ${s.candidateCriticalErrors} | Contract errors: ${s.contractErrors} | Operational errors: ${s.operationalErrors}`,
  );
  for (const result of results) {
    if (result.status === "UNAVAILABLE") {
      for (const issue of result.issues) {
        const path = issue.field === undefined ? "" : ` field=${JSON.stringify(issue.field)}`;
        console.log(
          `  ${result.caseId}  ${issue.side.toUpperCase()} ${issue.kind} ${issue.code}${path}`,
        );
      }
      for (const error of result.candidateCriticalErrors ?? []) {
        console.log(`  ${result.caseId}.${error.name}  CRITICAL ERROR IN B`);
      }
      continue;
    }
    for (const field of result.fields) {
      if (field.outcome === "STABLE") continue;
      const critical = field.critical && field.outcome !== "IMPROVEMENT";
      console.log(
        `  ${result.caseId}.${field.name}  ${field.outcome}${critical ? " (critical)" : ""}`,
      );
    }
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      case: { type: "string", multiple: true },
      "run-id": { type: "string" },
      out: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(usage);
  const [directory] = positionals;
  if (!directory || positionals.length !== 1 || values.out === "") throw new Error(usage);
  const fixture = await loadFixture(directory);
  const report = evaluate(fixture, {
    runId: values["run-id"] ?? randomUUID(),
    ...(values.case && { caseIds: values.case }),
  });
  if (values.out !== undefined) {
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (values.out === "-") {
      process.stdout.write(json);
      return;
    }
    await mkdir(dirname(values.out), { recursive: true });
    await writeFile(values.out, json, { flag: "wx" });
    console.log(`Report: ${values.out}`);
  }
  printSummary(report);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
