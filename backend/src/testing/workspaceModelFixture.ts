import { createLocalWorkspaceProductStore, testProductDatabase } from "./productDatabaseFixture";
import { createWorkspaceCredentialVault, type WorkspaceAssistantModel } from "../workspaceModelConfiguration";

export const testModelSnapshot = {
  gateway_url: "http://127.0.0.1:1/v1",
  sequential_calls: false,
  model_name: "test/model",
  supports_pdf_input: true,
  supports_structured_output: true,
  revision: 1,
};

type TestWorkspaceModel = {
  workspaceId: string;
  modelName?: string;
  gatewayUrl?: string;
  assistantModel?: WorkspaceAssistantModel;
};

export function testWorkspaceModelConfiguration(input: TestWorkspaceModel) {
  return {
    model_name: input.modelName ?? "test/model",
    gateway_url: input.gatewayUrl ?? "http://127.0.0.1:1/v1",
    credential_ciphertext: createWorkspaceCredentialVault().encrypt(input.workspaceId, "dummy-test-key"),
    sequential_calls: false,
    supports_pdf_input: true,
    supports_structured_output: true,
    assistant_model: input.assistantModel ?? null,
  };
}

/** Explicit dummy configuration for existing extraction tests. Never used by production bootstrap. */
export async function configureTestWorkspace(input: TestWorkspaceModel & { stateDirectory: string }) {
  await testProductDatabase(input.stateDirectory).seedWorkspaces(input.workspaceId);
  const store = createLocalWorkspaceProductStore(input);

  try {
    const current = await store.readModelConfiguration();

    return await store.postgresModelConfiguration.put({
      expectedRevision: current?.revision ?? null,
      configuration: testWorkspaceModelConfiguration(input),
      updatedAt: new Date().toISOString(),
    })!;
  } finally {
    store.close();
  }
}

export async function createConfiguredTestProductStore(input: { stateDirectory: string; workspaceId: string }) {
  await configureTestWorkspace(input);

  return createLocalWorkspaceProductStore(input);
}
