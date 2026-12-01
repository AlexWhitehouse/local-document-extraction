import type { HeldRetainedObjectDestination } from "./localRetainedSourceObjectRouting";
import type { LocalSourceObjectManifest, SourceObjectOwnerKind } from "./localSourceObjectManifest";

type RetainedSourceObjectFailure = { error: unknown };

/**
 * Records the upload before its PUT so recovery can find it after a crash or a late write.
 * The caller holds the destination and links the manifest only after the owner commits.
 */
export async function publishLocalRetainedSourceObject({
  destination,
  manifest,
  objectKey,
  workspaceId,
  ownerKind,
  ownerId,
  file,
  mimeType,
  signal,
  onPrepareFailure,
  onUploadFailure,
}: {
  destination: HeldRetainedObjectDestination;
  manifest: Pick<LocalSourceObjectManifest, "prepare" | "markDeleting">;
  objectKey: string;
  workspaceId: string;
  ownerKind: SourceObjectOwnerKind;
  ownerId: string;
  file: Blob;
  mimeType: string;
  signal: AbortSignal;
  onPrepareFailure?: (failure: RetainedSourceObjectFailure) => never;
  onUploadFailure: (failure: RetainedSourceObjectFailure) => never;
}): Promise<string> {
  try {
    await manifest.prepare({ objectKey, destinationId: destination.id, workspaceId, ownerKind, ownerId, byteSize: file.size });
  } catch (error) {
    onPrepareFailure?.({ error });
    throw error;
  }

  try {
    await destination.store.put({ key: objectKey, file, mimeType });
    signal.throwIfAborted();
  } catch (error) {
    await manifest.markDeleting({ objectKey, workspaceId });

    return onUploadFailure({ error });
  }

  return objectKey;
}
