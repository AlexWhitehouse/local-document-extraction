import React from "react";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MainLayout } from "./MainLayout.jsx";
import { PageHeader } from "../ui/PageHeader.jsx";
import { ContextSidebar } from "../context/ContextSidebar.jsx";

function renderLayout(props = {}, children = <p>Page</p>) {
  const onNavigate = vi.fn();
  const onUploadDocument = vi.fn();

  const view = render(
    <MainLayout
      activePage="documents"
      counts={{}}
      onNavigate={onNavigate}
      onUploadDocument={onUploadDocument}
      profileSlot={null}
      contextSidebar={null}
      {...props}
    >
      {children}
    </MainLayout>,
  );

  return { ...view, onNavigate, onUploadDocument };
}

const renderWithField = () => renderLayout({ counts: { workspace: 2, templates: 3, documents: 4 } }, <input aria-label="Page field" />);

describe("MainLayout sidebar collapse", () => {
  it("collapses to the icon rail, keeps labelled controls, and remembers the choice", () => {
    const { container, unmount } = renderWithField();
    const frame = container.querySelector(".app-frame");
    expect(frame.classList.contains("sidebar-collapsed")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(frame.classList.contains("sidebar-collapsed")).toBe(true);
    expect(screen.getByRole("button", { name: "Expand sidebar" }).getAttribute("aria-expanded")).toBe("false");
    // Labels become hover tips in the rail but still name each control.
    expect(screen.getByRole("button", { name: /Documents/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Upload documents" })).toBeTruthy();
    expect(window.localStorage.getItem("studio.sidebarCollapsed")).toBe("true");

    unmount();
    const { container: remounted } = renderWithField();
    expect(remounted.querySelector(".app-frame").classList.contains("sidebar-collapsed")).toBe(true);
  });

  it("toggles with the [ shortcut, except while typing, and names it in the toggle's tooltip", () => {
    const { container } = renderWithField();
    const frame = container.querySelector(".app-frame");

    expect(screen.getByRole("button", { name: "Collapse sidebar" }).getAttribute("title")).toBe("Collapse sidebar ([)");

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Page field" }), { key: "[" });
    expect(frame.classList.contains("sidebar-collapsed")).toBe(false);

    fireEvent.keyDown(document.body, { key: "[" });
    expect(frame.classList.contains("sidebar-collapsed")).toBe(true);
    fireEvent.keyDown(document.body, { key: "[" });
    expect(frame.classList.contains("sidebar-collapsed")).toBe(false);
  });
});

describe("MainLayout upload and connectivity", () => {
  it("navigates to the Workspace page instead of opening the upload modal when no Model gateway is set up", () => {
    const { onNavigate, onUploadDocument } = renderLayout({ isModelSetupRequired: true });
    const button = screen.getByRole("button", { name: "Upload documents" });

    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(button.getAttribute("title")).toBe("Set up a Model gateway on the Workspace page to upload");

    fireEvent.click(button);
    expect(onNavigate).toHaveBeenCalledWith("workspace");
    expect(onUploadDocument).not.toHaveBeenCalled();
  });

  it("opens the upload modal when the Model gateway is ready", () => {
    const { onNavigate, onUploadDocument } = renderLayout();

    fireEvent.click(screen.getByRole("button", { name: "Upload documents" }));
    expect(onUploadDocument).toHaveBeenCalledTimes(1);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("updates the existing live region inside the layout and disables document uploads during maintenance", () => {
    const args = { activePage: "documents", counts: {}, onNavigate: vi.fn(), onUploadDocument: vi.fn() };
    const { rerender } = render(<MainLayout {...args}><p>Existing document</p></MainLayout>);
    const status = screen.getByRole("status");

    expect(status.textContent).toBe("");
    rerender(<MainLayout {...args} maintenance><p>Existing document</p></MainLayout>);
    expect(screen.getByRole("status")).toBe(status);
    expect(screen.getByRole("main").contains(status)).toBe(true);
    expect(status.textContent).toContain("Maintenance in progress");
    expect(screen.getByRole("button", { name: "Upload documents" }).disabled).toBe(true);
    expect(screen.getByText("Existing document")).toBeTruthy();
    rerender(<MainLayout {...args}><p>Existing document</p></MainLayout>);
    expect(status.textContent).toBe("");
    expect(screen.getByRole("button", { name: "Upload documents" }).disabled).toBe(false);
  });

  it("shows the paused live-updates banner only for a sustained outage, until the socket reconnects", () => {
    vi.useFakeTimers();
    const { rerender } = renderLayout({ liveUpdatesPaused: true });

    // A brief reconnect stays silent.
    expect(screen.getByRole("status").textContent).toBe("");
    act(() => vi.advanceTimersByTime(4000));
    expect(screen.getByRole("status").textContent).toBe("Live updates paused, reconnecting…");

    rerender(
      <MainLayout activePage="documents" counts={{}} onNavigate={() => {}} onUploadDocument={() => {}} profileSlot={null} contextSidebar={null}>
        <p>Page</p>
      </MainLayout>,
    );
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("shows an offline banner from the browser's network events and clears it when back online", () => {
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
    renderLayout();
    expect(screen.getByRole("status").textContent).toBe("You're offline");

    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
    fireEvent(window, new Event("online"));
    expect(screen.getByRole("status").textContent).toBe("");
  });
});

describe("MainLayout icon navigation", () => {
  it("names each nav item with its label and icon", () => {
    const { container } = renderLayout();

    for (const label of ["Workspaces", "Templates", "Documents", "Evaluations"]) {
      const link = screen.getByRole("button", { name: new RegExp(`^${label}`) });
      expect(link.querySelector(".sidebar-link-icon svg")).toBeTruthy();
      expect(link.getAttribute("title")).toBeNull();
    }

    expect(container.querySelector(".sidebar-link-icon")?.textContent).toBe("");
  });

  it("shows each nav label as a right-hand tooltip in the collapsed rail, and keeps the link named", () => {
    window.localStorage.setItem("studio.sidebarCollapsed", "true");

    renderLayout();

    const link = screen.getByRole("button", { name: "Templates" });
    const tooltip = link.closest(".ui-tooltip-anchor").querySelector('[role="tooltip"]');

    expect(tooltip.textContent).toBe("Templates");
    expect(tooltip.className).toContain("ui-tooltip-right");
    expect(screen.getByRole("button", { name: "Upload documents" })).toBeTruthy();
  });

  it("marks only the active sidebar link with aria-current=page", () => {
    renderLayout({ activePage: "templates" });

    expect(screen.getByRole("button", { name: /^Templates/ }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: /^Documents/ }).getAttribute("aria-current")).toBeNull();
  });
});

describe("context list drawer below 1120px", () => {
  function renderWithDrawer() {
    const onSelect = vi.fn();

    renderLayout(
      {
        activePage: "templates",
        contextListLabel: "Templates",
        contextSidebar: (
          <ContextSidebar title="Templates">
            <button type="button" data-context-select onClick={onSelect}>
              Invoice template
            </button>
          </ContextSidebar>
        ),
      },
      <PageHeader title="Templates" />,
    );

    return { onSelect, toggle: screen.getByRole("button", { name: "Show templates list" }) };
  }

  const drawer = () => document.querySelector(".context-sidebar");

  it("opens from the page header with focus in the list, and closes on Escape with focus back on the toggle", () => {
    const { toggle } = renderWithDrawer();
    expect(drawer().classList.contains("is-open")).toBe(false);

    toggle.focus();
    fireEvent.click(toggle);

    expect(drawer().classList.contains("is-open")).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Invoice template" }));

    fireEvent.keyDown(document.activeElement, { key: "Escape" });

    expect(drawer().classList.contains("is-open")).toBe(false);
    expect(document.activeElement).toBe(toggle);
  });

  it("closes from the backdrop", () => {
    const { toggle } = renderWithDrawer();

    fireEvent.click(toggle);
    fireEvent.click(document.querySelector(".context-drawer-scrim"));

    expect(drawer().classList.contains("is-open")).toBe(false);
    expect(document.activeElement).toBe(toggle);
  });

  it("closes after a row is picked", () => {
    const { onSelect, toggle } = renderWithDrawer();

    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Invoice template" }));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(drawer().classList.contains("is-open")).toBe(false);
  });
});
