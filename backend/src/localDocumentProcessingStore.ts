import type { SubmittedSourceFile } from "./localSourceFileRecord";
import type { DocumentProcessingJobs, DocumentRouting, LocalWorkspaceExtractionJobSummary } from "./documentProcessingJobs";
import type { WorkspaceDocumentProcessingSettings } from "./workspaceDocumentProcessing";
import type { WorkspaceModelSnapshot } from "./workspaceModelConfiguration";
import type { ProcessingCosts } from "../../shared/processingCosts";
import type { PacketStatus } from "../../shared/documentStatuses";
import { isBoolean, isJsonArray, isJsonObject, isNumber, isString, parseJson, type JsonValue } from "../../shared/json";

export type ProcessingSource = {
  source_file_key: string;
  retained_object_key: string | null;
  source_mime_type: string;
  source_name: string | null;
  source_file_page_count: number | null;
  source_retained: boolean;
  source_retained_remotely: boolean;
};

export type PacketExclusion = {
  page: number;
  reason: string;
  verified_blank?: boolean;
};

export type PacketChildSlot = {
  job_id: string;
  pages: number[];
  state: "reserved" | "materialized" | "deleted";
  source_file_key: string | null;
  retained_object_key: string | null;
};

export type DocumentPacket = {
  costs?: ProcessingCosts;
  packet_id: string;
  status: PacketStatus;
  stage: "analysis" | "review" | "materialization" | "extraction" | "finished";
  source_name: string | null;
  source_mime_type: string;
  source_file_page_count: number;
  source_file_key: string;
  source_retained: boolean;
  template_id: string | null;
  template_version: number | null;
  template_tags: string[];
  selected_pages: number[];
  processing_policy: WorkspaceDocumentProcessingSettings;
  plan_revision: number;
  plan_accepted: boolean;
  plan: {
    groups: {
      pages: number[];
    }[];
    exclusions: PacketExclusion[];
  };
  children: LocalWorkspaceExtractionJobSummary[];
  child_slots: PacketChildSlot[];
  reason: string | null;
  evidence: string[];
  assessment_rounds: number;
  configuration_snapshot: WorkspaceModelSnapshot | null;
  error_code: string | null;
  error_message: string | null;
  outcome: "no_documents" | null;
  created_at: string;
  updated_at: string;
};

type PacketInput = SubmittedSourceFile & {
  packetId: string;
  templateId: string | null;
  templateVersion: number | null;
  templateTags: string[];
  selectedPages: number[];
  processingPolicy: WorkspaceDocumentProcessingSettings;
  sourceFilePageCount: number;
};

type RoundInput = {
  resume?: boolean;
  updatedAt: string;
  configurationSnapshot: WorkspaceModelSnapshot;
};

type AssessmentInput = {
  round: number;
  reason: string;
  evidence: string[];
  updatedAt: string;
};

export type DocumentProcessingStore = {
  getProcessingSource(jobId: string): ProcessingSource | null;
  claimRoutingRound(input: RoundInput & { jobId: string }): DocumentRouting | null;
  holdDocumentRouting(input: { jobId: string; reason: string; evidence?: string[]; updatedAt: string }): boolean;
  recordRoutingAssessment(input: AssessmentInput & { jobId: string }): boolean;
  bindDocumentTemplate(input: { jobId: string; templateId: string; manual?: boolean; expectedRound?: number; updatedAt: string }): boolean;
  createDocumentPacket(input: PacketInput): DocumentPacket;
  listDocumentPackets(input?: { limit?: number; cursor?: { createdAt: string; packetId: string } }): DocumentPacket[];
  claimPacketRound(input: RoundInput & { packetId: string }): DocumentPacket | null;
  recordPacketAssessment(input: AssessmentInput & { packetId: string; groups?: number[][]; exclusions?: PacketExclusion[] }): boolean;
  failDocumentPacket(input: { packetId: string; reason: string; updatedAt: string; errorCode?: string; expectedStatus?: PacketStatus }): boolean;
  holdDocumentPacket(input: { packetId: string; reason: string; updatedAt: string }): boolean;
  acceptDocumentPacketPlan(input: {
    packetId: string;
    revision: number;
    groups: number[][];
    exclusions: PacketExclusion[];
    updatedAt: string;
    manual?: boolean;
    expectedRound?: number;
    verifiedBlankPages?: number[];
  }): DocumentPacket | null;
  reservePacketChildSource(input: {
    packetId: string;
    jobId: string;
    sourceFileKey: string;
    expectedSourceFileKey: string | null;
    retainedObjectKey?: string | null;
    uploads?: { objectKey: string; destinationId: string; byteSize: number }[];
  }): boolean;
  materializePacketChild(input: {
    packetId: string;
    jobId: string;
    sourceFileKey: string;
    sourceFilePageCount: number;
    workingObjectKey?: string;
    retainedObjectKey?: string | null;
    updatedAt: string;
  }): ReturnType<DocumentProcessingJobs["createQueuedExtractionJob"]> | null;
  finishPacketMaterialization(input: { packetId: string; updatedAt: string }): boolean;
  deleteDocumentPacket(input: { packetId: string }): {
    packet_id: string;
    sources: { job_id: string; source_file_key: string; retained_object_key: string | null }[];
  } | null;
};

export function decodeColumn<T extends JsonValue>(raw: string, column: string, isValue: (value: JsonValue) => value is T): T {
  let value: JsonValue;

  try {
    value = parseJson(raw);
  } catch {
    throw new Error(`Invalid persisted JSON in ${column}: malformed JSON`);
  }

  if (!isValue(value)) throw new Error(`Invalid persisted JSON in ${column}: unexpected shape`);

  return value;
}

export function isStringList(value: JsonValue | undefined): value is string[] {
  return isJsonArray(value) && value.every(isString);
}

export function isInteger(value: JsonValue | undefined): value is number {
  return isNumber(value) && Number.isSafeInteger(value);
}

export function isPageList(value: JsonValue | undefined): value is number[] {
  return isJsonArray(value) && value.every(isInteger);
}

export function isModelSnapshot(value: JsonValue): value is WorkspaceModelSnapshot {
  return (
    isJsonObject(value) &&
    isInteger(value.revision) &&
    isString(value.model_name) &&
    isString(value.gateway_url) &&
    isBoolean(value.supports_pdf_input) &&
    isBoolean(value.supports_structured_output) &&
    isBoolean(value.sequential_calls)
  );
}
