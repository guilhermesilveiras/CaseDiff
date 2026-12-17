import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { error, info } from "firebase-functions/logger";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { dispatchCreatedRun } from "./dispatcher.js";

const app = initializeApp();

export const dispatchRun = onDocumentCreated(
  { document: "projects/{projectId}/runs/{runId}", retry: true },
  async (event) => {
    const { projectId, runId } = event.params;
    const outcome = await dispatchCreatedRun(getFirestore(app), { projectId, runId });
    const log = outcome === "INVALID" ? error : info;
    log("Run dispatch", { projectId, runId, eventId: event.id, outcome });
  },
);
