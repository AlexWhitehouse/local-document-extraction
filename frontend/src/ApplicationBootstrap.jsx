import React, { useEffect, useState } from "react";
import { App } from "./App";
import { Callout } from "./features/ui/Callout";
import { fetchRuntimeConfiguration } from "./lib/runtimeConfiguration";

export function ApplicationBootstrap({ Application = App }) {
  const [attempt, setAttempt] = useState(0);
  const [configuration, setConfiguration] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    fetchRuntimeConfiguration(controller.signal)
      .then((value) => {
        if (active) setConfiguration(value);
      })
      .catch(() => {
        if (active) setError("Couldn't connect to Studio. Check that the app is running.");
      })
      .finally(() => clearTimeout(timeout));

    return () => {
      active = false;
      clearTimeout(timeout);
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
      fetchRuntimeConfiguration(controller.signal)
        .then(({ maintenance }) => setConfiguration((current) =>
          current.maintenance === maintenance ? current : { ...current, maintenance }))
        .catch(() => {});
    }, 15_000);

    return () => {
      clearInterval(timer);
      controller?.abort();
    };
  }, [connected]);

  if (configuration) {
    return (
      <>
        {configuration.maintenance && (
          <Callout tone="warning" role="status" title="Maintenance in progress">
            You can view existing data. Changes and document processing will resume when maintenance ends.
          </Callout>
        )}
        <Application configuration={configuration} />
      </>
    );
  }

  return (
    <div className="auth-shell">
      <section className="auth-card" aria-label="Application connection">
        <h1>Document Extraction</h1>
        {error ? (
          <>
            <p className="form-error" role="alert">
              {error}
            </p>
            <button
              onClick={() => {
                setError("");
                setAttempt((value) => value + 1);
              }}
            >
              Try again
            </button>
          </>
        ) : (
          <p role="status">Connecting…</p>
        )}
      </section>
    </div>
  );
}
