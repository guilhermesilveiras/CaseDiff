import { parseArgs } from "node:util";
import {
  createPlan,
  InsufficientBudget,
  planningMetadata,
  policyVersion,
  replay,
} from "@casediff/core";
import { output, readSuite, recordedReference } from "./io.mjs";

const scenarios = [
  { directory: "examples/job-listings", changedTags: ["geography", "currency"] },
  { directory: "examples/meeting-notes", changedTags: ["correction", "dates"] },
];
const seeds = Array.from({ length: 20 }, (_, i) => i + 1);
const percentages = [25, 50, 75, 100];
/** @type {("risk" | "random")[]} */
const strategies = ["risk", "random"];

/** @param {import("@casediff/core").Replay["detection"][]} counts */
function distribution(counts) {
  const sorted = counts.map((item) => item.found).sort((a, b) => a - b);
  const total = counts[0]?.total;
  const lower = sorted[Math.floor((sorted.length - 1) / 2)];
  const upper = sorted[Math.floor(sorted.length / 2)];
  if (total === undefined || lower === undefined || upper === undefined)
    throw new Error("Expected a nonempty sample");
  const median = (lower + upper) / 2;
  return {
    total,
    min: sorted[0],
    median,
    max: sorted.at(-1),
    medianRate: total ? median / total : null,
  };
}

/** @param {typeof scenarios[number]} scenario */
async function experiment({ directory, changedTags }) {
  const suite = await readSuite(directory);
  const metadata = planningMetadata(suite);
  const totalCases = metadata.cases.length;
  const grid = percentages.map((percent) => {
    const budget = 2 * Math.floor((percent * totalCases) / 100);
    try {
      const groups = strategies.map((strategy) => ({
        strategy,
        plans: seeds.map((seed) => createPlan(metadata, { budget, seed, strategy, changedTags })),
      }));
      return { percent, budget, groups };
    } catch (error) {
      if (!(error instanceof InsufficientBudget)) throw error;
      return { percent, budget, requiredCalls: error.requiredCalls };
    }
  });

  const reference = await recordedReference(directory, suite);
  const budgets = grid.map(({ percent, budget, groups, requiredCalls }) => {
    if (!groups) return { percent, budget, status: "INFEASIBLE", requiredCalls };
    const results = groups.map(({ strategy, plans }) => {
      const runs = plans.map((plan) => replay(suite, plan, reference));
      if (percent === 100 && runs.some((run) => run.missed.length > 0))
        throw new Error("Full coverage must recover every regression");
      return {
        strategy,
        detection: distribution(runs.map((run) => run.detection)),
        optionalDetection: distribution(runs.map((run) => run.optionalDetection)),
        trials: runs.map(({ plan, detection, optionalDetection, missed }) => ({
          seed: plan.seed,
          selected: plan.selected.map((item) => item.caseId),
          found: detection.found,
          optionalFound: optionalDetection.found,
          missed: missed.map((item) => item.caseId),
        })),
      };
    });
    return {
      percent,
      budget,
      status: "SCORED",
      coverage: budget / (2 * totalCases),
      avoidableCalls: 2 * totalCases - budget,
      strategies: results,
    };
  });
  return {
    suiteId: suite.suiteId,
    revision: suite.revision,
    referenceRunId: reference.runId,
    totalCases,
    changedTags,
    historyRunId: null,
    cost: null,
    contractErrors: reference.summary.contractErrors,
    operationalErrors: reference.summary.operationalErrors,
    budgets,
  };
}

/** @param {ReturnType<typeof distribution>} counts */
function format({ min, median, max, total }) {
  return total ? `${median}/${total} [${min}..${max}]` : "n/a";
}

/** @param {Awaited<ReturnType<typeof experiment>>} suite */
function print(suite) {
  console.log(`${suite.suiteId} r${suite.revision} | tags: ${suite.changedTags.join(", ")}`);
  for (const row of suite.budgets) {
    const label = `${row.percent}% (${row.budget} calls)`;
    if (!row.strategies) {
      console.log(`${label} INFEASIBLE: need ${row.requiredCalls} calls`);
      continue;
    }
    for (const group of row.strategies) {
      console.log(
        `${label} ${group.strategy} | all ${format(group.detection)} | optional ${format(group.optionalDetection)} | avoidable calls: ${row.avoidableCalls}`,
      );
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  if (values.out === "") throw new Error("Expected --out FILE|-");
  const suites = await Promise.all(scenarios.map(experiment));
  await output(values.out, { formatVersion: 1, policyVersion, seeds, newCalls: 0, suites }, () => {
    console.log("Synthetic replay | seeds 1-20 | no history | zero new calls | costs unknown");
    console.log("Regressed cases found: median/total [min..max]");
    suites.forEach(print);
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
