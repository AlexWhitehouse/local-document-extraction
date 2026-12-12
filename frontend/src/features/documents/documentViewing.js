import { useCallback, useEffect, useState } from "react";

const DOCUMENT_LAYOUTS = Object.freeze(["results", "side-by-side"]);

const DEFAULT_LAYOUT = "results";

const preferenceKey = (userId) => `document-extraction.document-viewing.v1:${userId}`;

function readStoredLayout(userId) {
  if (!userId) return DEFAULT_LAYOUT;

  try {
    const stored = window.localStorage.getItem(preferenceKey(userId));

    return DOCUMENT_LAYOUTS.includes(stored) ? stored : DEFAULT_LAYOUT;
  } catch {
    return DEFAULT_LAYOUT;
  }
}

/**
 * The Document viewing preference: browser-local and keyed by Account. During impersonation the
 * impersonated Account's choice is shown, and changes last only for this page, never stored.
 */
export function useDocumentViewingPreference({ userId, readOnly = false }) {
  const [state, setState] = useState(() => ({ userId, layout: readStoredLayout(userId) }));
  const layout = state.userId === userId ? state.layout : readStoredLayout(userId);

  useEffect(() => {
    setState({ userId, layout: readStoredLayout(userId) });
  }, [userId]);

  const setLayout = useCallback(
    (next) => {
      if (!DOCUMENT_LAYOUTS.includes(next)) return;
      setState({ userId, layout: next });

      if (readOnly || !userId) return;

      try {
        window.localStorage.setItem(preferenceKey(userId), next);
      } catch {
        // Storage can be unavailable (private windows, blocked site data); the choice still applies here.
      }
    },
    [readOnly, userId],
  );

  return [layout, setLayout];
}
