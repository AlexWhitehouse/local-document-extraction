import { useCallback, useEffect, useRef, useState } from "react";
import { describeError } from "../../lib/describeError";

const SPLIT_PLAN_CHANGED =
  "The split plan changed while you were reviewing. Your edits were replaced. Review the updated plan.";

const TERMINAL = new Set(["completed", "failed"]);

const emptyState = () => ({
  packets: [],
  selectedId: "",
  selectedPacket: null,
  loading: false,
  busy: false,
  error: "",
  detailStatus: "",
});

// A list refresh can finish before the selected packet's detail refresh. Keep
// active polling until both observations have reached a terminal state.
const hasPendingPackets = (state) =>
  state.packets.some((packet) => !TERMINAL.has(packet.status)) ||
  Boolean(state.selectedPacket && !TERMINAL.has(state.selectedPacket.status));

/**
 * Packet parents have their own lifecycle; they never become extraction rows or cached results.
 * The Document list (`listing`) owns packet rows and their paging; this owns the open packet.
 */
export function usePacketController({
  requests,
  sessionId,
  workspaceId,
  enabled,
  onAccessDenied,
  showActionToast,
  listing,
}) {
  const [state, setState] = useState(emptyState);
  const context = useRef(null);
  const requestsRef = useRef(requests);
  requestsRef.current = requests;
  const callbacks = useRef({ onAccessDenied });
  callbacks.current = { onAccessDenied };
  const key = enabled ? `${sessionId}\0${workspaceId}` : "";

  if (context.current?.key === key) context.current.requests = requests;
  const stateRef = useRef(state);
  const listingRef = useRef(listing);
  listingRef.current = listing;
  const currentState = { ...state, packets: listing.packets, loading: listing.loading };
  stateRef.current = currentState;

  const apply = useCallback((ctx, patch) => {
    if (context.current === ctx && ctx?.active) setState((current) => ({ ...current, ...patch }));
  }, []);

  const fail = useCallback(
    (ctx, error) => {
      if (context.current !== ctx || !ctx?.active) return;

      if (error.status === 403) callbacks.current.onAccessDenied?.();
      apply(ctx, { error: describeError(error, "The packet couldn't be loaded. Try again.") });
    },
    [apply],
  );

  const refresh = useCallback(async () => {
    if (context.current?.active) return listingRef.current.refresh();
  }, []);

  const loadPacket = useCallback(
    async (id) => {
      const ctx = context.current;

      if (!ctx?.active || !id) return;
      const revision = ++ctx.detailRevision;

      try {
        const packet = await ctx.requests.getPacket(id);

        if (revision === ctx.detailRevision && ctx.selectedId === id)
          apply(ctx, { selectedPacket: packet, error: "", detailStatus: "" });

        return context.current === ctx && ctx.active ? packet : null;
      } catch (error) {
        if (revision === ctx.detailRevision && ctx.selectedId === id) {
          fail(ctx, error);
          const update = { detailStatus: error.status === 404 ? "missing" : "error" };

          if (error.status === 404) update.selectedPacket = null;
          apply(ctx, update);
        }

        return null;
      }
    },
    [apply, fail],
  );

  useEffect(() => {
    const ctx = {
      key,
      active: Boolean(key),
      requests: requestsRef.current,
      detailRevision: 0,
      selectedId: "",
    };

    context.current = ctx;
    setState(emptyState());

    return () => {
      ctx.active = false;
    };
  }, [key]);

  const hasActivePackets = hasPendingPackets(currentState);
  useEffect(() => {
    // Polling also rereads the open packet, so it needs packet reads.
    if (!key || !requestsRef.current.getPacket) return undefined;
    let cancelled = false;
    let timer;

    const schedule = () => {
      timer = setTimeout(
        async () => {
          if (stateRef.current.loading) {
            schedule();

            return;
          }

          await refresh();

          if (cancelled) return;
          const ctx = context.current;

          if (ctx?.selectedId) await loadPacket(ctx.selectedId);

          if (!cancelled) schedule();
        },
        hasPendingPackets(stateRef.current) ? 6000 : 30000,
      );
    };

    schedule();

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, refresh, loadPacket, hasActivePackets]);

  const select = useCallback(
    (id) => {
      const ctx = context.current;

      if (!ctx?.active) return;
      ctx.selectedId = id || "";
      ++ctx.detailRevision;
      apply(ctx, {
        selectedId: id || "",
        selectedPacket: stateRef.current.packets.find((packet) => packet.packet_id === id) || null,
        error: "",
        detailStatus: "",
      });

      if (id) void loadPacket(id);
    },
    [apply, loadPacket],
  );

  const admitted = useCallback(
    (packet) => {
      const ctx = context.current;

      if (!ctx?.active) return;
      ctx.selectedId = packet.packet_id;
      apply(ctx, { selectedId: packet.packet_id, selectedPacket: packet });
      listingRef.current.receivePackets([packet]);
      void loadPacket(packet.packet_id);
      void refresh();
    },
    [apply, loadPacket, refresh],
  );

  const confirmPlan = useCallback(
    async (id, plan) => {
      const ctx = context.current;

      if (!ctx?.active || stateRef.current.busy) return false;
      apply(ctx, { busy: true, error: "" });

      try {
        await ctx.requests.confirmPacketPlan(id, plan);
        showActionToast("packet.confirmPlan", "success");

        if (context.current !== ctx || !ctx.active) return false;
        await loadPacket(id);
        await refresh();

        return true;
      } catch (error) {
        if (context.current !== ctx || !ctx.active) return false;

        // A conflict replaces the editor's draft, so the reason stays inline above it.
        if (error.status === 409) {
          await loadPacket(id);
          apply(ctx, { error: SPLIT_PLAN_CHANGED });

          return false;
        }

        if (error.status === 403) callbacks.current.onAccessDenied?.();
        showActionToast("packet.confirmPlan", "failure", { error });

        return false;
      } finally {
        apply(ctx, { busy: false });
      }
    },
    [apply, loadPacket, refresh, showActionToast],
  );

  /** Deletes each packet with its children; resolves to the ids that were removed. */
  const removeMany = useCallback(
    async (ids) => {
      const ctx = context.current;

      if (!ctx?.active || stateRef.current.busy || !ids.length) return [];
      apply(ctx, { busy: true, error: "" });
      const removed = [];

      try {
        for (const id of ids) {
          try {
            await ctx.requests.deletePacket(id);
            removed.push(id);
          } catch (error) {
            // The confirmation or the bulk toast reports the failure; the list keeps loading normally.
            if (error.status === 404) removed.push(id);
            else if (error.status === 403) callbacks.current.onAccessDenied?.();
          }

          if (context.current !== ctx || !ctx.active) return removed;
        }

        ++ctx.detailRevision;

        if (removed.includes(ctx.selectedId)) {
          ctx.selectedId = "";
          apply(ctx, { selectedId: "", selectedPacket: null, detailStatus: "missing" });
        }

        listingRef.current.removePackets(removed);
        await refresh();

        return removed;
      } finally {
        apply(ctx, { busy: false });
      }
    },
    [apply, refresh],
  );

  // Adapter replacements during polling must not restart a pending source preview.
  // A context change still replaces these callbacks and cancels the old preview.
  const loadOriginal = useCallback(
    (id, options) => {
      const ctx = context.current;

      if (!ctx?.active || ctx.key !== key) return Promise.reject(new DOMException("Workspace changed", "AbortError"));

      return ctx.requests.getPacketOriginal(id, options);
    },
    [key],
  );

  const loadPagePreview = useCallback(
    (id, page, options) => {
      const ctx = context.current;

      if (!ctx?.active || ctx.key !== key) return Promise.reject(new DOMException("Workspace changed", "AbortError"));

      return ctx.requests.getPacketPagePreview(id, page, options);
    },
    [key],
  );

  return {
    ...(context.current?.key === key ? currentState : emptyState()),
    refresh,
    select,
    admitted,
    confirmPlan,
    removeMany,
    loadOriginal,
    loadPagePreview,
    clear: () => {
      if (context.current) context.current.active = false;
      setState(emptyState());
    },
  };
}
