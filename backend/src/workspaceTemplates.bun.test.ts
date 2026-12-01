import { expect, test } from "bun:test";
import { bindPostgresWorkspace } from "./postgresConnection";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { createPostgresWorkspaceTemplateStore, STARTER_INVOICE_FIELDS, TemplateTagNameConflictError } from "./workspaceTemplates";

test("PostgreSQL Templates preserve versions, tag vocabulary, and Workspace isolation under concurrent edits", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("first", "second");
  const first = createPostgresWorkspaceTemplateStore(bindPostgresWorkspace(database.pool, "first"));
  const second = createPostgresWorkspaceTemplateStore(bindPostgresWorkspace(database.pool, "second"));
  const createdAt = "2026-01-01T00:00:00.000Z";
  const updatedAt = "2026-01-02T00:00:00.000Z";

  const input = {
    templateId: "template_fixture", name: "Fixture", description: null, createdAt,
    fields: STARTER_INVOICE_FIELDS, tags: ["One", "  one  ", "Two"],
  };

  await first.createTemplate(input);
  expect(await second.getTemplate(input.templateId)).toBeNull();
  await second.createTemplate({ ...input, tags: ["one"] });

  const results = await Promise.allSettled(["Alpha", "Beta"].map((name) => first.updateTemplate({
    templateId: input.templateId, name, updatedAt, fields: [],
  }, { version: 1, updatedAt: createdAt })));

  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")).toMatchObject({
    reason: { code: "mcp_template_conflict" },
  });
  expect(await first.getSubmissionTemplate(input.templateId)).toBeNull();
  expect(await second.getSubmissionTemplate(input.templateId)).toEqual({
    template_id: input.templateId, template_version: 1,
  });
  expect(await first.getTemplate(input.templateId, 1)).toMatchObject({ tags: ["one", "two"], fields: input.fields });
  expect(await first.getTemplate(input.templateId, Number.MAX_SAFE_INTEGER)).toBeNull();

  const [one, two] = await first.listTemplateTags();
  expect([one, two]).toMatchObject([{ name: "one", template_count: 1 }, { name: "two", template_count: 1 }]);
  await expect(first.renameTemplateTag({ tagId: one.id, name: "Two", updatedAt })).rejects.toBeInstanceOf(TemplateTagNameConflictError);
  await first.renameTemplateTag({ tagId: one.id, name: "Three", updatedAt });
  await first.deleteTemplateTag({ tagId: two.id, updatedAt });
  expect(await first.listTemplates()).toMatchObject([{ tags: ["three"], current_version: 2 }]);
  expect(await second.listTemplates()).toMatchObject([{ tags: ["one"], current_version: 1 }]);

  await first.deleteTemplate({ templateId: input.templateId, deletedAt: updatedAt });
  await first.ensureStarterInvoiceTemplate({ createdAt });
  expect(await first.listTemplates()).toEqual([]);
  expect(await first.listTemplateTags()).toEqual([{ ...one, name: "three", template_count: 0 }]);
  expect(await second.listTemplates()).toHaveLength(1);
});
