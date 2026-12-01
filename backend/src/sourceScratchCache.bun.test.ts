import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSourceScratchCache, SOURCE_CACHE_DIRECTORY } from "./sourceScratchCache";

test("scratch eviction and Workspace erasure see entries published by another process", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "shared-source-scratch-"));
  const cacheDirectory = join(stateDirectory, SOURCE_CACHE_DIRECTORY);
  const remembered = createSourceScratchCache(stateDirectory, 8);
  const input = join(stateDirectory, "input");
  const first = { scope: "first-workspace", key: "first" };
  const second = { scope: "second-workspace", key: "second" };
  const third = { scope: "third-workspace", key: "third" };

  try {
    await Bun.write(input, "1234");

    const bytes = async () => {
      const entries = await readdir(cacheDirectory);
      const sizes = await Promise.all(entries.map(async (entry) => (await stat(join(cacheDirectory, entry))).size));

      return sizes.reduce((total, size) => total + size, 0);
    };

    await remembered.remember(first, input, 4);

    const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", `
      import { createSourceScratchCache } from "./sourceScratchCache";
      const [stateDirectory, input] = process.argv.slice(1);
      await Bun.write(input, "1234");
      const cache = createSourceScratchCache(stateDirectory, 8);
      await cache.remember({ scope: "second-workspace", key: "second" }, input, 4);
    `, stateDirectory, join(stateDirectory, "child-input")], { cwd: import.meta.dir, stderr: "inherit" });

    expect(await child.exited).toBe(0);
    const latest = join(stateDirectory, "latest");
    await Bun.write(latest, "5678");
    await remembered.remember(third, latest, 4);
    expect(await bytes()).toBe(8);
    expect(await remembered.pin(first, join(stateDirectory, "first-pin"))).toBe(false);
    expect(await remembered.pin(second, join(stateDirectory, "second-pin"))).toBe(true);

    await remembered.eraseScope(second.scope);
    expect(await bytes()).toBe(4);
    expect(await remembered.pin(second, join(stateDirectory, "erased-pin"))).toBe(false);
    expect(await Bun.file(join(stateDirectory, "second-pin")).text()).toBe("1234");
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("erasure prevents downloads started before cache invalidation from republishing their bytes", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "erased-source-scratch-"));
  const cache = createSourceScratchCache(stateDirectory, 8);
  const input = join(stateDirectory, "input");
  const source = { scope: "workspace", key: "source" };

  try {
    await Bun.write(input, "1234");
    const beforeErasure = cache.revision;
    await cache.remember(source, input, 4);
    await cache.eraseScope(source.scope);
    await cache.remember(source, input, 4, beforeErasure);
    expect(await cache.pin(source, join(stateDirectory, "erased-pin"))).toBe(false);

    const beforeClear = cache.revision;
    await cache.remember(source, input, 4);
    await cache.clear();
    await cache.remember(source, input, 4, beforeClear);
    expect(await cache.pin(source, join(stateDirectory, "cleared-pin"))).toBe(false);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("inserts and eviction on one process do not scan the scratch inventory", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "indexed-source-scratch-"));
  const cache = createSourceScratchCache(stateDirectory, 16);
  const input = join(stateDirectory, "input");

  try {
    await cache.clear();
    await Bun.write(input, "1234");

    for (let i = 0; i < 24; i++) await cache.remember({ scope: "workspace", key: String(i) }, input, 4);

    expect(cache.inventoryScans).toBe(0);
    expect(await readdir(join(stateDirectory, SOURCE_CACHE_DIRECTORY))).toHaveLength(4);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
