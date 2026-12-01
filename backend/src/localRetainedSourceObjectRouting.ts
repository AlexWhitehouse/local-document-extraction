import type { S3SourceStorageConfiguration } from "./localConfiguration";
import { INSTALLATION_DESTINATION_ID, type LocalSourceObjectManifest } from "./localSourceObjectManifest";
import type { LocalSourceStorageDestinations } from "./localSourceStorageDestinations";
import {
  createS3SourceObjectStore,
  evaluationDocumentObjectKey,
  retainedObjectKey,
  SourceObjectMissingError,
  SourceObjectUnavailableError,
  type SourceObjectStore,
} from "./s3SourceObjectStore";

/** One bucket a new original can be written to, fixed for the whole upload attempt. */
export type RetainedObjectDestination = {
  id: string;
  store: Pick<SourceObjectStore, "put">;
  keyFor(input: { workspaceId: string; jobId: string; mimeType: string; ownerKind?: "job" | "packet" }): string;
  documentKeyFor(input: { workspaceId: string; documentId: string; mimeType: string }): string;
};

/**
 * A new upload's bucket, held from when the upload starts until `release`. Cleanup never forgets a held
 * bucket, even a retired one, because the upload has not yet recorded the object it will write there.
 */
export type HeldRetainedObjectDestination = RetainedObjectDestination & { release(): void };

/** Remote retained originals: each object is read and deleted in the bucket its upload was prepared for. */
export type LocalRetainedSourceObjects = {
  store: { open(key: string, workspaceId: string): ReturnType<SourceObjectStore["open"]> };
  manifest: Pick<
    LocalSourceObjectManifest,
    "prepare" | "link" | "markDeleting" | "markJobDeleting" | "markOwnerDeleting" | "markWorkspaceDeleting"
  >;
  /** Where this Workspace's new originals go, held until released, or null when it has no remote storage. */
  destinationFor(workspaceId: string): Promise<HeldRetainedObjectDestination | null>;
  /** The bucket an existing object lives in, so derived originals can stay beside it. */
  destinationOf(objectKey: string, workspaceId: string): Promise<RetainedObjectDestination | null>;
  /**
   * Reserves a remote read slot in the object's bucket, so one slow bucket cannot use up reads for
   * every Workspace. Returns null when that bucket is at its limit.
   */
  acquireRead(objectKey: string, workspaceId: string): Promise<(() => void) | null>;
};

export type SourceObjectStoreFactory = (configuration: S3SourceStorageConfiguration) => SourceObjectStore;

const DEFAULT_MAX_CONCURRENT_READS = 8;

/**
 * Routes retained originals between the installation's bucket and Workspace-owned buckets. Clients are
 * cached per destination and rebuilt when its credentials change.
 */
export function createLocalRetainedSourceObjects({
  manifest,
  destinations,
  installation,
  installationObjectStore,
  namespace,
  overridesEnabled = () => true,
  createStore = (configuration) => createS3SourceObjectStore(configuration),
  maxConcurrentReads = DEFAULT_MAX_CONCURRENT_READS,
}: {
  manifest: LocalRetainedSourceObjects["manifest"] & Pick<LocalSourceObjectManifest, "destinationOf">;
  destinations?: Pick<LocalSourceStorageDestinations, "current" | "get" | "configuration">;
  /** The installation's own bucket; optional in tests. */
  installation: S3SourceStorageConfiguration | undefined;
  installationObjectStore?: SourceObjectStore;
  namespace: string;
  /** False when the operator turned Workspace storage off: new uploads ignore saved Workspace buckets. */
  overridesEnabled?: () => boolean;
  createStore?: SourceObjectStoreFactory;
  maxConcurrentReads?: number;
}): LocalRetainedSourceObjects & {
  /** The store for a destination ID; throws when the destination is gone or its credentials are unreadable. */
  storeFor(destinationId: string, workspaceId: string): Promise<SourceObjectStore>;
  /** Destinations an in-flight upload holds; cleanup must keep them. */
  heldDestinations(): ReadonlySet<string>;
} {
  const clients = new Map<string, { version: string; store: SourceObjectStore }>();
  const activeReads = new Map<string, number>();
  const holds = new Map<string, number>();
  const installationStore = installationObjectStore ?? (installation ? createStore(installation) : null);

  const storeFor = async (destinationId: string, workspaceId: string): Promise<SourceObjectStore> => {
    if (destinationId === INSTALLATION_DESTINATION_ID) {
      if (!installationStore || !installation) throw new SourceObjectUnavailableError("Installation object storage is not configured");

      return scopedStore(installationStore, installation.prefix, workspaceId);
    }

    const destination = await destinations?.get(destinationId, workspaceId);

    if (!destination) {
      clients.delete(destinationId);
      throw new SourceObjectUnavailableError("The storage destination no longer exists");
    }

    const version = `${destination.revision}`;
    const cached = clients.get(destinationId);

    if (cached?.version === version) return scopedStore(cached.store, destination.location.prefix, workspaceId);
    let configuration: S3SourceStorageConfiguration;

    try {
      configuration = await destinations!.configuration(destination);
    } catch (error) {
      throw new SourceObjectUnavailableError("Workspace storage credentials are unavailable", error);
    }

    const store = createStore(configuration);
    clients.set(destinationId, { version, store });

    return scopedStore(store, configuration.prefix, workspaceId);
  };

  function scopedStore(store: SourceObjectStore, prefix: string, workspaceId: string): SourceObjectStore {
    const scope = `${prefix}${namespace}/workspaces/${workspaceId}/`;

    const validate = (key: string) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(workspaceId) || !key.startsWith(scope) ||
          key.slice(scope.length).split("/").some((segment) => !segment || segment === "." || segment === "..")) {
        throw new SourceObjectMissingError();
      }
    };

    return {
      put: async (input) => {
        validate(input.key);
        await store.put(input);
      },
      open: async (key) => {
        validate(key);

        return await store.open(key);
      },
      delete: async (key) => {
        validate(key);
        await store.delete(key);
      },
    };
  }

  const target = (id: string, prefix: string, workspaceId: string): RetainedObjectDestination => ({
    id,
    store: { put: async (input) => (await storeFor(id, workspaceId)).put(input) },
    keyFor: (input) => retainedObjectKey({ prefix, namespace, ...input }),
    documentKeyFor: (input) => evaluationDocumentObjectKey({ prefix, namespace, ...input }),
  });

  const recordedDestination = async (objectKey: string, workspaceId: string) => {
    const id = await manifest.destinationOf(objectKey, workspaceId);

    if (!id) throw new SourceObjectMissingError();

    return id;
  };

  const destinationById = async (destinationId: string, workspaceId: string): Promise<RetainedObjectDestination | null> => {
    if (destinationId === INSTALLATION_DESTINATION_ID)
      return installation ? target(INSTALLATION_DESTINATION_ID, installation.prefix, workspaceId) : null;
    const destination = await destinations?.get(destinationId, workspaceId);

    return destination ? target(destination.id, destination.location.prefix, destination.workspaceId) : null;
  };

  return {
    store: { open: async (key, workspaceId) => (await storeFor(await recordedDestination(key, workspaceId), workspaceId)).open(key) },
    manifest,
    storeFor,
    heldDestinations: () => new Set(holds.keys()),
    destinationFor: async (workspaceId) => {
      const own = overridesEnabled() ? await destinations?.current(workspaceId) : null;
      const chosen = own ? target(own.id, own.location.prefix, workspaceId) : await destinationById(INSTALLATION_DESTINATION_ID, workspaceId);

      return chosen && { ...chosen, release: increment(holds, chosen.id) };
    },
    // An existing object's own manifest entry already keeps its destination alive.
    destinationOf: async (objectKey, workspaceId) => await destinationById(await recordedDestination(objectKey, workspaceId), workspaceId),
    acquireRead: async (objectKey, workspaceId) => {
      const destinationId = await recordedDestination(objectKey, workspaceId);

      if ((activeReads.get(destinationId) ?? 0) >= maxConcurrentReads) return null;

      return increment(activeReads, destinationId);
    },
  };
}

/** Counts one use of `key`; the returned release undoes it once, however often it is called. */
function increment(counts: Map<string, number>, key: string): () => void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
  let released = false;

  return () => {
    if (released) return;
    released = true;
    const remaining = (counts.get(key) ?? 1) - 1;

    if (remaining > 0) counts.set(key, remaining);
    else counts.delete(key);
  };
}
