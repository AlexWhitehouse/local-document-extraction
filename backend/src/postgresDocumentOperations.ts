import { newId } from "./lib/ids";
import { decodeUnretainedPacket } from "./postgresDocumentPackets";
import type { DocumentProcessingJobs } from "./documentProcessingJobs";
import type { DocumentPacket, PacketChildSlot, PacketExclusion, ProcessingSource } from "./localDocumentProcessingStore";
import type { ModelCallUsage } from "./consumer/modelUsage";
import type { NormalizedModelField } from "./consumer/modelResultNormalizer";
import { indexedFieldValue } from "./jobFieldValueIndex";
import type { LocalClaimedExtractionJob } from "./localWorkspaceProductStore";
import type { bindPostgresWorkspace } from "./postgresConnection";
import type { WorkspaceDocumentProcessingSettings } from "./workspaceDocumentProcessing";
import type { StoredWorkspaceModelConfiguration, WorkspaceModelSnapshot } from "./workspaceModelConfiguration";
import { decodeWorkspaceModelConfiguration, type WorkspaceModelConfigurationRow } from "./workspaceModelConfigurationStore";

type AdmissionContext = {
  configuration: WorkspaceModelConfigurationRow | null;
  bootstrap: boolean;
  destination: boolean;
  settings: WorkspaceDocumentProcessingSettings | null;
};

type Receipt = { id: string; usage: ModelCallUsage };

type Claim = LocalClaimedExtractionJob & ProcessingSource;

function encodeResults(claim: LocalClaimedExtractionJob, results: NormalizedModelField[]) {
  // normalizeModelResults returns every pinned field, including missing answers.
  return JSON.stringify(results.map((field, index) => {
    const definition = claim.fields[index];

    if (definition?.id !== field.field_id) throw new Error("Extraction fields do not match the claimed Template");
    const indexed = indexedFieldValue(definition.data_type, field.status, field.normalized_value);

    return {
      field_id: field.field_id, status: field.status, answer_json: JSON.stringify(field.answer),
      normalized_value: field.normalized_value, confidence: field.confidence, evidence_text: field.evidence,
      value_state: indexed?.value_state, text_norm: indexed?.text_norm, num_value: indexed?.num_value,
      date_value: indexed?.date_value, bool_value: indexed?.bool_value,
    };
  }));
}

function receiptParameter(receipt: Receipt | null) {
  return receipt && JSON.stringify({ id: receipt.id, ...receipt.usage });
}

export function createPostgresDocumentOperations({ invoke }: ReturnType<typeof bindPostgresWorkspace>) {
  // Bound to this Workspace store's lifetime. Never cache decrypted credentials.
  let configuration: StoredWorkspaceModelConfiguration | null = null;
  let template: Pick<Claim, "template_id" | "template_version" | "fields"> | undefined;

  async function admissionContext() {
    const context = await invoke<AdmissionContext>("document_admission_context");
    configuration = decodeWorkspaceModelConfiguration(context.configuration);

    return { ...context, configuration };
  }

  return {
    admissionContext,
    settleDocumentCall: (ownerId: string, receipt: Receipt, at: string) =>
      invoke<void>("finish_document_call", ownerId, receiptParameter(receipt), at),
    attemptConfiguration: async () => configuration ?? (await admissionContext()).configuration,
    async claimLeasedSplit(input: {
      packetId: string; token: string; at: string; config: StoredWorkspaceModelConfiguration; snapshot: WorkspaceModelSnapshot;
    }) {
      const row = await invoke<Parameters<typeof decodeUnretainedPacket>[0] | null>("claim_document_split",
        input.packetId, input.token, input.config.revision, input.config.credential_ciphertext, JSON.stringify(input.snapshot), input.at);

      if (!row) configuration = null;

      return row && decodeUnretainedPacket(row);
    },
    async acceptLeasedSplit(input: {
      packet: DocumentPacket; token: string; at: string; receipt: Receipt | null; reason: string;
      evidence: string[]; groups: number[][]; exclusions: PacketExclusion[];
    }) {
      const slots: PacketChildSlot[] = input.groups.map((pages) => ({
        job_id: newId("job"), pages, state: "reserved", source_file_key: null, retained_object_key: null,
      }));

      const accepted = await invoke<boolean>("accept_document_split", input.packet.packet_id, input.token,
        input.packet.assessment_rounds, input.packet.plan_revision, input.at, input.reason.slice(0, 2000),
        JSON.stringify(input.evidence), JSON.stringify(input.groups), JSON.stringify(input.exclusions), receiptParameter(input.receipt),
        JSON.stringify(slots.map(({ job_id, pages }, position) => ({ id: job_id, position, pages: JSON.stringify(pages) }))));

      return accepted ? slots : null;
    },
    async reservePacketUpload(input: {
      packetId: string; token: string; jobId: string; sourceFileKey: string; objectKey: string; size: number;
    }) {
      const id = await invoke<string | null>("reserve_packet_upload", input.packetId, input.token, input.jobId,
        input.sourceFileKey, input.objectKey, input.size);

      return id ? { id, objectKey: input.objectKey } : null;
    },
    acceptPacketChildUpload(input: {
      packetId: string; token: string; jobId: string; sourceFileKey: string; reservation: { id: string; objectKey: string };
      pages: number; at: string; packetObject: string;
    }) {
      type Queued = ReturnType<DocumentProcessingJobs["createQueuedExtractionJob"]>;

      return invoke<(Queued & { finished: boolean }) | null>("accept_packet_upload", input.packetId, input.token,
        input.jobId, input.sourceFileKey, input.reservation.objectKey, input.reservation.id, input.pages, input.at, input.packetObject);
    },
    async claimLeasedExtraction(input: {
      jobId: string; token: string; attempt: number; at: string;
      config: StoredWorkspaceModelConfiguration; route: string;
    }) {
      const cached = template;

      const result = await invoke<Claim | { stale: true } | null>(
        "claim_document_extraction", input.jobId, input.token, input.attempt, input.at,
        input.config.revision, input.config.credential_ciphertext, input.config.model_name, input.route,
        cached?.template_id ?? null, cached?.template_version ?? null,
      );

      if (!result) return null;

      if ("stale" in result) {
        configuration = null;

        return result;
      }

      if (!result.fields && cached) result.fields = cached.fields;
      template = { template_id: result.template_id, template_version: result.template_version, fields: result.fields };

      return result;
    },
    finishLeasedExtraction(input: {
      claim: LocalClaimedExtractionJob; token: string; attempt: number; at: string; modelName: string; route: string;
      receipt: Receipt | null; results: NormalizedModelField[]; cleanup: { object: string | null } | null;
    }) {
      return invoke<boolean>("finish_document_extraction", input.claim.job_id, input.token, input.attempt, input.at,
        input.modelName, input.route, receiptParameter(input.receipt), encodeResults(input.claim, input.results),
        input.cleanup ? input.claim.source_file_key : null, input.cleanup?.object ?? null);
    },
  };
}
