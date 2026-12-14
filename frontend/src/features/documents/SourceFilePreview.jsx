import React, { useCallback, useEffect, useState } from "react";
import { Button } from "../ui/Button.jsx";
import { StateNotice } from "../ui/States.jsx";
import { createPreviewRequest } from "./previewRequest.js";
import { pluralize } from "../../lib/text";

// Only these types reach the viewer. A PDF iframe must never receive another type, because an
// object URL is same-origin and would otherwise render arbitrary content inside the app.
const PDF_TYPE = "application/pdf";

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

const PDF_VIEW_FRAGMENT = "#pagemode=none&navpanes=0&view=FitH";

const AVAILABILITY_COPY = {
  unavailable: [
    "warning",
    "Original unavailable",
    "The original file can't be opened right now. Your results aren't affected.",
  ],
  missing: [
    "danger",
    "Original file not found",
    "The original file is no longer available. Your results aren't affected.",
  ],
  not_retained: ["neutral", "Original not retained", "Only the results are available for this document."],
};

export function SourceFilePreview({ document: job, loadOriginal }) {
  const original = useDocumentOriginal(job.job_id, loadOriginal);
  const pages = Number(job.source_file_page_count);

  const typeLabel =
    job.source_mime_type === PDF_TYPE
      ? `PDF${Number.isSafeInteger(pages) && pages > 0 ? ` · ${pluralize(pages, "page")}` : ""}`
      : "Image";

  return (
    <div className="source-preview">
      <div className="source-preview-bar">
        <strong title={job.source_name || ""}>{job.source_name || "Original document"}</strong>
        <span>{typeLabel}</span>
      </div>
      <div className="source-preview-body">
        {original.status === "ready" ? (
          <PreviewContent url={original.url} mimeType={original.mimeType} name={job.source_name} />
        ) : original.status === "loading" || original.status === "idle" ? (
          <p className="source-preview-state" role="status">
            Loading original…
          </p>
        ) : (
          <AvailabilityNotice status={original.status} onRetry={original.retry} />
        )}
      </div>
    </div>
  );
}

function PreviewContent({ url, mimeType, name }) {
  if (mimeType === PDF_TYPE) {
    return (
      <iframe
        className="source-preview-pdf"
        title={`Preview of ${name || "original document"}`}
        src={`${url}${PDF_VIEW_FRAGMENT}`}
      />
    );
  }

  if (IMAGE_TYPES.has(mimeType)) return <ImagePreview url={url} name={name} />;

  return <AvailabilityNotice status="unavailable" />;
}

function ImagePreview({ url, name }) {
  const [zoom, setZoom] = useState("fit");

  return (
    <div className="source-image">
      <div className="source-image-tools">
        <div className="segmented" role="group" aria-label="Image zoom">
          {[
            ["fit", "Fit"],
            ["100", "100%"],
            ["200", "200%"],
          ].map(([value, label]) => (
            <button key={value} type="button" aria-pressed={zoom === value} onClick={() => setZoom(value)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className={`source-image-canvas zoom-${zoom}`} tabIndex={0} aria-label="Original image">
        <img src={url} alt={`Original ${name || "document"}`} />
      </div>
    </div>
  );
}

function AvailabilityNotice({ status, onRetry }) {
  const [tone, title, message] = AVAILABILITY_COPY[status] ?? AVAILABILITY_COPY.unavailable;

  return (
    <StateNotice
      tone={tone}
      title={title}
      message={message}
      action={
        status === "unavailable" && onRetry ? (
          <Button variant="secondary" onClick={onRetry}>
            Try again
          </Button>
        ) : null
      }
    />
  );
}

/** Maps retrieval failures to the Document pane's availability states. */
function originalAvailability(error) {
  if (error?.code === "source_not_retained") return "not_retained";

  if (error?.code === "source_missing") return "missing";

  return "unavailable";
}

/**
 * Loads a retained original into memory for preview. The request is aborted and the object URL
 * revoked when the Document changes or the pane closes, so nothing outlives the pane.
 */
function useDocumentOriginal(documentId, loadOriginal) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState({ key: "", status: "idle", url: "", mimeType: "" });
  const key = documentId ? `${documentId}:${attempt}` : "";

  useEffect(() => {
    if (!key) return undefined;

    const preview = createPreviewRequest({
      readBlob: ({ blob }) => blob,
      onReady: (url, blob) => setState({ key, status: "ready", url, mimeType: blob.type }),
      onError: (error) => setState({ key, status: originalAvailability(error), url: "", mimeType: "" }),
    });

    setState({ key, status: "loading", url: "", mimeType: "" });
    loadOriginal(documentId, { signal: preview.signal }).then(preview.resolve, preview.reject);

    return preview.cleanup;
  }, [documentId, key, loadOriginal]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const visible = state.key === key ? state : { status: key ? "loading" : "idle", url: "", mimeType: "" };

  return { ...visible, retry };
}
