import { spawnSync } from "node:child_process";
import { join } from "node:path";

export const goBinaries = [
  { output: "document-extraction", commandDirectory: "cmd/document-extraction" },
  { output: "document-extraction-pdf", commandDirectory: "cmd/pdf-worker" },
] as const;

export function buildGoBinaries(
  sourceDirectory: string,
  destination: string,
  failureMessage: (output: string) => string,
  target?: { GOOS: string; GOARCH: string },
) {
  for (const { output, commandDirectory } of goBinaries) {
    const result = spawnSync("go", ["build", "-trimpath", "-o", join(destination, output), `./${commandDirectory}`], {
      cwd: sourceDirectory,
      stdio: "inherit",
      env: { ...process.env, CGO_ENABLED: "0", ...target },
    });

    if (result.error || result.status !== 0) throw new Error(failureMessage(output));
  }
}
