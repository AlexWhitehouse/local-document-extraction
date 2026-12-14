import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { CreateTemplateSplitButton } from "./CreateTemplateSplitButton.jsx";

describe("Create template split button", () => {
  it("routes the primary action and the joined magic button to their own handlers", async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    const onAutoGenerate = vi.fn();

    render(<CreateTemplateSplitButton onCreate={onCreate} onAutoGenerate={onAutoGenerate} />);

    await user.click(screen.getByRole("button", { name: "Create template" }));
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onAutoGenerate).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Auto-generate template" }));
    expect(onAutoGenerate).toHaveBeenCalledTimes(1);
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("disables both parts without API access", () => {
    render(<CreateTemplateSplitButton disabled onCreate={vi.fn()} onAutoGenerate={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Create template" }).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Auto-generate template" }).disabled).toBe(true);
  });
});
