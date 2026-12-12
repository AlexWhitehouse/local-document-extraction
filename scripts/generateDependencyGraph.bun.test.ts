import { expect, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

async function withGraphFixture(
  directories: string[],
  runTest: (fixture: string, check: () => SpawnSyncReturns<string>, report: () => SpawnSyncReturns<string>) => Promise<void>,
) {
  const fixture = await mkdtemp(join(tmpdir(), "architecture-check-"));
  const script = "scripts/generateDependencyGraph.ts";

  try {
    for (const directory of ["scripts", ...directories]) {
      await mkdir(join(fixture, directory), { recursive: true });
    }

    await copyFile(join(import.meta.dir, "generateDependencyGraph.ts"), join(fixture, script));
    await symlink(join(dirname(import.meta.dir), "node_modules"), join(fixture, "node_modules"));
    const run = (flag: string) => spawnSync(process.execPath, [script, flag], { cwd: fixture, encoding: "utf8" });

    await runTest(fixture, () => run("--check"), () => run("--exports"));
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}

test("production imports stay within their runtime or shared production contracts", () =>
  withGraphFixture(["backend/src/testing", "frontend/src", "shared"], async (fixture, check) => {
    await writeFile(join(fixture, "shared/rule.ts"), "export type Rule = string;");
    await writeFile(join(fixture, "backend/src/testing/adapter.ts"), 'export type { Rule } from "../../../shared/rule";');
    await writeFile(join(fixture, "scripts/tool.ts"), 'export type { Rule } from "../shared/rule";');
    const consumer = join(fixture, "frontend/src/product.ts");
    await writeFile(consumer, 'export type { Rule } from "../../shared/rule";');
    await writeFile(join(fixture, "frontend/src/product.test.ts"), 'import "../../backend/src/testing/adapter";');
    expect(check().status).toBe(0);

    await writeFile(consumer, 'export type { Rule } from "../../scripts/tool";');
    await writeFile(join(fixture, "backend/src/product.ts"), 'import "./testing/adapter";');
    const rejected = check();
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("backend/src/product.ts -> backend/src/testing/adapter.ts");
    expect(rejected.stderr).toContain("frontend/src/product.ts -> scripts/tool.ts");
  }),
);

test("production value exports need an importer outside their module", () =>
  withGraphFixture(["frontend/src", "shared"], async (fixture, check) => {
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
    const rejected = check();
    expect(rejected.status).toBe(1);
    expect(rejected.stderr.trim().split("\n")).toEqual(["Unused export: shared/rules.ts:4 local"]);

    await writeFile(rules, (await Bun.file(rules).text()).replace("export function local", "function local"));
    expect(check().status).toBe(0);
  }),
);

test("export usage follows barrels, quoted names, nested JSDoc types and destructuring", () =>
  withGraphFixture(["shared", "backend/src/testing"], async (fixture, check) => {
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

    const rejected = check();
    expect(rejected.status).toBe(1);
    expect(rejected.stderr.trim().split("\n").sort()).toEqual([
      "Unused export: shared/source.ts:5 unreached",
      "Unused export: shared/source.ts:7 hidden",
      "Unused export: shared/source.ts:8 everything",
    ]);

    await writeFile(join(fixture, "shared/barrel.ts"), 'export * from "./other";');
    expect(check().stderr).toContain("Barrel re-export: shared/barrel.ts -> shared/other.ts");
  }),
);

test("only a composition parent imports a protocol entry point", () =>
  withGraphFixture(["backend/src"], async (fixture, check) => {
    await writeFile(join(fixture, "backend/src/localApplication.ts"), "void 0;");
    await writeFile(join(fixture, "backend/src/server.ts"), 'import "./localApplication";');
    expect(check().status).toBe(0);

    await writeFile(join(fixture, "backend/src/feature.ts"), 'import "./localApplication";');
    expect(check().stderr.trim()).toBe("Entry point import: backend/src/feature.ts -> backend/src/localApplication.ts");
  }),
);

test("the export report separates production, test-only, tooling-only and unused exports through re-exports", () =>
  withGraphFixture(["backend/src/testing", "frontend/src", "shared"], async (fixture, _check, report) => {
    const files = {
      "shared/values.ts": [
        "export const inProduction = 1;",
        "export const inTests = 2;",
        "export function inTooling() {}",
        "export const inTestsAndTooling = 3;",
        "export const nowhere = 4;",
        "export const throughRenamedReExport = 5;",
        "export const throughStar = 6;",
        "export const throughProductionReExport = 7;",
      ],
      "shared/grouped.ts": ["export const grouped = 1;"],
      "shared/forward.ts": ['export { throughProductionReExport } from "./values";'],
      // Report limit: a method of a returned object is not a module export.
      "shared/store.ts": ["export function createStore() { return { testedMethod: () => 1 }; }"],
      "frontend/src/page.ts": [
        'import { inProduction } from "../../shared/values";',
        'import { createStore } from "../../shared/store";',
        "export default [inProduction, createStore];",
      ],
      "frontend/src/main.ts": ['void import("./page");'],
      "scripts/tool.ts": ['import { inTooling, inTestsAndTooling } from "../shared/values";', "void [inTooling, inTestsAndTooling];"],
      "backend/src/testing/barrel.ts": [
        'export { throughRenamedReExport as renamed } from "../../../shared/values";',
        'export * from "../../../shared/values";',
        'export * as namespace from "../../../shared/grouped";',
      ],
      "shared/values.test.ts": [
        'import { inTests, inTestsAndTooling } from "./values";',
        'import { renamed, throughStar, namespace } from "../backend/src/testing/barrel";',
        'import { throughProductionReExport } from "./forward";',
        'import { createStore } from "./store";',
        "void [inTests, inTestsAndTooling, renamed, throughStar, namespace, throughProductionReExport, createStore().testedMethod()];",
      ],
    };

    for (const [file, lines] of Object.entries(files)) await writeFile(join(fixture, file), lines.join("\n"));

    const result = report();
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "test-only shared/forward.ts:1 throughProductionReExport",
      "test-only shared/grouped.ts:1 grouped",
      "test-only shared/values.ts:2 inTests",
      "test-only shared/values.ts:6 throughRenamedReExport",
      "test-only shared/values.ts:7 throughStar",
      "test-only shared/values.ts:8 throughProductionReExport",
      "tooling-only shared/values.ts:3 inTooling",
      "tooling-only shared/values.ts:4 inTestsAndTooling",
      "unused shared/values.ts:5 nowhere",
      "Exports: 3 production, 6 test-only, 2 tooling-only, 1 unused.",
    ]);
  }),
);
