import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { createInstallationSourceFiles } from "./installationSourceFiles";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { createMcpUploadStore } from "./mcp/uploads";
import { SourceObjectExistsError } from "./s3SourceObjectStore";
import { SOURCE_ACTIVE_DIRECTORY, SOURCE_CACHE_DIRECTORY } from "./sourceScratchCache";
import { testObjectStorage } from "./testing/installationObjectStorage";

async function fixture(cacheBytes?: number) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "installation-source-files-"));
  const namespace = crypto.randomUUID();
  const configuration = testObjectStorage();
  const sources = createInstallationSourceFiles({ configuration, namespace, stateDirectory, cacheBytes });
  const workspaceId = "shared-workspace";
  const active = join(stateDirectory, SOURCE_ACTIVE_DIRECTORY);
  await mkdir(active, { recursive: true });

  return {
    stateDirectory, namespace, sources, workspaceId, active,
    cache: join(stateDirectory, SOURCE_CACHE_DIRECTORY),
    write: (jobId: string, bytes: Uint8Array) => sources.write({ workspaceId, jobId, mimeType: "image/png", bytes }),
    async cleanup() {
      try {
        await sources.eraseWorkspace(workspaceId);
      } finally {
        await rm(stateDirectory, { force: true, recursive: true });
      }
    },
  };
}

test("the scratch cache evicts the least recently used file and refetches after removal during processing", async () => {
  const f = await fixture(8);
  const otherWorkspace = "other-workspace";

  try {
    const first = await f.write("first", new Uint8Array([1, 1, 1, 1]));
    const second = await f.write("second", new Uint8Array([2, 2, 2, 2]));
    const third = await f.write("third", new Uint8Array([3, 3, 3, 3]));
    const resolve = (key: string) => f.sources.resolveProcessingSource(key, f.active);
    const firstPath = (await resolve(first)).path;
    const secondPath = (await resolve(second)).path;
    await Bun.sleep(10);
    await resolve(first);
    await Bun.sleep(10);
    await resolve(third);

    const cached = await Promise.all((await readdir(f.cache)).map((name) => stat(join(f.cache, name))));
    expect(cached).toHaveLength(2);
    expect(cached.reduce((bytes, entry) => bytes + entry.size, 0)).toBe(8);
    expect(cached.map((entry) => entry.ino)).toContain((await stat(firstPath)).ino);
    expect(cached.map((entry) => entry.ino)).not.toContain((await stat(secondPath)).ino);

    await rm(f.cache, { force: true, recursive: true });
    expect(await Bun.file(firstPath).bytes()).toEqual(new Uint8Array([1, 1, 1, 1]));
    const refetched = await resolve(first);
    expect(await Bun.file(refetched.path).bytes()).toEqual(new Uint8Array([1, 1, 1, 1]));
    expect((await stat(refetched.path)).ino).not.toBe((await stat(firstPath)).ino);
    expect(await readdir(f.cache)).toHaveLength(1);

    const other = await f.sources.write({ workspaceId: otherWorkspace, jobId: "other", mimeType: "image/png", bytes: new Uint8Array([4, 4, 4, 4]) });
    const otherPath = (await resolve(other)).path;
    await f.sources.eraseWorkspace(f.workspaceId);
    const [remaining] = await readdir(f.cache);
    expect(remaining).toBeDefined();
    expect((await stat(join(f.cache, remaining!))).ino).toBe((await stat(otherPath)).ino);
  } finally {
    await f.sources.eraseWorkspace(otherWorkspace);
    await f.cleanup();
  }
});

test("a second process with empty scratch can resolve a job and a staged MCP Source", async () => {
  const f = await fixture();
  await using control = await createTestControlDatabase();

  try {
    const key = await f.write("cross-process", new Uint8Array([1, 2, 3]));
    const uploads = createMcpUploadStore(control, f.sources.staging);
    const upload = await uploads.create({ kind: "delegated", userId: "user", clientId: "client", grantId: "grant", workspaceId: f.workspaceId, scopes: ["documents:submit"] }, "documents:submit");
    expect(await uploads.claim(f.workspaceId, upload.id)).toBe(true);
    const staged = await f.sources.staging.put({ workspaceId: f.workspaceId, purpose: "mcp-upload", file: new Blob(["MCP"]), mimeType: "application/pdf" });
    expect(await uploads.save(f.workspaceId, upload.id, { name: "upload.pdf", mimeType: "application/pdf", size: 3 }, staged)).toBe(true);
    const readerDirectory = join(f.stateDirectory, "other-machine");

    const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", `
      import { createPostgresPool, postgresDatabase } from "./postgresConnection";
      import { mkdir } from "node:fs/promises";
      import { join } from "node:path";
      import { createInstallationSourceFiles } from "./installationSourceFiles";
      import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { createMcpUploadStore } from "./mcp/uploads";
      import { testObjectStorage } from "./testing/installationObjectStorage";
      const [namespace, stateDirectory, key, uploadId, workspaceId] = process.argv.slice(1);
      const sources = createInstallationSourceFiles({ namespace, stateDirectory, configuration: testObjectStorage() });
      const pool = createPostgresPool(new URL(process.env.TEST_SOURCE_CONTROL_URL));
      const uploads = createMcpUploadStore(postgresDatabase(pool), sources.staging);
      const active = join(stateDirectory, "scratch", "active");
      await mkdir(active, { recursive: true });
      const { path } = await sources.resolveProcessingSource(key, active);
      const job = Array.from(await Bun.file(path).bytes());
      const row = await uploads.get(workspaceId, uploadId);
      const upload = await (await uploads.open(row)).text();
      await pool.end();
      process.stdout.write(JSON.stringify({ job, upload }));
    `, f.namespace, readerDirectory, key, upload.id, f.workspaceId], { env: { ...process.env, TEST_SOURCE_CONTROL_URL: control.url.href }, cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });

    const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, errors).toBe(0);
    expect(JSON.parse(output)).toEqual({ job: [1, 2, 3], upload: "MCP" });

    await f.sources.eraseWorkspace(f.workspaceId);
    expect(await f.sources.read(key)).toBeNull();
    expect(await f.sources.staging.open(staged)).toBeNull();
  } finally {
    await f.cleanup();
  }
}, 15_000);

test("existing packed and legacy page views remain readable, and installation keys cannot be overwritten", async () => {
  const f = await fixture();

  try {
    const pdf = await PDFDocument.create();
    pdf.addPage([200, 400]);
    pdf.addPage([300, 400]);
    const bytes = await pdf.save();
    const parent = await f.sources.write({ workspaceId: f.workspaceId, jobId: "packet", mimeType: "application/pdf", bytes });

    await expect(f.sources.write({
      workspaceId: f.workspaceId, jobId: "packet", mimeType: "application/pdf", bytes: new Uint8Array([0]), destinationKey: parent,
    })).rejects.toBeInstanceOf(SourceObjectExistsError);
    expect(await f.sources.read(parent)).toEqual(bytes);
    const view = f.sources.newJobKey!({ workspaceId: f.workspaceId, jobId: "child", extension: "pdfview" });
    const physical = `${testObjectStorage().prefix}${f.namespace}/${view}`;
    await f.sources.objects.put({
      key: physical,
      file: new Blob([JSON.stringify({ version: 1, identity: parent, pages: [2] }), "\n", Uint8Array.from(bytes)]),
      mimeType: "application/octet-stream",
    });
    const keys: string[] = [];

    for await (const item of f.sources.objects.list(physical.slice(0, physical.lastIndexOf("/") + 1))) keys.push(item.key);
    expect(keys).toEqual([physical]);
    await f.sources.delete(parent);
    const selected = await f.sources.read(view);

    if (!selected) throw new Error("View missing after parent deletion");
    const document = await PDFDocument.load(selected);
    expect(document.getPages().map((page) => page.getWidth())).toEqual([300]);
    expect(await readdir(f.cache)).toHaveLength(1);
    await rm(f.cache, { force: true, recursive: true });
    expect(await f.sources.read(view)).not.toBeNull();
    expect(await readdir(f.cache)).toHaveLength(1);

    const legacy = view.replace(/source\.pdfview$/, "source.view");
    const backing = legacy.replace(/source\.view$/, "source.backing");
    const prefix = physical.slice(0, -view.length);
    await f.sources.objects.put({ key: prefix + backing, file: new Blob([Uint8Array.from(bytes)]), mimeType: "application/pdf" });
    await f.sources.objects.put({ key: prefix + legacy, file: new Blob([JSON.stringify({ version: 1, identity: parent, pages: [1] })]), mimeType: "application/json" });
    const legacyPdf = await f.sources.read(legacy);

    if (!legacyPdf) throw new Error("Legacy view missing");
    expect((await PDFDocument.load(legacyPdf)).getPages().map((page) => page.getWidth())).toEqual([200]);
    await f.sources.delete(view);
    await f.sources.delete(legacy);
    expect(await f.sources.read(view)).toBeNull();
    expect(await f.sources.read(legacy)).toBeNull();
    expect(await f.sources.read(backing)).toBeNull();
  } finally {
    await f.cleanup();
  }
}, 15_000);
