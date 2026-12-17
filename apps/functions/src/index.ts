import { firebaseQueue } from "@casediff/adapters/queue";
import type { DispatchTask } from "@casediff/contracts";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getFunctions } from "firebase-admin/functions";
import { error, info } from "firebase-functions/logger";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { dispatchCreatedRun, InvalidOutbox, publishRunTasks } from "./dispatcher.js";

const app = initializeApp();

export const dispatchRun = onDocumentCreated(
  { document: "projects/{projectId}/runs/{runId}", retry: true },
  async (event) => {
    const { projectId, runId } = event.params;
    const db = getFirestore(app);
    const scope = { projectId, runId };
    const outcome = await dispatchCreatedRun(db, scope);
    const log = outcome === "INVALID" ? error : info;
    const context = { ...scope, eventId: event.id, outcome };
    log("Run dispatch", context);

    // Local drivers own their controlled queues. Enable cloud publication only once
    // the target function and queue exist. A retry can observe a RUNNING run.
    if (process.env.FUNCTIONS_EMULATOR === "true" || process.env.CASEDIFF_TASK_QUEUE !== "firebase")
      return;
    if (outcome !== "PREPARED" && outcome !== "DUPLICATE" && outcome !== "INACTIVE") return;
    const queue = firebaseQueue(getFunctions(app).taskQueue<DispatchTask>("evaluateSide"));
    try {
      const result = await publishRunTasks(db, scope, queue);
      if (result) info("Task publication", { ...context, ...result });
    } catch (err) {
      if (!(err instanceof InvalidOutbox)) throw err;
      error("Invalid dispatch outbox", context);
    }
  },
);
