import { DEFAULT_MAX_SOURCE_FILE_BYTES } from "../../../../shared/sourceFileTypes.ts";
import React from "react";
import { formatUploadLimit } from "./sourceFileValidation.js";
import { pluralize } from "../../lib/text";
import { Button } from "../ui/Button.jsx";
import { Badge } from "../ui/Status.jsx";
import { Dropzone } from "../ui/Dropzone.jsx";
import { statusTone } from "../../lib/status.js";

const QUEUE_LABELS = { pending: "Waiting", processing: "Uploading", success: "Queued", failed: "Failed" };

export function DocumentUploadPanel({
  label = "Files",
  multiple = true,
  sourceFiles = [],
  rejections = [],
  disabled = false,
  maxSourceFileBytes = DEFAULT_MAX_SOURCE_FILE_BYTES,
  onSelectSourceFiles,
  onRemoveSourceFile,
  tourTarget,
}) {
  const showDropzone = multiple || sourceFiles.length === 0;

  return (
    <div className="document-upload-panel" data-tour={tourTarget}>
      <span className="document-upload-label">{label}</span>
      {showDropzone && (
        <Dropzone
          label={label}
          hint={`PDF, PNG, JPG or WEBP · up to ${formatUploadLimit(maxSourceFileBytes)}`}
          multiple={multiple}
          disabled={disabled}
          onFiles={onSelectSourceFiles}
        >
          {sourceFiles.length ? <em>{pluralize(sourceFiles.length, "file")} selected</em> : null}
        </Dropzone>
      )}
      {rejections.length ? (
        <ul className="upload-rejections" role="alert">
          {rejections.map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      ) : null}
      {sourceFiles.length ? (
        <div className="upload-file-list" role="list">
          {sourceFiles.map((entry) => (
            <div className="upload-file-row" role="listitem" key={entry.id}>
              <span className="upload-file-name" title={entry.file.name}>
                {entry.file.name}
              </span>
              <div className="upload-file-actions">
                <Badge tone={statusTone(entry.queueStatus)}>{QUEUE_LABELS[entry.queueStatus] ?? "Waiting"}</Badge>
                {entry.queueStatus === "pending" ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    aria-label={`Remove ${entry.file.name}`}
                    onClick={() => onRemoveSourceFile(entry.id)}
                  >
                    Remove
                  </Button>
                ) : null}
              </div>
              {entry.queueError ? <p className="hint upload-file-error">{entry.queueError}</p> : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
