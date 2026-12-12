import { isJsonObject, type JsonValue, isBoolean } from "../../shared/json";
import { HttpError } from "./lib/http";
import { createPostgresMcpProductReceipts } from "./mcp/operations";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";

export type WorkspaceDocumentProcessingSettings = {
  enable_smart_splitting: boolean;
  exclude_blank_pages: boolean;
};

export function validateDocumentProcessingSettings(value: JsonValue | undefined): WorkspaceDocumentProcessingSettings {
  if (
    !isJsonObject(value) ||
    Object.keys(value).some((key) => key !== "enable_smart_splitting" && key !== "exclude_blank_pages") ||
    !isBoolean(value.enable_smart_splitting) ||
    !isBoolean(value.exclude_blank_pages)
  )
    throw new HttpError(400, "invalid_document_processing_settings", "Provide enable_smart_splitting and exclude_blank_pages as true or false.");

  return { enable_smart_splitting: value.enable_smart_splitting, exclude_blank_pages: value.exclude_blank_pages };
}

/** Capture at acceptance: blank-page removal is part of splitting, never an independent stage. */
export function effectiveDocumentProcessingPolicy(
  settings: WorkspaceDocumentProcessingSettings,
): WorkspaceDocumentProcessingSettings {
  return {
    enable_smart_splitting: settings.enable_smart_splitting,
    exclude_blank_pages: settings.enable_smart_splitting && settings.exclude_blank_pages,
  };
}

export type DocumentProcessingSettingsApproval = {
  id: string;
  inputHash: string;
  expected: WorkspaceDocumentProcessingSettings;
};

function assertProcessingSettingsMatch(
  current: WorkspaceDocumentProcessingSettings,
  expected: WorkspaceDocumentProcessingSettings,
) {
  if (current.enable_smart_splitting !== expected.enable_smart_splitting || current.exclude_blank_pages !== expected.exclude_blank_pages) {
    throw new HttpError(409, "mcp_approval_stale", "The target changed. Request approval again.");
  }
}

export function createPostgresWorkspaceProcessingSettingsStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  const transaction = <T>(work: (database: PostgresDatabase) => Promise<T>) =>
    workspace.transaction((client) => work(postgresDatabase(client)));

  const read = <T>(work: (database: PostgresDatabase) => Promise<T>) =>
    workspace.read((client) => work(postgresDatabase(client)));

  async function readSettings(database: PostgresDatabase, lock: boolean): Promise<WorkspaceDocumentProcessingSettings> {
    const row = await database.get<{ enable_smart_splitting: number; exclude_blank_pages: number }>(
      `SELECT enable_smart_splitting, exclude_blank_pages FROM workspace_document_processing_settings
       WHERE singleton = 1${lock ? " FOR UPDATE" : ""}`,
    );

    // A Workspace without a settings row keeps the original upload behavior.
    return {
      enable_smart_splitting: Boolean(row?.enable_smart_splitting),
      exclude_blank_pages: Boolean(row?.exclude_blank_pages),
    };
  }

  async function writeSettings(database: PostgresDatabase, settings: WorkspaceDocumentProcessingSettings) {
    await database.run(
      `INSERT INTO workspace_document_processing_settings (singleton, enable_smart_splitting, exclude_blank_pages)
       VALUES (1, $1, $2) ON CONFLICT (workspace_id, singleton) DO UPDATE SET
       enable_smart_splitting = excluded.enable_smart_splitting, exclude_blank_pages = excluded.exclude_blank_pages`,
      Number(settings.enable_smart_splitting), Number(settings.exclude_blank_pages),
    );

    return settings;
  }

  return {
    getDocumentProcessingSettings: () => read((database) => readSettings(database, false)),
    putDocumentProcessingSettings(input: WorkspaceDocumentProcessingSettings, approval?: DocumentProcessingSettingsApproval) {
      const settings = validateDocumentProcessingSettings(input);

      if (!approval) return transaction((database) => writeSettings(database, settings));

      return transaction(async (database) => {
        const result = await createPostgresMcpProductReceipts(database).runMcpProductOperation(approval.id, approval.inputHash, async () => {
          // Lock a row even if the Workspace was using the defaults before this approval.
          await database.run(
            `INSERT INTO workspace_document_processing_settings (singleton) VALUES (1)
             ON CONFLICT (workspace_id, singleton) DO NOTHING`,
          );
          assertProcessingSettingsMatch(await readSettings(database, true), approval.expected);

          return await writeSettings(database, settings);
        });

        return validateDocumentProcessingSettings(result);
      });
    },
    getMcpOperationReceipt: (id: string) => read((database) => createPostgresMcpProductReceipts(database).getMcpOperationReceipt(id)),
  };
}
