import { type DocumentReference, Timestamp } from "@casediff/adapters/firebase";
import { type Fixture, recordingsSchema } from "@casediff/contracts";
import {
  type Configuration,
  type Confirmation,
  type Preview,
  plan as planSchema,
  type Selection,
  savedReplay,
} from "@casediff/contracts/api";
import { createPlan, evaluate, type History, planningMetadata, replay } from "@casediff/core";
import { ApiError, digest, readVersion, required, runInfo } from "./storage.js";

type Version = Awaited<ReturnType<typeof readVersion>>;
const evaluatorVersion = 1;
export const sides = ["a", "b"] as const;

// A single transactional pointer avoids scanning past runs at confirmation time.
export function historyRef(project: DocumentReference, versionId: string) {
  return project.collection("history").doc(digest([versionId, "fixture", evaluatorVersion]));
}

function buildPreview(
  project: DocumentReference,
  version: Version,
  options: Configuration,
  prior?: History,
) {
  const plan = createPlan(planningMetadata(version.suite), options, prior);
  const { versionId, prompts, contentHash } = version;
  const data = { versionId, prompts, provider: options.provider, evaluatorVersion, plan } as const;
  return { ...data, planHash: digest({ projectId: project.id, contentHash, ...data }) };
}

export async function previewPlan(
  project: DocumentReference,
  config: Configuration,
): Promise<Preview> {
  const version = await readVersion(project, config.versionId);
  const prior =
    config.strategy === "risk"
      ? ((await historyRef(project, config.versionId).get()).data() as History | undefined)
      : undefined;
  return buildPreview(project, version, config, prior);
}

function receipt(project: DocumentReference, runId: string) {
  return { runId, statusUrl: `/api/v1/projects/${project.id}/runs/${runId}` };
}

export async function confirmRun(project: DocumentReference, key: string, input: Confirmation) {
  const request = project.collection("requests").doc(digest(key));
  const requestHash = digest(input);
  const run = project.collection("runs").doc();
  const existing = (data: Record<string, unknown>) => {
    if (data.requestHash !== requestHash || typeof data.runId !== "string")
      throw new ApiError(409, "KEY_REUSED");
    return receipt(project, data.runId);
  };
  // An accepted request keeps its receipt even if the rankings have changed.
  const known = (await request.get()).data();
  if (known) return existing(known);
  const version = await readVersion(project, input.versionId);
  return project.firestore.runTransaction(async (tx) => {
    const winner = (await tx.get(request)).data();
    if (winner) return existing(winner);
    const prior =
      input.strategy === "risk"
        ? ((await tx.get(historyRef(project, input.versionId))).data() as History | undefined)
        : undefined;
    const preview = buildPreview(project, version, input, prior);
    if (preview.planHash !== input.planHash) throw new ApiError(409, "STALE_PLAN");

    const createdAt = Timestamp.now();
    const { plan } = preview;
    tx.create(request, { requestHash, runId: run.id, createdAt });
    tx.create(run, {
      ...preview,
      runId: run.id,
      createdAt,
      status: "QUEUED",
      eligible: false,
      historyRunId: plan.historyRunId,
      total: plan.plannedCalls,
      completed: 0,
      plannedCalls: plan.plannedCalls,
      modelCalls: 0,
      costMicrosUsd: null,
      deadline: Timestamp.fromMillis(createdAt.toMillis() + 40 * 60_000),
      nextCheckAt: createdAt,
    });
    for (const { caseId } of plan.selected) {
      for (const side of sides) {
        tx.create(run.collection("items").doc(`${caseId}-${side}`), {
          caseId,
          side,
          status: "PENDING",
        });
      }
    }
    return receipt(project, run.id);
  });
}

export function score(version: Version, runId: string, pairs: Fixture["recordings"]["pairs"]) {
  const { suite, prompts } = version;
  const recordings = recordingsSchema.parse({
    formatVersion: 1,
    suiteId: suite.suiteId,
    revision: suite.revision,
    prompts,
    pairs,
  });
  return evaluate({ suite, recordings }, { runId, caseIds: pairs.map((pair) => pair.caseId) });
}

async function finishedRun(project: DocumentReference, runId: string) {
  const run = project.collection("runs").doc(runId);
  const data = await required(run);
  const info = runInfo(data);
  if (info.status !== "FINISHED") throw new ApiError(409, "RUN_NOT_FINISHED");
  if (data.evaluatorVersion !== evaluatorVersion) throw new ApiError(409, "UNSUPPORTED_EVALUATOR");
  const version = await readVersion(project, info.versionId);
  const plan = planSchema.parse(data.plan);
  return { run, info, version, plan };
}

async function evidence({ run, info, version, plan }: Awaited<ReturnType<typeof finishedRun>>) {
  const { docs } = await run.collection("items").get();
  const items = new Map(docs.map((doc) => [doc.id, doc.data()]));
  function sideResult(caseId: string, side: "a" | "b") {
    const item = items.get(`${caseId}-${side}`);
    if (!item || item.caseId !== caseId || item.side !== side) throw new Error("Missing run item");
    return item.status === "RECEIVED"
      ? { status: item.status, raw: item.output }
      : { status: item.status, code: item.errorCode };
  }
  const pairs = plan.selected.map(({ caseId }) => ({
    caseId,
    a: sideResult(caseId, "a"),
    b: sideResult(caseId, "b"),
  }));
  return score(version, info.runId, pairs);
}

export async function getReport(project: DocumentReference, runId: string) {
  return evidence(await finishedRun(project, runId));
}

export async function saveReplay(project: DocumentReference, runId: string, options: Selection) {
  const source = await finishedRun(project, runId);
  if (!source.info.eligible || source.plan.strategy !== "full")
    throw new ApiError(409, "INELIGIBLE_REFERENCE");
  const { suite } = source.version;
  // Cold-start replay. Today's history could include the reference itself.
  const plan = createPlan(planningMetadata(suite), options);
  const report = await evidence(source);
  const ref = source.run.collection("replays").doc();
  const saved = savedReplay.parse({
    replayId: ref.id,
    createdAt: new Date().toISOString(),
    result: replay(suite, plan, report),
  });
  await ref.create(saved);
  return saved;
}
