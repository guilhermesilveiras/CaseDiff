import { randomUUID } from "node:crypto";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

export type { DocumentReference, Firestore, Query, Transaction } from "firebase-admin/firestore";
export { FieldPath, Timestamp } from "firebase-admin/firestore";

/** Local entry points never fall back to an application default cloud project. */
export function connectLocal() {
  const projectId = "demo-casediff";
  if (
    process.env.GCLOUD_PROJECT !== projectId ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST !== "127.0.0.1:9099" ||
    process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8080"
  )
    throw new Error("Start both local emulators with npm run api or npm run test:api");
  const app = initializeApp({ projectId }, randomUUID());
  const auth = getAuth(app);
  const db = getFirestore(app);
  return {
    db,
    async verify(token: string) {
      const decoded = await auth.verifyIdToken(token);
      return decoded.uid;
    },
    async close() {
      await deleteApp(app);
    },
  };
}

export type Firebase = Pick<ReturnType<typeof connectLocal>, "verify" | "db">;
