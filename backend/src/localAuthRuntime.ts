import { createWorkspaceInvitationEmails, type WorkspaceInvitationEmails } from "./workspaceInvitationEmails";
import { join } from "node:path";
import type { Pool } from "pg";
import { postgresDatabase } from "./postgresConnection";

import { createLocalAuth, type LocalAuth, type LocalAuthSettings } from "./localAuth";
import { createLocalMailSink, type CapturedLocalMail, type LocalMailLogger } from "./localMailSink";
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
  pool,
  storeMail,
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
  storeMail?: (mail: CapturedLocalMail, workspaceId?: string) => Promise<void>;
  stateDirectory: string;
  pool: Pool;
  secret: string;
  email?: LocalEmailConfiguration;
}): Promise<LocalAuthRuntime> {
  const mailDirectory = join(stateDirectory, "mail");
  await ensureLocalStateDirectories(stateDirectory);
  const database = postgresDatabase(pool);

  const mailSink = email.provider === "cloudflare"
    ? createCloudflareMailSink({ accountId: email.cloudflareAccountId ?? "", apiToken: email.cloudflareApiToken ?? "" })
    : createLocalMailSink({ directory: mailDirectory, logger, write: storeMail });

  const auth = await createLocalAuth({
    ...settings,
    adminEmails,
    baseURL,
    pool,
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
}
