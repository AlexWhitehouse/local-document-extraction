/** Order used by the job counts response. */
export const JOB_STATUSES = ["queued", "processing", "completed", "failed", "awaiting_template"] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

export const PACKET_STATUSES = [
  "queued",
  "processing",
  "awaiting_review",
  "materializing",
  "processing_children",
  "completed",
  "failed",
] as const;

export type PacketStatus = (typeof PACKET_STATUSES)[number];
