import { createLocalWorkspaceProductStoreRegistry, createTestProductDirectory, testProductDatabase } from "./productDatabaseFixture";
import type { JsonObject } from "../../../shared/json";
import { workspaceControlFixture, workspaceFixture } from "./workspaceControlFixture";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createLocalEvaluations, type EvaluationDocumentSourceAccess } from "../localEvaluations";
import { createPostgresEvaluationActions } from "../postgresEvaluationActions";
import { createLocalExtractionQueue } from "../localExtractionQueue";

import { createWorkspaceCredentialVault } from "../workspaceModelConfiguration";

export const fields = [{ id: "total", name: "Total", description: "Invoice total", data_type: "number" as const }];

export const candidates = (count = 2, revision = 0) =>
  Array.from({ length: count }, (_, index) => ({
    id: "candidate" + index,
    revision,
    model: "model",
    pdf: false,
    structured: false,
    fields,
  }));

export function library(documents: Record<string, "ok" | "missing" | "too_large" | "unavailable"> = { evd_1: "ok" }) {
  const present = new Set(Object.keys(documents));
  let hold: Promise<void> | null = null;

  const access: EvaluationDocumentSourceAccess = {
    exists: async ({ workspaceId, documentId }) => workspaceId === "workspace" && present.has(documentId),
    async copyToTemporary({ workspaceId, documentId, destinationPath, maxBytes }) {
      if (hold) await hold;

      if (workspaceId !== "workspace" || !present.has(documentId)) return { ok: false, reason: "not_found" };

      const outcome = documents[documentId];

      if (outcome !== "ok") return { ok: false, reason: outcome };
      const bytes = new Uint8Array([7, 8, 9]);

      if (bytes.byteLength > maxBytes) return { ok: false, reason: "too_large" };
      await Bun.write(destinationPath, bytes);

      return { ok: true, mimeType: "image/png", size: bytes.byteLength, name: "saved.png" };
    },
  };

  return {
    access,
    remove: (id: string) => present.delete(id),
    holdCopies: (promise: Promise<void> | null) => {
      hold = promise;
    },
  };
}

export async function evaluationFixture(
  { actionIdleMs, extract, ...options }: Partial<Parameters<typeof createLocalEvaluations>[0]> & { actionIdleMs?: number } = {},
  { batch = false, sequentialQueue = false } = {},
) {
  const stateDirectory = await createTestProductDirectory("evaluation-test-", batch ? [] : ["workspace"]);
  const database = testProductDatabase(stateDirectory);

  if (batch) {
    await database.admin.run(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ('user', 'User', 'user@example.test', true)`);
    await database.admin.run(`INSERT INTO workspaces (id, name, created_at, created_by_user_id) VALUES ('workspace', 'Workspace', '', 'user')`);
  }

  const productStoreRegistry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  const lease = productStoreRegistry.acquire({ workspaceId: "workspace" })!;
  const vault = createWorkspaceCredentialVault();

  const configuration = {
    model_name: "model",
    gateway_url: "http://localhost:1234",
    sequential_calls: false,
    supports_pdf_input: false,
    supports_structured_output: false,
    credential_ciphertext: vault.encrypt("workspace", "private-credential"),
  };

  await lease.store.postgresModelConfiguration.put({ configuration, expectedRevision: null, updatedAt: new Date().toISOString() });

  let sequential = configuration.sequential_calls;

  const queue =
    options.queue ||
    createLocalExtractionQueue({
      maxConcurrent: 2,
      getWorkspaceMaxConcurrent: () =>
        sequentialQueue && sequential ? 1 : Number.MAX_SAFE_INTEGER,
    });

  const docs = library();
  let active = true;
  let calls = 0;

  const service = createLocalEvaluations({
    actions: createPostgresEvaluationActions(database, actionIdleMs),
    stateDirectory,
    productStoreRegistry,
    queue,
    maxSourceFileBytes: 10000,
    libraryDocuments: batch ? docs.access : undefined,
    auth: {
      getSession: async () => ({ id: "user", email: "user@example.test", name: "User", isActive: async () => active }),
      handler: async () => new Response(),
    },
    workspaceControl: workspaceControlFixture({
      getAcceptedWorkspaceContext: async ({ workspaceId }) =>
        workspaceId === "workspace" ? workspaceFixture({ id: "workspace" }) : null,
    }),
    extract: async (...args) => {
      calls++;

      return extract ? extract(...args) : [{ field_id: "total", status: "ok", answer: 12 }];
    },
    retryDelayMs: 0,
    deletionPollMs: batch ? 5 : undefined,
    ...options,
  });

  const body = (overrides: JsonObject) => ({
    id: crypto.randomUUID(),
    evaluationId: "evaluation",
    revision: 1,
    mode: "models",
    candidates: candidates(),
    ...overrides,
  });

  const headers = (id: string) => ({ "x-workspace-id": "workspace", "x-evaluation-submission": id });

  const submit = (overrides: JsonObject = {}, extraHeaders = {}, signal?: AbortSignal) => {
    const evaluation = body(overrides);
    const form = new FormData();
    form.append("document", new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), "sample.png");
    form.append("evaluation", JSON.stringify(evaluation));

    return service.handle(
      new Request("http://localhost/v1/evaluations/run", {
        method: "POST",
        body: form,
        headers: { ...headers(evaluation.id), ...extraHeaders },
        signal,
      }),
    );
  };

  const saved = (overrides: JsonObject = {}, documentId = "evd_1") => {
    const evaluation = body({ document: { kind: "saved", id: documentId }, ...overrides });

    return service.handle(
      new Request("http://localhost/v1/evaluations/run", {
        method: "POST",
        body: JSON.stringify(evaluation),
        headers: { ...headers(evaluation.id), "content-type": "application/json" },
      }),
    );
  };

  const createAction = async (revision = 1, evaluationId = "evaluation") =>
    service.handle(
      new Request("http://localhost/v1/evaluations/actions", {
        method: "POST",
        body: JSON.stringify({ evaluation_id: evaluationId, revision }),
        headers: { "x-workspace-id": "workspace", "content-type": "application/json" },
      }),
    );

  const releaseAction = (id: string) =>
    service.handle(
      new Request("http://localhost/v1/evaluations/actions/" + id, {
        method: "DELETE",
        headers: { "x-workspace-id": "workspace" },
      }),
    );

  const changeConfiguration = async (changes: JsonObject, expectedRevision = 1) => {
    const saved = await lease.store.postgresModelConfiguration.put({
      configuration: { ...configuration, ...changes },
      expectedRevision,
      updatedAt: new Date().toISOString(),
    });

    if (saved) sequential = saved.sequential_calls;

    return saved;
  };

  return {
    service,
    submit,
    lease,
    configuration,
    calls: () => calls,
    revoke: () => {
      active = false;
    },
    async [Symbol.asyncDispose]() {
      service.close();
      await queue.close();
      lease.release();
    },
    saved,
    createAction,
    releaseAction,
    changeConfiguration,
    docs,
    vault,
    queue,
    stateDirectory,
    files: () => readdirSync(join(stateDirectory, "scratch", "active", "evaluations")),
  };
}
