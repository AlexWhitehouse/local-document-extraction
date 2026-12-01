import { describe, expect, it } from "vitest";
import { describeError } from "./describeError";

const failure = (message, extra) => Object.assign(new Error(message), extra);

describe("describeError", () => {
  it("explains invite-only workspace refusals without the server's wording", () => {
    expect(describeError({ code: "workspace_creation_restricted", status: 403, message: "Only installation admins can create workspaces." })).toBe(
      "Your account can't create workspaces.",
    );
    expect(describeError({ code: "last_workspace", status: 409, message: "" })).toBe(
      "You can't leave or delete your only workspace.",
    );
  });

  it("maps HTTP statuses to plain messages", () => {
    expect(describeError(failure("nope", { status: 403 }))).toBe("You don't have permission to do that.");
    expect(describeError(failure("gone", { status: 404 }))).toBe("This item no longer exists.");
    expect(describeError(failure("busy", { status: 429 }))).toBe("Studio is busy. Try again in a moment.");
  });

  it("shows readable server messages only for allow-listed codes", () => {
    expect(describeError(failure("A tag with that name already exists.", { status: 409, code: "tag_name_conflict" }))).toBe(
      "A tag with that name already exists.",
    );
    expect(describeError(failure("internal detail", { status: 400, code: "something_else" }), "Couldn't save.")).toBe(
      "Couldn't save.",
    );
  });

  it("never returns HTML or stack traces", () => {
    expect(describeError(failure("<html><body>502</body></html>", { status: 502, code: "tag_name_conflict" }))).toBe(
      "Something went wrong. Try again.",
    );
  });

  it("reports network failures", () => {
    expect(describeError(new TypeError("Failed to fetch"))).toMatch(/can't be reached|offline/);
  });
});

it.each([
  [503, "maintenance", /maintenance/],
  [503, "machine_unavailable", /temporarily unavailable/],
  [503, "release_mismatch", /needs an update/],
  [503, "runtime_starting", /starting/],
  [503, "source_storage_unavailable", /original file/],
  [503, "workspace_product_store_busy", /workspace is busy/],
  [503, "local_product_store_unavailable", /workspace is temporarily unavailable/],
  [503, "local_product_store_capacity_unavailable", /busy opening workspaces/],
  [503, "local_runtime_shutting_down", /shutting down/],
  [503, "export_capacity_unavailable", /exports are running/],
  [503, "packet_preview_busy", /preview is busy/],
  [409, "workspace_deleting", /workspace is being deleted/],
  [409, "job_deleting", /document is being deleted/],
  [503, "unrecognised", /temporarily unavailable/],
])("explains %s %s without exposing the server message", (status, code, message) => {
  expect(describeError({ status, code, message: "<html>Server error</html>" })).toMatch(message);
});
