import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CountBadge, StatusDot, Tag } from "./Status.jsx";

afterEach(cleanup);

describe("Tag", () => {
  it("is a plain chip", () => {
    render(<Tag>invoice</Tag>);

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("invoice").tagName).toBe("SPAN");
  });
});

describe("CountBadge", () => {
  it("shows the count visibly and names it for screen readers", () => {
    render(<CountBadge count={3} label="3 issues" tone="danger" />);

    expect(screen.getByText("3").getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByText("3 issues").className).toBe("sr-only");
  });
});

describe("StatusDot", () => {
  it("keeps text beside the colour, or in a screen-reader-only label", () => {
    render(
      <>
        <StatusDot tone="success" label="Saved" />
        <StatusDot tone="warning" label="Needs review" srOnlyLabel />
      </>,
    );

    expect(screen.getByText("Saved").className).not.toContain("sr-only");
    expect(screen.getByText("Needs review").className).toContain("sr-only");
  });
});
