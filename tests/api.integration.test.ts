import { loadFixture } from "@casediff/adapters";
import { connectLocal, Timestamp } from "@casediff/adapters/firebase";
import { ControlledTaskQueue } from "@casediff/adapters/queue";
import { createApi, finishFixtureRun, startFixtureRun } from "@casediff/api";
import { dispatchTaskSchema } from "@casediff/contracts";
import { evaluate, itemId } from "@casediff/core";
import { dispatchCreatedRun, publishRunTasks } from "@casediff/functions/dispatcher";
import { afterAll, beforeAll, expect, it } from "vitest";

const firebase = connectLocal();
const app = await createApi(firebase);
const fixture = await loadFixture("examples/job-listings");
let owner: string;
let visitor: string;

async function signIn() {
  const result = await fetch(
    "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"returnSecureToken":true}',
    },
  );
  expect(result.ok).toBe(true);
  return ((await result.json()) as { idToken: string }).idToken;
}
beforeAll(async () => {
  owner = await signIn();
  visitor = await signIn();
});
afterAll(async () => {
  await app.close();
  await firebase.close();
});

async function request(path: string, status: number, body?: object, key?: string, token = owner) {
  const response = await app.inject({
    method: body ? "POST" : "GET",
    url: `/api/v1${path}`,
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(key && { "idempotency-key": key }),
    },
    ...(body && { payload: body }),
  });
  expect(response.statusCode, `${path} ${response.body.slice(0, 250)}`).toBe(status);
  expect(response.headers["cache-control"]).toBe("private, no-store");
  return response.json();
}

async function setup(input = fixture) {
  const { projectId } = await request("/projects", 201, { name: "Demo" });
  const path = `/projects/${projectId}`;
  const { versionId } = await request(`${path}/suite-versions`, 201, input);
  const config = {
    versionId,
    provider: "fixture",
    strategy: "full",
    budget: input.suite.cases.length * 2,
    seed: 42,
    changedTags: [],
  };
  const { planHash } = await request(`${path}/plans`, 200, config);
  return { projectId, path, config, confirmed: { ...config, planHash } };
}

it("publishes the versioned OpenAPI contract and protects data before parsing input", async () => {
  const spec = (await app.inject({ url: "/openapi.json" })).json();
  expect(spec.openapi).toBe("3.1.0");
  expect(spec.components.securitySchemes.bearerAuth.scheme).toBe("bearer");
  expect(spec.paths["/api/v1/projects/{projectId}/runs"].post.responses["202"]).toBeDefined();
  expect(spec.paths["/api/v1/projects/{projectId}/runs"].post.parameters).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: "idempotency-key", required: true })]),
  );
  await request("/projects", 401, {}, undefined, "");
  await request("/projects", 401, undefined, undefined, "invalid");
  await request("/projects", 422, { name: "Demo", ownerUid: "forged" });
  await request("/projects?cursor=invalid", 422);
  await request("/projects", 413, { name: "x".repeat(512 * 1024) });
});

it("automatically dispatches the frozen selection after confirmation and deduplicates redelivery", async () => {
  const { projectId, path, config } = await setup();
  const options = {
    ...config,
    strategy: "risk",
    budget: 17,
    changedTags: ["geography", "currency"],
  };
  const { plan, planHash } = await request(`${path}/plans`, 200, options);
  const runs = firebase.db.doc(`projects/${projectId}`).collection("runs");
  expect((await runs.get()).empty).toBe(true);
  const { runId } = await request(`${path}/runs`, 202, { ...options, planHash }, "event");
  const run = runs.doc(runId);
  const outbox = run.collection("dispatches");

  // No direct dispatcher call here. Only the Functions emulator can deliver this event.
  await expect
    .poll(async () => (await outbox.get()).size, { timeout: 45000, interval: 300 })
    .toBe(16);
  const tasks = await outbox.get();
  const expected = plan.selected.flatMap(({ caseId }: { caseId: string }) =>
    ["a", "b"].map((side) => ({ projectId, runId, caseId, side })),
  );
  expect(tasks.docs.map((doc) => doc.data())).toEqual(expect.arrayContaining(expected));
  for (const doc of tasks.docs) {
    const task = dispatchTaskSchema.parse(doc.data());
    expect(doc.id).toBe(itemId(task));
  }
  const current = await request(`${path}/runs/${runId}`, 200);
  expect(current).toMatchObject({
    status: "QUEUED",
    tasksPrepared: 16,
    completed: 0,
    modelCalls: 0,
  });
  expect(
    (await run.collection("items").get()).docs.every((d) => d.get("status") === "PENDING"),
  ).toBe(true);
  const retry = () => dispatchCreatedRun(firebase.db, { projectId, runId });
  expect(await Promise.all([retry(), retry()])).toEqual(["DUPLICATE", "DUPLICATE"]);
  const reread = await outbox.get();
  expect(reread.docs.map((d) => d.updateTime)).toEqual(tasks.docs.map((d) => d.updateTime));
  const queue = new ControlledTaskQueue();
  const publish = () => publishRunTasks(firebase.db, { projectId, runId }, queue);
  expect(await publish()).toEqual({ enqueued: 16, duplicates: 0 });
  expect(await publish()).toEqual({ enqueued: 0, duplicates: 16 });
  expect(queue.pending).toBe(16);
  expect(await request(`${path}/runs/${runId}`, 200)).toEqual(current);
}, 60000);

// Live triggers see an expired run. The injected clock lets these tests control redelivery.
async function controlledDispatch() {
  const { projectId, path, config } = await setup();
  const { plan } = await request(`${path}/plans`, 200, { ...config, strategy: "risk", budget: 8 });
  const ref = firebase.db.doc(`projects/${projectId}`).collection("runs").doc();
  const id = { projectId, runId: ref.id };
  const deliver = () => dispatchCreatedRun(firebase.db, id, () => 999);
  const batch = firebase.db.batch();
  batch.create(ref, {
    runId: ref.id,
    status: "QUEUED",
    completed: 0,
    total: 8,
    plannedCalls: 8,
    plan,
    tasksPrepared: 0,
    deadline: Timestamp.fromMillis(1000),
  });
  for (const { caseId } of plan.selected) {
    for (const side of ["a", "b"]) {
      batch.create(ref.collection("items").doc(`${caseId}-${side}`), {
        caseId,
        side,
        status: "PENDING",
      });
    }
  }
  await batch.commit();
  return { ref, id, deliver };
}

it("rechecks current state and commits once when two deliveries race", async () => {
  const { ref, id, deliver } = await controlledDispatch();
  expect(await dispatchCreatedRun(firebase.db, { ...id, runId: "missing" })).toBe("MISSING");
  expect(await dispatchCreatedRun(firebase.db, id, () => 1000)).toBe("EXPIRED");
  const outbox = ref.collection("dispatches");
  expect((await outbox.get()).empty).toBe(true);
  const deliveries = await Promise.all([deliver(), deliver()]);
  expect(deliveries.sort()).toEqual(["DUPLICATE", "PREPARED"]);
  expect((await outbox.get()).size).toBe(8);
  expect((await ref.get()).get("tasksPrepared")).toBe(8);
  await ref.update({ status: "RUNNING" });
  expect(await deliver()).toBe("INACTIVE");
  await ref.update({ status: "FINISHED", completed: 8 });
  expect(await deliver()).toBe("INACTIVE");
}, 40000);

it("leaves no partial outbox when a stored item disagrees with the plan", async () => {
  const { ref, deliver } = await controlledDispatch();
  const last = (await ref.collection("items").get()).docs.at(-1);
  if (!last) throw new Error("Missing item");
  await last.ref.update({ status: "STARTED", attemptId: "prior" });
  expect(await deliver()).toBe("INVALID");
  expect((await ref.collection("dispatches").get()).empty).toBe(true);
  expect((await ref.get()).get("tasksPrepared")).toBe(0);
}, 30000);

it("replays publication after an ambiguous failure even if processing has started", async () => {
  const { ref, id, deliver } = await controlledDispatch();
  const queue = new ControlledTaskQueue();
  const publish = () => publishRunTasks(firebase.db, id, queue, () => 999);
  expect(await publish()).toBeNull();
  await deliver();
  const droppedResponse = publishRunTasks(
    firebase.db,
    id,
    {
      async enqueue(task) {
        const result = await queue.enqueue(task);
        if (queue.pending === 3) throw new Error("Lost response");
        return result;
      },
    },
    () => 999,
  );
  await expect(droppedResponse).rejects.toThrow("Lost response");
  expect(queue.pending).toBe(3);
  await ref.update({ status: "RUNNING" });
  expect(await publish()).toEqual({ enqueued: 5, duplicates: 3 });
  expect(queue.pending).toBe(8);
  expect(await publishRunTasks(firebase.db, id, queue, () => 1000)).toBeNull();
  await ref.update({ status: "FINISHED", completed: 8 });
  expect(await publish()).toBeNull();
}, 30000);

it("validates the entire outbox before publishing even the first task", async () => {
  const { ref, id, deliver } = await controlledDispatch();
  await deliver();
  const queue = new ControlledTaskQueue();
  const publish = () => publishRunTasks(firebase.db, id, queue, () => 999);
  const last = (await ref.collection("dispatches").get()).docs.at(-1);
  if (!last) throw new Error("Missing dispatch");
  await last.ref.update({ projectId: "unrelated" });
  await expect(publish()).rejects.toThrow(/outbox/i);
  await last.ref.delete();
  await expect(publish()).rejects.toThrow(/outbox/i);
  expect(queue.pending).toBe(0);
}, 30000);

it("isolates owners on every nested route and denies direct client access", async () => {
  const { projectId, path, config, confirmed } = await setup();
  const { runId } = await request(`${path}/runs`, 202, confirmed, "start");
  const routes: [string, object?][] = [
    ["/suite-versions"],
    ["/suite-versions", fixture],
    [`/suite-versions/${config.versionId}`],
    ["/plans", config],
    ["/runs", confirmed],
    ["/runs"],
    [`/runs/${runId}`],
    [`/runs/${runId}/report`],
    [`/runs/${runId}/replays`, {}],
    [`/runs/${runId}/replays/secret`],
  ];
  for (const [route, body] of routes) {
    expect(await request(path + route, 404, body, "start", visitor)).toEqual({
      error: "NOT_FOUND",
    });
  }
  expect((await request("/projects", 200, undefined, undefined, visitor)).items).toEqual([]);
  for (const method of ["GET", "PATCH"]) {
    const url = `http://127.0.0.1:8080/v1/projects/demo-casediff/databases/(default)/documents/projects/${projectId}`;
    const response = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${owner}`, "Content-Type": "application/json" },
      ...(method === "PATCH" && { body: '{"fields":{}}' }),
    });
    expect(response.status).toBe(403);
  }
}, 30000);

it("commits a single run and two pending items per selected case across concurrent retries", async () => {
  const { projectId, path, confirmed, config } = await setup();
  await request(`${path}/plans`, 422, { ...config, strategy: "risk", budget: 7 });
  await request(`${path}/plans`, 422, { ...config, provider: "gemini" });
  await request(`${path}/runs`, 422, confirmed);
  await request(`${path}/runs`, 409, { ...confirmed, seed: 2 }, "wrong-preview");
  const start = () => request(`${path}/runs`, 202, confirmed, "same-key");
  const [a, b] = await Promise.all([start(), start()]);
  expect(a).toEqual(b);
  expect(a.statusUrl).toBe(`/api/v1${path}/runs/${a.runId}`);
  const collection = firebase.db.doc(`projects/${projectId}`).collection("runs");
  expect((await collection.get()).size).toBe(1);
  const items = await collection.doc(a.runId).collection("items").get();
  expect(items.size).toBe(48);
  expect(items.docs.every((doc) => doc.get("status") === "PENDING")).toBe(true);
  await request(`${path}/runs`, 409, { ...confirmed, budget: 49 }, "same-key");
  expect(await request(`${path}/runs/${a.runId}`, 200)).toMatchObject({
    status: "QUEUED",
    completed: 0,
    total: 48,
  });
  await request(`${path}/runs/${a.runId}/report`, 409);
}, 40000);

it("persists the intermediate states and resumes the same fixture attempts only once", async () => {
  const { projectId, path, confirmed } = await setup();
  const { runId } = await request(`${path}/runs`, 202, confirmed, "resume");
  const url = `${path}/runs/${runId}`;
  const ref = firebase.db.doc(`projects/${projectId}/runs/${runId}`);
  const items = async () => (await ref.collection("items").get()).docs.map((doc) => doc.data());
  await startFixtureRun(firebase.db, projectId, runId);
  expect(await request(url, 200)).toMatchObject({
    status: "RUNNING",
    completed: 0,
    eligible: false,
  });
  await request(`${url}/report`, 409);
  const active = await items();
  expect(active.every((row) => row.status === "STARTED" && row.attemptId)).toBe(true);
  expect(new Set(active.map((row) => row.attemptId)).size).toBe(48);
  await startFixtureRun(firebase.db, projectId, runId);
  expect(await items()).toEqual(active);
  const finish = () => finishFixtureRun(firebase.db, projectId, runId);
  await Promise.all([finish(), finish()]);
  const closed = await items();
  expect(closed.map((row) => row.attemptId)).toEqual(active.map((row) => row.attemptId));
  expect(closed.every((row) => row.status === "RECEIVED")).toBe(true);
  expect(await request(url, 200)).toMatchObject({
    status: "FINISHED",
    completed: 48,
    eligible: true,
  });
  const updated = (await ref.get()).updateTime;
  await finish();
  expect((await ref.get()).updateTime).toEqual(updated);
}, 40000);

it.each(["QUEUED", "RUNNING"])(
  "expires a %s run at the deadline without inventing evidence",
  async (phase) => {
    const { projectId, path, confirmed } = await setup();
    const { runId } = await request(`${path}/runs`, 202, confirmed, "expired");
    const ref = firebase.db.doc(`projects/${projectId}/runs/${runId}`);
    const deadline = (await ref.get()).get("deadline").toMillis();
    if (phase === "RUNNING")
      await startFixtureRun(firebase.db, projectId, runId, () => deadline - 1);
    await finishFixtureRun(firebase.db, projectId, runId, () => deadline);
    const url = `${path}/runs/${runId}`;
    expect(await request(url, 200)).toMatchObject({
      status: "FINISHED",
      completed: 48,
      eligible: false,
      modelCalls: 0,
    });
    const expected = phase === "QUEUED" ? "ERROR" : "UNKNOWN";
    const items = await ref.collection("items").get();
    expect(
      items.docs.every(
        (doc) =>
          doc.get("status") === expected &&
          doc.get("errorCode") === "DEADLINE_EXCEEDED" &&
          doc.get("output") === undefined,
      ),
    ).toBe(true);
    await finishFixtureRun(firebase.db, projectId, runId);
    expect(await request(`${url}/report`, 200)).toMatchObject({
      verdict: "INCONCLUSIVE",
      summary: { operationalErrors: 48, comparablePairs: 0 },
    });
  },
  30000,
);

it("keeps a malformed reply as received and leaves the verdict to the evaluator", async () => {
  const input = structuredClone(fixture);
  const [first] = input.recordings.pairs;
  if (!first) throw new Error("Missing pair");
  first.b = { status: "RECEIVED", raw: "not JSON" };
  const { projectId, path, confirmed } = await setup(input);
  const { runId } = await request(`${path}/runs`, 202, confirmed, "malformed");
  await finishFixtureRun(firebase.db, projectId, runId);
  const item = await firebase.db
    .doc(`projects/${projectId}/runs/${runId}/items/${first.caseId}-b`)
    .get();
  expect(item.data()).toMatchObject({ status: "RECEIVED", output: "not JSON" });
  expect(await request(`${path}/runs/${runId}`, 200)).toMatchObject({
    status: "FINISHED",
    eligible: false,
  });
  expect(await request(`${path}/runs/${runId}/report`, 200)).toMatchObject({
    verdict: "BLOCK",
    summary: { contractErrors: 1, operationalErrors: 0 },
  });
}, 30000);

it("rolls back the whole fixture batch if an attempt no longer belongs to the simulator", async () => {
  const { projectId, path, confirmed } = await setup();
  const { runId } = await request(`${path}/runs`, 202, confirmed, "stale");
  await startFixtureRun(firebase.db, projectId, runId);
  const run = firebase.db.doc(`projects/${projectId}/runs/${runId}`);
  const items = run.collection("items");
  const last = (await items.get()).docs.at(-1);
  if (!last) throw new Error("Missing items");
  await last.ref.update({ attemptId: "someone-else" });
  await expect(finishFixtureRun(firebase.db, projectId, runId)).rejects.toThrow(
    "INCONSISTENT_FIXTURE",
  );
  expect((await items.get()).docs.every((doc) => doc.get("status") === "STARTED")).toBe(true);
  expect((await run.get()).data()).toMatchObject({
    status: "RUNNING",
    completed: 0,
    eligible: false,
  });
}, 30000);

it("discards results that reach the deadline between the two transactions", async () => {
  const { projectId, path, confirmed, config } = await setup();
  const { runId } = await request(`${path}/runs`, 202, confirmed, "late");
  const ref = firebase.db.doc(`projects/${projectId}/runs/${runId}`);
  const deadline = (await ref.get()).get("deadline").toMillis();
  let now = deadline - 1;
  await finishFixtureRun(firebase.db, projectId, runId, () => now++);
  const report = await request(`${path}/runs/${runId}/report`, 200);
  expect(report.verdict).toBe("INCONCLUSIVE");
  expect(report.summary.operationalErrors).toBe(48);
  const next = await request(`${path}/plans`, 200, { ...config, strategy: "risk" });
  expect(next.plan.historyRunId).toBeNull();
}, 30000);

it("rechecks a new confirmation against history while preserving a previous receipt", async () => {
  const { projectId, path, confirmed, config } = await setup();
  const risk = { ...config, strategy: "risk", budget: 17, changedTags: ["geography"] };
  const old = await request(`${path}/plans`, 200, risk);
  const body = { ...risk, planHash: old.planHash };
  const selected = await request(`${path}/runs`, 202, body, "previous");
  const fresh = await request(`${path}/runs`, 202, confirmed, "reference");
  await finishFixtureRun(firebase.db, projectId, fresh.runId);
  expect(await request(`${path}/runs`, 202, body, "previous")).toEqual(selected);
  await request(`${path}/runs`, 409, body, "new");
  const next = await request(`${path}/plans`, 200, risk);
  expect(next.plan.historyRunId).toBe(fresh.runId);
  expect(next.planHash).not.toBe(old.planHash);
  await finishFixtureRun(firebase.db, projectId, selected.runId);
  const partial = `${path}/runs/${selected.runId}`;
  expect((await request(`${partial}/report`, 200)).summary.plannedCases).toBe(8);
  await request(`${partial}/replays`, 409, {
    strategy: "risk",
    seed: 1,
    budget: 12,
    changedTags: [],
  });
}, 30000);

it("keeps versions immutable and reproduces an old report and replay after a revision", async () => {
  const { projectId, path, config, confirmed } = await setup();
  const versions = `${path}/suite-versions`;
  const { runId } = await request(`${path}/runs`, 202, confirmed, "first");
  const run = `${path}/runs/${runId}`;
  await finishFixtureRun(firebase.db, projectId, runId);
  const report = await request(`${run}/report`, 200);
  expect(report).toEqual(evaluate(fixture, { runId }));
  const options = {
    budget: 17,
    seed: 42,
    strategy: "risk",
    changedTags: ["geography", "currency"],
  };
  const saved = await request(`${run}/replays`, 201, options);
  expect(saved.result).toMatchObject({
    newCalls: 0,
    detection: { found: 3, total: 5 },
    plan: { historyRunId: null },
  });
  const copy = structuredClone(fixture);
  copy.suite.name = "Changed";
  await request(versions, 409, copy);
  copy.suite.revision++;
  await request(versions, 422, copy);
  copy.recordings.revision++;
  await request(versions, 201, copy);
  expect((await request(`${versions}/${config.versionId}`, 200)).suite).toEqual(fixture.suite);
  const page = await request(`${versions}?limit=1`, 200);
  const more = await request(`${versions}?limit=1&cursor=${page.nextCursor}`, 200);
  expect(more.items[0].versionId).toBe(config.versionId);
  expect(more.nextCursor).toBeNull();
  expect(await request(`${run}/report`, 200)).toEqual(report);
  expect(await request(`${run}/replays/${saved.replayId}`, 200)).toEqual(saved);
  expect((await request(`${path}/runs?versionId=${config.versionId}`, 200)).items).toHaveLength(1);
}, 30000);

it("does not promote a full run with missing evidence into history or replay", async () => {
  const incomplete = structuredClone(fixture);
  const [first] = incomplete.recordings.pairs;
  if (!first) throw new Error("Missing pair");
  first.b = { status: "UNKNOWN", code: "TIMEOUT" };
  const { projectId, path, config, confirmed } = await setup(incomplete);
  const { runId } = await request(`${path}/runs`, 202, confirmed, "incomplete");
  await finishFixtureRun(firebase.db, projectId, runId);
  const run = `${path}/runs/${runId}`;
  expect(await request(run, 200)).toMatchObject({
    status: "FINISHED",
    eligible: false,
    modelCalls: 0,
  });
  expect((await request(`${run}/report`, 200)).summary.operationalErrors).toBe(1);
  const options = { strategy: "risk", seed: 42, budget: 17, changedTags: [] };
  await request(`${run}/replays`, 409, options);
  const preview = await request(`${path}/plans`, 200, { ...config, ...options });
  expect(preview.plan.historyRunId).toBeNull();
}, 30000);

it("handles 100 items and reconstructs the report from a second server instance", async () => {
  const maximum = structuredClone(fixture);
  const [item] = maximum.suite.cases;
  const [pair] = maximum.recordings.pairs;
  if (!item || !pair) throw new Error("Missing cases");
  maximum.suite.cases = Array.from({ length: 50 }, (_, i) => ({ ...item, id: `case-${i}` }));
  maximum.recordings.pairs = maximum.suite.cases.map(({ id }) => ({ ...pair, caseId: id }));
  const { projectId, path, confirmed } = await setup(maximum);
  const { runId, statusUrl } = await request(`${path}/runs`, 202, confirmed, "maximum");
  const run = firebase.db.doc(`projects/${projectId}/runs/${runId}`);
  await expect
    .poll(async () => (await run.get()).get("tasksPrepared"), { timeout: 20000, interval: 300 })
    .toBe(100);
  expect((await run.collection("dispatches").get()).size).toBe(100);
  const queue = new ControlledTaskQueue();
  expect(await publishRunTasks(firebase.db, { projectId, runId }, queue)).toEqual({
    enqueued: 100,
    duplicates: 0,
  });
  expect(queue.pending).toBe(100);
  await finishFixtureRun(firebase.db, projectId, runId);
  await finishFixtureRun(firebase.db, projectId, runId);
  expect(await request(`${path}/runs/${runId}`, 200)).toMatchObject({
    completed: 100,
    total: 100,
    eligible: true,
    status: "FINISHED",
  });
  const second = await createApi(firebase);
  try {
    const response = await second.inject({
      method: "GET",
      url: `${statusUrl}/report`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(evaluate(maximum, { runId }));
  } finally {
    await second.close();
  }
}, 30000);

it("binds a preview to the project and scopes idempotency keys independently", async () => {
  const first = await setup();
  const second = await setup();
  expect(first.confirmed.planHash).not.toBe(second.confirmed.planHash);
  await request(`${second.path}/runs`, 409, first.confirmed, "shared");
  const one = await request(`${first.path}/runs`, 202, first.confirmed, "shared");
  const two = await request(`${second.path}/runs`, 202, second.confirmed, "shared");
  expect(one.runId).not.toBe(two.runId);
  await request(`${second.path}/runs/${one.runId}`, 404);
  expect(
    await request(
      `${first.path}/runs`,
      202,
      Object.fromEntries(Object.entries(first.confirmed).reverse()),
      "shared",
    ),
  ).toEqual(one);
}, 30000);
