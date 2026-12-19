import { expect, test } from "bun:test";
import {
  deleteDeferredInstallationObjects, holdInstallationObjectCleanup, installationObjectCleanupIsBusy, protectInstallationObjectDelete,
  queueInstallationObjectDeletes,
} from "./postgresInstallationObjects";
import { checkS3Bucket, checkS3BucketPolicy, createManagedS3ObjectClient, createS3ObjectReader, createS3ObjectWriter } from "./s3Client";
import { createPostgresMaintenanceDatabase } from "./postgresConnection";
import { runUnclaimedScheduledItem } from "./scheduledTaskItem";
import { createS3SourceObjectStore } from "./s3SourceObjectStore";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { startFakeS3Server } from "./testing/fakeS3Server";
import { testObjectStorage } from "./testing/installationObjectStorage";

test("conditional object writes preserve the first contents and an export holds cleanup until release", async () => {
  await using database = await createTestControlDatabase();
  const { admin } = database;
  const storage = testObjectStorage();
  const prefix = `${storage.prefix}installation-test-${crypto.randomUUID()}/`;
  const key = prefix + "Source & receipt #1.txt";
  const immediate = prefix + "immediate.txt";
  const objects = createManagedS3ObjectClient(storage, 5_000, 5_000);
  const writeOnce = createS3ObjectWriter(storage);
  const read = createS3ObjectReader(storage, 5_000);

  const stat = async (objectKey: string) => {
    const { size, type, body } = await read(objectKey);
    await body.cancel();

    return { size, type };
  };

  const runtime = createPostgresMaintenanceDatabase(database.url, { runtime: true });

  const write = (contents: string) => writeOnce({
    key, file: new Blob([contents]), mimeType: "text/plain", deadlineMs: 5_000,
  });

  try {
    await checkS3Bucket(storage);
    await checkS3BucketPolicy(storage);
    const attempts = ["first writer", "second writer"];
    const statuses = await Promise.all(attempts.map(write));
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.some((status) => status === 409 || status === 412)).toBe(true);
    expect(await write("later writer")).toBe(412);

    const winner = attempts[statuses.indexOf(200)];
    expect(new TextDecoder().decode(await objects.file(key).arrayBuffer())).toBe(winner);
    expect(await new Response((await read(key)).body).text()).toBe(winner);
    expect(await stat(key)).toEqual({ size: winner?.length, type: "text/plain" });
    expect((await objects.list({ prefix, continuationToken: undefined })).contents).toMatchObject([{ key, size: winner?.length }]);

    await holdInstallationObjectCleanup(admin, true);
    await protectInstallationObjectDelete(admin, key, () => objects.delete(key));
    await protectInstallationObjectDelete(admin, key, () => objects.delete(key));
    const removed: string[] = [];

    const clean = () => deleteDeferredInstallationObjects(admin, async (keys, signal) => {
      const deleted = await createS3SourceObjectStore(storage).deleteMany(keys, signal);
      removed.push(...deleted);

      return deleted;
    }, runUnclaimedScheduledItem);

    await clean();
    expect(removed).toEqual([]);
    expect(await stat(key)).toMatchObject({ size: winner?.length });

    await holdInstallationObjectCleanup(admin, false);
    await clean();
    await clean();
    expect(removed).toEqual([key]);
    await expect(stat(key)).rejects.toMatchObject({ code: "NoSuchKey" });

    expect(await objects.write(immediate, new Blob(["temporary"]), { type: "text/plain" })).toBe(9);
    await protectInstallationObjectDelete(runtime.db, immediate, () => objects.delete(immediate));
    expect((await objects.list({ prefix, continuationToken: undefined })).contents).toEqual([]);
  } finally {
    await Promise.all([objects.delete(key), objects.delete(immediate), runtime.close()]);
  }
}, 10_000);

test("an interrupted delete blocks export until deferred cleanup settles the reservation", async () => {
  await using database = await createTestControlDatabase();
  const { admin } = database;
  const key = "ambiguous-delete";
  await expect(protectInstallationObjectDelete(admin, key, async () => {
    throw new Error("The delete acknowledgement was lost");
  })).rejects.toThrow("acknowledgement was lost");
  expect(await installationObjectCleanupIsBusy(admin)).toBe(true);
  await admin.run("UPDATE installation_object_delete_reservations SET retry_at = clock_timestamp() WHERE object_key = $1", key);
  await expect(installationObjectCleanupIsBusy(admin)).rejects.toThrow("unfinished Source delete");

  const deleted: string[] = [];
  await deleteDeferredInstallationObjects(admin, async (keys) => {
    deleted.push(...keys);

    return keys;
  }, runUnclaimedScheduledItem);
  expect(deleted).toEqual([key]);
  expect(await installationObjectCleanupIsBusy(admin)).toBe(false);
});

test("working Source cleanup enqueues without S3 and batches deletes after completion", async () => {
  await using database = await createTestControlDatabase();
  const fake = startFakeS3Server();
  const { caFile: _caFile, ...configuration } = testObjectStorage();
  const objects = createS3SourceObjectStore({ ...configuration, endpoint: fake.endpoint, forcePathStyle: true });
  const keys = ["source1", "source&2", "source<3"];

  try {
    for (const key of keys) {
      await objects.put({ key, file: new Blob(["PDF"]), mimeType: "application/pdf" });
    }

    await queueInstallationObjectDeletes(database.admin, keys);
    expect(fake.state.deleteRequests).toBe(0);
    expect(fake.objects.size).toBe(3);
    await deleteDeferredInstallationObjects(database.admin, objects.deleteMany, runUnclaimedScheduledItem);
    expect(fake.state.deleteRequests).toBe(1);
    expect(fake.objects.size).toBe(0);
    expect(await database.admin.get("SELECT 1 FROM installation_object_deletions")).toBeNull();
  } finally {
    fake.stop();
  }
});

const deferredKeys = (count: number) => Array.from({ length: count }, (_, index) => `deferred-${String(index).padStart(4, "0")}`);

test("one deferred delete run drains every batch with bounded concurrency", async () => {
  await using database = await createTestControlDatabase();
  const keys = deferredKeys(25);
  const removed: string[] = [];
  let inFlight = 0;
  let mostInFlight = 0;
  await queueInstallationObjectDeletes(database.admin, keys);

  const outcome = await deleteDeferredInstallationObjects(database.admin, async (batch) => {
    inFlight += 1;
    mostInFlight = Math.max(mostInFlight, inFlight);
    await Bun.sleep(20);
    removed.push(...batch);
    inFlight -= 1;

    return batch;
  }, runUnclaimedScheduledItem, { batchSize: 4, concurrency: 3 });

  expect(outcome).toEqual({ moreWork: false });
  expect(removed.sort()).toEqual(keys);
  expect(mostInFlight).toBe(3);
  expect(await database.admin.get("SELECT 1 FROM installation_object_deletions")).toBeNull();
  expect(await database.admin.get("SELECT 1 FROM installation_object_delete_reservations")).toBeNull();
});

test("a deferred delete run stops when its budget runs out and asks to continue", async () => {
  await using database = await createTestControlDatabase();
  const keys = deferredKeys(20);
  const removed: string[] = [];
  let clock = 0;
  await queueInstallationObjectDeletes(database.admin, keys);

  const remove = async (batch: string[]) => {
    clock += 10;
    removed.push(...batch);

    return batch;
  };

  const drain = { batchSize: 2, concurrency: 1, budgetMs: 25, now: () => clock };
  expect(await deleteDeferredInstallationObjects(database.admin, remove, runUnclaimedScheduledItem, drain)).toEqual({ moreWork: true });
  expect(removed).toEqual(keys.slice(0, 6));

  clock = 0;
  expect(await deleteDeferredInstallationObjects(database.admin, remove, runUnclaimedScheduledItem, { ...drain, budgetMs: 1_000 }))
    .toEqual({ moreWork: false });
  expect(removed).toEqual(keys);
});

test("a failed deferred delete batch stops the run and leaves later keys queued", async () => {
  await using database = await createTestControlDatabase();
  const keys = deferredKeys(10);
  const attempts: string[][] = [];
  await queueInstallationObjectDeletes(database.admin, keys);

  await expect(deleteDeferredInstallationObjects(database.admin, async (batch) => {
    attempts.push(batch);

    return batch.slice(1);
  }, runUnclaimedScheduledItem, { batchSize: 2, concurrency: 1 })).rejects.toThrow("could not be deleted");

  expect(attempts).toEqual([keys.slice(0, 2)]);
  const queued = await database.admin.all<{ object_key: string }>("SELECT object_key FROM installation_object_deletions ORDER BY 1");
  expect(queued.map(({ object_key }) => object_key)).toEqual([keys[0], ...keys.slice(2)]);
});

test("one deferred delete run clears the backlog of 30 s at 100 Sources/s", async () => {
  await using database = await createTestControlDatabase();
  const fake = startFakeS3Server();
  const { caFile: _caFile, ...configuration } = testObjectStorage();
  const objects = createS3SourceObjectStore({ ...configuration, endpoint: fake.endpoint, forcePathStyle: true });
  const keys = deferredKeys(3_000);

  try {
    for (const key of keys) fake.objects.set(key, { bytes: new Uint8Array(), type: "application/pdf" });
    await queueInstallationObjectDeletes(database.admin, keys);
    expect(await deleteDeferredInstallationObjects(database.admin, objects.deleteMany, runUnclaimedScheduledItem)).toEqual({ moreWork: false });
    expect(fake.state.deleteRequests).toBe(6);
    expect(fake.objects.size).toBe(0);
    expect(await database.admin.get("SELECT 1 FROM installation_object_deletions")).toBeNull();
  } finally {
    fake.stop();
  }
});
