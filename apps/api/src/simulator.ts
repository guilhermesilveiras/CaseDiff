import { type Firestore, Timestamp } from "@casediff/adapters/firebase";
import { itemStateSchema, recordingsSchema, runStateSchema, sides } from "@casediff/contracts";
import { plan as planSchema, versionPath } from "@casediff/contracts/api";
import {
  type ExecutionEvent,
  type History,
  historyFromReport,
  type ItemResponse,
  itemId,
  transition,
} from "@casediff/core";
import { historyRef, score } from "./runs.js";
import { ApiError, digest, readVersion } from "./storage.js";

type Clock = () => number;
type Completion = {
  responses: Map<string, ItemResponse>;
  history: History | null;
};

function fixtureRun(db: Firestore, projectId: string, runId: string) {
  if (
    process.env.GCLOUD_PROJECT !== "demo-casediff" ||
    process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8080"
  )
    throw new Error("Fixture completion requires the CaseDiff emulator");
  const project = db.collection("projects").doc(projectId);
  return { project, run: project.collection("runs").doc(runId) };
}

// The local simulator processes all selected items in lockstep. Only this
// harness uses a deterministic attempt ID, one per immutable recorded side.
async function applyPhase(
  { project, run }: ReturnType<typeof fixtureRun>,
  clock: Clock,
  completion?: Completion,
) {
  return run.firestore.runTransaction(async (tx) => {
    const data = (await tx.get(run)).data();
    if (!data) throw new ApiError(404, "NOT_FOUND");
    if (data.provider !== "fixture") throw new ApiError(409, "NOT_A_FIXTURE");
    let state = runStateSchema.parse(data);
    if (state.status === "FINISHED") return;
    const now = Timestamp.fromMillis(clock());
    const expired = now.toMillis() >= data.deadline.toMillis();
    const plan = planSchema.parse(data.plan);
    const source = { plan, versionId: versionPath.shape.versionId.parse(data.versionId) };
    if (!expired && !completion && state.status === "RUNNING") return source;

    const { docs } = await tx.get(run.collection("items"));
    const expected = new Set(
      plan.selected.flatMap(({ caseId }) => sides.map((side) => itemId({ caseId, side }))),
    );
    if (docs.length !== state.total || expected.size !== state.total || state.completed !== 0)
      throw new ApiError(409, "INCONSISTENT_FIXTURE");
    const expectedStatus = state.status === "QUEUED" ? "PENDING" : "STARTED";
    for (const doc of docs) {
      const item = itemStateSchema.parse(doc.data());
      const attemptId = digest(["fixture", run.path, doc.id]);
      if (
        !expected.has(doc.id) ||
        doc.id !== itemId(item) ||
        item.status !== expectedStatus ||
        (item.status === "STARTED" && item.attemptId !== attemptId)
      )
        throw new ApiError(409, "INCONSISTENT_FIXTURE");
      let event: ExecutionEvent;
      if (expired) event = { type: "EXPIRE" };
      else if (!completion) event = { type: "START", attemptId };
      else {
        const response = completion.responses.get(doc.id);
        if (!response) throw new ApiError(409, "MISSING_RECORDING");
        event = { type: "COMPLETE", attemptId, response };
      }
      const next = transition(state, item, event);
      if (!next.applied) throw new ApiError(409, "INCONSISTENT_FIXTURE");
      state = next.run;
      tx.update(doc.ref, next.item);
    }

    if (state.status === "FINISHED") {
      const history = expired ? null : completion?.history;
      tx.update(run, { ...state, eligible: Boolean(history), finishedAt: now });
      if (history) tx.set(historyRef(project, source.versionId), history);
      return;
    }
    tx.update(run, { ...state, startedAt: now });
    return source;
  });
}

/** Expose the intermediate state for local demonstrations and tests only. */
export async function startFixtureRun(
  db: Firestore,
  projectId: string,
  runId: string,
  clock: Clock = Date.now,
) {
  await applyPhase(fixtureRun(db, projectId, runId), clock);
}

/** Resume an interrupted fixture without opening another attempt. */
export async function finishFixtureRun(
  db: Firestore,
  projectId: string,
  runId: string,
  clock: Clock = Date.now,
) {
  const refs = fixtureRun(db, projectId, runId);
  const source = await applyPhase(refs, clock);
  if (!source) return;
  const { plan, versionId } = source;
  const { project } = refs;
  const version = await readVersion(project, versionId);
  const recordings = project
    .collection("suiteVersions")
    .doc(version.versionId)
    .collection("recordings");
  const docs = await db.getAll(...plan.selected.map(({ caseId }) => recordings.doc(caseId)));
  const pairs = recordingsSchema.shape.pairs.parse(docs.map((doc) => doc.data()));
  const report = score(version, runId, pairs);
  const eligible = plan.strategy === "full" && report.summary.comparablePairs === plan.totalCases;
  const responses = new Map<string, ItemResponse>();
  for (const pair of pairs) {
    for (const side of sides) responses.set(itemId({ caseId: pair.caseId, side }), pair[side]);
  }
  await applyPhase(refs, clock, {
    responses,
    history: eligible ? historyFromReport(version.suite, report) : null,
  });
}
