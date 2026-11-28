import { describeError } from "../../lib/describeError";

function submissionForm(entry, templateId, templateTags) {
  const form = new FormData();

  if (templateId) form.append("template_id", templateId);

  if (templateTags?.length) form.append("template_tags", JSON.stringify(templateTags));

  if (entry.pages?.length) form.append("pages", JSON.stringify(entry.pages));
  form.append("document", entry.file);
  form.append("options", JSON.stringify({ include_confidence: true, include_evidence: true }));

  return form;
}

export function createDocumentUploadRunner(uploadConcurrency = 2) {
  let submissionRevision = 0;

  async function run({
    requests,
    isSessionActive,
    isCurrentContext,
    templateId,
    templateTags,
    entries,
    onStart,
    onProgress,
    onEntryAccepted,
    onAccessDenied,
    onComplete,
    onFinish,
  }) {
    const batchRevision = submissionRevision;
    // The captured adapter can keep admitting files after the view changes.
    const canAdmit = () => isSessionActive() && batchRevision === submissionRevision;
    const canReport = () => canAdmit() && isCurrentContext();
    onStart();
    let queued = 0;
    let failed = 0;
    let nextEntry = 0;

    async function worker() {
      while (nextEntry < entries.length && canAdmit()) {
        const entry = entries[nextEntry++];

        if (canReport()) onProgress?.(entry.id, "processing", "");
        let cleanup;

        try {
          const form = submissionForm(entry, templateId, templateTags);
          let result;

          for (let attempt = 0; ; attempt++) {
            try {
              result = await requests.submitDocument(form);
              break;
            } catch (error) {
              if (error.code !== "local_submission_capacity_unavailable" || attempt >= 2) throw error;
              await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));

              if (!canAdmit()) return;
            }
          }

          queued += 1;

          if (!canReport()) continue;
          onEntryAccepted(entry, result, (onFailure) => {
            cleanup = onFailure;
          });
          onProgress?.(entry.id, "success", "");
        } catch (error) {
          failed += 1;

          if (!canReport()) continue;
          cleanup?.();
          onProgress?.(entry.id, "failed", describeError(error, "Couldn't queue this document. Try again."));

          if (error.status === 403) onAccessDenied();
        }
      }
    }

    try {
      const concurrency = Math.max(1, Math.min(4, Math.trunc(uploadConcurrency) || 2));
      await Promise.all(Array.from({ length: Math.min(entries.length, concurrency) }, worker));

      if (canReport()) onComplete?.({ queued, failed });
    } finally {
      onFinish();
    }
  }

  return {
    run,
    cancelPendingSubmissions: () => {
      submissionRevision += 1;
    },
  };
}
