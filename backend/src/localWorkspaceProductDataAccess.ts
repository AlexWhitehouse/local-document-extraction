import {
  LocalWorkspaceOperationError,
  type LocalWorkspaceProductOperation,
  type LocalWorkspaceProductOperations,
} from "./localWorkspaceProductOperations";
import {
  LocalWorkspaceProductStoreRegistryError,
  type LocalWorkspaceProductStoreHandle,
} from "./localWorkspaceProductStoreRegistry";

type AccessFailure =
  | "workspace_deleting"
  | "job_deleting"
  | "workspace_invalidated"
  | "unexpected";

/** Only failures to acquire access are translated; callback errors pass through. */
export class LocalWorkspaceProductDataAccessError extends Error {
  constructor(
    public readonly code: AccessFailure,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "LocalWorkspaceProductDataAccessError";
  }
}

type AccessScope = { workspaceId: string; jobId?: string };

type AccessContext<Store> = { store: Store; signal: AbortSignal };

type StoreLease<Store> = { store: Store; release(): void };

export type LocalWorkspaceProductDataAccess<Store = LocalWorkspaceProductStoreHandle> = {
  run<T>(
    scope: AccessScope,
    work: (context: AccessContext<Store>) => T | Promise<T>,
  ): Promise<T>;
};

/**
 * The store and signal belong to the callback's lifetime. Await all work using
 * them before returning; cancellation does not release a still-running callback.
 */
export function createLocalWorkspaceProductDataAccess<Store>({
  operations,
  registry,
}: {
  operations: LocalWorkspaceProductOperations;
  registry: { acquire(input: { workspaceId: string }): StoreLease<Store> };
}): LocalWorkspaceProductDataAccess<Store> {
  async function run<T>(
    scope: AccessScope,
    work: (context: AccessContext<Store>) => T | Promise<T>,
  ): Promise<T> {
    let operation: LocalWorkspaceProductOperation | undefined;
    let lease: StoreLease<Store> | null = null;
    let failed = false;

    try {
      try {
        operation = operations.acquire({ workspaceId: scope.workspaceId, jobId: scope.jobId });
        lease = registry.acquire({ workspaceId: scope.workspaceId });
      } catch (cause) {
        if (cause instanceof LocalWorkspaceOperationError || cause instanceof LocalWorkspaceProductStoreRegistryError) {
          throw new LocalWorkspaceProductDataAccessError(cause.code, cause.message, { cause });
        }

        throw new LocalWorkspaceProductDataAccessError("unexpected", "Workspace product data access failed", { cause });
      }

      return await work({ store: lease.store, signal: operation.signal });
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      releaseAccess(lease, operation, failed);
    }
  }

  return { run };
}

function releaseAccess(
  lease: { release(): void } | null,
  operation: LocalWorkspaceProductOperation | undefined,
  failed: boolean,
): void {
  try {
    try {
      lease?.release();
    } finally {
      operation?.release();
    }
  } catch (error) {
    // Preserve the original acquisition/callback failure if cleanup also fails.
    if (!failed) throw error;
  }
}
