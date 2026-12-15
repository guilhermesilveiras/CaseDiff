import type { CaseResult, Report, Summary } from "@casediff/contracts";

export function decide(
  results: CaseResult[],
  totalCases: number,
): {
  verdict: Report["verdict"];
  summary: Summary;
} {
  const summary: Summary = {
    plannedCases: results.length,
    receivedPairs: 0,
    comparablePairs: 0,
    regressedCases: 0,
    evaluatedFields: 0,
    correctA: 0,
    correctB: 0,
    outcomes: { STABLE: 0, REGRESSION: 0, IMPROVEMENT: 0, PERSISTENT_ERROR: 0 },
    candidateCriticalErrors: 0,
    contractErrors: 0,
    operationalErrors: 0,
  };
  let invalidCandidate = false;
  for (const result of results) {
    if (result.status === "UNAVAILABLE") {
      let receivedBoth = true;
      for (const issue of result.issues) {
        if (issue.kind === "CONTRACT") {
          summary.contractErrors++;
          if (issue.side === "b") invalidCandidate = true;
        } else {
          summary.operationalErrors++;
          receivedBoth = false;
        }
      }
      if (receivedBoth) summary.receivedPairs++;
      summary.candidateCriticalErrors += result.candidateCriticalErrors?.length ?? 0;
      continue;
    }
    summary.receivedPairs++;
    summary.comparablePairs++;
    summary.evaluatedFields += result.fields.length;
    if (result.fields.some((field) => field.outcome === "REGRESSION")) summary.regressedCases++;
    for (const { outcome, critical } of result.fields) {
      summary.outcomes[outcome]++;
      if (critical && (outcome === "REGRESSION" || outcome === "PERSISTENT_ERROR")) {
        summary.candidateCriticalErrors++;
      }
    }
  }
  const { STABLE, REGRESSION, IMPROVEMENT } = summary.outcomes;
  summary.correctA = STABLE + REGRESSION;
  summary.correctB = STABLE + IMPROVEMENT;

  // Decide after collecting all evidence, including failures after a blocker.
  if (invalidCandidate || summary.candidateCriticalErrors > 0) return { verdict: "BLOCK", summary };
  if (summary.comparablePairs < summary.plannedCases) return { verdict: "INCONCLUSIVE", summary };
  if (REGRESSION > 0 || summary.plannedCases < totalCases) return { verdict: "REVIEW", summary };
  return { verdict: "PASS", summary };
}
