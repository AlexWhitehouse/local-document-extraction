import type { EvaluationDocumentStoreFor } from "./localEvaluationDocumentStore";
import type { LocalRetainedOriginal } from "./localWorkspaceProductStore";
import type { LocalWorkspaceProductStoreHandle, LocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";

type Owner = { ownerKind: LocalRetainedOriginal["owner_kind"]; ownerId: string };

type Move = Omit<Parameters<LocalWorkspaceProductStoreHandle["replaceRetainedOriginal"]>[0], "ownerKind"> & Owner;

type Page = Parameters<LocalWorkspaceProductStoreHandle["listRetainedOriginals"]>[0];

export function createLocalRetainedOriginals({
  productStoreRegistry,
  evaluationStoreFor,
}: {
  productStoreRegistry: Pick<LocalWorkspaceProductStoreRegistry, "acquire">;
  evaluationStoreFor: EvaluationDocumentStoreFor;
}) {
  async function documents<T>(workspaceId: string, read: (store: LocalWorkspaceProductStoreHandle) => T | Promise<T>): Promise<T | null> {
    const lease = productStoreRegistry.acquire({ workspaceId, mode: "existing" });

    try {
      return lease ? await read(lease.store) : null;
    } finally {
      lease?.release();
    }
  }

  return {
    async get(workspaceId: string, { ownerKind, ownerId }: Owner) {
      if (ownerKind === "evaluation_document") return evaluationStoreFor(workspaceId).getRetainedOriginal(ownerId);

      return documents(workspaceId, async (store) => await store.getRetainedOriginal({ ownerKind, ownerId }));
    },
    async replace(workspaceId: string, { ownerKind, ...move }: Move) {
      if (ownerKind === "evaluation_document") {
        return evaluationStoreFor(workspaceId).replaceRetainedOriginal(move.ownerId, move.from, move.objectKey);
      }

      return await documents(workspaceId, (store) => store.replaceRetainedOriginal({ ownerKind, ...move })) ?? false;
    },
    async list(workspaceId: string, { after, limit }: Page) {
      // Evaluation documents precede jobs and packets in the move cursor's kind order.
      const evaluation = !after || after.kind === "evaluation_document"
        ? await evaluationStoreFor(workspaceId).listRetainedOriginals(after?.id ?? null, limit)
        : [];

      if (evaluation.length === limit) return evaluation;
      const remaining = await documents(workspaceId, (store) => store.listRetainedOriginals({ after, limit: limit - evaluation.length }));

      return evaluation.concat(remaining ?? []);
    },
    async countLocal(workspaceId: string) {
      const count = await evaluationStoreFor(workspaceId).countLocalRetainedOriginals();

      return count + (await documents(workspaceId, (store) => store.countLocalRetainedOriginals()) ?? 0);
    },
  };
}
