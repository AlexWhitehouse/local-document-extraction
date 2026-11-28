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

test("production value exports need an importer outside their module", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "architecture-exports-"));
  const script = "scripts/generateDependencyGraph.ts";

  try {
    for (const directory of ["frontend/src", "shared", "scripts"]) {
      await mkdir(join(fixture, directory), { recursive: true });
    }

    await copyFile(join(import.meta.dir, "generateDependencyGraph.ts"), join(fixture, script));
    await symlink(join(dirname(import.meta.dir), "node_modules"), join(fixture, "node_modules"));
    const rules = join(fixture, "shared/rules.ts");
    await writeFile(
      rules,
      [
        "export type Rule = string;",
        "export const used = 1;",
        "export function testedOnly(): Rule { return local(); }",
        "export function local(): Rule { return 'x'; }",
      ].join("\n"),
    );
    await writeFile(join(fixture, "shared/rules.test.ts"), 'import { testedOnly } from "./rules"; testedOnly();');
    await writeFile(join(fixture, "frontend/src/page.ts"), 'import { used } from "../../shared/rules"; export default used;');
    await writeFile(join(fixture, "frontend/src/main.ts"), 'void import("./page");');
    const check = () => spawnSync(process.execPath, [script, "--check"], { cwd: fixture, encoding: "utf8" });

    const rejected = check();
    expect(rejected.status).toBe(1);
    expect(rejected.stderr.trim().split("\n")).toEqual(["Unused export: shared/rules.ts:4 local"]);

    await writeFile(rules, (await Bun.file(rules).text()).replace("export function local", "function local"));
    expect(check().status).toBe(0);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("export usage follows barrels, quoted names, nested JSDoc types and destructuring", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "architecture-export-forms-"));
  const script = "scripts/generateDependencyGraph.ts";

  try {
    for (const directory of ["shared", "scripts", "backend/src/testing"]) await mkdir(join(fixture, directory), { recursive: true });

    await copyFile(join(import.meta.dir, "generateDependencyGraph.ts"), join(fixture, script));
    await symlink(join(dirname(import.meta.dir), "node_modules"), join(fixture, "node_modules"));
    await writeFile(
      join(fixture, "shared/source.ts"),
      [
        "type Options = { flag: boolean };",
        "const original = 1;",
        "export { Options, original as \"named\" };",
        "export const viaBarrel = 1;",
        "export const unreached = 2;",
        "export class Service { static Nested = { value: 1 } }",
        "export const { hidden } = { hidden: 1 };",
        "export * as everything from \"./other\";",
      ].join("\n"),
    );
    await writeFile(join(fixture, "shared/other.ts"), "export const other = 1;");
    await writeFile(join(fixture, "backend/src/testing/barrel.ts"), 'export * from "../../../shared/source";');
    await writeFile(
      join(fixture, "shared/use.test.ts"),
      [
        'import { "named" as named } from "./source";',
        'import { viaBarrel } from "../backend/src/testing/barrel";',
        '/** @type {import("./source").Service.Nested} */',
        "const nested = null;",
        'import { other } from "./other";',
        "void [named, viaBarrel, nested, other];",
      ].join("\n"),
    );

    const run = () => spawnSync(process.execPath, [script, "--check"], { cwd: fixture, encoding: "utf8" });
    const rejected = run();
    expect(rejected.status).toBe(1);
    expect(rejected.stderr.trim().split("\n").sort()).toEqual([
      "Unused export: shared/source.ts:5 unreached",
      "Unused export: shared/source.ts:7 hidden",
      "Unused export: shared/source.ts:8 everything",
    ]);

    await writeFile(join(fixture, "shared/barrel.ts"), 'export * from "./other";');
    expect(run().stderr).toContain("Barrel re-export: shared/barrel.ts -> shared/other.ts");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("only a composition parent imports a protocol entry point", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "architecture-entry-"));
  const script = "scripts/generateDependencyGraph.ts";

  try {
    for (const directory of ["backend/src", "scripts"]) await mkdir(join(fixture, directory), { recursive: true });

    await copyFile(join(import.meta.dir, "generateDependencyGraph.ts"), join(fixture, script));
    await symlink(join(dirname(import.meta.dir), "node_modules"), join(fixture, "node_modules"));
    await writeFile(join(fixture, "backend/src/localApplication.ts"), "void 0;");
    await writeFile(join(fixture, "backend/src/server.ts"), 'import "./localApplication";');
    const run = () => spawnSync(process.execPath, [script, "--check"], { cwd: fixture, encoding: "utf8" });
    expect(run().status).toBe(0);

    await writeFile(join(fixture, "backend/src/feature.ts"), 'import "./localApplication";');
    expect(run().stderr.trim()).toBe("Entry point import: backend/src/feature.ts -> backend/src/localApplication.ts");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
