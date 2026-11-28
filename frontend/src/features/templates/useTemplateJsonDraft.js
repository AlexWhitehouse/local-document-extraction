import { useCallback, useState } from "react";
import { copyWithFeedback } from "../../lib/copyWithFeedback";
import { describeError } from "../../lib/describeError";
import { describeJsonSyntaxError, validateTemplateJsonPayload } from "./templateFields.js";

export function useTemplateJsonDraft({
  editorDraft,
  touchDraft,
  saveJsonPayload,
  saveBlocked,
  isSavingTemplate,
  hasApiAccess,
  toast,
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [diagnostics, setDiagnostics] = useState([]);
  const [copied, setCopied] = useState(false);

  const clearErrors = useCallback(() => {
    setError("");
    setDiagnostics([]);
  }, []);

  const hide = useCallback(() => {
    setIsOpen(false);
    setIsDirty(false);
  }, []);

  const discard = useCallback(() => {
    hide();
    clearErrors();
  }, [hide, clearErrors]);

  const reset = useCallback(() => {
    discard();
    setDraft("");
    setCopied(false);
  }, [discard]);

  function open() {
    touchDraft();
    setCopied(false);

    try {
      const payload = validateTemplateJsonPayload(editorDraft, { includeObjectSchema: true });
      setDraft(JSON.stringify(payload, null, 2));
      clearErrors();
    } catch (error) {
      setDraft(JSON.stringify(editorDraft, null, 2));
      setError(error.message);
      setDiagnostics(error.diagnostics || []);
    }

    setIsOpen(true);
    setIsDirty(false);
  }

  function close() {
    if (saveBlocked) return;
    setIsOpen(false);
    clearErrors();
    setCopied(false);
  }

  function change(value) {
    touchDraft();
    setIsDirty(true);
    setDraft(value);
    clearErrors();
    setCopied(false);
  }

  async function copy() {
    // copyWithFeedback owns the only message; the button's check mark is the in-place cue.
    const copied = await copyWithFeedback(toast, draft, "Template JSON");

    setCopied(copied);

    if (copied) window.setTimeout(() => setCopied(false), 1600);
  }

  async function save() {
    touchDraft();

    if (saveBlocked) return;
    let parsed;

    try {
      parsed = JSON.parse(draft);
    } catch (error) {
      // Keep any existing diagnostics alongside the syntax error.
      setError(describeJsonSyntaxError(error, draft));

      return;
    }

    let payload;

    try {
      payload = validateTemplateJsonPayload({
        ...parsed,
        tags: parsed?.tags === undefined ? editorDraft.tags : parsed.tags,
      });
    } catch (error) {
      setError(error.message);
      setDiagnostics(error.diagnostics || []);

      return;
    }

    await saveJsonPayload(payload, {
      onSaved: () => {
        setDraft(JSON.stringify(payload, null, 2));
        clearErrors();
        setIsOpen(false);
      },
      onFailure: (error) => {
        setError(describeError(error, "Couldn't save the template. Try again."));
        setDiagnostics(error.diagnostics || []);
      },
    });
  }

  return {
    open,
    hide,
    discard,
    reset,
    modal: {
      isOpen,
      isDirty,
      draft,
      error,
      diagnostics,
      copied,
      isSavingTemplate,
      hasApiAccess,
      onDraftChange: change,
      onSave: save,
      onClose: close,
      onCopy: copy,
    },
  };
}
