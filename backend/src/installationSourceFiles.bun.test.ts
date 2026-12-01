import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { createInstallationSourceFiles } from "./installationSourceFiles";
import { createLocalWorkspaceControl } from "./localWorkspaceControl";
import { createLocalWorkspaceDeletion } from "./localWorkspaceDeletion";
import { ABANDONED_SOURCE_PUBLICATION_SECONDS, protectInstallationSourcePublication } from "./postgresSourcePublications";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { createMcpUploadStore } from "./mcp/uploads";
import { SourceObjectExistsError, SourceObjectMissingError } from "./s3SourceObjectStore";
import { SOURCE_ACTIVE_DIRECTORY, SOURCE_CACHE_DIRECTORY } from "./sourceScratchCache";
import { testObjectStorage } from "./testing/installationObjectStorage";

test("Workspace erasure waits for working and staging publications from another machine", async () => {
  await using database = await createTestControlDatabase();

  const f = await fixture(undefined, (workspaceId, key, put) =>
    protectInstallationSourcePublication(database.pool, workspaceId, key, async () => {
      started += 1;

      if (started === 2) publishing.resolve();
      await resume.promise;
      await put();
    }));

  const publishing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let started = 0;
  const { workspaceId, sources } = f;
  await database.seedWorkspaces(workspaceId);
  const workspaceControl = createLocalWorkspaceControl(database);

  const deletion = createLocalWorkspaceDeletion({
    sourceFileStore: sources, workspaceControl, durable: { pool: database.pool, wake() {} },
  });

  const uploads = Promise.all([
    f.write("job", new Uint8Array([1, 2, 3])),
    sources.staging.put({ workspaceId, purpose: "upload", file: new Blob(["staged"]), mimeType: "image/png" }),
  ]);

  try {
    await Promise.race([publishing.promise, uploads.then(() => { throw new Error("Uploads finished before the publication gate"); })]);
    expect(await database.admin.all("SELECT id FROM source_object_publications WHERE workspace_id = $1", workspaceId)).toHaveLength(2);
    await workspaceControl.recordWorkspaceDeletionIntent({ workspaceId });
    await workspaceControl.revokeWorkspaceForDeletion({ workspaceId });
    const lease = { claimToken: crypto.randomUUID() };
    await database.admin.run(`UPDATE workspace_deletion_intents
      SET cleanup_phase = 'working_objects', claim_token = $2, lease_expires_at = clock_timestamp() + interval '30 seconds'
      WHERE workspace_id = $1`, workspaceId, lease.claimToken);

    expect(await deletion.eraseRevokedWorkspace(workspaceId, lease)).toBe(false);
    expect(await database.admin.get("SELECT cleanup_phase FROM workspace_deletion_intents WHERE workspace_id = $1", workspaceId))
      .toEqual({ cleanup_phase: "working_objects" });
    await expect(f.write("too-late", new Uint8Array([1]))).rejects.toMatchObject({ code: "workspace_deleting" });

    resume.resolve();
    const [working, staged] = await uploads;
    expect(await sources.read(working, workspaceId)).not.toBeNull();
    expect(await sources.staging.open(staged, workspaceId)).not.toBeNull();
    expect(await database.admin.all("SELECT id FROM source_object_publications WHERE workspace_id = $1", workspaceId)).toEqual([]);
    expect(await deletion.eraseRevokedWorkspace(workspaceId, lease)).toBe(true);
    expect(await sources.read(working, workspaceId)).toBeNull();
    expect(await sources.staging.open(staged, workspaceId)).toBeNull();
    expect(await database.admin.get("SELECT cleanup_phase FROM workspace_deletion_intents WHERE workspace_id = $1", workspaceId))
      .toEqual({ cleanup_phase: "database" });
  } finally {
    resume.resolve();
    await uploads.catch(() => {});
    await f.cleanup();
  }
});

test("a lost PUT acknowledgement leaves a durable publication", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("publisher");
  const objectKey = "workspaces/publisher/staging/upload/key";
  await expect(protectInstallationSourcePublication(database.pool, "publisher", objectKey, async () => {
    throw new Error("Lost upload acknowledgement");
  })).rejects.toThrow("Lost upload acknowledgement");
  expect(await database.admin.get("SELECT workspace_id, object_key FROM source_object_publications"))
    .toEqual({ workspace_id: "publisher", object_key: objectKey });
});

test("Workspace erasure settles publications abandoned past their deadline and waits for recent ones", async () => {
  await using database = await createTestControlDatabase();
  const f = await fixture();
  const { workspaceId, sources } = f;
  await database.seedWorkspaces(workspaceId);
  const workspaceControl = createLocalWorkspaceControl(database);

  const deletion = createLocalWorkspaceDeletion({
    sourceFileStore: sources, workspaceControl, durable: { pool: database.pool, wake() {} },
  });

  const reserve = (key: string, ageSeconds: number) => database.admin.run(`INSERT INTO source_object_publications
    (workspace_id, object_key, started_at) VALUES ($1, $2, clock_timestamp() - make_interval(secs => $3))`,
  workspaceId, key, ageSeconds);

  const reservations = () => database.admin.all<{ object_key: string }>(
    "SELECT object_key FROM source_object_publications WHERE workspace_id = $1", workspaceId,
  );

  try {
    await reserve("abandoned", ABANDONED_SOURCE_PUBLICATION_SECONDS + 60);
    await reserve("recent", 30);
    await workspaceControl.recordWorkspaceDeletionIntent({ workspaceId });
    await workspaceControl.revokeWorkspaceForDeletion({ workspaceId });
    const lease = { claimToken: crypto.randomUUID() };
    await database.admin.run(`UPDATE workspace_deletion_intents
      SET cleanup_phase = 'working_objects', claim_token = $2, lease_expires_at = clock_timestamp() + interval '30 seconds'
      WHERE workspace_id = $1`, workspaceId, lease.claimToken);

    expect(await deletion.eraseRevokedWorkspace(workspaceId, lease)).toBe(false);
    expect(await reservations()).toEqual([{ object_key: "recent" }]);

    await database.admin.run(`UPDATE source_object_publications
      SET started_at = clock_timestamp() - make_interval(secs => $2) WHERE workspace_id = $1`,
    workspaceId, ABANDONED_SOURCE_PUBLICATION_SECONDS + 60);
    expect(await deletion.eraseRevokedWorkspace(workspaceId, lease)).toBe(true);
    expect(await reservations()).toEqual([]);
    expect(await database.admin.get("SELECT cleanup_phase FROM workspace_deletion_intents WHERE workspace_id = $1", workspaceId))
      .toEqual({ cleanup_phase: "database" });
  } finally {
    await f.cleanup();
  }
});

test("working and staged Sources require the caller's Workspace before reading or deleting", async () => {
  const f = await fixture();

  try {
    const key = await f.write("protected-job", new Uint8Array([42]));
    const staged = await f.sources.staging.put({ workspaceId: f.workspaceId, purpose: "upload", file: new Blob(["staged"]), mimeType: "image/png" });
    await expect(f.sources.read(key, "different-workspace")).rejects.toBeInstanceOf(SourceObjectMissingError);
    await expect(f.sources.delete(key, "different-workspace")).rejects.toBeInstanceOf(SourceObjectMissingError);
    await expect(f.sources.resolveProcessingSource(key, f.active, "different-workspace")).rejects.toBeInstanceOf(SourceObjectMissingError);
    await expect(f.sources.staging.open(staged, "different-workspace")).rejects.toBeInstanceOf(SourceObjectMissingError);
    await expect(f.sources.staging.delete(staged, "different-workspace")).rejects.toBeInstanceOf(SourceObjectMissingError);
    expect(await f.sources.read(key, f.workspaceId)).toEqual(new Uint8Array([42]));
    expect(await (await f.sources.staging.open(staged, f.workspaceId))?.text()).toBe("staged");
  } finally {
    await f.cleanup();
  }
});

async function fixture(cacheBytes?: number, protectPublication?: Parameters<typeof createInstallationSourceFiles>[0]["protectPublication"]) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "installation-source-files-"));
  const namespace = crypto.randomUUID();
  const configuration = testObjectStorage();
  const sources = createInstallationSourceFiles({ configuration, namespace, stateDirectory, cacheBytes, protectPublication });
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
    const resolve = (key: string) => f.sources.resolveProcessingSource(key, f.active, f.workspaceId);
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
    const otherPath = (await f.sources.resolveProcessingSource(other, f.active, otherWorkspace)).path;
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
  await control.seedWorkspaces(f.workspaceId);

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
      const { path } = await sources.resolveProcessingSource(key, active, workspaceId);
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
    expect(await f.sources.read(key, f.workspaceId)).toBeNull();
    expect(await f.sources.staging.open(staged, f.workspaceId)).toBeNull();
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
    expect(await f.sources.read(parent, f.workspaceId)).toEqual(bytes);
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
    await f.sources.delete(parent, f.workspaceId);
    const selected = await f.sources.read(view, f.workspaceId);

    if (!selected) throw new Error("View missing after parent deletion");
    const document = await PDFDocument.load(selected);
    expect(document.getPages().map((page) => page.getWidth())).toEqual([300]);
    expect(await readdir(f.cache)).toHaveLength(1);
    await rm(f.cache, { force: true, recursive: true });
    expect(await f.sources.read(view, f.workspaceId)).not.toBeNull();
    expect(await readdir(f.cache)).toHaveLength(1);

    const legacy = view.replace(/source\.pdfview$/, "source.view");
    const backing = legacy.replace(/source\.view$/, "source.backing");
    const prefix = physical.slice(0, -view.length);
    await f.sources.objects.put({ key: prefix + backing, file: new Blob([Uint8Array.from(bytes)]), mimeType: "application/pdf" });
    await f.sources.objects.put({ key: prefix + legacy, file: new Blob([JSON.stringify({ version: 1, identity: parent, pages: [1] })]), mimeType: "application/json" });
    const legacyPdf = await f.sources.read(legacy, f.workspaceId);

    if (!legacyPdf) throw new Error("Legacy view missing");
    expect((await PDFDocument.load(legacyPdf)).getPages().map((page) => page.getWidth())).toEqual([200]);
    await f.sources.delete(view, f.workspaceId);
    await f.sources.delete(legacy, f.workspaceId);
    expect(await f.sources.read(view, f.workspaceId)).toBeNull();
    expect(await f.sources.read(legacy, f.workspaceId)).toBeNull();
    expect(await f.sources.read(backing, f.workspaceId)).toBeNull();
  } finally {
    await f.cleanup();
  }
}, 15_000);

test("staging sweeps both prefixes without listing working objects", async () => {
  const directory = await mkdtemp(join(tmpdir(), "staging-prefix-"));
  const prefix = "installation/";
  const current = "staging/workspace/upload/current";
  const legacy = "workspaces/workspace/staging/upload/legacy";
  const fresh = "staging/workspace/upload/fresh";
  const listRequests: string[] = [];
  const deletes: string[] = [];

  const endpoint = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const key = url.pathname.slice("/bucket/".length);
      const requestedPrefix = url.searchParams.get("prefix");

      if (request.method === "DELETE") {
        deletes.push(key);

        return new Response(null, { status: 204 });
      }

      if (request.method === "PUT") return new Response(null, { headers: { etag: '"1"' } });

      if (requestedPrefix === null) return new Response(null, { status: 404 });
      const delimiter = url.searchParams.get("delimiter");
      listRequests.push(requestedPrefix + (delimiter ? " (delimiter /)" : ""));

      const entry = (relative: string, date: string) =>
        `<Contents><Key>${prefix + relative}</Key><Size>1</Size><LastModified>${date}</LastModified></Contents>`;

      const old = "2020-01-01T00:00:00Z";
      let items = "";

      if (requestedPrefix === prefix + "workspaces/") {
        items = delimiter === "/" ? `<CommonPrefixes><Prefix>${prefix}workspaces/workspace/</Prefix></CommonPrefixes>`
          : entry(legacy, old) + entry("workspaces/workspace/working/jobs/job/run/source.pdf", old);
      } else if (requestedPrefix === prefix + "staging/") {
        items = entry(current, old) + entry(fresh, new Date().toISOString());
      } else if (requestedPrefix === prefix + "workspaces/workspace/staging/") items = entry(legacy, old);

      return new Response(`<ListBucketResult>${items}</ListBucketResult>`, { headers: { "content-type": "application/xml" } });
    },
  });

  let useLegacyStaging = true;

  const sources = createInstallationSourceFiles({
    configuration: {
      endpoint: endpoint.url.origin, prefix: "", bucket: "bucket", region: "us-east-1",
      accessKeyId: "test", secretAccessKey: "test", forcePathStyle: true,
    },
    stateDirectory: directory, namespace: "installation", useLegacyStaging: () => useLegacyStaging,
  });

  try {
    const upload = { workspaceId: "workspace", purpose: "upload", file: new Blob(["x"]), mimeType: "image/png" };
    expect(await sources.staging.put(upload)).toStartWith("workspaces/workspace/staging/upload/");
    useLegacyStaging = false;
    expect(await sources.staging.put(upload)).toStartWith("staging/workspace/upload/");
    await sources.sweepStaging();
    expect(listRequests).toEqual([
      prefix + "staging/", prefix + "workspaces/ (delimiter /)", prefix + "workspaces/workspace/staging/",
    ]);
    expect(deletes).toEqual([prefix + current, prefix + legacy]);
  } finally {
    endpoint.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

test("a cold working Source reaches scratch before S3 finishes sending it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "streamed-source-"));
  const active = join(directory, "active");
  const first = new Uint8Array(256 * 1024).fill(7);
  const last = new Uint8Array([42]);
  const sent = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();

  const endpoint = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const headers = { "content-length": String(first.length + last.length) };

      if (request.method === "HEAD") return new Response(null, { headers });

      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(first);
          sent.resolve();
          await resume.promise;
          controller.enqueue(last);
          controller.close();
        },
      }), { headers });
    },
  });

  const sources = createInstallationSourceFiles({
    configuration: {
      endpoint: endpoint.url.origin, prefix: "", bucket: "bucket", region: "us-east-1",
      accessKeyId: "test", secretAccessKey: "test", forcePathStyle: true,
    },
    namespace: "installation", stateDirectory: directory,
  });

  const key = "workspaces/workspace/working/jobs/job/run/source.png";
  const resolving = sources.resolveProcessingSource(key, active, "workspace");

  try {
    await Promise.race([sent.promise, resolving]);
    const deadline = Date.now() + 2_000;
    let written = 0;

    while (written < first.length && Date.now() < deadline) {
      const [name] = await readdir(active);

      if (name) written = (await stat(join(active, name))).size;

      if (written < first.length) await Bun.sleep(10);
    }

    expect(written).toBe(first.length);
    resume.resolve();
    const { path } = await resolving;
    expect(await Bun.file(path).slice(first.length).bytes()).toEqual(last);
  } finally {
    resume.resolve();
    await resolving.catch(() => {});
    endpoint.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});
