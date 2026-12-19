import type { DocumentProcessingJobs } from "./documentProcessingJobs";
import type { DocumentProcessingStore } from "./localDocumentProcessingStore";
import type { bindPostgresWorkspace } from "./postgresConnection";
import { decodeUnretainedPacket } from "./postgresDocumentPackets";

type Reservation = { id: string; objectKey: string; version: number | null };

type Publication = Reservation & { keyHash: string };

type Job = Parameters<DocumentProcessingJobs["createQueuedExtractionJob"]>[0];

type Packet = Parameters<DocumentProcessingStore["createDocumentPacket"]>[0];

export function createPostgresSubmissionStore({ invoke, cleanupTransaction }: ReturnType<typeof bindPostgresWorkspace>) {
  function accept<T>(publication: Publication, input: Job | Packet) {
    const packet = "packetId" in input;

    return invoke<T>("accept_document_upload", publication.keyHash, publication.id, publication.objectKey,
      packet ? input.packetId : input.jobId, input.sourceFileKey, input.sourceMimeType, input.sourceName,
      input.sourceFilePageCount, input.submittedAt, input.templateId, publication.version,
      input.templateTags ? JSON.stringify(input.templateTags) : null,
      !packet && input.sourcePages ? JSON.stringify(input.sourcePages) : null,
      packet ? JSON.stringify(input.selectedPages) : null, packet ? JSON.stringify(input.processingPolicy) : null);
  }

  return {
    async reserveDocumentUpload(keyHash: string, jobId: string, key: string, object: string, templateId: string | null) {
      const reservation = await invoke<Reservation>("reserve_document_upload", keyHash, jobId, key, object, templateId);

      return { ...reservation, keyHash };
    },
    acknowledgeDocumentUpload: (reservation: Pick<Reservation, "id" | "objectKey">) => cleanupTransaction((db) =>
      db.run("DELETE FROM source_object_publications WHERE id = $1 AND object_key = $2", reservation.id, reservation.objectKey)),
    acceptJobUpload: (publication: Publication, input: Job) =>
      accept<ReturnType<DocumentProcessingJobs["createQueuedExtractionJob"]>>(publication, input),
    async acceptPacketUpload(publication: Publication, input: Packet) {
      return decodeUnretainedPacket(await accept<Parameters<typeof decodeUnretainedPacket>[0]>(publication, input));
    },
  };
}
