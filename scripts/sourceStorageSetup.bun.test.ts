import { parseConfigurationValues } from "../backend/src/localConfigurationFile";
import { expect, test } from "bun:test";
import { probeS3SourceStorage } from "../backend/src/s3SourceObjectStore";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { collectSourceRetentionSetting, configureSourceStorage } from "./sourceStorageSetup";

test("original retention is opt-in on first installation", async () => {
  expect(await collectSourceRetentionSetting({ ask: async () => "", say: () => {} })).toEqual({
    SOURCE_ORIGINAL_RETENTION_ENABLED: "false",
  });
});

test("changing retention preserves the installation bucket configuration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "source-retention-"));
  const config = join(directory, "config.env");
  await writeFile(config, "DOCUMENT_EXTRACTION_S3_BUCKET=documents\nSOURCE_ORIGINAL_RETENTION_ENABLED=false\n");

  try {
    await configureSourceStorage(config, { ask: async () => "yes", say: () => {} });
    expect(parseConfigurationValues(await readFile(config, "utf8"))).toEqual({
      DOCUMENT_EXTRACTION_S3_BUCKET: "documents",
      SOURCE_ORIGINAL_RETENTION_ENABLED: "true",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(["reject", "accept", "overwrite"] as const)("installation probe verifies a duplicate PUT the bucket may %s", async (behaviour) => {
  let stored: string | null = null;
  const putConditions: (string | null)[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "PUT") {
        putConditions.push(request.headers.get("if-none-match"));
        const duplicate = stored !== null;
        const body = await request.text();

        if (!duplicate || behaviour !== "reject") stored = body;

        return new Response(null, { status: duplicate && behaviour !== "accept" ? 412 : 200 });
      }

      if (request.method === "DELETE") {
        stored = null;

        return new Response(null, { status: 204 });
      }

      const headers = { "content-length": String(Buffer.byteLength(stored ?? "")), etag: '"test"', "last-modified": new Date().toUTCString() };

      return new Response(request.method === "HEAD" ? null : stored, { headers });
    },
  });

  try {
    const probe = probeS3SourceStorage({
      bucket: "documents",
      region: "us-east-1",
      endpoint: server.url.origin,
      forcePathStyle: true,
      prefix: "test/",
      accessKeyId: "test-access-key",
      secretAccessKey: "test-secret-key",
    }, { writeOnce: true });

    if (behaviour === "reject") await expect(probe).resolves.toBeUndefined();
    else await expect(probe).rejects.toMatchObject({ stage: behaviour === "accept" ? "write" : "read" });

    expect(putConditions).toEqual(["*", "*"]);
    expect(stored).toBeNull();
  } finally {
    await server.stop(true);
  }
});
