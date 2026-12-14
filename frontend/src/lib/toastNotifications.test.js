import { describe, expect, it } from "vitest";

import { getActionToast, getDocumentUploadToast } from "./toastNotifications.js";

const grace = { targetName: "Grace Hopper" };

const ada = { targetEmail: "ada@example.com" };

describe("app action toast notifications", () => {
  it.each([
    ["workspace.documentProcessing", "success", { setting: "Smart splitting", enabled: true }, "success", "Smart splitting turned on"],
    ["workspace.sourceRetention", "success", { enabled: false }, "success", "New uploads keep only results"],
    ["workspace.modelGateway.save", "success", undefined, "success", "Model gateway saved"],
    ["workspace.create", "success", { targetName: "Research Workspace" }, "success", "Workspace created: Research Workspace"],
    ["template.save", "success", undefined, "success", "Template saved"],
    ["draft.removeField", "success", { targetName: "Total" }, "success", "Field removed: Total"],
    ["draft.removeColumn", "success", { targetName: "SKU" }, "success", "Column removed: SKU"],
    ["evaluation.removeCandidate", "success", { targetName: "gpt-4o" }, "success", "Candidate removed: gpt-4o"],
    ["evaluation.removeCandidate", "success", undefined, "success", "Candidate removed"],
    ["evaluation.removeDocument", "success", { targetName: "a.pdf" }, "success", "Document removed: a.pdf"],
    ["evaluation.discardChanges", "success", undefined, "success", "Changes discarded"],
    ["evaluation.restoreCandidate", "failure", { limit: 8 }, "error", "Couldn't restore the removed candidate. An evaluation holds up to 8 candidates."],
    ["packet.removeSplit", "success", undefined, "success", "Document removed from the split plan"],
    ["document.upload", "validation", { reason: "template" }, "error", "Choose a template before uploading."],
    ["template.save", "validation", { reason: "json" }, "error", "Template JSON is invalid. Fix it before saving."],
    ["workspace.create", "failure", undefined, "error", "Couldn't create workspace."],
    ["workspace.leave", "failure", undefined, "error", "Couldn't leave workspace."],
    ["workspace.delete", "failure", undefined, "error", "Couldn't delete workspace."],
    ["template.save", "failure", undefined, "error", "Couldn't save template."],
    ["workspaceInvitation.create", "failure", undefined, "error", "Couldn't send invitation."],
    ["workspaceInvitation.create", "success", ada, "success", "Invitation created: ada@example.com"],
    ["workspaceInvitation.cancel", "success", { targetEmail: "grace@example.com" }, "success", "Invitation cancelled: grace@example.com"],
    ["workspaceInvitation.accept", "success", undefined, "success", "Invitation accepted"],
    ["workspaceInvitation.decline", "success", undefined, "success", "Invitation declined"],
    ["workspaceMember.remove", "success", grace, "success", "Member removed: Grace Hopper"],
    ["workspaceMember.remove", "failure", grace, "error", "Couldn't remove Grace Hopper."],
    ["workspaceMember.makeAdmin", "success", { targetEmail: "linus@example.com" }, "success", "Member made admin: linus@example.com"],
    ["workspaceMember.makeAdmin", "failure", { targetEmail: "linus@example.com" }, "error", "Couldn't make linus@example.com an admin."],
    ["workspaceMember.makeMember", "success", grace, "success", "Admin made member: Grace Hopper"],
    ["workspaceMember.makeMember", "failure", grace, "error", "Couldn't make Grace Hopper a member."],
    ["workspaceMember.transferOwnership", "success", { targetName: "Katherine Johnson" }, "success", "Ownership transferred: Katherine Johnson"],
    ["workspaceMember.transferOwnership", "failure", undefined, "error", "Couldn't transfer ownership."],
    ["document.delete", "success", { targetName: "invoice.pdf" }, "success", "Document deleted: invoice.pdf"],
    ["document.delete", "alreadyRemoved", { targetName: "invoice.pdf" }, "success", "Document already deleted: invoice.pdf"],
    ["document.delete", "failure", undefined, "error", "Couldn't delete document."],
    ["document.bulkDelete", "success", { removed: 1, total: 1 }, "success", "Deleted 1 document"],
    ["document.bulkDelete", "success", { removed: 3, total: 3 }, "success", "Deleted 3 documents"],
    ["document.bulkDelete", "failure", { removed: 7, total: 9 }, "error", "Deleted 7 of 9. Couldn't delete 2."],
    ["document.export", "success", { exportedCount: 2, skippedCount: 1 }, "success", "Exported 2 documents. Skipped 1 that can't be exported."],
    ["document.export", "failure", undefined, "error", "Couldn't export selected documents."],
    ["costs.export", "success", { label: "Last 30 days" }, "success", "Exported costs for last 30 days"],
    ["costs.export", "failure", undefined, "error", "Couldn't export costs."],
    ["tag.rename", "success", { targetName: "finance" }, "success", "Tag renamed: finance"],
    ["tag.delete", "success", { targetName: "invoice" }, "success", "Tag deleted: invoice"],
    ["tag.delete", "failure", undefined, "error", "Couldn't delete the tag."],
    ["document.useTemplate", "success", { targetName: "invoice.pdf", templateName: "Invoice" }, "success", "Processing invoice.pdf with Invoice"],
    [
      "document.useTemplate",
      "failure",
      { error: new TypeError("x") },
      "error",
      "Couldn't use that template for this document. Studio can't be reached. Check your connection and try again.",
    ],
    ["packet.confirmPlan", "success", undefined, "success", "Split plan confirmed"],
    ["packet.confirmPlan", "failure", undefined, "error", "Couldn't confirm the split plan."],
  ])("reports %s %s", (action, outcome, context, severity, message) => {
    expect(getActionToast(action, outcome, context)).toEqual({ severity, message });
  });

  it("keeps API key material out of rotation notifications", () => {
    const secret = "imgx_live_new-secret-key";

    expect(getActionToast("workspace.apiKey.rotate", "success", { apiKey: secret })).toEqual({
      severity: "success",
      message: "API key rotated",
    });
    expect(
      getActionToast("workspace.apiKey.rotate", "failure", {
        apiKey: secret,
        error: "Database constraint failed while saving imgx_live_new-secret-key",
      }).message,
    ).not.toContain(secret);
  });

  it("uses friendly failure copy instead of raw backend errors", () => {
    expect(getActionToast("workspace.rename", "failure", { error: "Database constraint failed near secret_table" })).toEqual({
      severity: "error",
      message: "Couldn't rename workspace.",
    });
  });

  it.each([
    ["create", "success", "sent", "success", "Invitation emailed to ada@example.com"],
    ["create", "success", "captured", "success", "Invitation created for ada@example.com"],
    ["create", "warning", "failed", "warning", "Invitation created for ada@example.com, but the email couldn't be sent"],
    ["create", "warning", "rate_limited", "warning", "Invitation created for ada@example.com. The daily email limit is reached."],
    ["resend", "success", "sent", "success", "Invitation emailed again to ada@example.com. It now expires in 7 days."],
    [
      "resend",
      "success",
      "captured",
      "success",
      "Invitation renewed for ada@example.com. This setup doesn't send email, so share the invite link.",
    ],
    [
      "resend",
      "warning",
      "failed",
      "warning",
      "Invitation renewed, but the email to ada@example.com couldn't be sent. Share the invite link with them directly.",
    ],
    ["resend", "success", "unknown", "success", "Invitation renewed: ada@example.com"],
  ])("reports a %s invitation as %s when its email is %s", (action, outcome, delivery, severity, message) => {
    expect(getActionToast(`workspaceInvitation.${action}`, outcome, { ...ada, delivery })).toEqual({ severity, message });
  });

  it.each([
    [{ retryAfterSeconds: 540 }, "Try again in 9 minutes."],
    [{ retryAfterSeconds: 30 }, "Try again in 1 minute."],
    [{ retryAfterSeconds: 7200 }, "Try again in 2 hours."],
    [{ retryAfterSeconds: null }, "It has no resends left, so share the invite link."],
    [
      { error: Object.assign(new Error("raw limit detail"), { status: 429, code: "invitation_email_rate_limited" }) },
      "Too many invitation emails. Try again later.",
    ],
  ])("says when a refused resend can be tried again (%o)", (context, reason) => {
    expect(getActionToast("workspaceInvitation.resend", "failure", { ...ada, ...context })).toEqual({
      severity: "error",
      message: `Couldn't resend the email to ada@example.com. ${reason}`,
    });
  });

  it.each([
    [{ queued: 3, failed: 0 }, "success", "3 documents queued"],
    [{ queued: 2, failed: 1 }, "error", "2 documents queued. Couldn't queue 1."],
    [{ queued: 0, failed: 4 }, "error", "Couldn't queue 4 documents."],
  ])("summarizes document upload batch %o without per-file details", (batch, severity, message) => {
    expect(getDocumentUploadToast(batch)).toEqual({ severity, message });
  });
});
