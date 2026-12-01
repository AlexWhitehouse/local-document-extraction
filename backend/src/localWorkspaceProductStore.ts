import type { JsonValue } from "../../shared/json";
import type { NormalizedModelField } from "./consumer/modelResultNormalizer";
import type { LocalWorkspaceExtractionJobSummary } from "./documentProcessingJobs";
import type { FieldDefinition } from "./lib/types";
import type { PositionedField } from "./workspaceTemplates";

export type LocalWorkspaceExtractionResult = {
  field_id: string;
  name: string;
  data_type: FieldDefinition["data_type"];
  status: string;
  answer: JsonValue;
  confidence: number | null;
  evidence: string | null;
};

export type LocalWorkspaceExtractionJob = LocalWorkspaceExtractionJobSummary & {
  results: LocalWorkspaceExtractionResult[];
};

export type LocalWorkspaceExtractionJobExport = LocalWorkspaceExtractionJob & {
  template_id: string;
  template_version: number;
  template_name: string;
  fields: PositionedField[];
};

export type LocalClaimedExtractionJob = {
  job_id: string;
  template_id: string;
  template_version: number;
  source_file_key: string;
  source_mime_type: string;
  source_retained: boolean;
  /** The original is retained in remote object storage; the local file is only a working copy. */
  source_retained_remotely: boolean;
  fields: FieldDefinition[];
};

export type LocalScheduledExtractionJob = {
  job_id: string;
  template_id: string | null;
  template_version: number | null;
  attempt: number;
  not_before?: string;
};

export type LocalRetainedSourceFile = {
  source_file_key: string;
  /** Remote object holding the original; null when the local file is the original. */
  retained_object_key: string | null;
  source_mime_type: string;
  source_name: string | null;
};

export type LocalRetainedTerminalSourceFile = {
  job_id: string;
  source_file_key: string;
  /** Set for deleted Documents whose remote original must be released before the intent clears. */
  retained_object_key: string | null;
};

/** A retained original as a move sees it: its owner, where it is held, and whether processing may still read it. */
export type LocalRetainedOriginal = {
  owner_kind: "job" | "packet" | "evaluation_document";
  owner_id: string;
  /** The remote original; null when a local file is the original. */
  retained_object_key: string | null;
  /** The local original; null when it is held remotely. */
  source_file_key: string | null;
  mime_type: string;
  name: string | null;
  /** Library entries, and jobs and packets that completed or failed; only these move. */
  settled: boolean;
};

export type LocalWorkspaceProductStore = {
    failQueuedExtractionJob(input: {
      jobId: string;
      failedAt: string;
      errorCode: string;
      errorMessage: string;
    }): boolean;
    claimExtractionJobForProcessing(input: {
      jobId: string;
      attempt: number;
      claimedAt: string;
      claimToken?: string;
      model?: { modelName: string; route: string; configurationRevision: number };
    }): LocalClaimedExtractionJob | null;
    recordExtractionJobModel(input: {
      jobId: string;
      attempt: number;
      modelName: string;
      route: string;
      configurationRevision?: number;
    }): boolean;
    completeExtractionJob(input: {
      jobId: string;
      attempt: number;
      completedAt: string;
      modelName: string;
      route: string;
      results: NormalizedModelField[];
    }): boolean;
    failExtractionJob(input: {
      jobId: string;
      attempt: number;
      failedAt: string;
      errorCode: string;
      errorMessage: string;
      modelName?: string | null;
      route?: string | null;
    }): boolean;
    requeueExtractionJob(input: {
      jobId: string;
      attempt: number;
      requeuedAt: string;
      errorCode: string;
      errorMessage: string;
      modelName?: string | null;
      route?: string | null;
      retryDelayMs: number;
    }): string | null;
    recoverExtractionJobs(input: {
      limit?: number;
      maxAttempts: number;
      recoveredAt: string;
      staleProcessingBefore: string;
      isJobActive?: (jobId: string) => boolean;
    }): LocalScheduledExtractionJob[];
    listRetainedOriginals(input: {
      after?: { kind: string; id: string } | null;
      limit: number;
    }): LocalRetainedOriginal[];
    getRetainedOriginal(input: {
      ownerKind: Exclude<LocalRetainedOriginal["owner_kind"], "evaluation_document">;
      ownerId: string;
    }): LocalRetainedOriginal | null;
    replaceRetainedOriginal(input: {
      ownerKind: Exclude<LocalRetainedOriginal["owner_kind"], "evaluation_document">;
      ownerId: string;
      from: { objectKey: string | null; sourceFileKey: string | null };
      objectKey: string;
    }): boolean;
    listExtractionJobs(input?: {
      cursor?: { createdAt: string; jobId: string } | null;
      dateFrom?: string;
      dateTo?: string;
      limit?: number;
      model?: string;
      search?: string;
      status?: "completed";
    }): LocalWorkspaceExtractionJobSummary[];
    listRetainedTerminalSourceFiles(input: { now?: string; failedBefore: string; limit?: number }): LocalRetainedTerminalSourceFile[];
    markSourceFileCleaned(input: {
      jobId: string;
      sourceFileKey: string;
      cleanedAt: string;
      retainedObjectKey: string | null;
    }): boolean;
    claimSourceFileCleanup(input: { jobId: string; sourceFileKey: string; cleanedAt: string }): boolean;
    releaseSourceFileCleanup(input: { jobId: string; sourceFileKey: string; cleanedAt: string }): void;
};
