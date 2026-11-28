import { act, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTemplateController } from "./useTemplateController";

function deferred() {
  let resolve;

  const promise = new Promise((yes) => {
    resolve = yes;
  });

  return { promise, resolve };
}

// Confirms or cancels the in-app dialog that delete flows open.
async function answerDialog(name) {
  const button = await screen.findByRole("button", { name });
  await act(async () => {
    fireEvent.click(button);
  });
}

const template = (id) => ({ id, name: id, fields: [{ id: "total", name: "Total", data_type: "number" }] });

const propsFor = (request) => ({
  request,
  workspaceId: "workspace_a",
  sessionId: "session_1",
  hasApiAccess: true,
  activePage: "templates",
  showActionToast: vi.fn(),
  onActivePageChange: vi.fn(),
});

describe("template request scope", () => {
  it("starts and resets new drafts with valid invoice fields and line items", async () => {
    const request = vi.fn(async () => ({ templates: [] }));
    const { result } = renderHook(useTemplateController, { initialProps: propsFor(request) });
    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(result.current.templatePage.templateName).toBe("Invoice Template");
    expect(result.current.templatePage.templateFields.map((field) => field.id)).toEqual([
      "invoice_number",
      "invoice_date",
      "vendor_name",
      "total_amount",
      "currency",
      "line_items",
    ]);
    act(() => result.current.toolbar.onOpenJsonModal());
    const payload = JSON.parse(result.current.jsonModal.draft);
    expect(payload.name).toBe("Invoice Template");
    expect(payload.fields.at(-1)).toMatchObject({
      name: "Line Items",
      data_type: "array<object>",
      object_schema: {
        columns: [
          expect.objectContaining({ heading: "Line Number", data_type: "number" }),
          expect.objectContaining({ heading: "Description", data_type: "string" }),
          expect.objectContaining({ heading: "Quantity", data_type: "number" }),
          expect.objectContaining({ heading: "Unit Price", data_type: "number" }),
          expect.objectContaining({ heading: "Line Total", data_type: "number" }),
        ],
      },
    });
    act(() => result.current.toolbar.onCreateTemplate({ empty: true }));
    expect(result.current.templatePage.templateName).toBe("");
    act(() => result.current.toolbar.onCreateTemplate());
    expect(result.current.templatePage.templateName).toBe("Invoice Template");
    expect(result.current.templatePage.templateFields.map((field) => field.name)).toEqual(
      payload.fields.map((field) => field.name),
    );
  });

  it.each(["workspaceId", "sessionId"])("discards lists from the previous %s", async (key) => {
    const pending = deferred();
    const props = propsFor(vi.fn(() => pending.promise));
    const { result, rerender } = renderHook(useTemplateController, { initialProps: props });
    rerender({ ...props, [key]: "new_context", request: vi.fn(async () => ({ templates: [template("new")] })) });
    await waitFor(() => expect(result.current.templates[0]?.id).toBe("new"));
    await act(async () => pending.resolve({ templates: [template("old")] }));
    expect(result.current.templates.map((item) => item.id)).toEqual(["new"]);
    expect(result.current.selectedUploadTemplateId).toBe("new");
  });

  it("clears the editor and discards pending details when workspace changes", async () => {
    const pending = deferred();
    const request = vi.fn(async (path) => (path === "/templates" ? { templates: [template("old")] } : pending.promise));
    const props = propsFor(request);
    const { result, rerender } = renderHook(useTemplateController, { initialProps: props });
    await waitFor(() => expect(result.current.templates).toHaveLength(1));
    act(() => result.current.contextList.onSelectTemplate("old"));
    act(() => result.current.templatePage.onTemplateNameChange("Old workspace draft"));
    act(() => result.current.toolbar.onOpenJsonModal());
    rerender({ ...props, workspaceId: "workspace_b", request: vi.fn(async () => ({ templates: [] })) });
    await act(async () => pending.resolve(template("old")));
    expect(result.current.templatePage.isEditingTemplate).toBe(false);
    expect(result.current.templatePage.templateName).toBe("Invoice Template");
    expect(result.current.selectedUploadTemplateId).toBe("");
    expect(result.current.jsonModal.isOpen).toBe(false);
  });

  it.each(["select", "draft"])("keeps the latest %s action when older details arrive", async (action) => {
    const pending = deferred();

    const request = vi.fn(async (path) => {
      if (path === "/templates") return { templates: [template("old"), template("new")] };

      if (path === "/templates/old") return pending.promise;

      return template("new");
    });

    const { result } = renderHook(useTemplateController, { initialProps: propsFor(request) });
    await waitFor(() => expect(result.current.templates).toHaveLength(2));
    act(() => result.current.contextList.onSelectTemplate("old"));
    await act(async () => {
      if (action === "select") result.current.contextList.onSelectTemplate("new");
      else result.current.toolbar.onCreateTemplate({ empty: true });
    });
    await act(async () => pending.resolve(template("old")));
    expect(result.current.templatePage.templateName).toBe(action === "select" ? "new" : "");
  });

  it("does not restore a newly created template into another workspace", async () => {
    const pending = deferred();
    const request = vi.fn(async (_path, options) => (options.method === "POST" ? pending.promise : { templates: [] }));
    const props = propsFor(request);
    const { result, rerender } = renderHook(useTemplateController, { initialProps: props });
    let saving;
    act(() => {
      saving = result.current.templatePage.onSaveTemplate();
    });
    rerender({ ...props, workspaceId: "workspace_b", request: vi.fn(async () => ({ templates: [] })) });
    await act(async () => {
      pending.resolve({ template_id: "old" });
      await saving;
    });
    expect(result.current.templatePage.isEditingTemplate).toBe(false);
    expect(result.current.selectedUploadTemplateId).toBe("");
    expect(props.showActionToast).not.toHaveBeenCalled();
  });
});

describe("template save settlement", () => {
  function edit(result, editor) {
    if (editor === "fields") {
      act(() => result.current.templatePage.onTemplateNameChange("Renamed"));

      return result.current.templatePage.onSaveTemplate;
    }

    act(() => result.current.toolbar.onOpenJsonModal());
    const payload = JSON.parse(result.current.jsonModal.draft);
    act(() => result.current.jsonModal.onDraftChange(JSON.stringify({ ...payload, name: "Renamed" })));

    return result.current.jsonModal.onSave;
  }

  it.each(["fields", "JSON"])("settles a %s update before the list refresh completes", async (editor) => {
    const refresh = deferred();
    let saved = false;

    const request = vi.fn(async (_path, options) => {
      if (options.method === "PATCH") {
        saved = true;

        return { template_id: "invoice", name: "Response name" };
      }

      if (saved) return refresh.promise;

      const savedTemplate = template("invoice");
      savedTemplate.fields[0].description = "Amount due";

      return savedTemplate;
    });

    const props = { ...propsFor(request), routeTemplateId: "invoice", onTemplateNavigation: vi.fn() };
    const { result } = renderHook(useTemplateController, { initialProps: props });
    await waitFor(() => expect(result.current.navigation.load.status).toBe("ready"));
    const save = edit(result, editor);
    let saving;
    await act(async () => {
      saving = save();
    });

    expect(request).toHaveBeenCalledWith(
      "/templates/invoice",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: "Renamed" }) }),
    );
    expect(result.current.templatePage.templateName).toBe("Renamed");
    expect(result.current.templatePage.isEditedTemplateDirty).toBe(false);
    expect(result.current.templatePage.isSavingTemplate).toBe(true);
    expect(result.current.jsonModal.isOpen).toBe(false);
    expect(props.showActionToast).toHaveBeenCalledWith("template.save", "success", { targetName: "Renamed" });

    if (editor === "JSON") {
      expect(props.onTemplateNavigation).toHaveBeenCalledWith("invoice", { replace: true, force: true });
    } else {
      expect(props.onTemplateNavigation).not.toHaveBeenCalled();
    }

    await act(async () => {
      refresh.resolve({});
      await saving;
    });
    expect(result.current.templatePage.isSavingTemplate).toBe(false);
  });

  it.each(["fields", "JSON"])("reports a %s save failure in its own editor", async (editor) => {
    const failure = new Error("offline");

    const request = vi.fn(async (_path, options) => {
      if (options.method === "POST") throw failure;

      return {};
    });

    const props = propsFor(request);
    const { result } = renderHook(useTemplateController, { initialProps: props });
    const save = edit(result, editor);
    await act(save);

    if (editor === "JSON") {
      expect(result.current.jsonModal.isOpen).toBe(true);
      expect(JSON.parse(result.current.jsonModal.draft).name).toBe("Renamed");
      expect(result.current.jsonModal.error).toBe("Couldn't save the template. Try again.");
      expect(props.showActionToast).not.toHaveBeenCalled();
    } else {
      expect(result.current.templatePage.templateName).toBe("Renamed");
      expect(props.showActionToast).toHaveBeenCalledWith("template.save", "failure", { error: failure });
    }
  });
});

describe("template deletion", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("names the template and keeps the assistant open when the confirmation is cancelled", async () => {
    const internal = { ...template("t_internal"), name: "Invoice Pack" };
    const request = vi.fn(async (path) => (path === "/templates" ? { templates: [internal] } : internal));
    const props = propsFor(request);
    const { result } = renderHook(useTemplateController, { initialProps: props });
    await waitFor(() => expect(result.current.templates).toHaveLength(1));
    act(() => result.current.contextList.onSelectTemplate("t_internal"));
    await waitFor(() => expect(result.current.templatePage.isEditingTemplate).toBe(true));
    act(() => result.current.templatePage.onOpenAssistant());
    expect(result.current.templatePage.assistant.isOpen).toBe(true);
    const deleting = result.current.toolbar.onDeleteTemplate();
    const dialog = await screen.findByRole("alertdialog", { name: 'Delete "Invoice Pack"?' });
    expect(dialog.textContent).not.toContain("t_internal");
    await answerDialog("Cancel");
    await act(() => deleting);
    expect(result.current.templatePage.assistant.isOpen).toBe(true);
    expect(request.mock.calls.some(([, options]) => options?.method === "DELETE")).toBe(false);
  });

  it("cancels the assistant only after the deletion is confirmed", async () => {
    const request = vi.fn(async (path, options) => {
      if (options?.method === "DELETE") return {};

      return path === "/templates" ? { templates: [template("t_internal")] } : template("t_internal");
    });

    const props = propsFor(request);
    const { result } = renderHook(useTemplateController, { initialProps: props });
    await waitFor(() => expect(result.current.templates).toHaveLength(1));
    act(() => result.current.contextList.onSelectTemplate("t_internal"));
    await waitFor(() => expect(result.current.templatePage.isEditingTemplate).toBe(true));
    act(() => result.current.templatePage.onOpenAssistant());
    const deleting = result.current.toolbar.onDeleteTemplate();
    expect(result.current.templatePage.assistant.isOpen).toBe(true);
    await answerDialog("Delete template");
    await act(() => deleting);

    expect(request.mock.calls.some(([, options]) => options?.method === "DELETE")).toBe(true);
    expect(result.current.templatePage.assistant.isOpen).toBe(false);
  });
});

describe("palette draft intent", () => {
  const saved = {
    id: "tpl",
    name: "Invoice",
    description: "Invoices",
    current_version: 2,
    tags: [],
    fields: [{ name: "Total", description: "Amount due", data_type: "number" }],
  };

  const draft = {
    name: "Invoice",
    description: "Invoices",
    fields: [
      { id: "total", name: "Total", description: "Amount due", data_type: "number" },
      { id: "vat_number", name: "VAT number", description: "Supplier VAT number", data_type: "string" },
    ],
  };

  const request = () =>
    vi.fn(async (path) => (path === "/templates/tpl" ? structuredClone(saved) : { templates: [template("tpl")] }));

  it("applies the draft as unsaved edits once the template opens", async () => {
    const props = { ...propsFor(request()), activePage: "documents", routeTemplateId: undefined };
    const { result, rerender } = renderHook(useTemplateController, { initialProps: props });
    // The palette prepares the draft once navigation is under way; the Template is still loading.
    rerender({ ...props, activePage: "templates", routeTemplateId: "tpl" });
    act(() => result.current.actions.prepareDraft({ templateId: "tpl", draft }));
    await waitFor(() => expect(result.current.templatePage.templateFields).toEqual(draft.fields));
    expect(result.current.toolbar.selectedTemplateId).toBe("tpl");
    expect(result.current.navigation.hasUnsavedChanges).toBe(true);
    expect(props.showActionToast).toHaveBeenCalledWith("template.applyDraft", "success", { targetName: "Invoice" });
  });

  it("asks before replacing unsaved edits on the open template", async () => {
    const props = { ...propsFor(request()), routeTemplateId: "tpl" };
    const { result } = renderHook(useTemplateController, { initialProps: props });
    await waitFor(() => expect(result.current.navigation.load.status).toBe("ready"));
    act(() => result.current.templatePage.onTemplateNameChange("Invoice (edited)"));
    act(() => result.current.actions.prepareDraft({ templateId: "tpl", draft }));
    await answerDialog("Keep editing");
    expect(result.current.templatePage.templateName).toBe("Invoice (edited)");
    act(() => result.current.actions.prepareDraft({ templateId: "tpl", draft }));
    await answerDialog("Discard");
    expect(result.current.templatePage.templateFields).toEqual(draft.fields);
  });

  const savedById = (id) => ({ ...structuredClone(saved), id, name: `Template ${id}` });

  const routedRequest = () =>
    vi.fn(async (path) =>
      path.startsWith("/templates/") ? savedById(path.slice("/templates/".length)) : { templates: [template("y")] },
    );

  it("applies a draft prepared with the navigation to its template, after edits elsewhere were discarded", async () => {
    const props = { ...propsFor(routedRequest()), routeTemplateId: "y" };
    const { result, rerender } = renderHook(useTemplateController, { initialProps: props });
    await waitFor(() => expect(result.current.navigation.load.status).toBe("ready"));
    act(() => result.current.templatePage.onTemplateNameChange("Template y (edited)"));
    // "Discard" was chosen: the route moves to x and the draft is prepared in the same update.
    act(() => {
      rerender({ ...props, routeTemplateId: "x" });
      result.current.actions.prepareDraft({ templateId: "x", draft });
    });
    await waitFor(() => expect(result.current.templatePage.templateFields).toEqual(draft.fields));
    expect(result.current.toolbar.selectedTemplateId).toBe("x");
    expect(props.showActionToast).toHaveBeenCalledWith("template.applyDraft", "success", { targetName: "Invoice" });
  });

  it("drops a draft whose navigation never happened, so a later visit opens the saved template", async () => {
    const props = { ...propsFor(routedRequest()), routeTemplateId: "y" };
    const { result, rerender } = renderHook(useTemplateController, { initialProps: props });
    await waitFor(() => expect(result.current.navigation.load.status).toBe("ready"));
    act(() => result.current.templatePage.onTemplateNameChange("Template y (edited)"));
    // Prepared on y for x, but the route stays on y ("Keep editing").
    act(() => result.current.actions.prepareDraft({ templateId: "x", draft }));
    expect(result.current.templatePage.templateName).toBe("Template y (edited)");

    act(() => result.current.templatePage.onTemplateNameChange("Template y"));
    rerender({ ...props, routeTemplateId: "x" });
    await waitFor(() => expect(result.current.toolbar.selectedTemplateId).toBe("x"));
    await waitFor(() => expect(result.current.navigation.load.status).toBe("ready"));
    expect(result.current.templatePage.templateName).toBe("Template x");
    expect(result.current.templatePage.templateFields.map((field) => field.name)).toEqual(["Total"]);
    expect(props.showActionToast).not.toHaveBeenCalledWith("template.applyDraft", "success", expect.anything());
  });

  it("drops the draft when you go somewhere else instead", async () => {
    const props = { ...propsFor(routedRequest()), routeTemplateId: "y" };
    const { result, rerender } = renderHook(useTemplateController, { initialProps: props });
    await waitFor(() => expect(result.current.navigation.load.status).toBe("ready"));
    act(() => result.current.actions.prepareDraft({ templateId: "x", draft }));
    rerender({ ...props, routeTemplateId: "z" });
    await waitFor(() => expect(result.current.toolbar.selectedTemplateId).toBe("z"));
    rerender({ ...props, routeTemplateId: "x" });
    await waitFor(() => expect(result.current.toolbar.selectedTemplateId).toBe("x"));
    expect(result.current.templatePage.templateName).toBe("Template x");
    expect(result.current.templatePage.templateFields.map((field) => field.name)).toEqual(["Total"]);
    expect(props.showActionToast).not.toHaveBeenCalledWith("template.applyDraft", "success", expect.anything());
  });
});
