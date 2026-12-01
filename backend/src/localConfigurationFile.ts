import { constants } from "node:fs";
import { link, open, rename, rm } from "node:fs/promises";

export async function writePrivateFile(
  path: string, contents: string, { mode = 0o600, replaceExisting = true }: { mode?: number; replaceExisting?: boolean } = {},
) {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;

  try {
    const descriptor = await open(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      mode,
    );

    try {
      await descriptor.writeFile(contents);
      await descriptor.sync();
    } finally {
      await descriptor.close();
    }

    // Rename replaces the destination itself. Link publishes only to an unused path.
    if (replaceExisting) await rename(temporary, path);
    else await link(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function hasControlCharacters(value: string) {
  return Array.from(value).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

/** Serialize for Bun's dotenv loader, not a shell: values must never expand $VAR. */
export function dotenvValue(value: string) {
  // Bun preserves backslashes (except dollar escapes) in single/backtick quotes.
  // JSON escaping would silently change credentials containing quotes or slashes.
  const quote = ["'", "`", '"'].find(
    (candidate) => !value.includes(candidate) && !(candidate === '"' && /\\[nr]/.test(value)),
  );

  const escaped = value.replace(/\$/g, "\\$");
  const trailingSlashes = value.match(/\\+$/)?.[0].length ?? 0;

  if (quote && trailingSlashes % 2 === 0) return `${quote}${escaped}${quote}`;

  if (value && !/^["'`]|#/.test(value) && value === value.trim()) return escaped;
  throw new Error(
    "This combination of quotes, backslashes and # cannot be saved safely in config.env. Use a value without that combination.",
  );
}

export function renderInstallerConfiguration(example: string, settings: Record<string, string>) {
  let contents = example;

  for (const [key, value] of Object.entries(settings)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || hasControlCharacters(value))
      throw new Error("Invalid installer configuration value.");
    const line = `${key}=${dotenvValue(value)}`;
    const pattern = new RegExp(`^${key}=.*$`, "m");
    contents = pattern.test(contents) ? contents.replace(pattern, () => line) : `${contents.trimEnd()}\n${line}\n`;
  }

  return contents;
}

/** Reads values written by the installer's dotenv serializer (quoted or bare, with escaped dollars). */
export function parseConfigurationValues(contents: string) {
  const values: Record<string, string> = {};

  for (const line of contents.split("\n")) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);

    if (!match) continue;
    let value = match[2]!;
    const quote = value[0];

    if (quote && ["'", "`", '"'].includes(quote) && value.endsWith(quote) && value.length >= 2)
      value = value.slice(1, -1);
    values[match[1]!] = value.replace(/\\\$/g, "$");
  }

  return values;
}

const dataConfigurationKeys = [
  "DOCUMENT_EXTRACTION_MANAGED_SERVICES",
  "DOCUMENT_EXTRACTION_SERVICE_STATE_DIR",
  "DOCUMENT_EXTRACTION_SERVICE_CA_FILE",
  "DOCUMENT_EXTRACTION_ALLOW_INSECURE_DATA_SERVICES",
  "DOCUMENT_EXTRACTION_JOINED_MANAGED_POSTGRES",
  "DOCUMENT_EXTRACTION_JOINED_MANAGED_OBJECTS",
  "DOCUMENT_EXTRACTION_POSTGRES_URL",
  "DOCUMENT_EXTRACTION_S3_ENDPOINT",
  "DOCUMENT_EXTRACTION_S3_REGION",
  "DOCUMENT_EXTRACTION_S3_BUCKET",
  "DOCUMENT_EXTRACTION_S3_PREFIX",
  "DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID",
  "DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY",
  "DOCUMENT_EXTRACTION_S3_SESSION_TOKEN",
  "DOCUMENT_EXTRACTION_S3_FORCE_PATH_STYLE",
] as const;

export function dataConfigurationValues(environment: NodeJS.ProcessEnv) {
  const data: Record<string, string> = {};

  for (const key of dataConfigurationKeys) {
    const value = environment[key];

    if (value !== undefined) data[key] = value;
  }

  return data;
}

export function renderDataConfiguration(contents: string, data: NodeJS.ProcessEnv) {
  const keys = new Set<string>(dataConfigurationKeys);

  const machine = contents.split("\n").filter((line) => {
    const key = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line)?.[1];

    return !key || !keys.has(key);
  });

  return renderInstallerConfiguration(machine.join("\n"), dataConfigurationValues(data));
}
