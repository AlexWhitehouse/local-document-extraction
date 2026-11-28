import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

test("production imports stay within their runtime or shared production contracts", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "architecture-check-"));
  const script = "scripts/generateDependencyGraph.ts";

  try {
    for (const directory of ["backend/src/testing", "frontend/src", "shared", "scripts"]) {
      await mkdir(join(fixture, directory), { recursive: true });
    }

    await copyFile(join(import.meta.dir, "generateDependencyGraph.ts"), join(fixture, script));
    await symlink(join(dirname(import.meta.dir), "node_modules"), join(fixture, "node_modules"));
    await writeFile(join(fixture, "shared/rule.ts"), "export type Rule = string;");
    await writeFile(join(fixture, "backend/src/testing/adapter.ts"), 'export type { Rule } from "../../../shared/rule";');
    await writeFile(join(fixture, "scripts/tool.ts"), 'export type { Rule } from "../shared/rule";');
    const consumer = join(fixture, "frontend/src/product.ts");
    await writeFile(consumer, 'export type { Rule } from "../../shared/rule";');
    await writeFile(join(fixture, "frontend/src/product.test.ts"), 'import "../../backend/src/testing/adapter";');
    const check = () => spawnSync(process.execPath, [script, "--check"], { cwd: fixture, encoding: "utf8" });
    expect(check().status).toBe(0);

    await writeFile(consumer, 'export type { Rule } from "../../scripts/tool";');
    await writeFile(join(fixture, "backend/src/product.ts"), 'import "./testing/adapter";');
    const rejected = check();
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("backend/src/product.ts -> backend/src/testing/adapter.ts");
    expect(rejected.stderr).toContain("frontend/src/product.ts -> scripts/tool.ts");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
