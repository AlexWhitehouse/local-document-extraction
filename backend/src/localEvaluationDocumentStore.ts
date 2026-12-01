import type { LocalRetainedOriginal } from "./localWorkspaceProductStore";
import { postgresDatabase, type bindPostgresWorkspace } from "./postgresConnection";

/** A Saved Evaluation document: Workspace-owned, independent of any Extraction job. */
type LocalEvaluationDocument = {
  id: string;
  name: string;
  source_name: string | null;
  source_mime_type: string;
  source_byte_size: number;
  source_page_count: number | null;
  /** Local original; null when the original is held in remote object storage. */
  source_file_key: string | null;
  retained_object_key: string | null;
  reference_json: string;
  /** Field names, types and verification only, so listings never parse whole Expected answer sets. */
  reference_fields_json: string;
  revision: number;
  created_at: string;
  updated_at: string;
  created_by_user_id: string;
  created_by_name: string;
  updated_by_user_id: string;
  updated_by_name: string;
};

export type LocalEvaluationDocumentSummary = Omit<LocalEvaluationDocument, "reference_json">;

type LocalEvaluationDocumentSource = Pick<
  LocalEvaluationDocument,
  "id" | "source_file_key" | "retained_object_key" | "source_mime_type" | "source_name" | "source_byte_size"
>;

/** Minimal idempotency record: no document or reference content, and never expired. */
export type LocalEvaluationDocumentSaveReceipt = {
  operation_id: string;
  digest: string;
  document_id: string;
  outcome: "saved" | "deleted";
};

export type LocalEvaluationDocumentDeletionIntent = {
  document_id: string;
  source_file_key: string | null;
  retained_object_key: string | null;
};

type EvaluationDocumentAuthor = { userId: string; name: string };

type SaveDocument = {
  document: Omit<
    LocalEvaluationDocument,
    "revision" | "updated_at" | "updated_by_user_id" | "updated_by_name" | "created_by_user_id" | "created_by_name"
  >;
  author: EvaluationDocumentAuthor;
  operationId: string;
  digest: string;
};

type UpdateDocument = {
  documentId: string;
  expectedRevision: number;
  name?: string;
  reference?: { json: string; fieldsJson: string };
  author: EvaluationDocumentAuthor;
  updatedAt: string;
};

type ListDocuments = {
  cursor?: { updatedAt: string; documentId: string } | null;
  search?: string;
  limit: number;
};

export type EvaluationDocumentStore = ReturnType<typeof createEvaluationDocumentStore>;

export type EvaluationDocumentStoreFor = (workspaceId: string) => EvaluationDocumentStore;

const SUMMARY_COLUMNS = `id, name, source_name, source_mime_type, source_byte_size::double precision AS source_byte_size, source_page_count,
    source_file_key, retained_object_key, reference_fields_json, revision, created_at, updated_at,
    created_by_user_id, created_by_name, updated_by_user_id, updated_by_name`;

const DOCUMENT_COLUMNS = `${SUMMARY_COLUMNS}, reference_json`;

const RETAINED_ORIGINAL_COLUMNS = `'evaluation_document' AS owner_kind, id AS owner_id, retained_object_key,
    CASE WHEN retained_object_key IS NULL THEN source_file_key END AS source_file_key,
    source_mime_type AS mime_type, COALESCE(source_name, name) AS name, true AS settled`;

export function createEvaluationDocumentStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  const transaction = <T>(work: (database: ReturnType<typeof postgresDatabase>) => Promise<T>, options?: { joinWorkspaceTransaction?: boolean }) =>
    workspace.transaction((client) => work(postgresDatabase(client)), options);

  const read = <T>(work: (db: ReturnType<typeof postgresDatabase>) => Promise<T>) =>
    workspace.read((client) => work(postgresDatabase(client)));

  return {
    /** A concurrent retry waits for the winning save's receipt, then returns it without inserting an entry. */
    insertEvaluationDocument: ({ document, author, operationId, digest }: SaveDocument) =>
      transaction(async (database) => {
        const reserved = await database.run(
          `INSERT INTO evaluation_document_save_receipts (operation_id, digest, document_id, outcome, created_at)
           VALUES ($1, $2, $3, 'saved', $4) ON CONFLICT (workspace_id, operation_id) DO NOTHING`,
          operationId, digest, document.id, document.created_at,
        );

        if (!reserved) {
          const receipt = await database.get<LocalEvaluationDocumentSaveReceipt>(
            `SELECT operation_id, digest, document_id, outcome FROM evaluation_document_save_receipts
             WHERE operation_id = $1`, operationId,
          );

          if (!receipt) throw new Error("The Evaluation document save receipt is missing");

          return { inserted: false as const, receipt };
        }

        const saved = await database.get<LocalEvaluationDocument>(
          `INSERT INTO evaluation_documents (id, name, source_name, source_mime_type, source_byte_size, source_page_count,
             source_file_key, retained_object_key, reference_json, reference_fields_json, revision, created_at, updated_at,
             created_by_user_id, created_by_name, updated_by_user_id, updated_by_name)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11, $11, $12, $13, $12, $13)
           RETURNING ${DOCUMENT_COLUMNS}`,
          document.id, document.name, document.source_name, document.source_mime_type, document.source_byte_size,
          document.source_page_count, document.source_file_key, document.retained_object_key, document.reference_json,
          document.reference_fields_json, document.created_at, author.userId, author.name,
        );

        if (!saved) throw new Error("The Evaluation document insert returned no row");

        return { inserted: true as const, document: saved };
      }),
    updateEvaluationDocument: (input: UpdateDocument) =>
      transaction(async (database) => {
        const updated = await database.get<LocalEvaluationDocument>(
          `UPDATE evaluation_documents
           SET revision = revision + 1, updated_at = $3, updated_by_user_id = $4, updated_by_name = $5,
               name = COALESCE($6, name), reference_json = COALESCE($7, reference_json),
               reference_fields_json = COALESCE($8, reference_fields_json)
           WHERE id = $1 AND revision = $2 RETURNING ${DOCUMENT_COLUMNS}`,
          input.documentId, input.expectedRevision, input.updatedAt, input.author.userId, input.author.name,
          input.name ?? null, input.reference?.json ?? null, input.reference?.fieldsJson ?? null,
        );

        if (updated) return { status: "updated" as const, document: updated };

        const current = await database.get<LocalEvaluationDocument>(
          `SELECT ${DOCUMENT_COLUMNS} FROM evaluation_documents WHERE id = $1`, input.documentId,
        );

        return current ? { status: "conflict" as const, document: current } : { status: "not_found" as const };
      }),
    deleteEvaluationDocument: ({ documentId, deletedAt }: { documentId: string; deletedAt: string }) =>
      transaction((database) => database.get<LocalEvaluationDocumentDeletionIntent>(
        `WITH removed AS (
           DELETE FROM evaluation_documents WHERE id = $1 RETURNING id, source_file_key, retained_object_key
         ), deleted_receipts AS (
           UPDATE evaluation_document_save_receipts SET outcome = 'deleted' WHERE document_id IN (SELECT id FROM removed)
         )
         INSERT INTO evaluation_document_deletion_intents (document_id, source_file_key, retained_object_key, created_at)
         SELECT id, source_file_key, retained_object_key, $2 FROM removed
         ON CONFLICT (workspace_id, document_id) DO UPDATE SET
           source_file_key = excluded.source_file_key, retained_object_key = excluded.retained_object_key,
           created_at = excluded.created_at
         RETURNING document_id, source_file_key, retained_object_key`, documentId, deletedAt,
      )),
    getEvaluationDocument: (documentId: string) =>
      read((database) => database.get<LocalEvaluationDocument>(
        `SELECT ${DOCUMENT_COLUMNS} FROM evaluation_documents WHERE id = $1`, documentId,
      )),
    getEvaluationDocumentSource: (documentId: string) =>
      read((database) => database.get<LocalEvaluationDocumentSource>(
        `SELECT id, source_file_key, retained_object_key, source_mime_type, source_name,
                source_byte_size::double precision AS source_byte_size
         FROM evaluation_documents WHERE id = $1`, documentId,
      )),
    getEvaluationDocumentSaveReceipt: (operationId: string) =>
      read((database) => database.get<LocalEvaluationDocumentSaveReceipt>(
        `SELECT operation_id, digest, document_id, outcome FROM evaluation_document_save_receipts
         WHERE operation_id = $1`, operationId,
      )),
    listEvaluationDocuments: ({ cursor, search, limit }: ListDocuments) => {
      const term = search?.trim().toLowerCase();
      const pattern = term ? `%${term.replace(/[\\%_]/g, "\\$&")}%` : null;

      return read((database) => database.all<LocalEvaluationDocumentSummary>(
        `SELECT ${SUMMARY_COLUMNS} FROM evaluation_documents
         WHERE ($1::text IS NULL OR LOWER(name) LIKE $1 OR LOWER(COALESCE(source_name, '')) LIKE $1)
           AND ($2::text IS NULL OR (updated_at, id) < ($2, $3))
         ORDER BY updated_at DESC, id DESC LIMIT $4`,
        pattern, cursor?.updatedAt ?? null, cursor?.documentId ?? null, limit,
      ));
    },
    listEvaluationDocumentDeletionIntents: ({ limit }: { limit: number }) =>
      read((database) => database.all<LocalEvaluationDocumentDeletionIntent>(
        `SELECT document_id, source_file_key, retained_object_key FROM evaluation_document_deletion_intents
         ORDER BY created_at, document_id LIMIT $1`, limit,
      )),
    async completeEvaluationDocumentDeletionIntent(documentId: string) {
      await workspace.cleanupTransaction((client) => postgresDatabase(client).run(
        "DELETE FROM evaluation_document_deletion_intents WHERE document_id = $1", documentId,
      ));
    },
    listRetainedOriginals: (afterId: string | null, limit: number) =>
      read((database) => database.all<LocalRetainedOriginal>(
        `SELECT ${RETAINED_ORIGINAL_COLUMNS} FROM evaluation_documents
         WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT $2`, afterId, limit,
      )),
    getRetainedOriginal: (id: string) =>
      read((database) => database.get<LocalRetainedOriginal>(
        `SELECT ${RETAINED_ORIGINAL_COLUMNS} FROM evaluation_documents WHERE id = $1`, id,
      )),
    async countLocalRetainedOriginals() {
      const row = await read((database) => database.get<{ count: number }>(
        "SELECT COUNT(*)::integer AS count FROM evaluation_documents WHERE retained_object_key IS NULL",
      ));

      return row?.count ?? 0;
    },
    async replaceRetainedOriginal(id: string, from: { objectKey: string | null; sourceFileKey: string | null }, objectKey: string) {
      return await transaction((database) => database.run(
        `UPDATE evaluation_documents SET retained_object_key = $1, source_file_key = NULL
         WHERE id = $2 AND retained_object_key IS NOT DISTINCT FROM $3
           AND (retained_object_key IS NOT NULL OR source_file_key IS NOT DISTINCT FROM $4)`,
        objectKey, id, from.objectKey, from.sourceFileKey,
      ), { joinWorkspaceTransaction: true }) === 1;
    },
  };
}
