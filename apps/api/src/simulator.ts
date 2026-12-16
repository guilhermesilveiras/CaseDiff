import { type Firestore, Timestamp } from "@casediff/adapters/firebase";
import { recordingsSchema } from "@casediff/contracts";
import { plan as planSchema } from "@casediff/contracts/api";
import { historyFromReport } from "@casediff/core";
import { historyRef, score, sides } from "./runs.js";
import { ApiError, readVersion, required } from "./storage.js";

/** Local test harness only. This operation is never exposed over HTTP. */
export async function finishFixtureRun(db: Firestore, projectId: string, runId: string) {
  if (
    process.env.GCLOUD_PROJECT !== "demo-casediff" ||
    process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8080"
  )
    throw new Error("Fixture completion requires the CaseDiff emulator");
  const project = db.collection("projects").doc(projectId);
  const run = project.collection("runs").doc(runId);
  const data = await required(run);
  if (data.provider !== "fixture") throw new ApiError(409, "NOT_A_FIXTURE");
  const version = await readVersion(project, data.versionId);
  const plan = planSchema.parse(data.plan);
  const recordings = project
    .collection("suiteVersions")
    .doc(version.versionId)
    .collection("recordings");
  const docs = await db.getAll(...plan.selected.map(({ caseId }) => recordings.doc(caseId)));
  const pairs = recordingsSchema.shape.pairs.parse(docs.map((doc) => doc.data()));
  const report = score(version, runId, pairs);
  const eligible = plan.strategy === "full" && report.summary.comparablePairs === plan.totalCases;
  await db.runTransaction(async (tx) => {
    const current = await tx.get(run);
    if (current.get("status") === "FINISHED") return;
    if (current.get("status") !== "QUEUED") throw new ApiError(409, "ALREADY_STARTED");
    for (const pair of pairs) {
      for (const side of sides) {
        const response = pair[side];
        tx.update(
          run.collection("items").doc(`${pair.caseId}-${side}`),
          response.status === "RECEIVED"
            ? { status: response.status, output: response.raw }
            : { status: response.status, errorCode: response.code },
        );
      }
    }
    tx.update(run, {
      status: "FINISHED",
      completed: plan.plannedCalls,
      eligible,
      finishedAt: Timestamp.now(),
    });
    if (eligible)
      tx.set(historyRef(project, version.versionId), historyFromReport(version.suite, report));
  });
}
