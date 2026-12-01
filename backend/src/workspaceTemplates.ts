import { normalizeTemplateTagName, normalizeTemplateTags } from "../../shared/templateTags";
import { HttpError } from "./lib/http";
import { newId } from "./lib/ids";
import type { FieldDefinition } from "./lib/types";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";

export type LocalWorkspaceTemplate = {
  id: string;
  name: string;
  description: string | null;
  status: "active" | "archived" | "deleted";
  current_version: number;
  created_at: string;
  updated_at: string;
  tags: string[];
};

export type LocalWorkspaceTemplateTag = { id: string; name: string; template_count: number };

export class TemplateTagNameConflictError extends Error {}

export type PositionedField = FieldDefinition & { position: number };

export type LocalWorkspaceTemplateDetail = LocalWorkspaceTemplate & {
  fields: PositionedField[];
};

export const STARTER_INVOICE_FIELDS: FieldDefinition[] = [
  { id: "invoice_number", name: "Invoice Number", description: "Unique invoice identifier.", data_type: "string" },
  { id: "invoice_date", name: "Invoice Date", description: "Date shown on the invoice.", data_type: "date" },
  {
    id: "vendor_name",
    name: "Vendor Name",
    description: "Name of the supplier issuing the invoice.",
    data_type: "string",
  },
  { id: "total_amount", name: "Total Amount", description: "Total amount due on the invoice.", data_type: "number" },
  {
    id: "currency",
    name: "Currency",
    description: "Currency code used for the totals (e.g. USD).",
    data_type: "string",
  },
];

type CreateTemplate = {
  templateId: string;
  name: string;
  description: string | null;
  fields: FieldDefinition[];
  tags?: string[];
  createdAt: string;
};

type UpdateTemplate = {
  templateId: string;
  name?: string;
  description?: string | null;
  fields?: FieldDefinition[];
  tags?: string[];
  updatedAt: string;
};

type TemplateRevision = { version: number; updatedAt?: string };

const TEMPLATE_COLUMNS = "p.id, p.name, p.description, p.status, p.current_version, p.created_at, p.updated_at";

export const TEMPLATE_TAG_NAMES = `ARRAY(
  SELECT t.name
  FROM template_tag_assignments a
  JOIN template_tags t ON (t.workspace_id, t.id) = (a.workspace_id, a.tag_id)
  WHERE (a.workspace_id, a.template_id) = (p.workspace_id, p.id)
  ORDER BY t.name COLLATE "C"
)`;

const TAG_COUNTS = `SELECT t.id, t.name, COUNT(p.id)::integer AS template_count
  FROM template_tags t
  LEFT JOIN template_tag_assignments a ON (a.workspace_id, a.tag_id) = (t.workspace_id, t.id)
  LEFT JOIN templates p ON (p.workspace_id, p.id) = (a.workspace_id, a.template_id) AND p.deleted_at IS NULL`;

async function insertFields(db: PostgresDatabase, id: string, version: number, fields: FieldDefinition[]) {
  await db.run(
    `INSERT INTO template_fields (template_id, version, field_id, name, description, data_type, position)
     SELECT $1, $2, field->>'id', field->>'name', field->>'description', field->>'data_type', ordinal - 1
     FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS fields(field, ordinal)`,
    id, version, JSON.stringify(fields),
  );
}

async function replaceTags(db: PostgresDatabase, id: string, tags: string[]) {
  const names = normalizeTemplateTags(tags);
  await db.run("DELETE FROM template_tag_assignments WHERE template_id = $1", id);

  if (!names.length) return;
  await db.run(
    `INSERT INTO template_tags (id, name)
     SELECT id, name FROM unnest($1::text[], $2::text[]) AS tags(id, name)
     ON CONFLICT (workspace_id, name) DO NOTHING`,
    names.map(() => newId("tag")), names,
  );

  await db.run(
    "INSERT INTO template_tag_assignments (template_id, tag_id) SELECT $1, id FROM template_tags WHERE name = ANY($2)",
    id, names,
  );
}

async function insertTemplate(db: PostgresDatabase, input: CreateTemplate) {
  await db.run(
    `INSERT INTO templates (id, name, description, status, current_version, created_at, updated_at)
     VALUES ($1, $2, $3, 'active', 1, $4, $4)`,
    input.templateId, input.name, input.description, input.createdAt,
  );
  await insertFields(db, input.templateId, 1, input.fields);

  if (input.tags?.length) await replaceTags(db, input.templateId, input.tags);

  return { template_id: input.templateId, version: 1, status: "active" } as const;
}

async function touchTaggedTemplates(db: PostgresDatabase, tagId: string, updatedAt: string) {
  await db.run(
    `UPDATE templates SET updated_at = $2 WHERE deleted_at IS NULL
     AND id IN (SELECT template_id FROM template_tag_assignments WHERE tag_id = $1)`,
    tagId, updatedAt,
  );
}

export function getPostgresSubmissionTemplate(db: PostgresDatabase, id: string) {
  return db.get<{ template_id: string; template_version: number }>(
    `SELECT p.id AS template_id, p.current_version AS template_version FROM templates p
     WHERE p.id = $1 AND p.status = 'active' AND p.deleted_at IS NULL AND EXISTS (
       SELECT 1 FROM template_fields f WHERE (f.workspace_id, f.template_id, f.version) = (p.workspace_id, p.id, p.current_version)
     )`,
    id,
  );
}

export function lockWorkspaceTemplateWrites(db: PostgresDatabase) {
  return db.run("SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.workspace_id'), 11401))");
}

export function createPostgresWorkspaceTemplateStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  function read<T>(work: (db: PostgresDatabase) => Promise<T>) {
    return workspace.read((client) => work(postgresDatabase(client)));
  }

  function mutate<T>(work: (db: PostgresDatabase) => Promise<T>) {
    return workspace.transaction(async (client) => {
      const db = postgresDatabase(client);
      // Tag edits touch every assigned Template. Use the same lock order for those
      // edits, version creation, and the empty-Workspace starter check.
      await lockWorkspaceTemplateWrites(db);

      return work(db);
    });
  }

  return {
    createTemplate: (input: CreateTemplate) => mutate((db) => insertTemplate(db, input)),
    updateTemplate: (input: UpdateTemplate, expected?: TemplateRevision) => mutate(async (db) => {
      const current = await db.get<Pick<LocalWorkspaceTemplate, "name" | "description" | "current_version" | "updated_at">>(
        "SELECT name, description, current_version, updated_at FROM templates WHERE id = $1 AND deleted_at IS NULL",
        input.templateId,
      );

      if (!current) return null;

      if (expected && (expected.version !== current.current_version ||
        (expected.updatedAt !== undefined && expected.updatedAt !== current.updated_at))) {
        throw new HttpError(409, "mcp_template_conflict", "The template changed. Read it again before saving.");
      }

      const version = current.current_version + (input.fields ? 1 : 0);
      await db.run(
        "UPDATE templates SET name = $2, description = $3, current_version = $4, updated_at = $5 WHERE id = $1",
        input.templateId, input.name ?? current.name,
        input.description !== undefined ? input.description : current.description, version, input.updatedAt,
      );

      if (input.fields) await insertFields(db, input.templateId, version, input.fields);

      if (input.tags !== undefined) await replaceTags(db, input.templateId, input.tags);

      return { template_id: input.templateId, version, status: "active" } as const;
    }),
    deleteTemplate: ({ templateId, deletedAt }: { templateId: string; deletedAt: string }, assertCurrent?: () => Promise<void>) => mutate(async (db) => {
      await assertCurrent?.();

      const deleted = await db.run(
        "UPDATE templates SET status = 'deleted', deleted_at = $2, updated_at = $2 WHERE id = $1 AND deleted_at IS NULL",
        templateId, deletedAt,
      );

      if (deleted) await db.run("DELETE FROM template_tag_assignments WHERE template_id = $1", templateId);

      return deleted > 0;
    }),
    getTemplate: (id: string, version?: number) => {
      if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) return Promise.resolve(null);

      return read(async (db) => {
        const template = await db.get<LocalWorkspaceTemplateDetail>(
          `SELECT ${TEMPLATE_COLUMNS}, ${TEMPLATE_TAG_NAMES} AS tags, COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'id', f.field_id, 'name', f.name, 'description', f.description, 'data_type', f.data_type, 'position', f.position
             ) ORDER BY f.position)
             FROM template_fields f WHERE (f.workspace_id, f.template_id) = (p.workspace_id, p.id)
             AND f.version = COALESCE($2::bigint, p.current_version)
           ), '[]'::jsonb) AS fields FROM templates p WHERE p.id = $1 AND p.deleted_at IS NULL`,
          id, version ?? null,
        );

        if (version !== undefined && !template?.fields.length) return null;

        return template;
      });
    },
    getSubmissionTemplate: (id: string) => read((db) => getPostgresSubmissionTemplate(db, id)),
    listTemplates: () => read((db) => db.all<LocalWorkspaceTemplate>(
      `SELECT ${TEMPLATE_COLUMNS}, ${TEMPLATE_TAG_NAMES} AS tags FROM templates p WHERE p.deleted_at IS NULL ORDER BY p.created_at DESC`,
    )),
    listTemplateTags: () => read((db) => db.all<LocalWorkspaceTemplateTag>(
      `${TAG_COUNTS} GROUP BY t.workspace_id, t.id ORDER BY t.name COLLATE "C"`,
    )),
    renameTemplateTag: ({ tagId, name, updatedAt }: { tagId: string; name: string; updatedAt: string }) =>
      mutate(async (db) => {
        if (!await db.get("SELECT id FROM template_tags WHERE id = $1", tagId)) return null;
        const normalized = normalizeTemplateTagName(name);

        if (await db.get("SELECT id FROM template_tags WHERE name = $1 AND id <> $2", normalized, tagId)) {
          throw new TemplateTagNameConflictError("A tag with this name already exists");
        }

        await db.run("UPDATE template_tags SET name = $2 WHERE id = $1", tagId, normalized);
        await touchTaggedTemplates(db, tagId, updatedAt);

        return db.get<LocalWorkspaceTemplateTag>(`${TAG_COUNTS} WHERE t.id = $1 GROUP BY t.workspace_id, t.id`, tagId);
      }),
    deleteTemplateTag: ({ tagId, updatedAt }: { tagId: string; updatedAt: string }, assertCurrent?: () => Promise<void>) => mutate(async (db) => {
      await assertCurrent?.();
      await touchTaggedTemplates(db, tagId, updatedAt);

      return await db.run("DELETE FROM template_tags WHERE id = $1", tagId) > 0;
    }),
    ensureStarterInvoiceTemplate: ({ createdAt }: { createdAt: string }) => mutate(async (db) => {
      // Deleted Templates still mark a Workspace as initialized.
      if (await db.get("SELECT id FROM templates LIMIT 1")) return;

      await insertTemplate(db, {
        templateId: newId("tpl"),
        name: "Example Invoice",
        description: "Starter template that extracts key invoice fields for quick testing.",
        fields: STARTER_INVOICE_FIELDS,
        createdAt,
      });
    }),
  };
}
