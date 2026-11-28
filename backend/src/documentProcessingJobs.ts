import type { ProcessingCosts } from "../../shared/processingCosts";
import type { JobStatus } from "../../shared/documentStatuses";
import type { SubmittedSourceFile } from "./localSourceFileRecord";
import type { WorkspaceModelSnapshot } from "./workspaceModelConfiguration";

export type RoutingCandidate = {
  id: string;
  name: string;
  description: string | null;
  template_version: number;
  tags: string[];
};

export type DocumentRouting = {
  job_id: string;
  template_tags: string[];
  selection_mode: "explicit" | "automatic" | "manual";
  routing_status: "pending" | "assessing" | "awaiting_template" | "resolved";
  selection_reason: string | null;
  routing_rounds: number;
  parent_packet_id: string | null;
  source_pages: number[] | null;
  candidates: RoutingCandidate[];
  evidence: string[];
  configuration_snapshot: WorkspaceModelSnapshot | null;
};

type LocalWorkspaceSubmissionTemplate = {
  template_id: string;
  template_version: number;
};

type LocalQueuedExtractionJob = {
  job_id: string;
  status: "queued";
  source_name: string | null;
  template_id: string | null;
  template_version: number | null;
};

export type LocalWorkspaceExtractionJobSummary = Partial<
  Pick<
    DocumentRouting,
    | "template_tags"
    | "selection_mode"
    | "routing_status"
    | "selection_reason"
    | "routing_rounds"
    | "parent_packet_id"
    | "source_pages"
  >
> & {
  costs?: ProcessingCosts;
  job_id: string;
  status: JobStatus;
  source_name: string | null;
  source_mime_type: string;
  source_file_page_count: number | null;
  /** The original is kept for viewing and download (Source file retention), rather than only for processing. */
  source_retained: boolean;
  template_id: string | null;
  template_version: number | null;
  model_name: string | null;
  model_configuration_revision: number | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  current_attempt: number;
  completed_attempt: number;
  last_failed_attempt: number;
};

export type DeletedLocalWorkspaceExtractionJob = {
  job_id: string;
  source_file_key: string;
  retained_object_key: string | null;
  status: LocalWorkspaceExtractionJobSummary["status"];
};

/** Extraction job operations used by Template routing and Document packets in the same Workspace transaction. */
export type DocumentProcessingJobs = {
  createQueuedExtractionJob(input: SubmittedSourceFile & {
    jobId: string;
    templateId: string | null;
    templateVersion: number | null;
    templateTags?: string[];
    sourcePages?: number[] | null;
    parentPacketId?: string | null;
  }): LocalQueuedExtractionJob;
  getSubmissionTemplate(templateId: string): LocalWorkspaceSubmissionTemplate | null;
  getExtractionJobSummary(jobId: string): LocalWorkspaceExtractionJobSummary | null;
  /** Summaries for a page of jobs, read with a fixed number of queries. Missing jobs are absent. */
  getExtractionJobSummaries(jobIds: readonly string[]): Map<string, LocalWorkspaceExtractionJobSummary>;
  /** Deleting a packet child settles its packet unless the caller is deleting the whole packet. */
  deleteExtractionJob(input: { jobId: string; settlePacket?: boolean }): DeletedLocalWorkspaceExtractionJob | null;
};
