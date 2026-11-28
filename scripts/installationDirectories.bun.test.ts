import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInstallationDirectories } from "./installationDirectories";

test("missing destinations follow the filesystem's case and Unicode rules", async () => {
  const base = await mkdtemp(join(tmpdir(), "installer-spelling-"));

  try {
    await mkdir(join(base, "Café-probe"));
    const originalEntries = await readdir(base);
    const alternate = await stat(join(base, "CAFE\u0301-probe")).catch(() => null);

    const paths = {
      root: join(base, "app"),
      configDirectory: join(base, "Café-new"),
      state: join(base, "CAFE\u0301-new", "nested"),
      source: join(base, "staging", "source"),
    };

    const checked = resolveInstallationDirectories(paths);

    if (alternate?.ino === (await stat(join(base, "Café-probe"))).ino) {
      await expect(checked).rejects.toThrow("non-overlapping");
    } else {
      expect((await checked).state).toBe(join(await realpath(base), "CAFE\u0301-new", "nested"));
    }

    expect(await readdir(base)).toEqual(originalEntries);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("long missing protected paths leave unrelated destinations available", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "installer-length-")));

  try {
    let source = base;

    while (source.length + 101 < 1_000) source = join(source, "a".repeat(100));
    source = join(source, "b".repeat(1_000 - source.length - 1));
    const paths = { root: join(base, "app"), configDirectory: join(base, "config"), state: join(base, "state"), source };
    expect(await resolveInstallationDirectories(paths)).toEqual({
      root: paths.root,
      configDirectory: paths.configDirectory,
      state: paths.state,
    });
    expect(await readdir(base)).toEqual([]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
