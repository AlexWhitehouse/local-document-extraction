export type LocalEvaluationDocumentDirectory = {
  workspaceId: string;
  documentId: string;
  /** The original in the directory, or null when a save was interrupted before it landed. */
  sourceFileKey: string | null;
  modifiedAtMs: number;
};

export type LocalSourceFileStore = {
  newJobKey?(input: { workspaceId: string; jobId: string; extension: string }): string;
  /** Records a working reference whose bytes are already being published as an installation original. */
  referenceRetainedOriginal?(input: { workspaceId: string; jobId: string; temporaryPath: string | null; size: number }): Promise<string>;
  staging?: SourceStaging;
  delete(sourceFileKey: string): Promise<void>;
  /** Results follow input order, including when the backend retries a partial batch. */
  deleteBatch?(sourceFileKeys: string[]): Promise<PromiseSettledResult<void>[]>;
  resolveProcessingSource?(sourceFileKey: string, directory: string): Promise<{ path: string; pages?: number[]; identity: string }>;
  createPdfView?(input: { workspaceId: string; jobId: string; sourceFileKey: string; pages: number[]; destinationKey?: string }): Promise<string>;
  eraseWorkspace(workspaceId: string): Promise<void>;
  /** Moves a library save's own upload into its Saved Evaluation document directory. */
  promoteEvaluationDocument?(input: {
    workspaceId: string;
    documentId: string;
    mimeType: string;
    temporaryPath: string;
  }): Promise<string>;
  /** Library directories in a stable order, starting after `after` (`<workspaceId>/<documentId>`), so sweeps can resume. */
  listEvaluationDocumentDirectories?(input: {
    limit: number;
    after?: string | null;
  }): Promise<LocalEvaluationDocumentDirectory[]>;
  deleteEvaluationDocumentDirectory?(input: { workspaceId: string; documentId: string }): Promise<void>;
  open?(sourceFileKey: string): Promise<Blob | null>;
  promoteTemporary?(input: {
    workspaceId: string;
    jobId: string;
    mimeType: string;
    temporaryPath: string;
    destinationKey?: string;
  }): Promise<string>;
  read(sourceFileKey: string): Promise<Uint8Array | null>;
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
  open(key: string): Promise<Blob | null>;
  delete(key: string): Promise<void>;
};
