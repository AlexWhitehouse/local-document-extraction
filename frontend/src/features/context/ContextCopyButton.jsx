import React from "react";
import { copyWithFeedback } from "../../lib/copyWithFeedback";
import { defaultToast } from "../../lib/notify";
import { CheckIcon, CopyIcon } from "../layout/Icons.jsx";
import { IconButton } from "../ui/Button.jsx";
import { useCopiedTick } from "../ui/CopyField.jsx";

export function ContextCopyButton({ ariaLabel, label = "ID", value, toast = defaultToast }) {
  const [copied, handleCopy] = useCopiedTick(() => copyWithFeedback(toast, value, label));

  return (
    <IconButton
      label={ariaLabel}
      icon={copied ? CheckIcon : CopyIcon}
      size="sm"
      className="context-copy-button"
      data-copied={copied ? "true" : undefined}
      onClick={handleCopy}
    />
  );
}
