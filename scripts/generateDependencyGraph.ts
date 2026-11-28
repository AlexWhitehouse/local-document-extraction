import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dir, "..");

const output = ".scratch/architecture/dependencies.dot";

const files = new Set<string>();

const nodes = new Set<string>();

const edges = new Set<string>();

const unresolved = new Set<string>();

const checkOnly = process.argv.includes("--check");

const dependencies = new Map<string, Set<string>>();

const violations = new Set<string>();

function productionLayer(path: string): string | null {
  if (/\.test\.[cm]?[jt]sx?$/.test(path) || /\/(test|testSupport|testing)\//.test(path)) return null;

  for (const layer of ["shared", "frontend/src", "backend/src"]) {
    if (path.startsWith(layer + "/")) return layer;
  }

  return null;
}

function run(command: string, args: string[], cwd: string): string {
  return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

function addEdge(from: string, to: string, kind: string): void {
  if (checkOnly) {
    const layer = productionLayer(from);

    if (layer === "shared" && !to.startsWith("shared/") ||
        layer === "frontend/src" && to.startsWith("backend/") ||
        layer === "backend/src" && to.startsWith("frontend/")) {
      violations.add(`Cross-layer dependency: ${from} -> ${to}`);
    }

    if (kind !== "type" || (layer && productionLayer(to))) {
      const imports = dependencies.get(from) ?? new Set<string>();
      imports.add(to);
      dependencies.set(from, imports);
    }

    return;
  }

  edges.add(`  ${JSON.stringify(from)} -> ${JSON.stringify(to)} [label=${JSON.stringify(kind)}];`);
}

const resolverOptions: ts.CompilerOptions = { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true };

const resolverCache = ts.createModuleResolutionCache(root, (file) => file, resolverOptions);

function scanFile(file: string): void {
  const from = relative(root, file);
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);

  function reference(node: ts.Node | undefined, kind: string): void {
    if (!node || !ts.isStringLiteralLike(node)) return;

    if (!/^\.{1,2}(\/|$)/.test(node.text)) {
      if (checkOnly && productionLayer(from) === "shared" &&
          (isBuiltin(node.text) || /^(node:|bun:|bun$|react(?:$|\/)|react-dom(?:$|\/)|better-auth(?:$|\/)|@better-auth\/)/.test(node.text))) {
        violations.add(`Host dependency: ${from} -> ${node.text}`);
      }

      return;
    }

    const resolved = ts.resolveModuleName(node.text, file, resolverOptions, ts.sys, resolverCache).resolvedModule;

    if (resolved && files.has(resolved.resolvedFileName)) {
      addEdge(from, relative(root, resolved.resolvedFileName), kind);
    } else if (!resolved && !ts.sys.fileExists(resolve(dirname(file), node.text))) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

      unresolved.add(`${from}:${line} ${node.text}`);
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const named = bindings && ts.isNamedImports(bindings) ? bindings.elements : [];
      const hasTypes = named.some((element) => element.isTypeOnly);
      const hasValues = !hasTypes || clause?.name || named.some((element) => !element.isTypeOnly);

      if (clause?.isTypeOnly || hasTypes) reference(node.moduleSpecifier, "type");

      if (!clause?.isTypeOnly && hasValues) reference(node.moduleSpecifier, "import");
    } else if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      const named = clause && ts.isNamedExports(clause) ? clause.elements : [];
      const hasTypes = named.some((element) => element.isTypeOnly);
      const hasValues = !hasTypes || named.some((element) => !element.isTypeOnly);

      if (node.isTypeOnly || hasTypes) reference(node.moduleSpecifier, "type");

      if (!node.isTypeOnly && hasValues) reference(node.moduleSpecifier, "re-export");
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      reference(node.argument.literal, "type");
    } else if (ts.isJSDocImportTag(node)) {
      reference(node.moduleSpecifier, "type");
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      reference(node.moduleReference.expression, node.isTypeOnly ? "type" : "require");
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;

      if (callee.kind === ts.SyntaxKind.ImportKeyword) reference(node.arguments[0], "dynamic import");

      if (ts.isIdentifier(callee) && callee.text === "require") reference(node.arguments[0], "require");
    }

    // getChildren includes JSDoc nodes that forEachChild skips.
    for (const child of node.getChildren(source)) visit(child);
  }

  nodes.add(from);
  visit(source);
}

function scanGo(): void {
  const cwd = resolve(root, "backend-go");
  const format = '{{.ImportPath}}|{{join .Imports " "}}|{{join .TestImports " "}}|{{join .XTestImports " "}}';
  const packages = run("go", ["list", "-mod=readonly", "-f", format, "./..."], cwd).trim().split("\n");
  const local = new Set(packages.map((line) => line.split("|")[0]));
  const kinds = ["go import", "go test import", "go external test import"];

  for (const line of packages) {
    const [from, ...importsByKind] = line.split("|");

    nodes.add(from);

    for (const [index, imports] of importsByKind.entries()) {
      for (const to of imports.split(" ")) {
        if (local.has(to)) addEdge(from, to, kinds[index]);
      }
    }
  }
}

const sourcePaths = existsSync(resolve(root, ".git"))
  ? run("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], root).split("\0")
  : ts.sys.readDirectory(root, undefined, ["**/node_modules", "**/dist", "**/coverage", "**/.local", "**/.git", "**/.scratch"]);

for (const path of sourcePaths) {
  const file = resolve(root, path);

  if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path) && ts.sys.fileExists(file)) files.add(file);
}

for (const file of files) scanFile(file);

if (checkOnly) {
  const visited = new Set<string>();
  const active = new Set<string>();

  function visitDependencies(file: string): void {
    if (active.has(file)) {
      const chain = [...active];

      violations.add(`Module dependency cycle: ${[...chain.slice(chain.indexOf(file)), file].join(" -> ")}`);

      return;
    }

    if (visited.has(file)) return;
    visited.add(file);
    active.add(file);

    for (const target of dependencies.get(file) ?? []) visitDependencies(target);

    active.delete(file);
  }

  for (const file of dependencies.keys()) visitDependencies(file);

  for (const message of unresolved) violations.add(`Unresolved relative reference: ${message}`);

  for (const message of [...violations].sort()) console.error(message);

  if (!violations.size) console.log("Module dependency checks passed.");
  process.exit(violations.size ? 1 : 0);
}

scanGo();

for (const message of [...unresolved].sort()) console.warn(`Unresolved relative reference ${message}`);

const dot = [
  "digraph dependencies {",
  "  rankdir=LR;",
  ...[...nodes].sort().map((node) => `  ${JSON.stringify(node)};`),
  ...[...edges].sort(),
  "}",
  "",
].join("\n");

mkdirSync(resolve(root, dirname(output)), { recursive: true });

writeFileSync(resolve(root, output), dot);

console.log(`Wrote ${output} (${files.size} JS/TS files, ${nodes.size - files.size} Go packages, ${edges.size} edges).`);
