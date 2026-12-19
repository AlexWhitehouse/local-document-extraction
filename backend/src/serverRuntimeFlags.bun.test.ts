import { expect, test } from "bun:test";
import { codeGenerationFromStrings, serverRuntimeFlags } from "./serverRuntimeFlags";

test("reports the code-generation level from the last flag", () => {
  expect(codeGenerationFromStrings(["--no-env-file"])).toBe("allowed");
  expect(codeGenerationFromStrings(["--disallow-code-generation-from-strings"])).toBe("disallowed");
  expect(codeGenerationFromStrings(serverRuntimeFlags)).toBe("strict");
  expect(codeGenerationFromStrings([...serverRuntimeFlags, "--disallow-code-generation-from-strings"])).toBe("disallowed");
});
