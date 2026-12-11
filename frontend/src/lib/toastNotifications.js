import { describeError } from "./describeError";
import { formatWait, pluralize } from "./text";

// Success: "{Thing} {past verb}: {target}" when a name is known, otherwise "{Thing} {past verb}".
// Failure: "Couldn't {verb} {target}." Mapped reasons are appended by withReason.
const successMessages = {
  "workspace.apiKey.generate": () => "API key generated",
  "workspace.apiKey.rotate": () => "API key rotated",
  "workspace.create": ({ target }) => withTarget("Workspace created", target),
  "workspace.rename": ({ target }) => withTarget("Workspace renamed", target),
  "workspace.access.changed": ({ target }) => (target ? `Switched to workspace: ${target}` : "Workspace access changed"),
  "workspace.leave": ({ replacementPersonalWorkspaceCreated }) =>
    replacementPersonalWorkspaceCreated
      ? "Workspace left. A personal workspace was created to replace it."
      : "Workspace left",
  "workspace.delete": () => "Workspace deleted",
  "template.save": ({ target }) => withTarget("Template saved", target),
  "template.delete": ({ target }) => withTarget("Template deleted", target),
  "template.create": ({ target }) => withTarget("Template created", target),
  "template.applyDraft": ({ target }) =>
    `Changes applied to ${target || "the draft"}. Save the template to keep them.`,
  // The invitation exists either way; `delivery` says whether its email went out. Failures warn.
  // These give only the outcome. The invite link callout says how to share the link.
  "workspaceInvitation.create": ({ target, delivery }) =>
    delivery === "sent"
      ? `Invitation emailed to ${target}`
      : delivery === "captured"
        ? `Invitation created for ${target}`
        : withTarget("Invitation created", target),
  // A resend also renews the invitation for 7 days.
  "workspaceInvitation.resend": ({ target, delivery }) =>
    delivery === "sent"
      ? `Invitation emailed again to ${target}. It now expires in 7 days.`
      : delivery === "captured"
        ? `Invitation renewed for ${target}. This setup doesn't send email, so share the invite link.`
        : withTarget("Invitation renewed", target),
  "workspaceInvitation.cancel": ({ target }) => withTarget("Invitation cancelled", target),
  "workspaceInvitation.accept": () => "Invitation accepted",
  "workspaceInvitation.decline": () => "Invitation declined",
  "workspaceMember.remove": ({ target }) => withTarget("Member removed", target),
  "workspaceMember.makeAdmin": ({ target }) => withTarget("Member made admin", target),
  "workspaceMember.makeMember": ({ target }) => withTarget("Admin made member", target),
  "workspaceMember.transferOwnership": ({ target }) => withTarget("Ownership transferred", target),
  "applicationRole.change": ({ target }) => withTarget("Application role updated", target),
  "applicationUser.ban": ({ target }) => withTarget("User banned", target),
  "applicationUser.unban": ({ target }) => withTarget("User unbanned", target),
  "applicationUser.stopImpersonating": () => "Impersonation stopped",
  "document.delete": ({ target }) => withTarget("Document deleted", target),
  "document.bulkDelete": ({ removed = 0 }) => `Deleted ${pluralize(removed, "document")}`,
  "document.export": ({ exportedCount = 0, skippedCount = 0, selectedCount = 0, limit = 0 }) => {
    // A selection past the export limit names how much of it went.
    if (selectedCount) return `Exported ${exportedCount} of ${selectedCount} selected documents. One export holds up to ${limit}.`;

    const exported = `Exported ${pluralize(exportedCount, "document")}`;

    return skippedCount ? `${exported}. Skipped ${skippedCount} that can't be exported.` : exported;
  },
  "document.bulkAlreadyDeleted": ({ count = 0 }) => `${pluralize(count, "document")} already deleted`,
  "document.retry": ({ retried = 0, skipped = 0 }) => {
    const queued = `Trying ${pluralize(retried, "document")} again`;

    return skipped ? `${queued}. Skipped ${skipped} that can't be tried again.` : queued;
  },
  "costs.export": ({ label = "" }) => (label ? `Exported costs for ${label.charAt(0).toLowerCase()}${label.slice(1)}` : "Exported costs"),
  "workspace.documentProcessing": ({ setting, enabled }) => `${setting} turned ${enabled ? "on" : "off"}`,
  "workspace.sourceRetention": ({ enabled }) =>
    enabled ? "New uploads keep their originals" : "New uploads keep only results",
  "workspace.sourceStorage.save": () => "Storage settings saved",
  "workspace.sourceStorage.remove": () => "Workspace bucket removed",
  "workspace.sourceStorage.test": () => "Test passed. Files can be written, read and deleted in this bucket.",
  "workspace.sourceStorage.moveStart": () => "Move started",
  "workspace.sourceStorage.moveCancel": () => "Move cancelled",
  "workspace.modelGateway.save": () => "Model gateway saved",
  "workspace.modelGateway.clear": () => "Model gateway cleared",
  "workspace.modelGateway.test": ({ message }) => message,
  "workspace.extractionModel": ({ target }) => withTarget("Extraction model changed", target),
  "profile.update": () => "Profile updated",
  "auth.signUp": ({ message }) => message,
  "auth.requestPasswordReset": ({ message }) => message,
  "auth.resetPassword": () => "Password reset. Sign in with your new password.",
  "connectedApp.disconnect": ({ target }) => withTarget("App disconnected", target),
  "mcpApproval.approve": ({ target }) => withTarget("Action approved", target),
  "mcpApproval.deny": ({ target }) => withTarget("Action denied", target),
  "mcpUpload.upload": ({ target }) => withTarget("Document uploaded", target),
  "evaluation.templateSave": ({ target }) => withTarget("Template saved", target),
  "library.save": ({ target }) => withTarget("Saved to library", target),
  "library.updateSaved": ({ target }) => withTarget("Saved answers updated", target),
  "library.useSaved": () => "Saved answers loaded. Unsaved changes were discarded.",
  "library.rename": ({ target }) => withTarget("Library item renamed", target),
  "library.delete": ({ target }) => withTarget("Library item deleted", target),
  "library.restoreOriginal": () => "Original restored. Run it when you're ready.",
  "tag.rename": ({ target }) => withTarget("Tag renamed", target),
  "tag.delete": ({ target }) => withTarget("Tag deleted", target),
  "document.useTemplate": ({ target, templateName }) =>
    `Processing ${target || "document"}${templateName ? ` with ${templateName}` : ""}`,
  "packet.confirmPlan": () => "Split plan confirmed",
  "draft.removeField": ({ target }) => withTarget("Field removed", target),
  "draft.removeColumn": ({ target }) => withTarget("Column removed", target),
  "evaluation.removeCandidate": ({ target }) => withTarget("Candidate removed", target),
  "evaluation.testChanges": ({ target }) => withTarget("Copy created to test changes", target),
  "evaluation.applyAssistant": ({ target }) => withTarget("Changes saved. Run again to test them", target),
  "evaluation.setUp": ({ target }) =>
    `Evaluation set up${target ? ` for ${target}` : ""}. Add documents to run it.`,
  "evaluation.removeDocument": ({ target }) => withTarget("Document removed", target),
  "evaluation.discardChanges": () => "Changes discarded",
  "evaluation.acceptAnswers": ({ count = 0, target }) =>
    `${pluralize(count, "expected answer")} accepted${target ? ` from ${target}` : ""}`,
  "packet.removeSplit": () => "Document removed from the split plan",
};

const failureMessages = {
  "workspace.apiKey.generate": () => "Couldn't generate API key.",
  "workspace.apiKey.rotate": () => "Couldn't rotate API key.",
  "workspace.create": () => "Couldn't create workspace.",
  "workspace.rename": () => "Couldn't rename workspace.",
  "workspace.leave": () => "Couldn't leave workspace.",
  "workspace.delete": () => "Couldn't delete workspace.",
  "template.save": ({ target }) => (target ? `Couldn't save ${target}.` : "Couldn't save template."),
  "template.delete": ({ target }) => (target ? `Couldn't delete ${target}.` : "Couldn't delete template."),
  "workspaceInvitation.create": ({ target }) => (target ? `Couldn't invite ${target}.` : "Couldn't send invitation."),
  // A refused resend says when to try again, or that this invitation has no resends left.
  "workspaceInvitation.resend": ({ target, retryAfterSeconds }) => {
    const message = target ? `Couldn't resend the email to ${target}.` : "Couldn't resend the email.";

    if (retryAfterSeconds === null) return `${message} It has no resends left, so share the invite link.`;

    return Number.isFinite(retryAfterSeconds) ? `${message} Try again in ${formatWait(retryAfterSeconds)}.` : message;
  },
  "workspaceInvitation.cancel": () => "Couldn't cancel invitation.",
  "workspaceInvitation.accept": () => "Couldn't accept invitation.",
  "workspaceInvitation.decline": () => "Couldn't decline invitation.",
  "workspaceMember.remove": ({ target }) => (target ? `Couldn't remove ${target}.` : "Couldn't remove this member."),
  "workspaceMember.makeAdmin": ({ target }) =>
    target ? `Couldn't make ${target} an admin.` : "Couldn't make this member an admin.",
  "workspaceMember.makeMember": ({ target }) =>
    target ? `Couldn't make ${target} a member.` : "Couldn't make this admin a member.",
  "workspaceMember.transferOwnership": () => "Couldn't transfer ownership.",
  "applicationRole.change": () => "Couldn't update application role.",
  "applicationUser.ban": () => "Couldn't ban user.",
  "applicationUser.unban": () => "Couldn't unban user.",
  "applicationUser.impersonate": () => "Couldn't start impersonation.",
  "applicationUser.stopImpersonating": () => "Couldn't stop impersonation.",
  "document.delete": ({ target }) => (target ? `Couldn't delete ${target}.` : "Couldn't delete document."),
  "document.bulkDelete": ({ removed = 0, total = 0 }) => `Deleted ${removed} of ${total}. Couldn't delete ${total - removed}.`,
  "document.export": () => "Couldn't export selected documents.",
  "document.selectAll": () => "Couldn't select every document.",
  "document.retry": ({ skipped = 0 }) =>
    skipped
      ? `Couldn't try ${pluralize(skipped, "document")} again. They're no longer failed, or their template or original is gone.`
      : "Couldn't try these documents again.",
  "document.downloadOriginal": () => "Couldn't download the original.",
  "costs.export": () => "Couldn't export costs.",
  "document.downloadOriginalMissing": () => "Couldn't download the original. The original file is no longer available.",
  "workspace.documentProcessing": () => "Couldn't save document processing settings.",
  "workspace.sourceRetention": () => "Couldn't update retention settings.",
  "workspace.sourceStorage.save": ({ message }) => message || "Couldn't save storage settings.",
  "workspace.sourceStorage.test": ({ message }) => message || "Test failed. Check the bucket, region and access key.",
  "workspace.modelGateway.save": () => "Couldn't save Model gateway.",
  "workspace.modelGateway.clear": () => "Couldn't clear Model gateway.",
  "workspace.modelGateway.test": ({ message }) => message,
  "auth.signOut": () => "Couldn't sign out.",
  "connectedApp.disconnect": ({ target }) => (target ? `Couldn't disconnect ${target}.` : "Couldn't disconnect app."),
  "mcpConsent.allow": () => "Couldn't connect the app.",
  "mcpConsent.deny": () => "Couldn't deny access.",
  "mcpApproval.approve": () => "Couldn't approve the action.",
  "mcpApproval.deny": () => "Couldn't deny the action.",
  "mcpUpload.upload": ({ target }) => (target ? `Couldn't upload ${target}.` : "Couldn't upload document."),
  "auth.signIn": ({ message }) => message,
  "auth.form": ({ message }) => message,
  "auth.signUp": ({ message }) => message,
  "auth.googleSignIn": () => "Couldn't start Google sign-in.",
  "auth.requestPasswordReset": () => "Couldn't send reset link.",
  "auth.resetPassword": () => "Couldn't reset password. Request a new link.",
  "library.rename": ({ target }) => (target ? `Couldn't rename ${target}.` : "Couldn't rename library item."),
  "library.restoreOriginal": () => "Couldn't restore the original.",
  "library.loadLatest": () => "Couldn't load the latest saved answers.",
  "tag.rename": () => "Couldn't rename the tag.",
  "tag.delete": () => "Couldn't delete the tag.",
  "document.useTemplate": () => "Couldn't use that template for this document.",
  "packet.confirmPlan": () => "Couldn't confirm the split plan.",
  "evaluation.start": () => "Couldn't start the evaluation.",
  "assistant.request": () => "Couldn't get a response. Your draft is unchanged.",
  "assistant.evidence": () => "Couldn't load that document. Choose it again or continue without it.",
  "assistant.sample": () => "Couldn't load the original. Try again or send the results only.",
  "evaluation.improve": () => "Couldn't load the results for this candidate.",
  "evaluation.applyAssistant": () => "Couldn't save the changes to the template. Try again.",
  "evaluation.testChanges": () => "Couldn't create a copy to test the changes.",
  "evaluation.restoreCandidate": ({ limit }) =>
    `Couldn't restore the removed candidate. An evaluation holds up to ${limit} candidates.`,
};

// Partial successes: the action happened, but something the user relies on didn't.
const warningMessages = {
  "workspaceInvitation.create": ({ target, delivery }) =>
    delivery === "rate_limited"
      ? `Invitation created for ${target}. The daily email limit is reached.`
      : `Invitation created for ${target}, but the email couldn't be sent`,
  "workspaceInvitation.resend": ({ target }) =>
    `Invitation renewed, but the email to ${target} couldn't be sent. Share the invite link with them directly.`,
};

const validationMessages = {
  "template.save": {
    draft: "Template draft is incomplete. Fix required fields before saving.",
    json: "Template JSON is invalid. Fix it before saving.",
  },
  "library.save": {
    unverified: "Verify every field before saving to the library.",
  },
  "library.updateSaved": {
    unverified: "Verify every field before updating saved answers.",
  },
  "document.upload": {
    template: "Choose a template before uploading.",
    files: "Choose at least one file.",
  },
};

const alreadyRemovedMessages = {
  "document.delete": ({ target }) => withTarget("Document already deleted", target),
};

export function getActionToast(action, outcome, options = {}) {
  const target = options.targetName || options.targetEmail || options.targetId || "";

  if (outcome === "success" && successMessages[action]) {
    return { severity: "success", message: successMessages[action]({ ...options, target }) };
  }

  if (outcome === "warning" && warningMessages[action]) {
    return { severity: "warning", message: warningMessages[action]({ ...options, target }) };
  }

  if (outcome === "alreadyRemoved" && alreadyRemovedMessages[action]) {
    return { severity: "success", message: alreadyRemovedMessages[action]({ target }) };
  }

  if (outcome === "validation") {
    return {
      severity: "error",
      message: validationMessages[action]?.[options.reason] ?? "Check the form and try again.",
    };
  }

  const message =
    (outcome === "failure" && failureMessages[action]?.({ ...options, target })) || "Something went wrong. Try again.";

  return { severity: "error", message: withReason(message, options.error) };
}

// Adds the mapped reason (permission, conflict, limit…) when one is known.
function withReason(message, error) {
  const reason = error ? describeError(error, "") : "";

  return reason && !message.includes(reason) ? `${message} ${reason}` : message;
}

export function getDocumentUploadToast({ queued = 0, failed = 0 }) {
  if (failed === 0) {
    return {
      severity: "success",
      message: `${pluralize(queued, "document")} queued`,
    };
  }

  if (queued === 0) {
    return {
      severity: "error",
      message: `Couldn't queue ${pluralize(failed, "document")}.`,
    };
  }

  return {
    severity: "error",
    message: `${pluralize(queued, "document")} queued. Couldn't queue ${failed}.`,
  };
}

function withTarget(message, target) {
  return target ? `${message}: ${target}` : message;
}
