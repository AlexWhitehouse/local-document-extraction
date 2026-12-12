import { expect, test } from "bun:test";
import { bindPostgresWorkspace, postgresDatabase, type PostgresDatabase } from "./postgresConnection";
import { createPostgresDocumentPacketStore } from "./postgresDocumentPackets";
import { createPostgresDocumentPageStore, readPostgresDocumentPage } from "./postgresDocumentPage";
import { createPostgresExtractionQueueStore } from "./postgresExtractionQueue";
import { createTestControlDatabase, type TestControlDatabase } from "./testing/controlDatabaseFixture";
import { createPostgresWorkspaceTemplateStore, STARTER_INVOICE_FIELDS } from "./workspaceTemplates";

const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;

async function seedDocuments(database: TestControlDatabase, { documents, packets }: { documents: number; packets: number }) {
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const queue = createPostgresExtractionQueueStore(workspace);
  const packetStore = createPostgresDocumentPacketStore(workspace);
  await createPostgresWorkspaceTemplateStore(workspace).createTemplate({
    templateId: "invoice", name: "Invoice", description: null, fields: STARTER_INVOICE_FIELDS, createdAt: at(0),
  });

  for (let index = 0; index < documents; index += 1) {
    const jobId = `job_${index}`;
    await queue.createQueuedExtractionJob({
      jobId, templateId: "invoice", templateVersion: 1, sourceFileKey: `${jobId}.pdf`, sourceMimeType: "application/pdf",
      sourceName: `${jobId}.pdf`, sourceFilePageCount: 1, submittedAt: at(index + 1),
    });
  }

  for (let index = 0; index < packets; index += 1) {
    const packetId = `packet_${index}`;
    await packetStore.createDocumentPacket({
      packetId, templateId: "invoice", templateVersion: 1, templateTags: [], sourceFileKey: `${packetId}.pdf`,
      sourceMimeType: "application/pdf", sourceName: `${packetId}.pdf`, sourceFilePageCount: 2, selectedPages: [1, 2],
      submittedAt: at(documents + index + 1), processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false },
    });
  }

  return { workspace, pages: createPostgresDocumentPageStore(workspace) };
}

test("a grouped Documents page keeps its entries, hydration and counts when Documents are deleted mid-read", async () => {
  await using database = await createTestControlDatabase();
  const { pages } = await seedDocuments(database, { documents: 3, packets: 1 });
  let reading: ReturnType<typeof pages.readDocumentPage> | undefined;

  try {
    await database.admin.transaction(async (tx) => {
      // Entry selection does not touch source_files; hydration does. Delete while the page waits between the two.
      await tx.run("LOCK TABLE source_files IN ACCESS EXCLUSIVE MODE");
      reading = pages.readDocumentPage({ pageSize: 10 });
      const deadline = performance.now() + 1_500;

      while (!await tx.get("SELECT 1 FROM pg_locks WHERE relation = 'source_files'::regclass AND NOT granted")) {
        if (performance.now() >= deadline) throw new Error("The page read did not reach hydration");
        await Bun.sleep(10);
      }

      await tx.run("UPDATE jobs SET deletion_requested = true WHERE id = ANY($1)", ["job_0", "job_2"]);
      await tx.run("UPDATE document_packets SET deletion_requested = true WHERE id = 'packet_0'");
    });

    const page = await reading!;
    expect(page.packets.map((packet) => packet.packet_id)).toEqual(["packet_0"]);
    expect(page.jobs.map((job) => job.job_id)).toEqual(["job_2", "job_1", "job_0"]);
    expect(page.counts).toMatchObject({ total: 3, status_counts: { queued: 3 } });
    expect(page.next).toBeNull();
  } finally {
    await reading?.catch(() => {});
  }

  const after = await pages.readDocumentPage({ pageSize: 10 });
  expect(after.packets).toEqual([]);
  expect(after.jobs.map((job) => job.job_id)).toEqual(["job_1"]);
  expect(after.counts).toMatchObject({ total: 1, status_counts: { queued: 1 } });
});

test("grouped Documents pages derive cursors from the page they return", async () => {
  await using database = await createTestControlDatabase();
  const { pages } = await seedDocuments(database, { documents: 3, packets: 2 });

  const first = await pages.readDocumentPage({ pageSize: 3 });
  expect(first.packets.map((packet) => packet.packet_id)).toEqual(["packet_1", "packet_0"]);
  expect(first.jobs.map((job) => job.job_id)).toEqual(["job_2"]);
  expect(first.next).toEqual({ createdAt: at(3), entryId: "document:job_2" });
  expect(first.counts.total).toBe(3);

  const second = await pages.readDocumentPage({
    pageSize: 3, cursor: { createdAt: first.next!.createdAt, jobId: first.next!.entryId },
  });

  expect(second.packets).toEqual([]);
  expect(second.jobs.map((job) => job.job_id)).toEqual(["job_1", "job_0"]);
  expect(second.next).toBeNull();
});

test("grouped Documents page hydration uses a fixed number of queries", async () => {
  await using database = await createTestControlDatabase();
  const { workspace } = await seedDocuments(database, { documents: 12, packets: 6 });

  async function countQueries(pageSize: number) {
    let queries = 0;

    const page = await workspace.readSnapshot((client) => {
      const db = postgresDatabase(client);

      const counted: PostgresDatabase = {
        ...db,
        all: (sql, ...parameters) => {
          queries += 1;

          return db.all(sql, ...parameters);
        },
        get: (sql, ...parameters) => {
          queries += 1;

          return db.get(sql, ...parameters);
        },
        run: (sql, ...parameters) => {
          queries += 1;

          return db.run(sql, ...parameters);
        },
      };

      return readPostgresDocumentPage(counted, { pageSize });
    });

    return { entries: page.jobs.length + page.packets.length, queries };
  }

  const small = await countQueries(8);
  const large = await countQueries(18);

  expect(small.entries).toBe(8);
  expect(large.entries).toBe(18);
  expect(large.queries).toBe(small.queries);
  expect(large.queries).toBeLessThanOrEqual(12);
});
