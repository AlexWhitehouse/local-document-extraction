import { fixtureRequestInit } from "./testing/requestFixture";
import type { JsonValue } from "../../shared/json";
import { workspaceControlFixture, workspaceFixture, isWorkspaceRole } from "./testing/workspaceControlFixture";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { LocalAuth } from "./localAuth";

import { createLocalApplication } from "./localApplication";
import { createLocalSourceFileStore } from "./testing/localSourceFileStore";
import { bindPostgresWorkspace } from "./postgresConnection";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { createLocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";
import { createPostgresWorkspaceProcessingSettingsStore, effectiveDocumentProcessingPolicy, validateDocumentProcessingSettings } from "./workspaceDocumentProcessing";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const temporaryState = () => {
  const directory = mkdtempSync(join(tmpdir(), "document-processing-settings-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));

  return directory;
};

test("processing defaults are disabled and all four settings combinations persist independently of effective policy", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("workspace_a");
  const workspaceId = "workspace_a";
  let store = createPostgresWorkspaceProcessingSettingsStore(bindPostgresWorkspace(database.pool, workspaceId));
  expect(await store.getDocumentProcessingSettings()).toEqual({ enable_smart_splitting: false, exclude_blank_pages: false });

  for (const enable_smart_splitting of [false, true])
    for (const exclude_blank_pages of [false, true]) {
      const settings = { enable_smart_splitting, exclude_blank_pages };
      expect(await store.putDocumentProcessingSettings(settings)).toEqual(settings);
      store = createPostgresWorkspaceProcessingSettingsStore(bindPostgresWorkspace(database.pool, workspaceId));
      expect(await store.getDocumentProcessingSettings()).toEqual(settings);
      const snapshot = effectiveDocumentProcessingPolicy(settings);
      expect(snapshot).toEqual({
        enable_smart_splitting,
        exclude_blank_pages: enable_smart_splitting && exclude_blank_pages,
      });
      await store.putDocumentProcessingSettings({ enable_smart_splitting: false, exclude_blank_pages: false });
      expect(snapshot).toEqual({
        enable_smart_splitting,
        exclude_blank_pages: enable_smart_splitting && exclude_blank_pages,
      });
    }

  for (const invalid of [
    null,
    [],
    {},
    { enable_smart_splitting: true },
    { enable_smart_splitting: "yes", exclude_blank_pages: false },
    { enable_smart_splitting: true, exclude_blank_pages: true, auto_template_selection: true },
  ]) {
    expect(() => validateDocumentProcessingSettings(invalid)).toThrow();
  }
});

test("workspace members can read lazy default policy; only owners and admins can change it", async () => {
  const stateDirectory = temporaryState();
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("workspace_a");
  const registry = createLocalWorkspaceProductStoreRegistry({ postgres: database.pool });
  cleanups.push(registry.closeAll);

  const auth: LocalAuth = {
    handler: async () => new Response(null),
    getSession: async (request) => {
      const id = request.headers.get("cookie");

      return id ? { id, email: `${id}@example.com`, name: id } : null;
    },
  };

  const workspaceControl = workspaceControlFixture({
    getAcceptedWorkspaceContext: async ({ workspaceId, userId }: { workspaceId: string; userId: string }) =>
      workspaceId === "workspace_a" && isWorkspaceRole(userId)
        ? workspaceFixture({ id: workspaceId, name: "A", role: userId })
        : null,
    hasPendingStarterTemplateBootstrap: async () => false,
  });

  const application = createLocalApplication({
    auth,
    stateDirectory,
    workspaceControl,
    productStoreRegistry: registry,
    sourceFileStore: createLocalSourceFileStore({ stateDirectory }),
    readSharedProcessingSettings: (workspaceId) =>
      createPostgresWorkspaceProcessingSettingsStore(bindPostgresWorkspace(database.pool, workspaceId)).getDocumentProcessingSettings(),
  });

  const request = (method: string, role: string, settings?: JsonValue) => {
    const headers = new Headers({ "content-type": "application/json" });

    if (role) headers.set("cookie", role);

    return application(
      new Request(
        "http://localhost/v1/workspaces/workspace_a/document-processing-settings",
        fixtureRequestInit(method, settings, headers),
      ),
    );
  };

  expect((await request("GET", "")).status).toBe(401);
  expect((await request("GET", "outsider")).status).toBe(403);

  for (const role of ["owner", "admin", "member"]) {
    const response = await request("GET", role);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ enable_smart_splitting: false, exclude_blank_pages: false });
  }

  expect(readdirSync(stateDirectory)).toEqual([]);
  const settings = { enable_smart_splitting: true, exclude_blank_pages: true };
  expect((await request("PUT", "member", settings)).status).toBe(403);
  expect((await request("PUT", "outsider", settings)).status).toBe(403);
  expect((await request("PUT", "owner", { enable_smart_splitting: true })).status).toBe(400);

  for (const role of ["owner", "admin"]) {
    expect((await request("PUT", role, settings)).status).toBe(200);
    expect(await (await request("GET", "member")).json()).toEqual(settings);
  }

  expect((await request("POST", "owner", settings)).status).toBe(405);
});

test("an approval commits its settings and receipt together and a stale approval leaves neither", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("workspace_a");
  const store = createPostgresWorkspaceProcessingSettingsStore(bindPostgresWorkspace(database.pool, "workspace_a"));
  const expected = await store.getDocumentProcessingSettings();
  const settings = { enable_smart_splitting: true, exclude_blank_pages: true };
  const approval = { id: "approval", inputHash: "inputs", expected };

  await store.putDocumentProcessingSettings({ ...expected, exclude_blank_pages: true });
  await expect(store.putDocumentProcessingSettings(settings, approval)).rejects.toMatchObject({ code: "mcp_approval_stale" });
  expect(await store.getMcpOperationReceipt(approval.id)).toBeNull();

  await store.putDocumentProcessingSettings(expected);
  expect(await store.putDocumentProcessingSettings(settings, approval)).toEqual(settings);
  expect(await store.getMcpOperationReceipt(approval.id)).toEqual(settings);

  await store.putDocumentProcessingSettings(expected);
  expect(await store.putDocumentProcessingSettings(settings, approval)).toEqual(settings);
  expect(await store.getDocumentProcessingSettings()).toEqual(expected);
});
