import { describe, expect, it } from "bun:test";

import { unmetAccountPasswordRequirements } from "../../../shared/accountPasswordPolicy";

describe("Account password policy", () => {
  it("reports all unmet requirements for a weak account password", () => {
    expect(unmetAccountPasswordRequirements("short").map((rule) => rule.id)).toEqual(["min_length", "uppercase", "number", "special"]);
  });

  it("accepts an account password that satisfies the full policy", () => {
    expect(unmetAccountPasswordRequirements("Strong1!")).toEqual([]);
  });

  it("treats any non-alphanumeric character as the special-character requirement", () => {
    expect(unmetAccountPasswordRequirements("Strong1 ")).toEqual([]);
  });
});
