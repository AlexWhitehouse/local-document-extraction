import { assertLivePostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import { randomBytes } from "node:crypto";

import { isJsonObject, isString, parseJson } from "../../shared/json";
import {
  assertS3EndpointTransport,
  type LocalSourceStorageConfiguration,
  type S3SourceStorageConfiguration,
  type S3SourceStorageLocation,
  type SourceStorageProvider,
} from "./localConfiguration";
import { nowIso } from "./lib/ids";
import { sourceObjectDestination } from "./s3SourceObjectStore";

export type SourceStorageCredentials = Pick<
  S3SourceStorageConfiguration,
  "accessKeyId" | "secretAccessKey" | "sessionToken"
>;

/** Encrypts each Workspace bucket's credentials under its destination ID. */
export type SourceStorageCredentialVault = {
  encrypt(destinationId: string, value: string): string;
  decrypt(destinationId: string, envelope: string): string;
};

/** A Workspace-owned S3-compatible bucket. Its location never changes; its region and credentials can. */
export type WorkspaceSourceStorageDestination = {
  id: string;
  workspaceId: string;
  location: S3SourceStorageLocation;
  accessKeyIdHint: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  retiredAt: string | null;
};

export type LocalSourceStorageDestinations = {
  /** The destination new uploads of this Workspace use, or null to use installation storage. */
  current(workspaceId: string): Promise<WorkspaceSourceStorageDestination | null>;
  /** Any destination, including retired ones whose objects are still readable and deletable. */
  get(destinationId: string, workspaceId?: string): Promise<WorkspaceSourceStorageDestination | null>;
  /** Decrypts a destination's credentials; throws when the machine secret is unavailable. */
  configuration(destination: WorkspaceSourceStorageDestination): Promise<S3SourceStorageConfiguration>;
  /**
   * Saves the Workspace's bucket. A new location retires the current destination, which keeps serving
   * its existing objects. Null credentials keep the current ones. Returns null on a stale revision.
   */
  save(input: {
    workspaceId: string;
    location: S3SourceStorageLocation;
    credentials: SourceStorageCredentials | null;
    expectedRevision: number | null;
  }): Promise<WorkspaceSourceStorageDestination | null>;
  /** Returns the Workspace to installation storage; false on a stale revision. */
  clear(input: { workspaceId: string; expectedRevision: number }): Promise<boolean>;
  /** Erasure: no new uploads, but cleanup can still delete every object the Workspace left behind. */
  retireWorkspace(workspaceId: string): Promise<void>;
  /** Retired destinations of this Workspace that some unfinished manifest entry still depends on. */
  previousLocationsPending(workspaceId: string, pending: Map<string, number>): Promise<number>;
  credentialRepairs(workspaceId: string): Promise<WorkspaceSourceStorageDestination[]>;
  repairCredentials(input: {
    destination: WorkspaceSourceStorageDestination;
    credentials: SourceStorageCredentials;
  }): Promise<boolean>;
  /** Removes retired destinations, and their credentials, that no object depends on any more. */
  pruneRetired(input: { pending: Map<string, number>; retiredBefore: string }): Promise<number>;
};

/** Where one Workspace's new originals go, after applying its own bucket, if any. */
export type WorkspaceSourceStorage = {
  provider: SourceStorageProvider;
  originalRetentionEnabled: boolean;
  location: "installation" | "workspace";
};

export type WorkspaceSourceStorageResolver = (workspaceId: string) => Promise<WorkspaceSourceStorage>;

/**
 * A Workspace bucket retains new originals unless the Workspace opts out; the installation's retention
 * switch covers installation storage only. With Workspace storage turned off, saved buckets are ignored
 * for new uploads but keep serving reads.
 */
export function workspaceSourceStorageResolver(
  installation: LocalSourceStorageConfiguration,
  destinations?: Pick<LocalSourceStorageDestinations, "current">,
): WorkspaceSourceStorageResolver {
  return async (workspaceId) =>
    installation.workspaceOverridesEnabled && await destinations?.current(workspaceId)
      ? { provider: "s3", originalRetentionEnabled: true, location: "workspace" }
      : {
          provider: installation.provider,
          originalRetentionEnabled: installation.originalRetentionEnabled,
          location: "installation",
        };
}

/** The first condition that prevents a new original from being retained at the effective destination. */
export function newOriginalRetentionBlocker(storage: WorkspaceSourceStorage, workspaceOptedOut: boolean) {
  if (storage.provider === "none") return "storage_unconfigured";

  if (!storage.originalRetentionEnabled) return "retention_disabled";

  if (workspaceOptedOut) return "workspace_opted_out";

  return null;
}

type DestinationRow = {
  id: string;
  workspace_id: string;
  endpoint: string | null;
  region: string;
  bucket: string;
  prefix: string;
  force_path_style: number;
  credential_ciphertext: string;
  access_key_id_hint: string;
  revision: number;
  created_at: string;
  updated_at: string;
  retired_at: string | null;
};

/**
 * Workspace-owned buckets live in the control database, beside the object manifest, so a destination
 * and its credentials outlive the Workspace's product data until cleanup has deleted every object in it.
 */
export function createLocalSourceStorageDestinations({
  database,
  vault,
}: {
  database: PostgresDatabase;
  vault: SourceStorageCredentialVault;
}): LocalSourceStorageDestinations {
  const select = async (database: PostgresDatabase, where: string, ...parameters: string[]) =>
    await database.get<DestinationRow>(`SELECT * FROM source_storage_destinations WHERE ${where}`, ...parameters);

  const currentRow = async (workspaceId: string) => await select(database.forWorkspace(workspaceId), "workspace_id = $1 AND retired_at IS NULL", workspaceId);

  const credentialsOf = (row: DestinationRow): SourceStorageCredentials =>
    parseCredentials(vault.decrypt(row.id, row.credential_ciphertext));

  const insert = async (database: PostgresDatabase, input: {
    workspaceId: string;
    location: S3SourceStorageLocation;
    credentials: SourceStorageCredentials;
    revision: number;
    at: string;
  }) => {
    const id = `dst_${randomBytes(12).toString("hex")}`;
    await database.run(`INSERT INTO source_storage_destinations
         (id, workspace_id, endpoint, region, bucket, prefix, force_path_style, credential_ciphertext, access_key_id_hint, revision, created_at, updated_at, retired_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL)`, id, input.workspaceId, input.location.endpoint ?? null, input.location.region, input.location.bucket, input.location.prefix, input.location.forcePathStyle ? 1 : 0, vault.encrypt(id, JSON.stringify(input.credentials)), accessKeyIdHint(input.credentials.accessKeyId), input.revision, input.at, input.at);

    return id;
  };

  const retire = async (database: PostgresDatabase, where: string, ...parameters: string[]) =>
    await database.run(`UPDATE source_storage_destinations SET retired_at = $1 WHERE retired_at IS NULL AND ${where}`, nowIso(), ...parameters) > 0;

  return {
    current: async (workspaceId) => publicDestination(await currentRow(workspaceId)),
    get: async (destinationId, workspaceId) => {
      if (workspaceId !== undefined) return publicDestination(await select(database.forWorkspace(workspaceId), "id = $1", destinationId));

      const scope = await database.get<{ workspace_id: string | null }>(
        "SELECT source_destination_workspace($1) AS workspace_id", destinationId,
      );

      return scope?.workspace_id ? publicDestination(await select(database.forWorkspace(scope.workspace_id), "id = $1", destinationId)) : null;
    },
    configuration: async (destination) => {
      const row = await select(database.forWorkspace(destination.workspaceId), "id = $1", destination.id);

      if (!row) throw new Error("The storage destination no longer exists");

      if (destination.location.endpoint) assertS3EndpointTransport(destination.location.endpoint);

      return { ...destination.location, ...credentialsOf(row) };
    },
    save: ({ workspaceId, location, credentials, expectedRevision }) =>
      database.forWorkspace(workspaceId)
        .transaction(async (database) => {
          await assertLivePostgresWorkspace(database, workspaceId);
          await database.get("SELECT pg_advisory_xact_lock(115758413, hashtext($1))", workspaceId);
          const current = await currentRow(workspaceId);

          if ((current?.revision ?? null) !== expectedRevision) return null;
          const at = nowIso();

          // The region only signs requests; objects stay where they are, so it can change in place.
          if (current && sourceObjectDestination(rowLocation(current)) === sourceObjectDestination(location)) {
            const replacement = credentials ?? credentialsOf(current);
            await database.run(`UPDATE source_storage_destinations SET region = $1, credential_ciphertext = $2, credential_reentry_required = false, access_key_id_hint = $3, revision = $4, updated_at = $5
                 WHERE id = $6`, location.region, vault.encrypt(current.id, JSON.stringify(replacement)), accessKeyIdHint(replacement.accessKeyId), await nextRevision(database, workspaceId), at, current.id);

            return publicDestination(await select(database, "id = $1", current.id));
          }

          const carried = credentials ?? (current ? credentialsOf(current) : null);

          if (!carried) throw new Error("Credentials are required for a new storage location");

          if (current) await retire(database, "id = $2", current.id);
          const revision = await nextRevision(database, workspaceId);

          return publicDestination(
            await select(database, "id = $1", await insert(database, { workspaceId, location, credentials: carried, revision, at })),
          );
        }),
    clear: ({ workspaceId, expectedRevision }) =>
      database.forWorkspace(workspaceId)
        .transaction(async (database) => {
          await assertLivePostgresWorkspace(database, workspaceId);
          await database.get("SELECT pg_advisory_xact_lock(115758413, hashtext($1))", workspaceId);
          const current = await currentRow(workspaceId);

          if (!current || current.revision !== expectedRevision) return false;

          return await retire(database, "id = $2", current.id);
        }),
    retireWorkspace: async (workspaceId) => {
      await retire(database.forWorkspace(workspaceId), "workspace_id = $2", workspaceId);
    },
    previousLocationsPending: async (workspaceId, pending) =>
      (await database.forWorkspace(workspaceId).all<{ id: string }>("SELECT id FROM source_storage_destinations WHERE workspace_id = $1 AND retired_at IS NOT NULL", workspaceId))
        .filter((row) => (pending.get(row.id) ?? 0) > 0).length,
    credentialRepairs: async (workspaceId) => {
      const rows = await database.forWorkspace(workspaceId).all<DestinationRow>(
        "SELECT * FROM source_storage_destinations WHERE credential_reentry_required ORDER BY retired_at NULLS FIRST, created_at",
      );

      const destinations: WorkspaceSourceStorageDestination[] = [];

      for (const row of rows) {
        const destination = publicDestination(row);

        if (destination) destinations.push(destination);
      }

      return destinations;
    },
    repairCredentials: ({ destination, credentials }) => database.forWorkspace(destination.workspaceId).transaction(async (tx) => {
      await assertLivePostgresWorkspace(tx, destination.workspaceId);
      await tx.get("SELECT pg_advisory_xact_lock(115758413, hashtext($1))", destination.workspaceId);

      return await tx.run(
        `UPDATE source_storage_destinations SET credential_ciphertext = $1, credential_reentry_required = false,
          access_key_id_hint = $2, revision = $3, updated_at = $4
         WHERE id = $5 AND revision = $6 AND credential_reentry_required`,
        vault.encrypt(destination.id, JSON.stringify(credentials)), accessKeyIdHint(credentials.accessKeyId),
        await nextRevision(tx, destination.workspaceId), nowIso(), destination.id, destination.revision,
      ) === 1;
    }),
    pruneRetired: async ({ pending, retiredBefore }) => {
      let pruned = 0;

      for (const row of await database.all<{ id: string; workspace_id: string }>("SELECT * FROM list_retired_source_destinations($1)", retiredBefore)) {
        if (pending.get(row.id)) continue;
        pruned += await database.forWorkspace(row.workspace_id).run("DELETE FROM source_storage_destinations WHERE id = $1", row.id);
      }

      return pruned;
    },
  };
}

/** The Workspace's next settings revision; it never repeats, even after its destinations are pruned. */
async function nextRevision(database: PostgresDatabase, workspaceId: string): Promise<number> {
  const recorded =
    (await database.get<{ revision: number | null }>("SELECT MAX(revision) AS revision FROM source_storage_destinations WHERE workspace_id = $1", workspaceId))?.revision ?? 0;

  const next = await database.get<{ revision: number }>(`INSERT INTO source_storage_revisions (workspace_id, revision) VALUES ($1, $2::integer + 1)
       ON CONFLICT(workspace_id) DO UPDATE SET revision = GREATEST(source_storage_revisions.revision, $3) + 1
       RETURNING revision`, workspaceId, recorded, recorded);

  // SAFETY: an upsert with RETURNING always yields the written row.
  return next!.revision;
}

function rowLocation(row: DestinationRow): S3SourceStorageLocation {
  const location: S3SourceStorageLocation = {
    bucket: row.bucket,
    region: row.region,
    prefix: row.prefix,
    forcePathStyle: row.force_path_style === 1,
  };

  if (row.endpoint) location.endpoint = row.endpoint;

  return location;
}

function publicDestination(row: DestinationRow | null): WorkspaceSourceStorageDestination | null {
  if (!row) return null;

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    location: rowLocation(row),
    accessKeyIdHint: row.access_key_id_hint,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    retiredAt: row.retired_at,
  };
}

/** Enough of the key ID for a person to recognise it; the rest, and the secret, never leave the server. */
function accessKeyIdHint(accessKeyId: string): string {
  return accessKeyId.length > 8 ? `…${accessKeyId.slice(-4)}` : "…";
}

function parseCredentials(value: string): SourceStorageCredentials {
  const parsed = parseJson(value);

  if (!isJsonObject(parsed) || !isString(parsed.accessKeyId) || !isString(parsed.secretAccessKey))
    throw new Error("Stored storage credentials are malformed");

  const credentials: SourceStorageCredentials = {
    accessKeyId: parsed.accessKeyId,
    secretAccessKey: parsed.secretAccessKey,
  };

  if (isString(parsed.sessionToken)) credentials.sessionToken = parsed.sessionToken;

  return credentials;
}
