import { connectLocal } from "@casediff/adapters/firebase";
import { finishFixtureRun } from "@casediff/api";
import { identifierSchema } from "@casediff/contracts";

const [projectId, runId] = process.argv.slice(2);
if (
  process.argv.length !== 4 ||
  !projectId ||
  !runId ||
  !identifierSchema.safeParse(projectId).success ||
  !identifierSchema.safeParse(runId).success
) {
  throw new Error("Usage: npm run api:finish -- PROJECT_ID RUN_ID");
}

// This operator command targets the local demo only, even on a configured development machine.
process.env.GCLOUD_PROJECT = "demo-casediff";
process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const firebase = connectLocal();
try {
  await finishFixtureRun(firebase.db, projectId, runId);
  console.log(`Fixture complete · GET /api/v1/projects/${projectId}/runs/${runId}/report`);
} finally {
  await firebase.close();
}
