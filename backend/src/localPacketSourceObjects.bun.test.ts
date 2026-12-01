import { createTestControlDatabase, type TestControlDatabase } from "./testing/controlDatabaseFixture";
import { afterEach, expect, test } from "bun:test";
import { createLocalSourceObjectManifest, INSTALLATION_DESTINATION_ID } from "./localSourceObjectManifest";
import { createLocalSourceObjectCleanup } from "./localSourceObjectCleanup";

import { retainedObjectKey } from "./s3SourceObjectStore";

const databases: TestControlDatabase[] = [];

afterEach(async () => {
  for (const db of databases.splice(0)) await db.close();
});

async function database() {
  const db = await createTestControlDatabase();
  await db.seedWorkspaces("w");
  databases.push(db);

  return db;
}

const at = "2026-01-01T00:00:00.000Z";

test("packet upload recovery links accepted originals and deletes only abandoned attempts", async () => {
  const db = await database();
  const manifest = createLocalSourceObjectManifest(db);
  await manifest.prepare({ objectKey: "packet-accepted", destinationId: INSTALLATION_DESTINATION_ID, workspaceId: "w", ownerKind: "packet", ownerId: "pkt_accepted" });
  await manifest.prepare({ objectKey: "packet-abandoned", destinationId: INSTALLATION_DESTINATION_ID, workspaceId: "w", ownerKind: "packet", ownerId: "pkt_abandoned" });
  await db.admin.run("UPDATE source_object_manifest SET created_at = $1::text, prepared_at = $1::text::timestamptz", at);
  let releases = 0;

  const registry = {
    acquire: () => ({
      store: {
        getEvaluationDocumentSource: () => {
          throw new Error("Unexpected Evaluation source lookup");
        },
        getRetainedSourceFile: (id: string) =>
          id === "pkt_accepted" ? { retained_object_key: "packet-accepted" } : null,
      },
      release: () => {
        releases++;
      },
    }),
  };

  const deleted: string[] = [];

  const cleanup = createLocalSourceObjectCleanup({
    manifest,
    productStoreRegistry: registry,
    workspaceControl: { workspaceExists: async () => true },
    storeFor: async () => ({
      delete: async (key) => {
        deleted.push(key);
      },
    }),
    now: () => Date.now() + 3600_000,
  });

  await cleanup.run();
  expect(releases).toBe(2);
  expect(deleted).toEqual(["packet-abandoned"]);
  expect(await cleanup.snapshot()).toMatchObject({ preparing: 0, linked: 1, deleting: 0, linkedAfterRecovery: 1 });
  await manifest.markWorkspaceDeleting({ workspaceId: "w" });
  await cleanup.run();
  expect(deleted).toEqual(["packet-abandoned", "packet-accepted"]);
});

test("an unreadable packet database is not evidence that its original is orphaned", async () => {
  const db = await database();
  const manifest = createLocalSourceObjectManifest(db);
  await manifest.prepare({ objectKey: "packet", destinationId: INSTALLATION_DESTINATION_ID, workspaceId: "w", ownerKind: "packet", ownerId: "pkt" });
  await db.admin.run("UPDATE source_object_manifest SET created_at = $1::text, prepared_at = $1::text::timestamptz", at);
  let deletes = 0;

  const registry = {
    acquire: () => ({
      store: {
        getEvaluationDocumentSource: () => {
          throw new Error("Unexpected Evaluation source lookup");
        },
        getRetainedSourceFile: () => {
          throw new Error("unavailable");
        },
      },
      release: () => {},
    }),
  };

  await createLocalSourceObjectCleanup({
    manifest,
    productStoreRegistry: registry,
    workspaceControl: { workspaceExists: async () => true },
    storeFor: async () => ({
      delete: async () => {
        deletes++;
      },
    }),
    now: () => Date.now() + 3600_000,
  }).run();
  expect(deletes).toBe(0);
  expect(await manifest.counts()).toEqual({ preparing: 1, linked: 0, deleting: 0 });
});

test("packet originals get a distinct opaque storage path and each attempt remains unique", () => {
  const input = {
    prefix: "app/",
    namespace: "install",
    workspaceId: "w",
    jobId: "pkt_one",
    mimeType: "application/pdf",
    ownerKind: "packet" as const,
  };

  const first = retainedObjectKey(input);
  expect(first).toMatch(/^app\/install\/workspaces\/w\/packets\/pkt_one\/[a-f0-9-]+\.pdf$/);
  expect(retainedObjectKey(input)).not.toBe(first);
  expect(retainedObjectKey({ ...input, ownerKind: "job" })).toContain("/jobs/pkt_one/");
});

test("a backlog in one unreachable bucket never crowds other buckets out of a cleanup sweep", async () => {
  const db = await database();
  const manifest = createLocalSourceObjectManifest(db);

  for (let index = 0; index < 150; index += 1) {
    await manifest.prepare({
      objectKey: `stuck-${String(index).padStart(3, "0")}`,
      destinationId: "dst_unreachable",
      workspaceId: "w",
      ownerKind: "job",
      ownerId: `job_${index}`,
    });
  }

  await manifest.prepare({
    objectKey: "healthy",
    destinationId: INSTALLATION_DESTINATION_ID,
    workspaceId: "w",
    ownerKind: "job",
    ownerId: "job_healthy",
  });
  await manifest.markWorkspaceDeleting({ workspaceId: "w" });
  // Every stuck entry falls due before the healthy one.
  await db.admin.run("UPDATE source_object_manifest SET created_at = $1, next_attempt_at = $2", at, at);
  await db.admin.run("UPDATE source_object_manifest SET next_attempt_at = $1 WHERE object_key = 'healthy'", "2026-01-02T00:00:00.000Z");
  const deleted: string[] = [];
  let unreachableAttempts = 0;

  await createLocalSourceObjectCleanup({
    manifest,
    productStoreRegistry: { acquire: () => ({ store: { getRetainedSourceFile: () => null }, release() {} }) },
    workspaceControl: { workspaceExists: async () => false },
    storeFor: async (destinationId) => ({
      delete: async (key) => {
        if (destinationId === "dst_unreachable") {
          unreachableAttempts += 1;
          throw new Error("unreachable");
        }

        deleted.push(key);
      },
    }),
    now: () => Date.parse("2026-01-03T00:00:00.000Z"),
  }).run();

  expect(deleted).toEqual(["healthy"]);
  // The unreachable bucket stops at its first failure in the sweep.
  expect(unreachableAttempts).toBe(1);
});

test("cleanup sweeps a few buckets at a time and gives every due bucket a turn", async () => {
  const db = await database();
  const manifest = createLocalSourceObjectManifest(db);
  const failing = Array.from({ length: 9 }, (_, index) => `dst_failing_${index}`);

  for (const destinationId of [...failing, "dst_healthy"]) {
    await manifest.prepare({
      objectKey: `${destinationId}/object`,
      destinationId,
      workspaceId: "w",
      ownerKind: "job",
      ownerId: `job_${destinationId}`,
    });
  }

  await manifest.markWorkspaceDeleting({ workspaceId: "w" });
  await db.admin.run("UPDATE source_object_manifest SET created_at = $1, next_attempt_at = $2", at, at);
  // The healthy bucket falls due last, behind more failing buckets than one sweep takes.
  await db.admin.run("UPDATE source_object_manifest SET next_attempt_at = $1 WHERE destination_id = 'dst_healthy'", "2026-01-02T00:00:00.000Z");
  const deleted: string[] = [];
  let inFlight = 0;
  let peak = 0;
  // Hold each delete until four overlap, so the peak does not depend on runner speed.
  let releaseBatch = () => {};

  let batchStarted = new Promise<void>((resolve) => releaseBatch = resolve);

  const cleanup = createLocalSourceObjectCleanup({
    manifest,
    productStoreRegistry: { acquire: () => ({ store: { getRetainedSourceFile: () => null }, release() {} }) },
    workspaceControl: { workspaceExists: async () => false },
    storeFor: async (destinationId) => ({
      delete: async (key) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);

        if (inFlight === 4) releaseBatch();
        await Promise.race([batchStarted, Bun.sleep(1_000)]);
        inFlight -= 1;

        if (inFlight === 0) batchStarted = new Promise<void>((resolve) => releaseBatch = resolve);

        if (destinationId !== "dst_healthy") throw new Error("unreachable");
        deleted.push(key);
      },
    }),
    // Failed deletions back off well past this instant, so only never-tried work stays due.
    now: () => Date.parse("2026-01-03T00:00:00.000Z"),
    random: () => 0,
  });

  await cleanup.run();
  expect(peak).toBe(4);
  expect(deleted).toEqual([]);

  await cleanup.run();
  expect(deleted).toEqual(["dst_healthy/object"]);
});
