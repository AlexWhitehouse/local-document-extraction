export type DocumentListQuery = {
  cursor?: { createdAt: string; jobId: string } | null;
  dateFrom?: string;
  dateTo?: string;
  model?: string;
  search?: string;
  limit: number;
};
