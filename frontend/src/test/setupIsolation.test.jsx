import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";

const isolationMock = vi.fn();

test("deliberately leaves browser and Vitest state for the shared boundary", () => {
  render(<div>isolation leak marker</div>);
  window.localStorage.setItem("isolation-local", "leaked");
  window.sessionStorage.setItem("isolation-session", "leaked");
  vi.useFakeTimers();
  window.setTimeout(() => {}, 60_000);
  vi.stubGlobal("__frontendIsolationProbe", "leaked");
  vi.spyOn(console, "info").mockImplementation(() => {});
  isolationMock();
  // Changing the page while an element has focus makes jsdom queue a frame on the faked clock.
  render(<button type="button">isolation focus</button>);
  screen.getByRole("button", { name: "isolation focus" }).focus();

  expect(screen.getByText("isolation leak marker")).toBeTruthy();
});

test("observes a clean browser and Vitest boundary", () => {
  expect(screen.queryByText("isolation leak marker")).toBeNull();
  expect(window.localStorage.getItem("isolation-local")).toBeNull();
  expect(window.sessionStorage.getItem("isolation-session")).toBeNull();
  expect(vi.isFakeTimers()).toBe(false);
  expect("__frontendIsolationProbe" in globalThis).toBe(false);
  expect(vi.isMockFunction(console.info)).toBe(false);
  expect(isolationMock).not.toHaveBeenCalled();
});

test("still runs animation frames after a test that faked timers", async () => {
  const onFrame = vi.fn();

  requestAnimationFrame(onFrame);

  await vi.waitFor(() => expect(onFrame).toHaveBeenCalledOnce());
});
