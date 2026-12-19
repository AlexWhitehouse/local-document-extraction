export type EraseWorkspaceSource = (erase: () => Promise<void>) => Promise<void>;

export type ScratchSourceFile = { path: string; file: Bun.BunFile; release(): void };

export type LocalSourceFileStore = {
  workingObjectKey(sourceFileKey: string): string;
  newJobKey(input: { workspaceId: string; jobId: string; extension: string }): string;
  /** Records a working reference whose bytes are already being published as an installation original. */
  referenceRetainedOriginal(input: { workspaceId: string; jobId: string; temporaryPath: string; size: number }): Promise<string>;
  staging: SourceStaging;
  delete(sourceFileKey: string, workspaceId: string): Promise<void>;
  /** A working object whose deletion can share the PostgreSQL completion commit. */
  completionCleanup?(key: string, workspaceId: string): { object: string | null; evict(): Promise<void> } | null;
  deferDelete(sourceFileKey: string, workspaceId: string): Promise<void>;
  resolveProcessingSource(sourceFileKey: string, directory: string, workspaceId: string): Promise<{ path: string; pages?: number[]; identity: string }>;
  eraseWorkspace(workspaceId: string, run?: EraseWorkspaceSource): Promise<void>;
  open(sourceFileKey: string, workspaceId: string): Promise<Blob | null>;
  openForRead(sourceFileKey: string, workspaceId: string): Promise<ScratchSourceFile | null>;
  cachedFile(input: {
    workspaceId: string;
    identity: string;
    load(path: string): Promise<void>;
  }): Promise<ScratchSourceFile>;
  promoteTemporary(input: {
    workspaceId: string;
    jobId: string;
    mimeType: string;
    temporaryPath: string;
    destinationKey?: string;
    publication?: { id: string; objectKey: string };
  }): Promise<string>;
  read(sourceFileKey: string, workspaceId: string): Promise<Uint8Array | null>;
  write(input: {
    workspaceId: string;
    jobId: string;
    mimeType: string;
    bytes: ArrayBuffer | Uint8Array;
    destinationKey?: string;
  }): Promise<string>;
};

export type SourceStaging = {
  put(input: { workspaceId: string; purpose: string; file: Blob; mimeType: string }): Promise<string>;
  open(key: string, workspaceId: string): Promise<Blob | null>;
  delete(key: string, workspaceId: string): Promise<void>;
};
