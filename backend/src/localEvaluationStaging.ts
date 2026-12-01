import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { ensurePrivateStateDirectory } from "./localStatePaths";
import { SOURCE_ACTIVE_DIRECTORY } from "./sourceScratchCache";

type EvaluationStagingPurpose = "evaluation" | "evaluation-document";

export function evaluationStagingDirectory(stateDirectory: string, purpose: EvaluationStagingPurpose): string {
  return resolve(stateDirectory, SOURCE_ACTIVE_DIRECTORY, purpose === "evaluation" ? "evaluations" : "evaluation-documents");
}

export function newTemporaryUploadPath(directory: string): string {
  return join(directory, `${randomUUID()}.upload`);
}

type SweepOptions = {
  signal?: AbortSignal;
  readDirectory?: (directory: string) => Promise<Dirent[]>;
  remove?: (path: string) => Promise<void>;
  tolerateUnreadableDirectory?: boolean;
};

/** Tracks temporary Sources for one Evaluation staging directory. */
export function createEvaluationStaging(stateDirectory: string, purpose: EvaluationStagingPurpose) {
  const directory = evaluationStagingDirectory(stateDirectory, purpose);
  const owned = new Set<string>();
  let uploading = 0;

  async function duringUpload<T>(upload: () => Promise<T>): Promise<T> {
    uploading += 1;

    try {
      return await upload();
    } finally {
      uploading -= 1;
    }
  }

  return {
    async initialize() {
      await ensurePrivateStateDirectory(stateDirectory, { recursive: true });
      await ensurePrivateStateDirectory(directory, { recursive: true });
    },
    stageUpload<T extends { source: { temporaryPath: string } }>(parse: () => Promise<T>): Promise<T> {
      return duringUpload(async () => {
        const upload = await parse();
        // The parser can create its file before it reports the path to the owner.
        owned.add(upload.source.temporaryPath);

        return upload;
      });
    },
    reserve() {
      const path = newTemporaryUploadPath(directory);
      owned.add(path);

      return path;
    },
    duringUpload,
    release(path: string) {
      owned.delete(path);
    },
    async sweep({
      readDirectory = (directory) => readdir(directory, { withFileTypes: true }),
      remove = (path) => rm(path, { force: true }),
      tolerateUnreadableDirectory = false,
      signal,
    }: SweepOptions = {}) {
      if (uploading) return;

      let entries: Dirent[];

      try {
        entries = await readDirectory(directory);
      } catch (error) {
        if (tolerateUnreadableDirectory) return;
        throw error;
      }

      for (const entry of entries) {
        signal?.throwIfAborted();

        // Directory reads and removals can yield to a new upload that has not registered its file yet.
        if (uploading) return;

        if (!entry.isFile() || !/^[a-f0-9-]{36}\.upload$/.test(entry.name)) continue;
        const path = join(directory, entry.name);

        if (!owned.has(path)) {
          await remove(path).catch((error) => console.warn("Could not remove orphaned Evaluation staging file", { purpose, error }));
        }
      }
    },
  };
}
