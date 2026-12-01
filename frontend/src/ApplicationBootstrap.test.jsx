import React from "react";
import { expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApplicationBootstrap } from "./ApplicationBootstrap";
import { DEFAULT_RUNTIME_CONFIGURATION } from "./lib/runtimeConfiguration";

const ConfigurationDisplay = ({ configuration }) => <div>Upload limit: {configuration.limits.maxSourceFileBytes}</div>;

it("waits for server capabilities and passes the actual upload limit to the app", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValue(Response.json({ ...DEFAULT_RUNTIME_CONFIGURATION, limits: { maxSourceFileBytes: 42 } }));

  vi.stubGlobal("fetch", fetch);
  render(<ApplicationBootstrap Application={ConfigurationDisplay} />);
  expect(await screen.findByText("Upload limit: 42")).toBeTruthy();
  expect(fetch).toHaveBeenCalledWith("/v1/config", expect.objectContaining({ cache: "no-store" }));
});

it("keeps auth unavailable on invalid configuration and lets users retry", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ auth: { googleEnabled: true } }))
    .mockResolvedValueOnce(Response.json(DEFAULT_RUNTIME_CONFIGURATION));

  vi.stubGlobal("fetch", fetch);
  render(<ApplicationBootstrap Application={ConfigurationDisplay} />);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByText(/Upload limit:/)).toBeNull();
  await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Upload limit: 10485760")).toBeTruthy();
});


it("passes maintenance through to the app and clears it after a configuration poll", async () => {
  vi.useFakeTimers();

  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(DEFAULT_RUNTIME_CONFIGURATION))
    .mockResolvedValueOnce(Response.json(DEFAULT_RUNTIME_CONFIGURATION));

  function TestApplication({ configuration, onMaintenance }) {
    return (
      <button onClick={onMaintenance}>
        {configuration.maintenance ? "Maintenance on" : "Maintenance off"}
      </button>
    );
  }

  vi.stubGlobal("fetch", fetch);
  await act(async () => { render(<ApplicationBootstrap Application={TestApplication} />); });
  act(() => screen.getByRole("button", { name: "Maintenance off" }).click());
  expect(screen.getByRole("button", { name: "Maintenance on" })).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(screen.getByRole("button", { name: "Maintenance off" })).toBeTruthy();
});

it("explains a release mismatch without automatically retrying", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => Response.json({ error: { code: "release_mismatch" } }, { status: 503 }));

  vi.stubGlobal("fetch", fetch);
  await act(async () => { render(<ApplicationBootstrap Application={ConfigurationDisplay} />); });
  expect(screen.getByRole("alert").textContent).toBe("Studio needs an update. Contact your administrator.");
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(fetch).toHaveBeenCalledOnce();
});

it("retries automatically when Studio is starting, respecting Retry-After", async () => {
  vi.useFakeTimers();

  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: { code: "runtime_starting" } }, {
      status: 503, headers: { "Retry-After": "2" },
    }))
    .mockResolvedValueOnce(Response.json(DEFAULT_RUNTIME_CONFIGURATION));

  vi.stubGlobal("fetch", fetch);
  await act(async () => { render(<ApplicationBootstrap Application={ConfigurationDisplay} />); });
  expect(screen.getByRole("status").textContent).toBe("Studio is starting. Try again in a moment.");
  await act(() => vi.advanceTimersByTimeAsync(1999));
  expect(fetch).toHaveBeenCalledOnce();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/Upload limit:/)).toBeTruthy();
});
