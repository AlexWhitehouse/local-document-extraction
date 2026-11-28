import { expect, test } from "bun:test";
import { HttpError, httpErrorResponse } from "./http";

test("httpErrorResponse preserves the error status, body, and supplied headers", async () => {
  const error = new HttpError(503, "temporarily_unavailable", "Try again shortly.");
  const headers = new Headers({ "cache-control": "private, no-store", "retry-after": "5" });
  const response = httpErrorResponse(error, headers);

  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("retry-after")).toBe("5");
  expect(await response.json()).toEqual({ error: { code: "temporarily_unavailable", message: "Try again shortly." } });
  expect(httpErrorResponse(error).headers.get("cache-control")).toBeNull();
});
