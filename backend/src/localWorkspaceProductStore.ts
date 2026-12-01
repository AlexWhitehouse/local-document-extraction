import type { JsonValue } from "../../shared/json";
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
