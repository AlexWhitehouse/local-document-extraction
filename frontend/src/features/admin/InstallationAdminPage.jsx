import React, { useEffect, useState } from "react";
import { describeError } from "../../lib/describeError";
import { Badge } from "../ui/Status.jsx";
import { DataTable } from "../ui/DataTable.jsx";
import { ErrorState, Skeleton } from "../ui/States.jsx";
import { PageHeader } from "../ui/PageHeader.jsx";

const MOVE_LABELS = { idle: "No move in progress", preparing: "Preparing to move", moving: "Move in progress" };

export function InstallationAdminPage({ request, breadcrumbs }) {
  const [state, setState] = useState(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();

    request("/admin/installation", { method: "GET", signal: controller.signal })
      .then((status) => {
        if (!controller.signal.aborted) setState({ status });
      })
      .catch((error) => {
        if (!controller.signal.aborted) setState({ error: describeError(error, "Couldn't load installation status.") });
      });

    return () => controller.abort();
  }, [attempt, request]);

  return (
    <>
      <PageHeader title="Installation" breadcrumbs={breadcrumbs} />
      {!state ? <Skeleton rows={4} height={120} label="Loading installation status…" /> : null}
      {state?.error ? (
        <ErrorState
          message={state.error}
          onRetry={() => {
            setState(null);
            setAttempt((value) => value + 1);
          }}
        />
      ) : null}
      {state?.status ? <InstallationStatus status={state.status} /> : null}
    </>
  );
}

function InstallationStatus({ status }) {
  const schedule = status.scheduled_export;

  const exportResult = !schedule
    ? "Off"
    : schedule.last_run_failed
      ? "Last run reported an error"
      : schedule.last_success_at
        ? "Completed"
        : "Waiting for first export";

  return (
    <div className="studio-workspace-settings">
      <section aria-label="Installation status">
        <h2>Installation status</h2>
        <dl className="studio-workspace-facts">
          <div><dt>Maintenance</dt><dd>{status.maintenance ? "In progress" : "Off"}</dd></div>
          <div><dt>Data move</dt><dd>{MOVE_LABELS[status.move_state]}</dd></div>
          <div><dt>Scheduled export</dt><dd>{exportResult}</dd></div>
          {schedule?.last_success_at ? (
            <div><dt>Last successful export</dt><dd><LocalTime value={schedule.last_success_at} /></dd></div>
          ) : null}
        </dl>
      </section>
      <section aria-label="Registered machines">
        <h2>Registered machines</h2>
        {status.machines.length ? (
          <div className="table-scroll" role="region" aria-label="Machine list" tabIndex={0}>
            <DataTable compact label="Registered machines">
              <thead>
                <tr><th scope="col">Machine</th><th scope="col">Release</th><th scope="col">Last seen</th><th scope="col">Status</th></tr>
              </thead>
              <tbody>
                {status.machines.map((machine) => (
                  <tr key={machine.id}>
                    <th scope="row">{machine.name || machine.id}</th>
                    <td>{machine.release}</td>
                    <td><LocalTime value={machine.last_seen_at} /></td>
                    <td>
                      {machine.draining ? <Badge tone="warning">Draining</Badge> : null}
                      {machine.update_required ? <Badge tone="warning">Update required</Badge> : null}
                      {!machine.draining && !machine.update_required ? <Badge tone="neutral">Registered</Badge> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          </div>
        ) : <p>No machines are registered.</p>}
      </section>
    </div>
  );
}

function LocalTime({ value }) {
  return <time dateTime={value}>{new Date(value).toLocaleString()}</time>;
}
