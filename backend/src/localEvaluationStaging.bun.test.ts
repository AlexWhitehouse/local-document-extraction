import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEvaluationStaging, evaluationStagingDirectory, newTemporaryUploadPath } from "./localEvaluationStaging";

test("a sweep listing the directory during an upload leaves the file for its owner", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "evaluation-staging-"));
  const staging = createEvaluationStaging(stateDirectory, "evaluation");
  const directory = evaluationStagingDirectory(stateDirectory, "evaluation");
  const temporaryPath = newTemporaryUploadPath(directory);
  const orphan = newTemporaryUploadPath(directory);
  const readAllowed = Promise.withResolvers<void>();
  const parseAllowed = Promise.withResolvers<void>();
  const uploadWritten = Promise.withResolvers<void>();

  try {
    await staging.initialize();
    await Bun.write(orphan, "abandoned");

    const sweep = staging.sweep({
      readDirectory: async (directory) => {
        await readAllowed.promise;

        return readdir(directory, { withFileTypes: true });
      },
    });

    const upload = staging.stageUpload(async () => {
      await Bun.write(temporaryPath, "incomplete upload");
      uploadWritten.resolve();
      await parseAllowed.promise;

      return { source: { temporaryPath } };
    });

    try {
      await Promise.race([uploadWritten.promise, upload]);
      readAllowed.resolve();
      await sweep;
      expect(await Bun.file(temporaryPath).exists()).toBe(true);
      expect(await Bun.file(orphan).exists()).toBe(true);

      parseAllowed.resolve();
      await upload;
      await staging.sweep();
      expect(await Bun.file(temporaryPath).exists()).toBe(true);
      expect(await Bun.file(orphan).exists()).toBe(false);

      staging.release(temporaryPath);
      await staging.sweep();
      expect(await readdir(directory)).toEqual([]);
    } finally {
      readAllowed.resolve();
      parseAllowed.resolve();
      await Promise.allSettled([sweep, upload]);
    }
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
