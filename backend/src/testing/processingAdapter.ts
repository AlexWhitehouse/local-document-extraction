import { processingSourceError } from "../goProcessingSession";
import { withTestProductDatabase } from "./productDatabaseFixture";
import { workspaceModelForRole } from "../workspaceModelConfiguration";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createLocalExtractionRunner as createRunner, type TestRunnerOptions } from "./productRuntimeFixture";
import { createGoProcessingSession, type GoProcessingOptions } from "../goProcessingSession";
import { createLocalSourceFileStore, type LocalSourceFileStore } from "./localSourceFileStore";
import { classifyDocument, assessDocumentSplit } from "../consumer/documentAssessment";
import { materializePdfPageGroups } from "../lib/pdfPageOperations";
import { runExtraction, RetryableError, type ModelGatewayConfiguration } from "../consumer/modelGateway";
import type { ModelFieldResult } from "../consumer/modelResultNormalizer";
import type { FieldDefinition } from "../lib/types";
import { HttpError } from "../lib/http";
import { isJsonObject, isString, parseJson, type JsonValue } from "../../../shared/json";

type Completion = Awaited<ReturnType<typeof classifyDocument>> | Awaited<ReturnType<typeof assessDocumentSplit>> | { results: ModelFieldResult[] };

type Failure = { message: string; retryable: boolean; code?: string; retry_after_ms?: number; status?: number };

/** Drives the authoritative adapter with controlled model/PDF responses. Actual
 * Go execution and transport are covered by goProcessor.bun.test.ts and Go tests. */
export function createLocalExtractionRunner(input: Omit<TestRunnerOptions, "execute"> & {
  extract?: (input: { fields: FieldDefinition[]; signal: AbortSignal; sourceBytes: ArrayBuffer; sourceMimeType: string }) => Promise<ModelFieldResult[]>;
  classify?: typeof classifyDocument;
  splitDocument?: typeof assessDocumentSplit;
  materializePages?: typeof materializePdfPageGroups;
  sourceFileStore?: LocalSourceFileStore;
  sourceObjects?: GoProcessingOptions["sourceObjects"];
  modelGatewayRequestTimeoutMs?: number;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  random?: () => number;
  productAnalytics?: GoProcessingOptions["productAnalytics"];
  onJobLifecycleChange?: GoProcessingOptions["notify"];
  onGatewayOutcome?: GoProcessingOptions["outcome"];
}) {
  const sourceFiles: LocalSourceFileStore = input.sourceFileStore ?? createLocalSourceFileStore({ stateDirectory: input.stateDirectory });

  return createRunner({ ...input, execute: async (context) => {
    const root = join(input.stateDirectory, "scratch", "active", "submissions");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(join(root, "adapter-test-"));
    const files: LocalSourceFileStore = { ...sourceFiles };

    // Tests with in-memory Source stores still supply a real private file to the adapter.
    if (!files.resolveProcessingSource) files.resolveProcessingSource = async (key) => {
      const bytes = await files.read(key, context.job.workspace_id);
      const path = join(directory, "source");

      if (bytes) await Bun.write(path, bytes);

      return { path, identity: key };
    };

    const session = createGoProcessingSession(context, {
      stateDirectory: input.stateDirectory, sourceFiles: files, sourceObjects: input.sourceObjects,
      timeoutMs: input.modelGatewayRequestTimeoutMs ?? 120000, retryDelayMs: input.retryDelayMs ?? 0,
      schedule: input.scheduleJob ?? (() => {}), notify: input.onJobLifecycleChange ?? (() => {}),
      outcome: input.onGatewayOutcome ?? (() => {}), productAnalytics: input.productAnalytics,
      now: input.now, random: input.random, maxAttempts: input.maxAttempts, maxRetryDelayMs: input.maxRetryDelayMs,
    }, directory);

    const envelope = (value: Completion): JsonValue => parseJson(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }));
    let stage = "extract";

    try {
      for (let round = 0; round < 10; round++) {
        // The claim selects its model before Source resolution can yield to a settings change.
        const configuration = await context.store.readModelConfiguration();
        const next = await session("next", null);

        if (next.stage === "done" || !isString(next.stage) || !isJsonObject(next.task)) return;
        stage = next.stage;
        const task = next.task;

        if (task.done) return;

        if (stage === "materialize") {
          const packet = (await context.store.getDocumentPacket(context.job.job_id))!;
          const groups = packet.child_slots.filter((slot) => slot.state === "reserved").map((slot) => slot.pages);
          const artifacts: string[] = [];

          if (!isString(task.source)) throw new Error("Missing source path");
          const pages = await (input.materializePages ?? materializePdfPageGroups)(Bun.file(task.source), groups, context.signal);

          for (const [index, bytes] of pages.entries()) {
            const name = `artifact-${index}`;
            await Bun.write(join(directory, name), bytes);
            artifacts.push(name);
          }

          await session("materialize/complete", { artifacts });

          return;
        }

        if (!isString(task.prefix) || !isString(task.suffix) || !isString(task.source) || !isString(task.mime)) throw new Error("Invalid task descriptor");
        const request = parseJson(`${task.prefix}{"type":"text","text":"source"}${task.suffix}`);

        if (!isJsonObject(request) || !isString(request.model)) throw new Error("Invalid model request");

        if (!configuration) throw new Error("Model configuration missing for test task");

        const environment: ModelGatewayConfiguration = {
          ...workspaceModelForRole(configuration, stage === "extract" ? "extraction" : "classification"),
          model_name: request.model,
          credential: isString(task.credential) ? task.credential : "",
          workspaceId: context.job.workspace_id,
          requestTimeoutMs: 300_000,
          sequential_calls: false,
          modelCallObserver: context.store.modelCallObserver({ ownerId: context.job.job_id, stage: stage === "extract" ? "extraction" : stage === "route" ? "auto_template" : "split", model: request.model, configurationRevision: configuration.revision, now: input.now ?? (() => new Date().toISOString()) }),
        };

        const metadata = (await context.store.getProcessingSource(context.job.job_id))!;
        const source = await sourceFiles.open?.(metadata.source_file_key, context.job.workspace_id) ?? Bun.file(task.source);
        let result: Completion;

        for (let retry = 0; ; retry++) {
          try {
            if (stage === "extract") {
              const job = (await context.store.getExtractionJob(context.job.job_id))!;

              const template = await context.store.getTemplate(job.template_id!, job.template_version!);

              const fields = template?.fields ?? await withTestProductDatabase(
                { stateDirectory: input.stateDirectory, workspaceId: context.job.workspace_id },
                (db) => db.all<FieldDefinition>(
                  "SELECT field_id AS id, name, description, data_type FROM template_fields WHERE template_id = $1 AND version = $2 ORDER BY position",
                  job.template_id!, job.template_version!,
                ),
              );

              const sourceBytes = await source.arrayBuffer();
              result = { results: input.extract ? await input.extract({ fields, signal: context.signal, sourceBytes, sourceMimeType: task.mime }) : await runExtraction(environment, fields, sourceBytes, task.mime, context.signal) };
            } else if (stage === "route") {
              const routing = (await context.store.getDocumentRouting(context.job.job_id))!;
              result = await (input.classify ?? classifyDocument)(environment, {
                source, mimeType: task.mime, candidates: routing.candidates.map(({ id, name, description }) => ({ id, name, description: description ?? "" })),
                previous: routing.selection_reason ? { reason: routing.selection_reason, evidence: routing.evidence } : undefined,
              }, context.signal);
            } else {
              const packet = (await context.store.getDocumentPacket(context.job.job_id))!;
              result = await (input.splitDocument ?? assessDocumentSplit)(environment, {
                source, selectedPages: packet.selected_pages, excludeBlankPages: packet.processing_policy.exclude_blank_pages,
                previous: packet.reason ? { reason: packet.reason, evidence: packet.evidence } : undefined,
              }, context.signal);
            }

            break;
          } catch (error) {
            if (stage === "extract" || !(error instanceof RetryableError) || retry === 2) throw error;
          }
        }

        await session(`${stage}/complete`, envelope(result));

        if (stage === "extract") return;
      }

      throw new Error("Adapter fixture exceeded decision rounds");
    } catch (cause) {
      if (context.signal.aborted) return;
      const error = cause instanceof Error ? processingSourceError(cause) ?? cause : cause;
      const failure: Failure = { message: error instanceof Error ? error.message : "Processing failed", retryable: error instanceof RetryableError };

      if (error instanceof HttpError) failure.code = error.code;

      if (error instanceof RetryableError) { failure.retry_after_ms = error.retryAfterMs ?? 0; failure.status = error.status ?? 0; }

      await session("failure", { stage, failure });
    } finally { await rm(directory, { recursive: true, force: true }); }
  } });
}
