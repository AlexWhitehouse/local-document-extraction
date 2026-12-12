import { useEffect, useRef, useState } from "react";
import { showToast } from "./notify";

const COPIED_DURATION_MS = 1500;

// Copies text and reports the outcome with one toast. Resolves true when copied, so
// buttons can briefly show a check mark.
export async function copyWithFeedback(toast, value, label) {
  try {
    await navigator.clipboard.writeText(value);
    showToast(toast, { severity: "success", message: `${label} copied` });

    return true;
  } catch {
    showToast(toast, { severity: "error", message: "Couldn't copy. Select the text and copy it manually." });

    return false;
  }
}

// `[copied, copy]`: copy runs `onCopy`, and when it resolves true `copied` shows a brief tick.
export function useCopiedTick(onCopy) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef(null);

  useEffect(() => () => clearTimeout(resetTimer.current), []);

  async function copy() {
    if (!(await onCopy())) return;

    setCopied(true);
    clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setCopied(false), COPIED_DURATION_MS);
  }

  return [copied, copy];
}
