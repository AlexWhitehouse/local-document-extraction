import type { SubmittedSourceFile } from "./localSourceFileRecord";
import type { DocumentProcessingJobs, DocumentRouting, LocalWorkspaceExtractionJobSummary, RoutingCandidate } from "./documentProcessingJobs";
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

export type RoutingRow = Omit<
  DocumentRouting,
  "template_tags" | "source_pages" | "candidates" | "evidence" | "configuration_snapshot"
> & {
  template_tags: string;
  source_pages: string | null;
  candidates: string;
  evidence: string;
  configuration_snapshot: string | null;
};

export type PacketRow = Pick<
  DocumentPacket,
  | "status"
  | "source_name"
  | "source_mime_type"
  | "source_file_page_count"
  | "source_file_key"
  | "template_id"
  | "template_version"
  | "plan_revision"
  | "reason"
  | "assessment_rounds"
  | "error_code"
  | "error_message"
  | "outcome"
  | "created_at"
  | "updated_at"
> & {
  id: string;
  template_tags: string;
  selected_pages: string;
  processing_policy: string;
  plan_accepted: number;
  groups_json: string;
  exclusions_json: string;
  evidence: string;
  configuration_snapshot: string | null;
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
    updatedAt: string;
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

function isInteger(value: JsonValue | undefined): value is number {
  return isNumber(value) && Number.isSafeInteger(value);
}

export function isPageList(value: JsonValue | undefined): value is number[] {
  return isJsonArray(value) && value.every(isInteger);
}

function isPageGroups(value: JsonValue): value is number[][] {
  return isJsonArray(value) && value.every(isPageList);
}

function isRoutingCandidates(value: JsonValue): value is RoutingCandidate[] {
  return (
    isJsonArray(value) &&
    value.every(
      (candidate) =>
        isJsonObject(candidate) &&
        isString(candidate.id) &&
        isString(candidate.name) &&
        (candidate.description === null || isString(candidate.description)) &&
        isInteger(candidate.template_version) &&
        isStringList(candidate.tags),
    )
  );
}

function isProcessingPolicy(value: JsonValue): value is WorkspaceDocumentProcessingSettings {
  return isJsonObject(value) && isBoolean(value.enable_smart_splitting) && isBoolean(value.exclude_blank_pages);
}

function isPacketExclusions(value: JsonValue): value is PacketExclusion[] {
  return (
    isJsonArray(value) &&
    value.every(
      (exclusion) =>
        isJsonObject(exclusion) &&
        isInteger(exclusion.page) &&
        isString(exclusion.reason) &&
        (exclusion.verified_blank === undefined || isBoolean(exclusion.verified_blank)),
    )
  );
}

function isModelSnapshot(value: JsonValue): value is WorkspaceModelSnapshot {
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

export function decodeRouting(row: RoutingRow): DocumentRouting {
  return {
    ...row,
    template_tags: decodeColumn(row.template_tags, "document_routing.template_tags", isStringList),
    source_pages:
      row.source_pages === null ? null : decodeColumn(row.source_pages, "document_routing.source_pages", isPageList),
    candidates: decodeColumn(row.candidates, "document_routing.candidates", isRoutingCandidates),
    evidence: decodeColumn(row.evidence, "document_routing.evidence", isStringList),
    configuration_snapshot:
      row.configuration_snapshot === null
        ? null
        : decodeColumn(row.configuration_snapshot, "document_routing.configuration_snapshot", isModelSnapshot),
  };
}

export function decodePacket(
  row: PacketRow,
  slots: PacketChildSlot[],
  summaries: ReturnType<DocumentProcessingJobs["getExtractionJobSummaries"]>,
  retained: boolean,
  costs: ProcessingCosts,
): DocumentPacket {
  const status = row.status;

  return {
    packet_id: row.id,
    status,
    stage:
      status === "awaiting_review"
        ? "review"
        : status === "materializing"
          ? "materialization"
          : status === "processing_children"
            ? "extraction"
            : ["completed", "failed"].includes(status)
              ? "finished"
              : "analysis",
    source_file_key: row.source_file_key,
    source_name: row.source_name,
    source_mime_type: row.source_mime_type,
    source_file_page_count: row.source_file_page_count,
    source_retained: retained,
    template_id: row.template_id,
    template_version: row.template_version,
    template_tags: decodeColumn(row.template_tags, "document_packets.template_tags", isStringList),
    selected_pages: decodeColumn(row.selected_pages, "document_packets.selected_pages", isPageList),
    processing_policy: decodeColumn(row.processing_policy, "document_packets.processing_policy", isProcessingPolicy),
    plan_revision: row.plan_revision,
    plan_accepted: Boolean(row.plan_accepted),
    plan: {
      groups: decodeColumn(row.groups_json, "document_packets.groups_json", isPageGroups).map((pages) => ({ pages })),
      exclusions: decodeColumn(row.exclusions_json, "document_packets.exclusions_json", isPacketExclusions),
    },
    children: slots.flatMap((slot) => {
      const job = summaries.get(slot.job_id);

      return job ? [job] : [];
    }),
    child_slots: slots,
    costs,
    reason: row.reason,
    evidence: decodeColumn(row.evidence, "document_packets.evidence", isStringList),
    assessment_rounds: row.assessment_rounds,
    configuration_snapshot:
      row.configuration_snapshot === null
        ? null
        : decodeColumn(row.configuration_snapshot, "document_packets.configuration_snapshot", isModelSnapshot),
    error_code: row.error_code,
    error_message: row.error_message,
    outcome: row.outcome,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
