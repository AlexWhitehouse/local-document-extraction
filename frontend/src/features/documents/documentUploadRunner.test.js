import { describe, expect, it, vi } from "vitest";
import { createDocumentUploadRunner } from "./documentUploadRunner";

const capacityError = () => Object.assign(new Error("full"), { code: "local_submission_capacity_unavailable" });

function setup(concurrency = 1) {
  const runner = createDocumentUploadRunner(concurrency);
  const scope = { sessionActive: true, contextCurrent: true };
  const submitDocument = vi.fn(async () => ({ job_id: "queued" }));

  const batch = {
    requests: { submitDocument },
    isSessionActive: () => scope.sessionActive,
    isCurrentContext: () => scope.contextCurrent,
    entries: ["first", "second"].map((id) => ({ id, file: new File([id], `${id}.pdf`, { type: "application/pdf" }) })),
    onStart: vi.fn(),
    onProgress: vi.fn(),
    onEntryAccepted: vi.fn(),
    onAccessDenied: vi.fn(),
    onComplete: vi.fn(),
    onFinish: vi.fn(),
  };

  return { runner, scope, submitDocument, batch };
}

describe("Document upload runner", () => {
  it("admits at most four entries and refills a slot as soon as it clears", async () => {
    const { runner, batch, submitDocument } = setup(10);
    batch.entries = Array.from({ length: 6 }, (_, id) => ({ id, file: new File([String(id)], `${id}.pdf`) }));
    const pending = [];
    submitDocument.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    const running = runner.run(batch);
    expect(batch.onStart).toHaveBeenCalledOnce();
    expect(submitDocument).toHaveBeenCalledTimes(4);

    pending[1]({ job_id: "second" });
    await Promise.resolve();
    expect(submitDocument).toHaveBeenCalledTimes(5);
    expect(submitDocument.mock.calls[4][0].get("document").name).toBe("4.pdf");

    pending[4]({ job_id: "fifth" });
    await Promise.resolve();
    expect(submitDocument).toHaveBeenCalledTimes(6);

    for (const resolve of pending) resolve({ job_id: "queued" });
    await running;
    expect(batch.onComplete).toHaveBeenCalledWith({ queued: 6, failed: 0 });
    expect(batch.onFinish).toHaveBeenCalledOnce();
  });

  it("builds multipart requests and reports the accepted result and a per-file failure", async () => {
    const { runner, batch, submitDocument } = setup();
    const packet = { packet_id: "packet", status: "queued" };
    batch.templateId = "template";
    batch.templateTags = ["finance"];
    batch.entries[0].pages = [1, 3];
    submitDocument.mockResolvedValueOnce(packet).mockRejectedValueOnce(Object.assign(new Error(), { status: 403 }));

    await runner.run(batch);

    const [[form], [nextForm]] = submitDocument.mock.calls;
    expect([...form.keys()]).toEqual(["template_id", "template_tags", "pages", "document", "options"]);
    expect(form.get("template_id")).toBe("template");
    expect(JSON.parse(form.get("template_tags"))).toEqual(["finance"]);
    expect(JSON.parse(form.get("pages"))).toEqual([1, 3]);
    expect(form.get("document")).toBe(batch.entries[0].file);
    expect(JSON.parse(form.get("options"))).toEqual({ include_confidence: true, include_evidence: true });
    expect(nextForm.has("pages")).toBe(false);
    expect(batch.onEntryAccepted.mock.calls.map((args) => args.slice(0, 2))).toEqual([[batch.entries[0], packet]]);
    expect(batch.onProgress.mock.calls).toEqual([
      ["first", "processing", ""],
      ["first", "success", ""],
      ["second", "processing", ""],
      ["second", "failed", "You don't have permission to do that."],
    ]);
    expect(batch.onAccessDenied).toHaveBeenCalledOnce();
    expect(batch.onComplete).toHaveBeenCalledWith({ queued: 1, failed: 1 });
  });

  it("retries capacity failures after one and two seconds, then moves on", async () => {
    vi.useFakeTimers();
    const { runner, batch, submitDocument } = setup();
    submitDocument.mockRejectedValueOnce(capacityError()).mockRejectedValueOnce(capacityError());
    submitDocument.mockRejectedValueOnce(capacityError());

    const running = runner.run(batch);
    await vi.advanceTimersByTimeAsync(999);
    expect(submitDocument).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(submitDocument).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(submitDocument).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await running;

    const [[first], [retry], [lastRetry], [next]] = submitDocument.mock.calls;
    expect(retry).toBe(first);
    expect(lastRetry).toBe(first);
    expect(next.get("document").name).toBe("second.pdf");
    expect(batch.onProgress.mock.calls).toEqual([
      ["first", "processing", ""],
      ["first", "failed", "Couldn't queue this document. Try again."],
      ["second", "processing", ""],
      ["second", "success", ""],
    ]);
    expect(batch.onComplete).toHaveBeenCalledWith({ queued: 1, failed: 1 });
  });

  it("keeps retrying and admitting through the captured adapter after a Workspace switch", async () => {
    vi.useFakeTimers();
    const { runner, scope, batch, submitDocument } = setup();
    submitDocument.mockRejectedValueOnce(capacityError());
    submitDocument.mockRejectedValueOnce(Object.assign(new Error(), { status: 403 }));

    const running = runner.run(batch);
    await vi.advanceTimersByTimeAsync(0);
    scope.contextCurrent = false;
    batch.requests = { submitDocument: vi.fn() };
    await vi.advanceTimersByTimeAsync(1000);
    await running;

    expect(submitDocument).toHaveBeenCalledTimes(3);
    expect(batch.requests.submitDocument).not.toHaveBeenCalled();
    expect(batch.onProgress.mock.calls).toEqual([["first", "processing", ""]]);
    expect(batch.onEntryAccepted).not.toHaveBeenCalled();
    expect(batch.onAccessDenied).not.toHaveBeenCalled();
    expect(batch.onComplete).not.toHaveBeenCalled();
    expect(batch.onFinish).toHaveBeenCalledOnce();
  });

  it.each(["session end", "explicit cancellation"])("stops a scheduled retry and waiting entries on %s", async (cause) => {
    vi.useFakeTimers();
    const { runner, scope, batch, submitDocument } = setup();
    submitDocument.mockRejectedValueOnce(capacityError());
    const running = runner.run(batch);
    await vi.advanceTimersByTimeAsync(0);

    if (cause === "session end") scope.sessionActive = false;
    else runner.cancelPendingSubmissions();

    await vi.advanceTimersByTimeAsync(1000);
    await running;
    expect(submitDocument).toHaveBeenCalledOnce();
    expect(batch.onProgress.mock.calls).toEqual([["first", "processing", ""]]);
    expect(batch.onEntryAccepted).not.toHaveBeenCalled();
    expect(batch.onComplete).not.toHaveBeenCalled();
    expect(batch.onFinish).toHaveBeenCalledOnce();
  });

  it("runs accepted-entry cleanup if reporting success fails", async () => {
    const { runner, batch } = setup();
    const cleanup = vi.fn();
    batch.entries.pop();
    batch.onEntryAccepted.mockImplementation((_entry, _result, cleanupOnFailure) => cleanupOnFailure(cleanup));
    batch.onProgress.mockImplementationOnce(() => {}).mockImplementationOnce(() => {
      throw new Error("progress callback failed");
    });

    await runner.run(batch);

    expect(cleanup).toHaveBeenCalledOnce();
    expect(batch.onProgress).toHaveBeenLastCalledWith("first", "failed", "Couldn't queue this document. Try again.");
    expect(batch.onComplete).toHaveBeenCalledWith({ queued: 1, failed: 1 });
  });
});
