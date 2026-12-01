import { createLocalApplication as createApplication } from "../localApplication";
import { createLocalExtractionRunner as createRunner } from "./extractionRunnerFixture";
import { createLocalSourceFileRetention as createRetention } from "../localSourceFileRetention";
import { createLocalSourceFileStore } from "./localSourceFileStore";
import { createLocalWorkspaceDeletion as createDeletion } from "../localWorkspaceDeletion";
import { createLocalWorkspaceProductOperations } from "../localWorkspaceProductOperations";
import { erasePostgresWorkspaceRows, listPostgresProductWorkspaces } from "../postgresConnection";
import { postgresWorkspaceProductMigration } from "../postgresWorkspaceProductMigration";
import { createLocalWorkspaceProductStoreRegistry, testProductDatabase } from "./productDatabaseFixture";

export function createLocalApplication(input: NonNullable<Parameters<typeof createApplication>[0]> = {}) {
  const { stateDirectory, workspaceControl } = input;

  if (!stateDirectory || !workspaceControl) return createApplication(input);

  const productStoreRegistry = input.productStoreRegistry ?? createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  const workspaceProductOperations = input.workspaceProductOperations ?? createLocalWorkspaceProductOperations();
  const sourceFileStore = input.sourceFileStore ?? createLocalSourceFileStore({ stateDirectory });

  const workspaceDeletion = input.workspaceDeletion ?? createLocalWorkspaceDeletion({
    stateDirectory, sourceFileStore, workspaceControl, workspaceProductOperations, productStoreRegistry,
    sourceObjectManifest: input.sourceObjects?.manifest,
    onWorkspaceAccessRevoked: input.liveUpdateHub?.broadcastWorkspaceContextInvalidation,
  });

  return createApplication({
    ...input, productStoreRegistry, workspaceProductOperations, sourceFileStore, workspaceDeletion,
  });
}

type RunnerOptions = Parameters<typeof createRunner>[0];

export type TestRunnerOptions = Omit<RunnerOptions, "productStoreRegistry" | "listRecoveryWorkspaces"> &
  Partial<Pick<RunnerOptions, "productStoreRegistry" | "listRecoveryWorkspaces">> & { stateDirectory: string };

export function createLocalExtractionRunner(input: TestRunnerOptions) {
  const { stateDirectory } = input;

  return createRunner({
    ...input,
    productStoreRegistry: input.productStoreRegistry ?? createLocalWorkspaceProductStoreRegistry({ stateDirectory }),
    listRecoveryWorkspaces: input.listRecoveryWorkspaces ?? (() =>
      listPostgresProductWorkspaces(testProductDatabase(stateDirectory).url, "extraction")),
  });
}

export function createLocalSourceFileRetention(input: Omit<Parameters<typeof createRetention>[0], "listCleanupWorkspaces"> & { stateDirectory: string }) {
  return createRetention({ ...input, listCleanupWorkspaces: () =>
    listPostgresProductWorkspaces(testProductDatabase(input.stateDirectory).url, "source-cleanup") });
}

export function createLocalWorkspaceDeletion(input: Parameters<typeof createDeletion>[0] & {
  stateDirectory: string;
  eraseWorkspacePostgresData?: (workspaceId: string) => Promise<void>;
}) {
  return createDeletion({
    ...input,
    async eraseWorkspaceData(workspaceId) {
      await erasePostgresWorkspaceRows(testProductDatabase(input.stateDirectory).url, workspaceId, postgresWorkspaceProductMigration.workspaceTables.map(({ table }) => table));
      await input.eraseWorkspacePostgresData?.(workspaceId);
    },
  });
}
