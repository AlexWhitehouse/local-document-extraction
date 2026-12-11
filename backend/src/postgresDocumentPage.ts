import type { DocumentListQuery } from "./localDocumentListing";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import { readPostgresDocumentPackets } from "./postgresDocumentPackets";
import { listPostgresDocumentEntries, readPostgresExtractionJobCounts, readPostgresJobSummaries } from "./postgresExtractionReads";

type DocumentPageQuery = Omit<DocumentListQuery, "limit"> & { pageSize: number };

/**
 * Reads one grouped Documents page. The caller supplies a single snapshot so that entries, their hydration and the
 * totals agree with each other even when Documents are deleted or added while the page is read.
 */
export async function readPostgresDocumentPage(db: PostgresDatabase, { pageSize, ...query }: DocumentPageQuery) {
  const candidates = await listPostgresDocumentEntries(db, { ...query, limit: pageSize + 1 });
  const entries = candidates.slice(0, pageSize);
  const last = entries.at(-1);
  const hasMore = candidates.length > pageSize;

  // Hydrate the whole page with a fixed number of queries rather than per entry.
  const summaries = await readPostgresJobSummaries(db, entries.flatMap((entry) => (entry.kind === "document" ? [entry.id] : [])));
  const packets = await readPostgresDocumentPackets(db, entries.flatMap((entry) => (entry.kind === "packet" ? [entry.id] : [])));

  return {
    jobs: entries.flatMap((entry) => {
      const summary = entry.kind === "document" ? summaries.get(entry.id) : undefined;

      return summary ? [summary] : [];
    }),
    packets: entries.flatMap((entry) => {
      const packet = entry.kind === "packet" ? packets.get(entry.id) : undefined;

      return packet ? [packet] : [];
    }),
    counts: await readPostgresExtractionJobCounts(db),
    next: hasMore && last ? { createdAt: last.created_at, entryId: last.entry_id } : null,
  };
}

export function createPostgresDocumentPageStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  return {
    // A read-only REPEATABLE READ transaction for one page only; later pages take their own snapshots.
    readDocumentPage: (query: DocumentPageQuery) =>
      workspace.readSnapshot((client) => readPostgresDocumentPage(postgresDatabase(client), query)),
  };
}
