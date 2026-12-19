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
