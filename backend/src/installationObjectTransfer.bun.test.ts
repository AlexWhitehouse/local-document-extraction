import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readInstallationArchive, writeInstallationArchive } from "../../scripts/installationArchive";
import { copyInstallationObjects, installationObjectInventory } from "../../scripts/installationMoveObjects";
import { installationObjectStore, openSnapshotObject, uploadTransferObject, writeTransferObject } from "../../scripts/installationObjects";
import type { S3SourceStorageConfiguration } from "./localConfiguration";
import { startFakeS3Server } from "./testing/fakeS3Server";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const prefix = "document-extraction/namespace/";

const key = prefix + "workspaces/ws_a/working/jobs/doc/attempt/source.pdf";

const original = new Uint8Array(256 * 1024).map((_, index) => index % 251);

function storage(endpoint: string): S3SourceStorageConfiguration {
  return {
    bucket: "documents", region: "us-east-1", endpoint, forcePathStyle: true, prefix: "document-extraction/",
    accessKeyId: "test-access", secretAccessKey: "test-secret",
  };
}

/** Object storage whose reads report the stored size but may stream different bytes, ending cleanly. */
async function objectFixture() {
  const s3 = startFakeS3Server();
  const corruptedReads = new Map<string, (bytes: Uint8Array) => Uint8Array>();

  const reads = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const upstream = await fetch(s3.endpoint + url.pathname + url.search, { method: request.method });
      const corrupt = corruptedReads.get(decodeURIComponent(url.pathname.split("/").slice(2).join("/")));

      if (request.method !== "GET" || !corrupt || !upstream.ok) return upstream;
      const bytes = corrupt(new Uint8Array(await upstream.arrayBuffer()));

      // A streamed body has no content length, so the reader sees a clean end of stream.
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }), { headers: { "content-type": upstream.headers.get("content-type") ?? "application/octet-stream" } });
    },
  });

  const target = startFakeS3Server();
  const directory = await mkdtemp(join(tmpdir(), "installation-object-transfer-"));

  cleanups.push(s3.stop, () => reads.stop(true), target.stop, () => rm(directory, { recursive: true, force: true }));
  s3.objects.set(key, { bytes: original, type: "application/pdf" });

  const targetStore = installationObjectStore(storage(target.endpoint));

  return {
    corruptedReads, target, directory,
    source: installationObjectStore(storage(reads.url.href)),
    targetStore,
    moveTarget: { ...targetStore, verifyOwnership: async () => false, deleteOwned: (owned: string) => targetStore.delete(owned) },
  };
}

async function archiveObject(path: string, content: AsyncIterable<Uint8Array>) {
  await writeInstallationArchive(path, "fixture passphrase", [{ name: "objects/" + key, content }]);
}

test("export, restore and move preserve an object's exact bytes", async () => {
  const fixture = await objectFixture();
  const archive = join(fixture.directory, "installation.dxa");

  await archiveObject(archive, await openSnapshotObject(fixture.source, key));
  await readInstallationArchive(archive, "fixture passphrase", async (_name, content) => {
    const restored = join(fixture.directory, "restored");
    const digest = await writeTransferObject(restored, content, {});

    expect(digest.size).toBe(original.length);
    await uploadTransferObject(fixture.targetStore, key, restored, digest, "application/pdf");
  });
  expect(fixture.target.objects.get(key)?.bytes).toEqual(original);

  fixture.target.objects.clear();
  const inventory = await installationObjectInventory(fixture.source, prefix);

  expect(await copyInstallationObjects(fixture.source, fixture.moveTarget, inventory, fixture.directory, new AbortController().signal))
    .toEqual(inventory);
  expect(fixture.target.objects.get(key)?.bytes).toEqual(original);
});

test.each([
  ["ends cleanly before", (bytes: Uint8Array) => bytes.subarray(0, bytes.length / 2), "ended before its recorded size"],
  ["runs past", (bytes: Uint8Array) => new Uint8Array([...bytes, 1]), "larger than its recorded size"],
])("an object stream that %s the stored size fails export and move", async (_label, corrupt, message) => {
  const fixture = await objectFixture();
  const archive = join(fixture.directory, "installation.dxa");

  fixture.corruptedReads.set(key, corrupt);
  await expect(archiveObject(archive, await openSnapshotObject(fixture.source, key))).rejects.toThrow(message);
  expect(await readdir(fixture.directory)).toEqual([]);

  const inventory = await installationObjectInventory(fixture.source, prefix);

  await expect(copyInstallationObjects(fixture.source, fixture.moveTarget, inventory, fixture.directory, new AbortController().signal))
    .rejects.toThrow(message);
  expect(fixture.target.objects.size).toBe(0);
  expect(await readdir(fixture.directory)).toEqual([]);
});

test("a missing object fails an export but leaves a move to reconcile it", async () => {
  const fixture = await objectFixture();
  const missing = prefix + "workspaces/ws_a/working/jobs/gone/attempt/source.pdf";

  await expect(openSnapshotObject(fixture.source, missing)).rejects.toThrow("A Source referenced by the snapshot is missing.");

  const inventory = new Map([[key, { size: original.length }], [missing, { size: 7 }]]);
  const copied = await copyInstallationObjects(fixture.source, fixture.moveTarget, inventory, fixture.directory, new AbortController().signal);

  expect([...copied.keys()]).toEqual([key]);
});

test("a cancelled export stops reading the object and keeps no archive", async () => {
  const fixture = await objectFixture();
  const archive = join(fixture.directory, "installation.dxa");
  const cancel = new AbortController();
  const content = await openSnapshotObject(fixture.source, key, cancel.signal);

  cancel.abort(new Error("Export cancelled."));
  await expect(archiveObject(archive, content)).rejects.toThrow("Export cancelled.");
  expect(await readdir(fixture.directory)).toEqual([]);
});
