import React, { useCallback, useEffect, useRef, useState } from "react";
import { App } from "./App";
import { ConnectivityBanner } from "./features/layout/ConnectivityBanner";
import { describeError } from "./lib/describeError";
import { fetchRuntimeConfiguration } from "./lib/runtimeConfiguration";

export function ApplicationBootstrap({ Application = App }) {
  const [attempt, setAttempt] = useState(0);
  const [configuration, setConfiguration] = useState(null);
  const [error, setError] = useState(null);
  const maintenanceVersion = useRef(0);

  const onMaintenance = useCallback(() => {
    maintenanceVersion.current++;
    setConfiguration((current) => current && !current.maintenance ? { ...current, maintenance: true } : current);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    let retry;
    const timeout = setTimeout(() => controller.abort(), 10_000);

    fetchRuntimeConfiguration(controller.signal)
      .then((value) => {
        if (active) setConfiguration(value);
      })
      .catch((error) => {
        if (!active) return;
        setError(error);

        if (error.code === "runtime_starting" || error.code === "maintenance") {
          retry = setTimeout(() => setAttempt((value) => value + 1), error.retryAfterMs);
        }
      })
      .finally(() => clearTimeout(timeout));

    return () => {
      active = false;
      clearTimeout(timeout);
      clearTimeout(retry);
      controller.abort();
    };
  }, [attempt]);

  const connected = configuration !== null;
  useEffect(() => {
    if (!connected) return;
    let controller;

    const timer = setInterval(() => {
      controller?.abort();
      controller = new AbortController();
      const version = maintenanceVersion.current;
      const { signal } = controller;

      fetchRuntimeConfiguration(signal)
        .then(({ maintenance }) => {
          if (signal.aborted || (!maintenance && version !== maintenanceVersion.current)) return;
          setConfiguration((current) => current.maintenance === maintenance ? current : { ...current, maintenance });
        })
        .catch((error) => {
          if (!signal.aborted && error.code === "maintenance") onMaintenance();
        });
    }, 15_000);

    return () => {
      clearInterval(timer);
      controller?.abort();
    };
  }, [connected, onMaintenance]);

  if (configuration) return <Application configuration={configuration} onMaintenance={onMaintenance} />;

  const message = error?.code === "runtime_starting"
    ? describeError(error)
    : error?.code === "maintenance"
      ? "Sign-in is paused during maintenance. Try again when it ends."
      : "";

  return (
    <div className="auth-shell">
      <section className="auth-card" aria-label="Application connection">
        <h1>Document Extraction</h1>
        <ConnectivityBanner message={message || (!error ? "Connecting…" : "")} />
        {error && !message ? (
          <p className="form-error" role="alert">
            {error.status ? describeError(error) : "Couldn't connect to Studio. Check that the app is running."}
          </p>
        ) : null}
        {error ? (
          <button
            onClick={() => {
              setError(null);
              setAttempt((value) => value + 1);
            }}
          >
            Try again
          </button>
        ) : null}
      </section>
    </div>
  );
}
