import { errorResponse, HttpError, httpErrorResponse, toHttpError } from "./lib/http";
import type { LocalAuth } from "./localAuth";
import { authorizeWorkspaceUser, canReadCosts, type DelegatedProductAccess } from "./localActor";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import {
  LocalWorkspaceProductDataAccessError,
  type LocalWorkspaceProductDataAccess,
} from "./localWorkspaceProductDataAccess";
import { parseCostRange } from "../../shared/workspaceCosts";

export async function handleWorkspaceCosts(input: {
  delegation?: DelegatedProductAccess;
  request: Request;
  workspaceId: string;
  resource: string;
  documentId?: string;
  auth: LocalAuth;
  workspaceControl: LocalWorkspaceControl;
  access: LocalWorkspaceProductDataAccess;
}): Promise<Response> {
  const headers = { "cache-control": "private, no-store" };

  try {
    const { workspace, assertAuthorized } = await authorizeWorkspaceUser(input);

    if (!canReadCosts(workspace))
      throw new HttpError(403, "forbidden", "Costs are visible to Workspace owners and admins.");

    if (input.request.method !== "GET")
      return errorResponse(405, "method_not_allowed", "Use GET.", { ...headers, allow: "GET" });
    const params = new URL(input.request.url).searchParams;
    const range = input.documentId ? null : parseCostRange(params.get("start"), params.get("end"), params.get("unit"));

    const sort = params.get("sort") ?? "recent",
      kind = params.get("kind") ?? "all",
      search = (params.get("search") ?? "").trim();

    if (
      (sort !== "recent" && sort !== "total" && sort !== "perPage") ||
      (kind !== "all" && kind !== "multi" && kind !== "single") ||
      search.length > 200
    )
      throw new RangeError("Invalid cost filters.");

    return await input.access.run({ workspaceId: input.workspaceId, mode: "create" }, async ({ store }) => {
      await assertAuthorized();

      // Reads use already materialized summaries. The background worker owns bounded catch-up.
      const data = input.documentId
        ? await store!.getCostUpload(input.documentId)
        : input.resource === "overview"
          ? await store!.getCostOverview(range!)
          : input.resource === "export"
            ? await store!.listCostExport(range!)
            : await store!.listCostUploads({ ...range!, sort, kind, search, cursor: params.get("cursor") });

      if (!data) throw new HttpError(404, "not_found", "Cost history is unavailable for this document.");

      return Response.json(data, { headers });
    });
  } catch (error) {
    if (error instanceof LocalWorkspaceProductDataAccessError)
      return errorResponse(
        503,
        "workspace_product_store_unavailable",
        "Workspace cost history is temporarily unavailable.",
        headers,
      );

    if (error instanceof RangeError) return errorResponse(400, "invalid_cost_query", error.message, headers);

    return httpErrorResponse(toHttpError(error), headers);
  }
}
