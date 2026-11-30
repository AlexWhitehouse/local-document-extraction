import { onTestFinished } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestLocalApplication as createLocalApplication } from "./localApplicationFixture";
import type { LocalAuth } from "../localAuth";
import type { LocalRetainedSourceObjects } from "../localRetainedSourceObjectRouting";
import type { LocalSourceFileStore } from "../sourceFileStore";
import type { LocalWorkspaceControl } from "../localWorkspaceControl";
import { createLocalWorkspaceProductOperations } from "../localWorkspaceProductOperations";
import { createLocalWorkspaceProductStoreRegistry } from "../localWorkspaceProductStoreRegistry";
import type { WorkspaceAssistantModel } from "../workspaceModelConfiguration";
import { workspaceControlFixture, workspaceFixture } from "./workspaceControlFixture";
import { configureTestWorkspace } from "./workspaceModelFixture";

type GatewayRequest = { body: string; headers: Headers; signal: AbortSignal };

type GatewayResponder = (request: GatewayRequest) => Response | Promise<Response>;

export function createTemplateHttpFixture(options: {
  gatewayResponse: GatewayResponder;
  configured?: boolean;
  assistantModel?: WorkspaceAssistantModel;
  timeout?: number;
  sourceFileStore?: (stateDirectory: string) => LocalSourceFileStore;
  sourceObjects?: LocalRetainedSourceObjects;
  additionalWorkspaceIds?: readonly string[];
  workspaceControl?: Pick<LocalWorkspaceControl, "hasPendingStarterTemplateBootstrap">;
}) {
  const cleanup = new AsyncDisposableStack();
  onTestFinished(() => cleanup.disposeAsync());

  const stateDirectory = mkdtempSync(join(tmpdir(), "template-http-"));
  cleanup.defer(() => rmSync(stateDirectory, { force: true, recursive: true }));
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  cleanup.defer(registry.closeAll);
  const operations = createLocalWorkspaceProductOperations();
  const workspace = workspaceFixture({ max_source_file_bytes: 100 });
  const acceptedWorkspaceIds = [workspace.id, ...(options.additionalWorkspaceIds ?? [])];

  const workspaceControl = workspaceControlFixture({
    getAcceptedWorkspaceContext: ({ workspaceId, userId }) =>
      acceptedWorkspaceIds.includes(workspaceId) && userId === "member"
        ? { ...workspace, id: workspaceId, role: "member" }
        : null,
    authorizeApiKey: ({ apiKey }) => (apiKey === "inbound" ? workspace : null),
    ...options.workspaceControl,
  });

  const requests: GatewayRequest[] = [];
  let respond = options.gatewayResponse;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(incoming) {
      const request = { body: await incoming.text(), headers: incoming.headers, signal: incoming.signal };

      requests.push(request);

      return respond(request);
    },
  });

  cleanup.defer(() => server.stop(true));

  if (options.configured !== false)
    configureTestWorkspace({
      stateDirectory,
      workspaceId: workspace.id,
      modelName: "workspace-model",
      gatewayUrl: new URL("/v1", server.url).href,
      assistantModel: options.assistantModel,
    });

  const auth: LocalAuth = {
    handler: async () => new Response(null),
    getSession: async (request) => {
      const id = request.headers.get("cookie");

      return id ? { id, email: "test@example.com", name: "Test user" } : null;
    },
  };

  const application = createLocalApplication({
    stateDirectory,
    auth,
    workspaceControl,
    productStoreRegistry: registry,
    workspaceProductOperations: operations,
    modelGatewayRequestTimeoutMs: options.timeout,
    sourceFileStore: options.sourceFileStore?.(stateDirectory),
    sourceObjects: options.sourceObjects,
  });

  const files = () => {
    try {
      return readdirSync(join(stateDirectory, "scratch", "active", "submissions"));
    } catch {
      return [];
    }
  };

  return {
    application,
    cleanup,
    files,
    gateway: {
      requests,
      respondWith(responder: GatewayResponder) {
        respond = responder;
      },
    },
    operations,
    registry,
    stateDirectory,
    workspace,
  };
}
