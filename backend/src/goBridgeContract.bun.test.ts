import { expect, test } from "bun:test";
import fixture from "../../backend-go/internal/pipeline/testdata/bridge_messages.json";
import { GO_BRIDGE, goBridgeResponse, goBridgeRunsAfterCancellation, readGoBridgeCallback } from "./goBridgeContract";
import { HttpError } from "./lib/http";

function outcomeOf(read: () => void) {
  try {
    read();

    return "accepted";
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;

    return error.code === "unknown_processor_operation" ? "unknown" : "invalid";
  }
}

test.each(fixture.requests)("Bun classifies the shared $outcome request: $name", ({ operation, body, outcome }) => {
  expect(outcomeOf(() => readGoBridgeCallback(operation, JSON.stringify(body)))).toBe(outcome);
});

test("Bun rejects a callback body that is not JSON", () => {
  expect(outcomeOf(() => readGoBridgeCallback("call/finish", "{\"id\":"))).toBe("invalid");
});

test.each(fixture.responses.filter(({ status }) => status === 200))("Bun only sends the shared $outcome response when accepted: $name", ({ operation, body, outcome }) => {
  expect(outcomeOf(() => goBridgeResponse(operation, body))).toBe(outcome);
});

test("shared rejections use the declared rejection status", () => {
  // Bun builds rejections from typed errors; Go's tests cover malformed rejection bodies.
  for (const { status } of fixture.responses.filter(({ status }) => status !== 200)) expect(status).toBe(GO_BRIDGE.rejectionStatus);
});

test("only receipt settlement runs after cancellation", () => {
  expect(goBridgeRunsAfterCancellation("call/finish")).toBe(true);

  for (const operation of ["next", "call/start", "extract/complete-with-usage", "failure", "route/claim"])
    expect(goBridgeRunsAfterCancellation(operation)).toBe(false);
});

test("Bun replies up to the response limit Go reads", async () => {
  const id = "r".repeat(GO_BRIDGE.limits.responseBytes - JSON.stringify({ id: "" }).length);
  const response = goBridgeResponse("call/start", { id });

  expect((await response.arrayBuffer()).byteLength).toBe(GO_BRIDGE.limits.responseBytes);
  expect(() => goBridgeResponse("call/start", { id: `${id}r` })).toThrow("Processor callback response exceeds its size limit");
});

test("a near-limit result full of markup fits the encoded request limit", () => {
  const { operation, resultPrefix, fill, resultSuffix, resultSlackBytes, receipt } = fixture.nearLimit;
  const size = GO_BRIDGE.limits.resultBytes - resultSlackBytes - resultPrefix.length - resultSuffix.length;
  const result = resultPrefix + fill.repeat(Math.ceil(size / fill.length)).slice(0, size) + resultSuffix;

  expect(result.length).toBe(GO_BRIDGE.limits.resultBytes - resultSlackBytes);
  const text = `{"result":${result},"receipt":${JSON.stringify(receipt)}}`;

  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(GO_BRIDGE.limits.requestBytes);
  expect(outcomeOf(() => readGoBridgeCallback(operation, text))).toBe("accepted");
});
