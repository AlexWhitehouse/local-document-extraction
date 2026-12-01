import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isJsonObject, isString, parseJson } from "../../shared/json";
import { writePrivateFile } from "./localConfigurationFile";
import { hasFilesystemErrorCode } from "./localStatePaths";

type RestoreState = {
  archive: string;
  configFile: string;
  installRoot: string;
  phase: "pending" | "verified";
  destination?: string;
};

const journal = (state: string) => join(state, "restore-incomplete.json");

export async function readInstallationRestoreState(state: string): Promise<RestoreState | undefined> {
  const text = await readFile(journal(state), "utf8").catch((error) => {
    if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;

    return undefined;
  });

  if (text === undefined) return undefined;
  const value = parseJson(text);

  if (!isJsonObject(value) || !isString(value.archive) || !isString(value.configFile) || !isString(value.installRoot) ||
    (value.phase !== "pending" && value.phase !== "verified") || (value.destination !== undefined && !isString(value.destination))) {
    throw new Error("The installation restore record is invalid.");
  }

  return { archive: value.archive, configFile: value.configFile, installRoot: value.installRoot, phase: value.phase, destination: value.destination };
}

export function writeInstallationRestoreState(state: string, record: RestoreState) {
  return writePrivateFile(journal(state), JSON.stringify(record));
}
