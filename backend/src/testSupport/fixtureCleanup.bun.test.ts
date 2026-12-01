import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("fixture cleanup waits for the body of a timed-out test", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fixture-cleanup-"));
  const path = join(directory, "timeout.bun.test.ts");
  const fixture = resolve(import.meta.dir, "../testing/fixtureTest.ts");

  try {
    await Bun.write(path, `
      import { fixtureTest, onFixtureTestFinished } from ${JSON.stringify(fixture)};
      fixtureTest("deliberate timeout", async () => {
        onFixtureTestFinished(async () => { console.log("fixture disposed"); });
        await Bun.sleep(150);
        console.log("body settled");
      }, 25);
    `);

    const result = Bun.spawnSync([process.execPath, "--no-env-file", "test", path], {
      stdout: "pipe", stderr: "pipe", timeout: 4_000,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("this test timed out after 25ms");
    expect(result.stdout.toString()).toMatch(/^body settled\nfixture disposed$/m);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
