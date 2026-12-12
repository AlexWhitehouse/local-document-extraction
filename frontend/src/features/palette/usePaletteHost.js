import { useCallback, useEffect, useRef, useState } from "react";
import { isJsonArray, isJsonObject, isString } from "../../../../shared/json.ts";
import { utcToday } from "./paletteCalendar.js";
import { EMPTY_CATALOG } from "./paletteState.js";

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

function isPaletteShortcut(event) {
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    String(event.key || "").toLowerCase() === "k"
  );
}

// ⌘K / Ctrl+K toggles the palette from anywhere, including fields. It is ignored while another
// dialog is open, so it never stacks over a pending decision.
function usePaletteShortcut({ enabled, onToggle }) {
  const latest = useRef(onToggle);
  latest.current = onToggle;

  useEffect(() => {
    if (!enabled) return undefined;

    function toggleOnShortcut(event) {
      if (!isPaletteShortcut(event)) return;

      // Another dialog (a modal, a confirmation or the onboarding tour, which makes the page inert)
      // keeps the shortcut off, and so does a palette action that is still running.
      const otherDialog = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')].some(
        (dialog) => !dialog.closest("[data-command-palette]"),
      );

      if (otherDialog || document.querySelector('[data-command-palette-busy="true"]')) return;

      event.preventDefault();
      latest.current();
    }

    window.addEventListener("keydown", toggleOnShortcut, true);

    return () => window.removeEventListener("keydown", toggleOnShortcut, true);
  }, [enabled]);
}

/** Reads `GET /v1/search/catalog` at the boundary: unknown or malformed entries are dropped. */
function parseSearchCatalog(value) {
  if (!isJsonObject(value)) return EMPTY_CATALOG;

  const templates = isJsonArray(value.templates)
    ? value.templates.flatMap((template) =>
        isJsonObject(template) && isString(template.id) && isString(template.name)
          ? [
              {
                id: template.id,
                name: template.name,
                current_version: Number.isSafeInteger(template.current_version) ? template.current_version : 1,
                fields: isJsonArray(template.fields)
                  ? template.fields.flatMap((field) =>
                      isJsonObject(field) && isString(field.field_id) && isString(field.name) ? [field] : [],
                    )
                  : [],
              },
            ]
          : [],
      )
    : [];

  const interpretation = isJsonObject(value.interpretation) ? value.interpretation : {};
  const capabilities = isJsonObject(value.capabilities) ? value.capabilities : {};

  return {
    templates,
    models: isJsonArray(value.models) ? value.models.filter(isString) : [],
    interpretation:
      interpretation.available === true
        ? { available: true }
        : { available: false, reason: isString(interpretation.reason) ? interpretation.reason : "model_unavailable" },
    // Searching by cost is off unless the server says this caller may read costs.
    capabilities: { cost: capabilities.cost === true },
  };
}
