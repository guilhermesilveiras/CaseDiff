import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { readDocument } from "@casediff/adapters";
import { costsSchema, reportSchema } from "@casediff/contracts";
import { createPlan, historyFromReport, planningMetadata, replay } from "@casediff/core";
import { output, readSuite, recordedReference } from "./io.mjs";

/** @param {import("@casediff/core").SelectionPlan} plan */
function printPlan(plan) {
  const { suiteId, revision, strategy, seed, selected, totalCases } = plan;
  console.log(`${suiteId} r${revision} | ${strategy} v${plan.policyVersion} | seed ${seed}`);
  console.log(
    `Tags: ${plan.changedTags.join(", ") || "none"} | history: ${plan.historyRunId ?? "none"}`,
  );
  console.log(
    `Cases: ${selected.length}/${totalCases} | calls: ${plan.plannedCalls}/${plan.budget} | unused: ${plan.unusedCalls}`,
  );
  for (const { caseId, reason, matchedTags } of selected) {
    const detail = reason === "TAGS" ? ` (${matchedTags.join(", ")})` : "";
    console.log(`  ${caseId}  ${reason}${detail}`);
  }
}

/** @param {import("@casediff/core").Replay} result */
function printReplay(result) {
  const { plan, verdict, detection, optionalDetection, missed, cost } = result;
  printPlan(plan);
  console.log(
    `${verdict} | reference ${result.referenceRunId} | coverage ${(100 * result.coverage).toFixed(1)}%`,
  );
  console.log(
    `Regressed cases found: ${ratio(detection)} | optional only: ${ratio(optionalDetection)}`,
  );
  console.log(`Avoidable calls: ${result.avoidableCalls} | new calls: ${result.newCalls}`);
  console.log(
    cost
      ? `Cost in micro-USD (${cost.source}): selected ${cost.selectedMicrosUsd ?? "unknown"}, full ${cost.fullMicrosUsd ?? "unknown"}`
      : "Cost: unknown",
  );
  console.log(`Missed regressed cases: ${missed.length}`);
  for (const row of missed) {
    const fields = row.fields.map((f) => f.name + (f.critical ? " (critical)" : ""));
    console.log(`  ${row.caseId}  ${fields.join(", ")}`);
  }
}

/** @param {import("@casediff/core").Replay["detection"]} counts */
function ratio({ found, total }) {
  return total ? `${found}/${total}` : "n/a";
}

/** @param {string | undefined} value @param {string} name */
function integer(value, name) {
  if (value === undefined || !/^\d+$/.test(value)) throw new Error(`Expected integer --${name}`);
  return Number(value);
}

/** @param {string} path */
async function readReport(path) {
  return reportSchema.parse(await readDocument(path));
}

async function main() {
  const mode = process.argv[2];
  if (mode !== "plan" && mode !== "replay") throw new Error("Expected plan or replay");
  const usage =
    `Usage: npm run ${mode} -- <directory> --budget CALLS [--strategy risk|random|full] [--seed N] [--tag TAG ...] [--history FILE] [--out FILE|-]` +
    (mode === "replay" ? " [--reference FILE] [--costs FILE]" : "");
  const { positionals, values } = parseArgs({
    args: process.argv.slice(3),
    allowPositionals: true,
    options: {
      budget: { type: "string" },
      strategy: { type: "string" },
      seed: { type: "string" },
      tag: { type: "string", multiple: true },
      history: { type: "string" },
      reference: { type: "string" },
      costs: { type: "string" },
      out: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(usage);
  const [directory] = positionals;
  const { strategy, history, reference, costs, out } = values;
  if (
    !directory ||
    positionals.length !== 1 ||
    out === "" ||
    history === "" ||
    reference === "" ||
    costs === ""
  )
    throw new Error(usage);
  if (mode === "plan" && (reference || costs)) throw new Error(usage);
  if (strategy !== undefined && strategy !== "risk" && strategy !== "random" && strategy !== "full")
    throw new Error(usage);
  if (history && strategy && strategy !== "risk") throw new Error("Only risk uses history");
  if (history && reference && resolve(history) === resolve(reference))
    throw new Error("Current run cannot be used as its own history");
  const options = {
    budget: integer(values.budget, "budget"),
    seed: integer(values.seed ?? "1", "seed"),
    changedTags: values.tag ?? [],
  };
  const suite = await readSuite(directory);
  const prior = history ? historyFromReport(suite, await readReport(history)) : undefined;
  const metadata = planningMetadata(suite);
  if (mode === "plan") {
    const plan = createPlan(metadata, { ...options, strategy: strategy ?? "risk" }, prior);
    return output(out, plan, () => printPlan(plan));
  }
  /** @type {import("@casediff/core").Strategy[]} */
  const strategies = strategy ? [strategy] : ["risk", "random"];
  const plans = strategies.map((method) =>
    createPlan(metadata, { ...options, strategy: method }, prior),
  );
  const report = reference
    ? await readReport(reference)
    : await recordedReference(directory, suite);
  const prices = costs ? costsSchema.parse(await readDocument(costs)) : undefined;
  const replays = plans.map((plan) => replay(suite, plan, report, prices));
  await output(out, { replays }, () => replays.forEach(printReplay));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
