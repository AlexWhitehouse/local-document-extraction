import { createLocalWorkspaceProductStoreRegistry, createTestProductDirectory, testProductDatabase } from "./productDatabaseFixture";
import { createLocalApplication } from "./productRuntimeFixture";
import { readJobAdmission, readObjectResponse } from "./responseFixture";
import { workspaceControlFixture, workspaceFixture } from "./workspaceControlFixture";
import { expect } from "bun:test";
import { PDFDocument } from "pdf-lib";
import { isJsonObject, isString, type JsonObject } from "../../../shared/json";
import type { S3SourceStorageConfiguration } from "../localConfiguration";
import { createLocalRetainedSourceObjects } from "../localRetainedSourceObjectRouting";
import { createTestSourceStorage } from "./installationSourceFilesFixture";
import { createLocalSourceObjectCleanup } from "../localSourceObjectCleanup";
import { createLocalSourceObjectManifest } from "../localSourceObjectManifest";
import { createLocalSourceStorageDestinations } from "../localSourceStorageDestinations";
import type { LocalWorkspace } from "../localWorkspaceControl";
import { createS3SourceObjectStore, probeS3SourceStorage, SourceObjectUnavailableError } from "../s3SourceObjectStore";
import { startFakeS3Server } from "./fakeS3Server";
import { configureTestWorkspace } from "./workspaceModelFixture";
import { createWorkspaceCredentialVault } from "../workspaceModelConfiguration";
import { createWorkspaceSourceStorageHttp } from "../workspaceSourceStorageHttp";
import { createEvaluationDocumentStore } from "../localEvaluationDocumentStore";
import { createLocalRetainedOriginals } from "../localRetainedOriginals";
import { bindPostgresWorkspace } from "../postgresConnection";
import { createLocalSourceObjectMoves } from "../localSourceObjectMoves";
import { createWorkspaceSourceObjectMoveHttp } from "../workspaceSourceObjectMoveHttp";
import { onFixtureTestFinished } from "./fixtureTest";

export const WORKSPACE_ID = "workspace_a";

export function fakeBucket() {
  const s3 = startFakeS3Server();
  onFixtureTestFinished(s3.stop);

  return s3;
}

export async function storageFixture({
  enableMoves = false,
  installationBucket = true,
  overridesEnabled = true,
  role = "owner",
  resolveAddresses = async () => ["10.0.0.5"],
  probe = probeS3SourceStorage,
}: {
  enableMoves?: boolean;
  installationBucket?: boolean;
  overridesEnabled?: boolean;
  role?: LocalWorkspace["role"];
  resolveAddresses?: (hostname: string) => Promise<string[]>;
  probe?: (configuration: S3SourceStorageConfiguration) => Promise<void>;
} = {}) {
  const installationS3 = fakeBucket();
  const stateDirectory = await createTestProductDirectory("workspace-source-storage-");

  const workspace = workspaceFixture({
    id: WORKSPACE_ID,
    max_source_file_bytes: 1024 * 1024,
    role,
  });

  let workspaceExists = true;
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  await configureTestWorkspace({ stateDirectory, workspaceId: WORKSPACE_ID });
  const lease = registry.acquire({ workspaceId: WORKSPACE_ID })!;

  try {
    await lease.store.createTemplate({
      templateId: "tpl_invoice",
      name: "Invoice",
      description: null,
      fields: [{ id: "total", name: "Total", data_type: "number", description: "Invoice total" }],
      createdAt: new Date().toISOString(),
    });
  } finally {
    lease.release();
  }

  const controlDatabase = testProductDatabase(stateDirectory);
  const evaluationStoreFor = (workspaceId: string) => createEvaluationDocumentStore(bindPostgresWorkspace(controlDatabase.pool, workspaceId));
  const originals = createLocalRetainedOriginals({ productStoreRegistry: registry, evaluationStoreFor });
  const manifest = createLocalSourceObjectManifest(controlDatabase);
  const moves = createLocalSourceObjectMoves({ database: controlDatabase, manifest });

  const destinations = createLocalSourceStorageDestinations({
    database: controlDatabase,
    vault: createWorkspaceCredentialVault({
      purpose: "source-storage-credential",
      unavailable: () => new SourceObjectUnavailableError("Workspace storage credentials are unavailable"),
    }),
  });

  const installation: S3SourceStorageConfiguration = {
    bucket: "installation",
    region: "us-east-1",
    endpoint: installationS3.endpoint,
    forcePathStyle: true,
    prefix: "document-extraction/",
    accessKeyId: "installation-access",
    secretAccessKey: "installation-secret",
  };

  const createdStores: string[] = [];

  const sourceObjects = createLocalRetainedSourceObjects({
    manifest,
    destinations,
    installation: installationBucket ? installation : undefined,
    namespace: await manifest.namespace(),
    overridesEnabled: () => overridesEnabled,
    createStore: (configuration) => {
      createdStores.push(`${configuration.bucket}:${configuration.accessKeyId}`);

      return createS3SourceObjectStore(configuration, { writeDeadlineMs: 2_000, readDeadlineMs: 2_000 });
    },
  });

  const working = createTestSourceStorage(stateDirectory);
  const sourceFiles = working.files;

  const workspaceControl = workspaceControlFixture({
    authorizeApiKey: async ({ apiKey }: { apiKey: string }) => (apiKey === "key-a" ? workspace : null),
    getAcceptedWorkspaceContext: async ({ workspaceId }) => (workspaceExists && workspaceId === WORKSPACE_ID ? workspace : null),
    hasPendingStarterTemplateBootstrap: async () => false,
    workspaceExists: async () => workspaceExists,
  });

  const application = createLocalApplication({
    auth: {
      handler: async () => new Response(null),
      getSession: async () => ({ id: "user_a", email: "ada@example.com", name: "Ada" }),
    },
    workspaceControl,
    stateDirectory,
    productStoreRegistry: registry,
    sourceFileStore: sourceFiles,
    sourceStorage: { originalRetentionEnabled: installationBucket, workspaceOverridesEnabled: overridesEnabled },
    sourceStorageDestinations: destinations,
    sourceStorageControl: createWorkspaceSourceStorageHttp({
      workspaceControl,
      destinations,
      manifest,
      overridesEnabled: () => overridesEnabled,
      resolveAddresses,
      probe,
      moves: enableMoves ? createWorkspaceSourceObjectMoveHttp({
        moves,
        manifest,
        destinations,
        sourceObjects,
        installation: installationBucket ? installation : undefined,
      }) : undefined,
    }),
    sourceObjects,
  });

  const settings = (path = "", init: RequestInit = {}) =>
    application(new Request(`http://localhost/v1/workspaces/${WORKSPACE_ID}/source-storage${path}`, init));

  const save = (body: JsonObject, precondition: Record<string, string>) =>
    settings("", {
      method: "PUT",
      headers: { "content-type": "application/json", ...precondition },
      body: JSON.stringify({ confirm_unversioned_bucket: true, ...body }),
    });

  const invoiceForm = async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const form = new FormData();
    form.set("document", new File([new Uint8Array(await pdf.save())], "invoice.pdf", { type: "application/pdf" }));
    form.set("template_id", "tpl_invoice");

    return form;
  };

  /** Starts an upload whose body pauses part-way until `resume` is called. */
  const submitPaused = async () => {
    const form = await invoiceForm();
    const encoded = new Response(form);
    // Bun drops the generated multipart type once the body is read, so take it first.
    const contentType = encoded.headers.get("content-type") ?? "";
    const bytes = new Uint8Array(await encoded.arrayBuffer());
    const started = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();

    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        controller.enqueue(bytes.subarray(0, 64));
        started.resolve();
        await resumed.promise;
        controller.enqueue(bytes.subarray(64));
        controller.close();
      },
    }, { highWaterMark: 0 });

    const response = Promise.resolve(application(
      new Request("http://localhost/v1/extract", {
        method: "POST",
        body,
        headers: { authorization: "Bearer key-a", "content-type": contentType },
      }),
    ));

    return { response, started: started.promise, resume: resumed.resolve };
  };

  const submit = async () => {
    const response = await api("/extract", { method: "POST", body: await invoiceForm() });

    expect(response.status).toBe(202);

    return (await readJobAdmission(response)).job_id;
  };

  const api = (path: string, init: RequestInit = {}) =>
    application(
      new Request(`http://localhost/v1${path}`, {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init.headers)), authorization: "Bearer key-a" },
      }),
    );

  const retainedKey = async (jobId: string) => {
    const current = registry.acquire({ workspaceId: WORKSPACE_ID })!;

    try {
      return (await current.store.getRetainedSourceFile(jobId))!.retained_object_key!;
    } finally {
      current.release();
    }
  };

  const cleanupAt = (at: number) =>
    createLocalSourceObjectCleanup({
      manifest,
      storeFor: sourceObjects.storeFor,
      destinations,
      ...(enableMoves ? { evaluationStoreFor } : { heldDestinations: sourceObjects.heldDestinations }),
      productStoreRegistry: registry,
      workspaceControl,
      now: () => at,
      random: () => 0.5,
    });

  return {
    api,
    workspaceControl,
    moves,
    originals,
    evaluationStoreFor,
    submitPaused,
    cleanupAt,
    createdStores,
    destinations,
    installationS3,
    manifest,
    registry,
    retainedKey,
    save,
    settings,
    sourceFiles,
    sourceObjects,
    workingS3: working.s3,
    stateDirectory,
    submit,
    workspace,
    setWorkspaceExists: (value: boolean) => {
      workspaceExists = value;
    },
  };
}

export function bucketSettings(endpoint: string, overrides: JsonObject = {}): JsonObject {
  return {
    endpoint,
    region: "eu-west-2",
    bucket: "tenant-documents",
    prefix: "tenant/",
    access_key_id: "tenant-access-key",
    secret_access_key: "tenant-secret-key",
    ...overrides,
  };
}

export async function errorCode(response: Response): Promise<string | undefined> {
  const error = (await readObjectResponse(response)).error;

  return isJsonObject(error) && isString(error.code) ? error.code : undefined;
}
