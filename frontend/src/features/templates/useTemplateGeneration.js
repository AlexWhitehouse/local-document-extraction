import { DEFAULT_MAX_SOURCE_FILE_BYTES } from "../../../../shared/sourceFileTypes.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { validateTemplateJsonPayload } from "./templateFields.js";
import { describeError } from "../../lib/describeError";
import { validateSourceFiles } from "../documents/sourceFileValidation.js";

export function useTemplateGeneration({
  request,
  workspaceId,
  sessionId,
  activePage,
  templateId,
  hasApiAccess,
  maxSourceFileBytes = DEFAULT_MAX_SOURCE_FILE_BYTES,
  hasUnsavedChanges,
  onApply,
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [createNew, setCreateNew] = useState(false);
  const [file, setFile] = useState(null);
  const [instructions, setInstructions] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(null);
  const scope = JSON.stringify([workspaceId, sessionId, activePage, templateId, hasApiAccess]);
  const currentScope = useRef(scope);
  currentScope.current = scope;

  const cancel = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    setIsGenerating(false);
    setIsOpen(false);
    setFile(null);
    setInstructions("");
    setConfirmed(false);
    setError("");
  }, []);

  useEffect(() => {
    cancel();

    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [scope, cancel]);

  function open({ createNew = false } = {}) {
    cancel();
    setCreateNew(createNew);
    setIsOpen(true);
  }

  async function generate() {
    if (pending.current || !isOpen || !hasApiAccess) return;

    if (!file) {
      setError("Select a sample file.");

      return;
    }

    const [rejection] = validateSourceFiles([file], maxSourceFileBytes).rejections;

    if (rejection || !file.size) {
      setError(rejection || `${file.name} is empty.`);

      return;
    }

    if (new TextEncoder().encode(instructions).length > 8192) {
      setError("Keep your instructions within 8 KB.");

      return;
    }

    if (hasUnsavedChanges && !confirmed) {
      setError("Confirm that generating can replace your unsaved changes.");

      return;
    }

    const controller = new AbortController();
    pending.current = controller;

    const isCurrent = () =>
      pending.current === controller && !controller.signal.aborted && currentScope.current === scope;

    setIsGenerating(true);
    setError("");

    try {
      const body = new FormData();
      body.append("document", file);
      body.append("instructions", instructions);

      const response = await request("/templates/generate", {
        method: "POST",
        body,
        signal: controller.signal,
      });

      if (!isCurrent()) return;
      const payload = validateTemplateJsonPayload(response, { includeObjectSchema: true });
      onApply(payload, { createNew });
      cancel();
    } catch (failure) {
      if (isCurrent()) setError(describeError(failure, "Template generation failed. Try again."));
    } finally {
      if (isCurrent()) {
        pending.current = null;
        setIsGenerating(false);
      }
    }
  }

  return {
    open,
    cancel,
    modal: {
      isOpen,
      file,
      instructions,
      confirmed,
      isGenerating,
      error,
      hasUnsavedChanges,
      hasApiAccess,
      maxSourceFileBytes,
      onFileChange: (value) => {
        setFile(value);
        setError("");
      },
      onInstructionsChange: setInstructions,
      onConfirmedChange: setConfirmed,
      onClose: cancel,
      onGenerate: generate,
    },
  };
}
