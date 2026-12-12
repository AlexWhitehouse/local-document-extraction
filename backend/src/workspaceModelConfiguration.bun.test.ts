import { createLocalWorkspaceProductStore, createTestProductDirectory, testProductQueries } from "./testing/productDatabaseFixture";
import { bindPostgresWorkspace } from "./postgresConnection";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { createPostgresWorkspaceModelConfigurationStore } from "./workspaceModelConfigurationStore";
import { afterEach, expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  workspaceModelForRole,
  createWorkspaceCredentialVault,
  publicModelConfiguration,
  validateWorkspaceModelDraft,
} from "./workspaceModelConfiguration";

const directories: string[] = [];

const temporaryState = async () => {
  const directory = await createTestProductDirectory(join(tmpdir(), "workspace-model-test-"), ["workspace_a"]);
  directories.push(directory);

  return directory;
};

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const draft = {
  gateway_url: "http://localhost:1234/v1",
  model_name: "example/model",
  sequential_calls: false,
  supports_pdf_input: false,
  supports_structured_output: false,
};

test("Workspace storage is lazy, encrypted, revision-safe across clear/recreate, and persistent", async () => {
  const stateDirectory = await temporaryState();
  const workspaceId = "workspace_a";
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  expect(await store.readModelConfiguration()).toBeNull();
  const vault = createWorkspaceCredentialVault();
  const ciphertext = vault.encrypt(workspaceId, "dummy-secret");
  expect(ciphertext).not.toContain("dummy-secret");
  expect(vault.encrypt(workspaceId, "dummy-secret")).not.toBe(ciphertext);
  expect(vault.decrypt(workspaceId, ciphertext)).toBe("dummy-secret");
  expect(() => vault.decrypt("workspace_b", ciphertext)).toThrow();
  const configuration = { ...draft, credential_ciphertext: ciphertext };

  const first = (await store.postgresModelConfiguration.put({
    configuration,
    expectedRevision: null,
    updatedAt: "2026-09-02T10:00:00Z",
  }))!;

  expect(first.revision).toBe(1);
  expect(
    await store.postgresModelConfiguration.put({ configuration, expectedRevision: null, updatedAt: first.updated_at }),
  ).toBeNull();

  const replacement = (await store.postgresModelConfiguration.put({
    configuration: { ...configuration, model_name: "new/model" },
    expectedRevision: first.revision,
    updatedAt: "2026-09-02T10:01:00Z",
  }))!;

  expect(replacement.created_at).toBe(first.created_at);
  expect(replacement.revision).toBeGreaterThan(first.revision);
  expect(await store.postgresModelConfiguration.clear(first.revision)).toBe(false);
  expect(await store.postgresModelConfiguration.clear(replacement.revision)).toBe(true);
  expect(await store.readModelConfiguration()).toBeNull();

  const recreated = (await store.postgresModelConfiguration.put({
    configuration,
    expectedRevision: null,
    updatedAt: first.updated_at,
  }))!;

  expect(recreated.revision).toBeGreaterThan(replacement.revision);
  store.close();
  const reopened = createLocalWorkspaceProductStore({ stateDirectory, workspaceId })!;
  expect(await reopened.readModelConfiguration()).toEqual(recreated);
  reopened.close();
  const stored = await testProductQueries({ stateDirectory, workspaceId }).get<{ credential_ciphertext: string }>("SELECT credential_ciphertext FROM workspace_model_configuration");
  expect(stored?.credential_ciphertext).not.toContain("dummy-secret");
});

test("credential failure preserves presence, redacts every representation, and permits explicit repair", () => {
  const vault = createWorkspaceCredentialVault();

  const record = {
    ...draft,
    credential_ciphertext: vault.encrypt("workspace_a", "dummy-secret"),
    revision: 1,
    created_at: "now",
    updated_at: "now",
  };

  const publicRecord = publicModelConfiguration(record, "workspace_a", true, vault);
  expect(publicRecord).toMatchObject({ configured: true, credential_status: "configured" });
  expect(JSON.stringify(publicRecord)).not.toContain("dummy-secret");
  expect(publicRecord).not.toHaveProperty("credential_ciphertext");

  for (const key of [null, Buffer.alloc(32, 9)]) {
    const unavailableVault = createWorkspaceCredentialVault({ key });
    expect(publicModelConfiguration(record, "workspace_a", false, unavailableVault)).toEqual({ configured: true });
    expect(publicModelConfiguration(record, "workspace_a", true, unavailableVault)).toMatchObject({
      credential_status: "unavailable",
    });
    expect(() => unavailableVault.decrypt("workspace_a", record.credential_ciphertext)).toThrow();
  }

  const restored = createWorkspaceCredentialVault();
  expect(restored.decrypt("workspace_a", record.credential_ciphertext)).toBe("dummy-secret");

  expect(() =>
    vault.decrypt("workspace_a", JSON.stringify({ ...JSON.parse(record.credential_ciphertext), version: 2 })),
  ).toThrow();
  expect(() => createWorkspaceCredentialVault({ key: null }).encrypt("workspace_a", "replacement-secret")).toThrow(
    "Workspace model credentials are unavailable",
  );
});

test("complete structural validation trims fields and rejects unsafe URLs, partial values, and managed files", () => {
  expect(validateWorkspaceModelDraft({ ...draft, model_name: " model ", credential: " key " })).toMatchObject({
    model_name: "model",
    credential: "key",
  });

  for (const gateway_url of [
    "relative",
    "file:///tmp/a",
    "https://user:secret@example.com",
    "https://example.com?key=a",
    "https://example.com#part",
  ]) {
    expect(() => validateWorkspaceModelDraft({ ...draft, gateway_url })).toThrow();
  }

  for (const invalid of [
    {},
    { ...draft, credential: " " },
    { ...draft, supports_pdf_input: undefined },
    { ...draft, use_managed_files: true },
  ]) {
    expect(() => validateWorkspaceModelDraft(invalid)).toThrow();
  }
});

test("optional assistant and classification models are validated strictly and default to the extraction model", () => {
  const taskModel = { model_name: " task/model ", supports_pdf_input: true, supports_structured_output: false };

  for (const role of ["assistant_model", "classification_model"] as const) {
    expect(validateWorkspaceModelDraft(draft)[role]).toBeNull();
    expect(validateWorkspaceModelDraft({ ...draft, [role]: null })[role]).toBeNull();
    expect(validateWorkspaceModelDraft({ ...draft, [role]: taskModel })[role]).toEqual({ ...taskModel, model_name: "task/model" });

    for (const invalid of [
      [],
      "task/model",
      {},
      { ...taskModel, model_name: " " },
      { ...taskModel, model_name: "a".repeat(257) },
      { ...taskModel, supports_pdf_input: undefined },
      { ...taskModel, supports_pdf_input: "true" },
      { ...taskModel, gateway_url: "http://elsewhere/v1" },
      { ...taskModel, credential: "different-key" },
    ]) {
      expect(() => validateWorkspaceModelDraft({ ...draft, [role]: invalid })).toThrow();
    }
  }

  const configuration = {
    ...draft,
    sequential_calls: true,
    classification_model: { model_name: "classify/model", supports_pdf_input: true, supports_structured_output: true },
    assistant_model: { model_name: "assistant/model", supports_pdf_input: false, supports_structured_output: false },
  };

  expect(workspaceModelForRole(configuration, "classification")).toEqual({
    model_name: "classify/model",
    gateway_url: draft.gateway_url,
    sequential_calls: true,
    supports_pdf_input: true,
    supports_structured_output: true,
  });
  expect(workspaceModelForRole(configuration, "assistant")).toEqual({
    model_name: "assistant/model",
    gateway_url: draft.gateway_url,
    sequential_calls: true,
    supports_pdf_input: false,
    supports_structured_output: false,
  });

  for (const role of ["assistant", "classification"] as const) {
    expect(workspaceModelForRole({ ...configuration, [`${role}_model`]: null }, role)).toMatchObject({
      model_name: draft.model_name,
      supports_pdf_input: false,
      supports_structured_output: false,
    });
  }
});

test("task models persist across reopening, are redacted for non-managers, and clear back to inheritance", async () => {
  const stateDirectory = await temporaryState();
  const workspaceId = "workspace_a";
  let store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  const vault = createWorkspaceCredentialVault();
  const configuration = { ...draft, credential_ciphertext: vault.encrypt(workspaceId, "dummy-secret") };

  const inherited = (await store.postgresModelConfiguration.put({
    configuration,
    expectedRevision: null,
    updatedAt: "2026-09-02T10:00:00Z",
  }))!;

  expect(inherited.assistant_model).toBeNull();
  expect(inherited.classification_model).toBeNull();
  const assistant_model = { model_name: "assistant/model", supports_pdf_input: true, supports_structured_output: true };
  const classification_model = { model_name: "classify/model", supports_pdf_input: true, supports_structured_output: false };

  const overridden = (await store.postgresModelConfiguration.put({
    configuration: { ...configuration, assistant_model, classification_model },
    expectedRevision: inherited.revision,
    updatedAt: "2026-09-02T10:01:00Z",
  }))!;

  store.close();
  store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  const reopened = (await store.readModelConfiguration())!;
  expect(reopened).toEqual(overridden);
  expect(reopened).toMatchObject({ assistant_model, classification_model });
  expect(publicModelConfiguration(reopened, workspaceId, true, vault)).toMatchObject({ assistant_model, classification_model });
  expect(publicModelConfiguration(reopened, workspaceId, false, vault)).toEqual({ configured: true });

  const cleared = (await store.postgresModelConfiguration.put({
    configuration: { ...configuration, assistant_model: null, classification_model: null },
    expectedRevision: overridden.revision,
    updatedAt: "2026-09-02T10:02:00Z",
  }))!;

  expect(cleared.assistant_model).toBeNull();
  expect(cleared.classification_model).toBeNull();
  store.close();
});

test("only one concurrent model configuration write can use a revision", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("workspace_a", "workspace_b");
  const workspaceId = "workspace_a";
  const store = createPostgresWorkspaceModelConfigurationStore(bindPostgresWorkspace(database.pool, workspaceId));
  const other = createPostgresWorkspaceModelConfigurationStore(bindPostgresWorkspace(database.pool, "workspace_b"));

  const configuration = {
    ...draft,
    credential_ciphertext: createWorkspaceCredentialVault().encrypt(workspaceId, "dummy-test-key"),
  };

  const update = { expectedRevision: null, configuration, updatedAt: "2026-10-02T10:00:00Z" };
  const concurrentSaves = await Promise.all([store.put(update), store.put(update)]);
  expect(concurrentSaves.filter(Boolean)).toHaveLength(1);
  expect(await other.get()).toBeNull();

  const original = await store.get();
  expect(original?.revision).toBe(1);
  expect(await store.clear(1)).toBe(true);
  expect(await store.put(update)).toMatchObject({ revision: 2 });
  expect(await store.clear(1)).toBe(false);
});
