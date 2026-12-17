import type { DocumentReference, Firebase } from "@casediff/adapters/firebase";
import { fixtureSchema, limits, reportSchema } from "@casediff/contracts";
import * as schema from "@casediff/contracts/api";
import { InsufficientBudget } from "@casediff/core";
import swagger from "@fastify/swagger";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { confirmRun, getReport, previewPlan, saveReplay } from "./runs.js";
import {
  ApiError,
  createProject,
  importVersion,
  list,
  ownedProject,
  projectInfo,
  readVersion,
  required,
  runInfo,
  versionInfo,
} from "./storage.js";

export { finishFixtureRun, startFixtureRun } from "./simulator.js";

declare module "fastify" {
  interface FastifyRequest {
    uid: string;
    project: DocumentReference | null;
  }
}

function authorized(req: FastifyRequest) {
  if (!req.project) throw new ApiError(404, "NOT_FOUND");
  return req.project;
}

const errors = {
  401: schema.failure,
  404: schema.failure,
  409: schema.failure,
  413: schema.failure,
  422: schema.failure,
};

export async function createApi(firebase: Firebase): Promise<FastifyInstance> {
  const app = Fastify({ bodyLimit: limits.importBytes, logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "CaseDiff API", version: "1.0.0" },
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "Firebase ID token" },
        },
      },
      security: [{ bearerAuth: [] }],
    },
    transform: jsonSchemaTransform,
  });
  app.get("/openapi.json", { schema: { hide: true } }, async () => app.swagger());
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof ApiError) return reply.status(error.status).send({ error: error.code });
    if (error instanceof InsufficientBudget)
      return reply
        .status(422)
        .send({ error: "INSUFFICIENT_BUDGET", requiredCalls: error.requiredCalls });
    if (error instanceof Error && "statusCode" in error) {
      if (error.statusCode === 413) return reply.status(413).send({ error: "BODY_TOO_LARGE" });
      if (error.statusCode === 400 || error.statusCode === 415)
        return reply.status(422).send({ error: "INVALID_REQUEST" });
    }
    req.log.error({ requestId: req.id, event: "api_error" });
    return reply.status(500).send({ error: "INTERNAL_ERROR" });
  });
  await app.register(
    async (scope) => {
      const api = scope.withTypeProvider<ZodTypeProvider>();
      api.decorateRequest("uid", "");
      api.decorateRequest("project", null);
      api.addHook("onRequest", async (req, reply) => {
        reply.header("cache-control", "private, no-store");
        const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1];
        if (!token) throw new ApiError(401, "UNAUTHENTICATED");
        try {
          req.uid = await firebase.verify(token);
        } catch {
          throw new ApiError(401, "UNAUTHENTICATED");
        }
        // Authorize before inspecting the body or looking up a key, run or version.
        const params = req.params as Record<string, string>;
        if (params.projectId !== undefined) {
          const result = schema.projectPath.safeParse({ projectId: params.projectId });
          if (!result.success) throw new ApiError(422, "INVALID_REQUEST");
          req.project = await ownedProject(firebase.db, result.data.projectId, req.uid);
        }
      });

      api.post(
        "/projects",
        {
          schema: {
            summary: "Create a private project",
            body: schema.projectInput,
            response: { 201: schema.project, ...errors },
          },
        },
        async (req, reply) =>
          reply.code(201).send(await createProject(firebase.db, req.uid, req.body.name)),
      );

      api.get(
        "/projects",
        {
          schema: {
            summary: "List my projects",
            querystring: schema.pagination,
            response: { 200: schema.page(schema.project), ...errors },
          },
        },
        async (req) =>
          list(
            firebase.db.collection("projects").where("ownerUid", "==", req.uid),
            req.query,
            projectInfo,
          ),
      );

      const root = "/projects/:projectId";
      const versions = `${root}/suite-versions`;
      api.post(
        versions,
        {
          schema: {
            summary: "Import a suite and its recorded responses atomically",
            params: schema.projectPath,
            body: fixtureSchema,
            response: { 201: schema.version, ...errors },
          },
        },
        async (req, reply) => reply.code(201).send(await importVersion(authorized(req), req.body)),
      );
      api.get(
        versions,
        {
          schema: {
            summary: "List immutable suite versions",
            params: schema.projectPath,
            querystring: schema.pagination,
            response: { 200: schema.page(schema.version), ...errors },
          },
        },
        async (req) => list(authorized(req).collection("suiteVersions"), req.query, versionInfo),
      );
      api.get(
        `${versions}/:versionId`,
        {
          schema: {
            summary: "Inspect a version and its cases",
            params: schema.versionPath,
            response: { 200: schema.details, ...errors },
          },
        },
        async (req) => readVersion(authorized(req), req.params.versionId),
      );
      api.post(
        `${root}/plans`,
        {
          schema: {
            summary: "Preview a budgeted plan without starting a run",
            params: schema.projectPath,
            body: schema.configuration,
            response: { 200: schema.preview, ...errors },
          },
        },
        async (req) => previewPlan(authorized(req), req.body),
      );

      const runs = `${root}/runs`;
      api.post(
        runs,
        {
          schema: {
            summary: "Confirm a preview once per project and Idempotency-Key",
            params: schema.projectPath,
            headers: schema.requestHeaders,
            body: schema.confirmation,
            response: { 202: schema.receipt, ...errors },
          },
        },
        async (req, reply) => {
          const receipt = await confirmRun(
            authorized(req),
            req.headers["idempotency-key"],
            req.body,
          );
          return reply.header("location", receipt.statusUrl).code(202).send(receipt);
        },
      );
      api.get(
        runs,
        {
          schema: {
            summary: "List runs, optionally filtered by version",
            params: schema.projectPath,
            querystring: schema.runQuery,
            response: { 200: schema.page(schema.progress), ...errors },
          },
        },
        async (req) => {
          const view = authorized(req).collection("runs");
          const query = req.query.versionId
            ? view.where("versionId", "==", req.query.versionId)
            : view;
          return list(query, req.query, runInfo);
        },
      );
      const run = `${runs}/:runId`;
      api.get(
        run,
        {
          schema: {
            summary: "Read dispatch count, processing status and usage",
            params: schema.runPath,
            response: { 200: schema.progress, ...errors },
          },
        },
        async (req) =>
          runInfo(await required(authorized(req).collection("runs").doc(req.params.runId))),
      );
      api.get(
        `${run}/report`,
        {
          schema: {
            summary: "Rebuild a completed evaluation",
            params: schema.runPath,
            response: { 200: reportSchema, ...errors },
          },
        },
        async (req) => getReport(authorized(req), req.params.runId),
      );
      api.post(
        `${run}/replays`,
        {
          schema: {
            summary: "Replay a comparable full run with no history",
            params: schema.runPath,
            body: schema.selection,
            response: { 201: schema.savedReplay, ...errors },
          },
        },
        async (req, reply) =>
          reply.code(201).send(await saveReplay(authorized(req), req.params.runId, req.body)),
      );
      api.get(
        `${run}/replays/:replayId`,
        {
          schema: {
            summary: "Read a saved replay",
            params: schema.replayPath,
            response: { 200: schema.savedReplay, ...errors },
          },
        },
        async (req) => {
          const parent = authorized(req).collection("runs").doc(req.params.runId);
          return schema.savedReplay.parse(
            await required(parent.collection("replays").doc(req.params.replayId)),
          );
        },
      );
    },
    { prefix: "/api/v1" },
  );
  return app;
}
