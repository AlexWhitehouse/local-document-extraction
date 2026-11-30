import { expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { collectSourceRetentionSetting, configureSourceStorage, parseConfigurationValues } from "./sourceStorageSetup";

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
