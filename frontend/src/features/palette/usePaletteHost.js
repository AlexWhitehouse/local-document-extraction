import { useCallback, useEffect, useRef, useState } from "react";
import { parseSearchCatalog, usePaletteShortcut } from "./paletteState.js";
import { utcToday } from "./paletteCalendar.js";

export function usePaletteHost({ workspaceId, canUsePalette, request, context }) {
  // The command palette (⌘K / Ctrl+K and the sidebar Search button). Its catalogue of Templates
  // and fields loads when it opens, and again on each open. A closing palette stays mounted while
  // it animates out; each opening gets a new `key`, so ⌘K during that animation reopens it fresh.
  const [palette, setPalette] = useState({ status: "closed", key: 0, workspaceId: "" });
  // A closing palette keeps the context it was open with, so the fade-out never shows (or acts
  // on) the workspace it is leaving behind.
  const paletteContextRef = useRef(null);
  const [paletteCatalog, setPaletteCatalog] = useState({ status: "idle", catalog: null, workspaceId: "" });
  const catalogRequest = useRef(null);
  const catalogWorkspaceRef = useRef(workspaceId);
  catalogWorkspaceRef.current = workspaceId;

  const refreshCatalog = useCallback(() => {
    if (catalogRequest.current?.workspaceId === workspaceId) return catalogRequest.current.promise;
    const requestedFor = workspaceId;

    setPaletteCatalog((current) =>
      current.workspaceId === requestedFor && current.catalog
        ? current
        : { status: "loading", catalog: null, workspaceId: requestedFor },
    );

    const promise = request("/search/catalog", { method: "GET" })
      .then((value) => {
        const catalog = parseSearchCatalog(value);

        // Catalogue settlement is keyed by Workspace ID, including after a return to it.
        if (catalogWorkspaceRef.current === requestedFor)
          setPaletteCatalog({ status: "ready", catalog, workspaceId: requestedFor });

        return catalog;
      })
      .catch(() => {
        if (catalogWorkspaceRef.current === requestedFor)
          setPaletteCatalog((current) =>
            current.workspaceId === requestedFor && current.catalog
              ? current
              : { status: "error", catalog: null, workspaceId: requestedFor },
          );

        return null;
      })
      .finally(() => {
        if (catalogRequest.current?.promise === promise) catalogRequest.current = null;
      });

    catalogRequest.current = { workspaceId: requestedFor, promise };

    return promise;
  }, [request, workspaceId]);

  // The palette's results, targets and flows belong to one workspace: changing workspace closes it.
  const isPaletteOpen = palette.status === "open" && palette.workspaceId === workspaceId && canUsePalette;

  const togglePalette = useCallback(() => {
    if (isPaletteOpen) {
      setPalette((current) => ({ ...current, status: "closing" }));

      return;
    }

    void refreshCatalog();
    setPalette((current) => ({ status: "open", key: current.key + 1, workspaceId }));
  }, [isPaletteOpen, refreshCatalog, workspaceId]);

  const requestPaletteClose = useCallback(
    () => setPalette((current) => (current.status === "open" ? { ...current, status: "closing" } : current)),
    [],
  );

  // Only the palette that finished closing unmounts; one reopened since stays.
  const closePalette = useCallback(
    (key) => setPalette((current) => (current.key === key ? { ...current, status: "closed" } : current)),
    [],
  );

  usePaletteShortcut({ enabled: canUsePalette, onToggle: togglePalette });

  // Changing workspace, or losing access to it (a switch passes through that), closes it too.
  useEffect(() => {
    setPalette((current) =>
      current.status === "open" && (!canUsePalette || current.workspaceId !== workspaceId)
        ? { ...current, status: "closing" }
        : current,
    );
  }, [canUsePalette, workspaceId]);

  if (context && (isPaletteOpen || !paletteContextRef.current)) {
    paletteContextRef.current = {
      ...context,
      workspaceId,
      request,
      catalog: paletteCatalog.workspaceId === workspaceId ? paletteCatalog.catalog : null,
      catalogStatus: paletteCatalog.workspaceId === workspaceId ? paletteCatalog.status : "loading",
      refreshCatalog,
      today: utcToday(),
    };
  }

  return {
    sidebarSearch: { onOpenSearch: togglePalette, isSearchDisabled: !canUsePalette },
    paletteModal:
      palette.status === "closed"
        ? null
        : {
            key: palette.key,
            props: {
              context: paletteContextRef.current,
              closing: !isPaletteOpen,
              onRequestClose: requestPaletteClose,
              onClose: () => closePalette(palette.key),
            },
          },
  };
}
