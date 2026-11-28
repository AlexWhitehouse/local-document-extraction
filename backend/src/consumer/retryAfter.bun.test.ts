import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { retryAfterDelayMs } from "./modelGateway";

const fixture: { now: string; cases: Array<{ header: string; expected_ms: number | null }> } = JSON.parse(
  readFileSync(join(import.meta.dir, "../../../backend-go/internal/pipeline/testdata/retry_after.json"), "utf8"),
);

test.each(fixture.cases)("Retry-After %p matches the Go transport", ({ header, expected_ms }) => {
  expect(retryAfterDelayMs(header, Date.parse(fixture.now))).toBe(expected_ms);
});
