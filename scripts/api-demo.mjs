import { setTimeout as delay } from "node:timers/promises";
import { loadFixture } from "@casediff/adapters";
import { connectLocal } from "@casediff/adapters/firebase";
import { ControlledTaskQueue } from "@casediff/adapters/queue";
import { createApi, finishFixtureRun, startFixtureRun } from "@casediff/api";
import { reportSchema } from "@casediff/contracts";
import { preview, progress, project, receipt, savedReplay, version } from "@casediff/contracts/api";
import { publishRunTasks } from "@casediff/functions/dispatcher";

const firebase = connectLocal();
const api = await createApi(firebase);

async function main() {
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const url = "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo";
  const signedIn = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ returnSecureToken: true }),
  });
  if (!signedIn.ok) throw new Error("Could not create emulator account");
  const { idToken } = /** @type {{ idToken: string }} */ (await signedIn.json());
  /** @param {string} path @param {object} [body] @param {string} [key] */
  async function request(path, body, key) {
    const response = await fetch(`${address}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${idToken}`,
        ...(body && { "Content-Type": "application/json" }),
        ...(key && { "Idempotency-Key": key }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`${path} returned ${response.status}`);
    return response.json();
  }
  const { projectId } = project.parse(await request("/api/v1/projects", { name: "Local demo" }));
  const root = `/api/v1/projects/${projectId}`;
  const fixture = await loadFixture("examples/job-listings");
  const { versionId } = version.parse(await request(`${root}/suite-versions`, fixture));
  const options = { seed: 42, changedTags: ["geography", "currency"] };
  const config = { ...options, versionId, provider: "fixture", strategy: "full", budget: 48 };
  const { planHash, plan } = preview.parse(await request(`${root}/plans`, config));
  console.log(`Preview: ${plan.selected.length} pairs, ${plan.plannedCalls} reserved slots`);
  const confirm = async () =>
    receipt.parse(await request(`${root}/runs`, { ...config, planHash }, "demo-request"));
  const run = await confirm();
  if ((await confirm()).runId !== run.runId) throw new Error("Duplicate run");
  console.log(`Confirmed twice: one run ${run.runId}`);
  // A 202 receipt can arrive before the creation event reaches the dispatcher.
  const timeout = Date.now() + 45_000;
  let queued = progress.parse(await request(run.statusUrl));
  while (queued.tasksPrepared !== queued.total) {
    if (Date.now() >= timeout) throw new Error("Timed out waiting for the dispatchRun trigger");
    await delay(300);
    queued = progress.parse(await request(run.statusUrl));
  }
  console.log(`Dispatch: ${queued.tasksPrepared} tasks prepared, ${queued.modelCalls} model calls`);
  // Test transport independently of evaluation. Lose one acknowledgment and
  // replay the entire publication against the same queue.
  const queue = new ControlledTaskQueue();
  const publish = () => publishRunTasks(firebase.db, { projectId, runId: run.runId }, queue);
  const first = await publish();
  const repeat = await publish();
  if (first?.enqueued !== queued.total || repeat?.duplicates !== queued.total)
    throw new Error("Unexpected queue publication counts");
  console.log(`Queue: ${first.enqueued} accepted, ${repeat.duplicates} duplicates on replay`);
  const probe = queue.take();
  if (!probe) throw new Error("No task ready");
  probe.retry();
  let deliveries = 1;
  for (let tick = 0; queue.pending && tick <= queued.total; tick++) {
    for (let delivery = queue.take(); delivery; delivery = queue.take()) {
      delivery.ack();
      deliveries++;
    }
    queue.advanceBy(1000);
  }
  if (queue.pending || queue.inFlight || deliveries !== queued.total + 1)
    throw new Error("Unexpected delivery count");
  console.log(`Queue probe: ${deliveries} deliveries including 1 retry, 0 evaluations`);
  async function printProgress() {
    const { status, completed, total } = progress.parse(await request(run.statusUrl));
    console.log(`${status} · ${completed}/${total} items complete`);
  }
  await printProgress();
  // The stage 4.1 batch simulator still owns processing until the worker lands.
  await startFixtureRun(firebase.db, projectId, run.runId);
  await printProgress();
  await finishFixtureRun(firebase.db, projectId, run.runId);
  await printProgress();
  const report = reportSchema.parse(await request(`${run.statusUrl}/report`));
  const { result } = savedReplay.parse(
    await request(`${run.statusUrl}/replays`, { ...options, strategy: "risk", budget: 17 }),
  );
  console.log(
    `Full verdict: ${report.verdict} | risk replay: ${result.detection.found}/${result.detection.total} regressed cases found`,
  );
  console.log(
    `Missed: ${result.missed.map((row) => row.caseId).join(", ")} | new model calls: ${result.newCalls}`,
  );
}
try {
  await main();
} finally {
  await api.close();
  await firebase.close();
}
