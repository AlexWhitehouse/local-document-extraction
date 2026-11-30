import { createWorkspaceInvitationEmails, type WorkspaceInvitationEmails } from "./workspaceInvitationEmails";
import { assertRegularStateFile } from "./localStatePaths";
import { constants as fsConstants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { Database, constants as sqliteConstants } from "bun:sqlite";

import { createLocalAuth, type LocalAuth, type LocalAuthSettings } from "./localAuth";
import { createLocalMailSink, type LocalMailLogger } from "./localMailSink";
import { createLocalSourceObjectManifest, type LocalSourceObjectManifest } from "./localSourceObjectManifest";
import { createLocalSourceObjectMoves, type LocalSourceObjectMoves } from "./localSourceObjectMoves";
import {
  createLocalSourceStorageDestinations,
  type LocalSourceStorageDestinations,
} from "./localSourceStorageDestinations";
import { SourceObjectUnavailableError } from "./s3SourceObjectStore";
import { createWorkspaceCredentialVault } from "./workspaceModelConfiguration";
import { createLocalWorkspaceControl, type LocalWorkspaceControl } from "./localWorkspaceControl";
import { createCloudflareMailSink } from "./cloudflareMailSink";
import type { LocalEmailConfiguration } from "./localConfiguration";
import { ensureLocalStateDirectories } from "./localRuntime";

export type LocalAuthRuntime = {
  auth: LocalAuth;
  invitationEmails: WorkspaceInvitationEmails;
  close(): void;
  workspaceControl: LocalWorkspaceControl;
  sourceObjectManifest: LocalSourceObjectManifest;
  sourceObjectMoves: LocalSourceObjectMoves;
  sourceStorageDestinations: LocalSourceStorageDestinations;
};

export async function createLocalAuthRuntime({
  adminEmails,
  baseURL,
  googleClientId,
  googleClientSecret,
  logger = console,
  stateDirectory,
  secret,
  email = { provider: "local", fromAddress: "no-reply@example.com", fromName: "Document Extraction" },
  ...settings
}: LocalAuthSettings & {
  adminEmails?: string[];
  baseURL: string;
  googleClientId?: string;
  googleClientSecret?: string;
  logger?: LocalMailLogger & { error(message: string, cause: unknown): void };
  stateDirectory: string;
  secret: string;
  email?: LocalEmailConfiguration;
}): Promise<LocalAuthRuntime> {
  const mailDirectory = join(stateDirectory, "mail");
  await ensureLocalStateDirectories(stateDirectory);
  // SQLite NOFOLLOW checks the entire path; resolve legitimate OS aliases only
  // after the owned state directories have been checked for symbolic links.
  const dataDirectory = await realpath(join(stateDirectory, "data"));

  const databasePath = join(dataDirectory, "control.sqlite");

  for (const path of [
    databasePath,
    ...["-journal", "-wal", "-shm"].map((suffix) => databasePath + suffix),
  ]) {
    await assertRegularStateFile(path);
  }

  const databaseFile = await open(
    databasePath,
    fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW,
    0o600,
  );

  try {
    await databaseFile.chmod(0o600);
  } finally {
    await databaseFile.close();
  }

  const database = new Database(
    databasePath,
    sqliteConstants.SQLITE_OPEN_READWRITE | sqliteConstants.SQLITE_OPEN_CREATE | sqliteConstants.SQLITE_OPEN_NOFOLLOW,
  );

  try {
    database.exec("PRAGMA foreign_keys = ON;");

    const mailSink = email.provider === "cloudflare"
      ? createCloudflareMailSink({ accountId: email.cloudflareAccountId ?? "", apiToken: email.cloudflareApiToken ?? "" })
      : createLocalMailSink({ directory: mailDirectory, logger });

    const auth = await createLocalAuth({
      ...settings,
      adminEmails,
      baseURL,
      database,
      googleClientId,
      googleClientSecret,
      logger,
      emailFrom: { email: email.fromAddress, name: email.fromName },
      mailSink,
      secret,
    });

    const workspaceControl = createLocalWorkspaceControl(database, { signupEnabled: settings.signupEnabled, adminEmails, baseURL });
    const invitationEmails = createWorkspaceInvitationEmails({ database, control: workspaceControl, mailSink, provider: email.provider, from: { email: email.fromAddress, name: email.fromName } });

    const sourceObjectManifest = createLocalSourceObjectManifest(database);

    return {
      auth,
      close: () => database.close(),
      workspaceControl,
      invitationEmails,
      sourceObjectManifest,
      sourceObjectMoves: createLocalSourceObjectMoves({ database, manifest: sourceObjectManifest }),
      sourceStorageDestinations: createLocalSourceStorageDestinations({
        database,
        // The purpose keeps source-storage ciphertext separate from model credentials.
        vault: createWorkspaceCredentialVault({
          purpose: "source-storage-credential",
          unavailable: () => new SourceObjectUnavailableError("Workspace storage credentials are unavailable"),
        }),
      }),
    };
  } catch (error) {
    database.close();
    throw error;
  }
}
