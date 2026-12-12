import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Registers an Esc/Back handler with the palette while the flow is mounted. `handle` returns true when
 * it stepped back inside the flow, or when a pending action must not be left; false lets the palette
 * leave the flow.
 */
export function useFlowBack(registerBack, handle) {
  const latest = useRef(handle);
  latest.current = handle;

  useEffect(() => {
    if (!registerBack) return undefined;
    registerBack(() => latest.current());

    return () => registerBack(null);
  }, [registerBack]);
}

/** `onFinish` that does nothing once the flow has unmounted, so a late response never closes the palette. */
export function useFinish(onFinish) {
  const mounted = useRef(false);
  const latest = useRef(onFinish);
  latest.current = onFinish;

  useEffect(() => {
    mounted.current = true;

    return () => {
      mounted.current = false;
    };
  }, []);

  return useCallback(() => {
    if (mounted.current) latest.current();
  }, []);
}

/**
 * Ties a flow's running action to the palette: while `pending`, Esc and Back do nothing (the
 * registered back handler reports it handled them), and the palette can't be closed.
 */
export function useBusyFlow(pending, { registerBack, onBusyChange }) {
  useFlowBack(registerBack, () => pending);

  useEffect(() => {
    onBusyChange?.(pending);
  }, [pending, onBusyChange]);

  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);
}

/**
 * Loads data for a palette step. `key` names the request; a new key loads again and drops any
 * response to the previous one. Returns { status: "loading"|"ready"|"error", data, error, retry }.
 */
export function useLoad(load, key) {
  const latest = useRef(load);
  latest.current = load;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState({ status: "loading", data: null, error: null, key: null });

  useEffect(() => {
    const controller = new AbortController();
    setState((current) => ({ ...current, status: "loading", error: null }));

    latest
      .current(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setState({ status: "ready", data, error: null, key });
      })
      .catch((error) => {
        if (!controller.signal.aborted) setState({ status: "error", data: null, error, key });
      });

    return () => controller.abort();
  }, [key, attempt]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  return { ...state, retry };
}
