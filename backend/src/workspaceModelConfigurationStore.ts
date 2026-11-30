import type { JsonObject } from "../../shared/json";
import { HttpError } from "./lib/http";
import { createPostgresMcpProductReceipts } from "./mcp/operations";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import type { StoredWorkspaceModelConfiguration } from "./workspaceModelConfiguration";

export type ModelConfigurationInput = {
  expectedRevision: number | null;
  configuration: Omit<StoredWorkspaceModelConfiguration, "revision" | "created_at" | "updated_at">;
  updatedAt: string;
};

export type WorkspaceModelConfigurationRow = Omit<
  StoredWorkspaceModelConfiguration,
  "assistant_model" | "classification_model" | "sequential_calls" | "supports_pdf_input" | "supports_structured_output"
> & {
  sequential_calls: number;
  supports_pdf_input: number;
  supports_structured_output: number;
  classification_model_name: string | null;
  classification_supports_pdf_input: number | null;
  classification_supports_structured_output: number | null;
  assistant_model_name: string | null;
  assistant_supports_pdf_input: number | null;
  assistant_supports_structured_output: number | null;
};

const workspaceModelConfigurationColumns = `gateway_url, model_name, credential_ciphertext, sequential_calls,
  supports_pdf_input, supports_structured_output, assistant_model_name, assistant_supports_pdf_input,
  assistant_supports_structured_output, classification_model_name, classification_supports_pdf_input,
  classification_supports_structured_output, revision, created_at, updated_at`;

function decodeWorkspaceModelConfiguration(row: WorkspaceModelConfigurationRow | null): StoredWorkspaceModelConfiguration | null {
  if (!row) return null;

  const {
    classification_model_name,
    classification_supports_pdf_input,
    classification_supports_structured_output,
    assistant_model_name,
    assistant_supports_pdf_input,
    assistant_supports_structured_output,
    ...fields
  } = row;

  return {
    ...fields,
    sequential_calls: Boolean(row.sequential_calls),
    supports_pdf_input: Boolean(row.supports_pdf_input),
    supports_structured_output: Boolean(row.supports_structured_output),
    classification_model:
      classification_model_name === null
        ? null
        : {
            model_name: classification_model_name,
            supports_pdf_input: Boolean(classification_supports_pdf_input),
            supports_structured_output: Boolean(classification_supports_structured_output),
          },
    assistant_model:
      assistant_model_name === null
        ? null
        : {
            model_name: assistant_model_name,
            supports_pdf_input: Boolean(assistant_supports_pdf_input),
            supports_structured_output: Boolean(assistant_supports_structured_output),
          },
  };
}

type ModelConfigurationReceipt = { id: string; inputHash: string; result: JsonObject };

async function readConfiguration(database: PostgresDatabase) {
  return decodeWorkspaceModelConfiguration(await database.get<WorkspaceModelConfigurationRow>(
    `SELECT ${workspaceModelConfigurationColumns} FROM workspace_model_configuration WHERE singleton = 1`,
  ));
}

async function lockRevision(database: PostgresDatabase) {
  await database.run(`INSERT INTO workspace_model_revision (singleton, revision) VALUES (1, 0)
    ON CONFLICT (workspace_id, singleton) DO NOTHING`);

  await database.get("SELECT revision FROM workspace_model_revision WHERE singleton = 1 FOR UPDATE");
}

export function createPostgresWorkspaceModelConfigurationStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  function mutate<T>(work: (database: PostgresDatabase) => Promise<T>, receipt?: ModelConfigurationReceipt) {
    return workspace.transaction(async (client) => {
      const database = postgresDatabase(client);

      if (!receipt) return await work(database);
      let committed: T | undefined;

      await createPostgresMcpProductReceipts(database).runMcpProductOperation(receipt.id, receipt.inputHash, async () => {
        committed = await work(database);

        if (!committed) throw new HttpError(412, "precondition_failed", "The configuration changed. Reload it before trying again.");

        return receipt.result;
      });

      if (!committed) throw new HttpError(409, "mcp_operation_pending", "The action was already committed. Retrieve its status.");

      return committed;
    });
  }

  return {
    get: () => workspace.transaction((client) => readConfiguration(postgresDatabase(client))),
    put: (input: ModelConfigurationInput, receipt?: ModelConfigurationReceipt) => mutate(async (database) => {
      await lockRevision(database);
      const current = await readConfiguration(database);

      if ((current?.revision ?? null) !== input.expectedRevision) return null;

      const counter = await database.get<{ revision: number }>(
        "UPDATE workspace_model_revision SET revision = revision + 1 WHERE singleton = 1 RETURNING revision",
      );

      if (!counter) throw new Error("The Workspace model configuration counter is missing");
      const config = input.configuration;

      const row = await database.get<WorkspaceModelConfigurationRow>(
        `INSERT INTO workspace_model_configuration (singleton, ${workspaceModelConfigurationColumns})
         VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (workspace_id, singleton) DO UPDATE SET
           gateway_url = excluded.gateway_url, model_name = excluded.model_name,
           credential_ciphertext = excluded.credential_ciphertext, credential_reentry_required = false, sequential_calls = excluded.sequential_calls,
           supports_pdf_input = excluded.supports_pdf_input, supports_structured_output = excluded.supports_structured_output,
           assistant_model_name = excluded.assistant_model_name, assistant_supports_pdf_input = excluded.assistant_supports_pdf_input,
           assistant_supports_structured_output = excluded.assistant_supports_structured_output,
           classification_model_name = excluded.classification_model_name,
           classification_supports_pdf_input = excluded.classification_supports_pdf_input,
           classification_supports_structured_output = excluded.classification_supports_structured_output,
           revision = excluded.revision, updated_at = excluded.updated_at
         RETURNING ${workspaceModelConfigurationColumns}`,
        config.gateway_url, config.model_name, config.credential_ciphertext, Number(config.sequential_calls),
        Number(config.supports_pdf_input), Number(config.supports_structured_output), config.assistant_model?.model_name ?? null,
        config.assistant_model ? Number(config.assistant_model.supports_pdf_input) : null,
        config.assistant_model ? Number(config.assistant_model.supports_structured_output) : null,
        config.classification_model?.model_name ?? null,
        config.classification_model ? Number(config.classification_model.supports_pdf_input) : null,
        config.classification_model ? Number(config.classification_model.supports_structured_output) : null,
        counter.revision, current?.created_at ?? input.updatedAt, input.updatedAt,
      );

      return decodeWorkspaceModelConfiguration(row);
    }, receipt),
    clear: (expectedRevision: number, receipt?: ModelConfigurationReceipt) => mutate(async (database) => {
      await lockRevision(database);

      return await database.run("DELETE FROM workspace_model_configuration WHERE singleton = 1 AND revision = $1", expectedRevision) === 1;
    }, receipt),
  };
}
