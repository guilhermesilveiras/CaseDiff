import { createHash } from "node:crypto";
import {
  type DocumentReference,
  FieldPath,
  type Firestore,
  type Query,
  Timestamp,
} from "@casediff/adapters/firebase";
import { type Fixture, identifierSchema, recordingsSchema, suiteSchema } from "@casediff/contracts";
import { type PageQuery, progress, project, version } from "@casediff/contracts/api";
import { z } from "zod";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

// Object order is irrelevant to JSON requests. Array order remains significant.
export function digest(value: unknown) {
  const canonical = JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
  return createHash("sha256").update(canonical).digest("hex");
}

export async function ownedProject(db: Firestore, projectId: string, uid: string) {
  const ref = db.collection("projects").doc(projectId);
  const snapshot = await ref.get();
  if (!snapshot.exists || snapshot.get("ownerUid") !== uid) throw new ApiError(404, "NOT_FOUND");
  return ref;
}

export async function required(ref: DocumentReference) {
  const data = (await ref.get()).data();
  if (!data) throw new ApiError(404, "NOT_FOUND");
  return data;
}

const cursorShape = z.tuple([
  z.int().nonnegative().max(253402300799),
  z.int().min(0).max(999999999),
  identifierSchema,
]);

/**
 * Include the document ID as a tie-breaker for equal timestamps. Every cursor is
 * applied to a query already scoped to the requesting owner or project.
 */
export async function list<T>(
  query: Query,
  { cursor, limit }: PageQuery,
  select: (data: Record<string, unknown>) => T,
) {
  let ordered = query.orderBy("createdAt", "desc").orderBy(FieldPath.documentId(), "desc");
  if (cursor) {
    try {
      const [seconds, nanos, id] = cursorShape.parse(
        JSON.parse(Buffer.from(cursor, "base64url").toString()),
      );
      ordered = ordered.startAfter(new Timestamp(seconds, nanos), id);
    } catch {
      throw new ApiError(422, "INVALID_CURSOR");
    }
  }
  const { docs } = await ordered.limit(limit + 1).get();
  const rows = docs.slice(0, limit);
  const last = rows.at(-1);
  let nextCursor: string | null = null;
  if (last && docs.length > limit) {
    const time: Timestamp = last.get("createdAt");
    nextCursor = Buffer.from(JSON.stringify([time.seconds, time.nanoseconds, last.id])).toString(
      "base64url",
    );
  }
  return { items: rows.map((row) => select(row.data())), nextCursor };
}

function publicData(data: Record<string, unknown>) {
  return {
    ...data,
    createdAt: z.instanceof(Timestamp).parse(data.createdAt).toDate().toISOString(),
  };
}
export const projectInfo = (data: Record<string, unknown>) =>
  project.strip().parse(publicData(data));
export const versionInfo = (data: Record<string, unknown>) =>
  version.strip().parse(publicData(data));
export const runInfo = (data: Record<string, unknown>) => progress.strip().parse(publicData(data));

export async function createProject(db: Firestore, uid: string, name: string) {
  const ref = db.collection("projects").doc();
  const data = { projectId: ref.id, name, ownerUid: uid, createdAt: Timestamp.now() };
  await ref.create(data);
  return projectInfo(data);
}

export async function importVersion(parent: DocumentReference, input: Fixture) {
  const { suite, recordings } = input;
  const { cases, ...definition } = suite;
  const ref = parent.collection("suiteVersions").doc(digest([suite.suiteId, suite.revision]));
  const metadata = {
    ...definition,
    versionId: ref.id,
    caseCount: cases.length,
    contentHash: digest(input),
    prompts: recordings.prompts,
    createdAt: Timestamp.now(),
  };
  const batch = parent.firestore.batch();
  batch.create(ref, metadata);
  for (const [position, item] of cases.entries()) {
    batch.create(ref.collection("cases").doc(item.id), { ...item, position });
  }
  // The planner never needs access to recorded replies.
  for (const pair of recordings.pairs)
    batch.create(ref.collection("recordings").doc(pair.caseId), pair);
  try {
    await batch.commit();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 6)
      throw new ApiError(409, "REVISION_EXISTS");
    throw error;
  }
  return versionInfo(metadata);
}

export async function readVersion(parent: DocumentReference, versionId: string) {
  const ref = parent.collection("suiteVersions").doc(versionId);
  const data = await required(ref);
  const rows = await ref.collection("cases").orderBy("position").get();
  const cases = rows.docs.map((row) => {
    const { position: _position, ...item } = row.data();
    return item;
  });
  if (cases.length !== data.caseCount) throw new Error("Incomplete suite");
  const { suiteId, revision, name, schema, formatVersion } = data;
  const suite = suiteSchema.parse({ suiteId, revision, name, schema, formatVersion, cases });
  return {
    ...versionInfo(data),
    suite,
    prompts: recordingsSchema.shape.prompts.parse(data.prompts),
  };
}
