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

const exportReport = process.argv.includes("--exports");

const dependencies = new Map<string, Set<string>>();

const violations = new Set<string>();

/** Production exports by file, with the line that declares each name. */
const exportedNames = new Map<string, Map<string, number>>();

/** Names other modules import from each file; "*" when a reference can reach every export. */
const importedNames = new Map<string, Set<string>>();

/** `export * from` edges, so names imported through a barrel reach the module that declares them. */
const starReExports = new Map<string, Set<string>>();

/** For the export report: the modules that reference each name of each file. */
const importers = new Map<string, Map<string, Set<string>>>();

/** For the export report: barrel -> source -> source name -> names the barrel re-exports it as. */
const namedReExports = new Map<string, Map<string, Map<string, Set<string>>>>();

/** Protocol entry points compose features (ADR 0001); only their composition parent imports them. */
const compositionParents = new Map([
  ["backend/src/server.ts", []],
  ["backend/src/localApplication.ts", ["backend/src/server.ts"]],
  ["backend/src/mcp/server.ts", ["backend/src/localApplication.ts"]],
  ["frontend/src/main.jsx", []],
  ["frontend/src/ApplicationBootstrap.jsx", ["frontend/src/main.jsx"]],
  ["frontend/src/App.jsx", ["frontend/src/ApplicationBootstrap.jsx"]],
]);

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

    const targetLayer = productionLayer(to);

    if (layer && targetLayer !== layer && targetLayer !== "shared") {
      violations.add(`Cross-layer dependency: ${from} -> ${to}`);
    }

    const parents = compositionParents.get(to);

    if (layer && kind !== "type" && parents && !parents.includes(from)) {
      violations.add(`Entry point import: ${from} -> ${to}`);
    }

    if (kind !== "type" || (layer && targetLayer)) {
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

  function reference(node: ts.Node | undefined, kind: string, names: string[] = ["*"]): string | undefined {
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
      const to = relative(root, resolved.resolvedFileName);
      const used = importedNames.get(to) ?? new Set<string>();

      const byName = importers.get(to) ?? new Map<string, Set<string>>();

      for (const name of names) {
        used.add(name);
        byName.set(name, (byName.get(name) ?? new Set()).add(from));
      }

      importedNames.set(to, used);
      importers.set(to, byName);
      addEdge(from, to, kind);

      return to;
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
      const names = importClauseNames(clause);

      if (clause?.isTypeOnly || hasTypes) reference(node.moduleSpecifier, "type", names);

      if (!clause?.isTypeOnly && hasValues) reference(node.moduleSpecifier, "import", names);
    } else if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      const named = clause && ts.isNamedExports(clause) ? clause.elements : [];
      const hasTypes = named.some((element) => element.isTypeOnly);
      const hasValues = !hasTypes || named.some((element) => !element.isTypeOnly);
      // A bare `export *` uses only what importers take from the barrel; see propagateStarReExports.
      const names = !clause ? [] : ts.isNamedExports(clause) ? named.map((element) => (element.propertyName ?? element.name).text) : ["*"];

      if (node.isTypeOnly || hasTypes) reference(node.moduleSpecifier, "type", names);

      if (!node.isTypeOnly && hasValues) {
        const target = reference(node.moduleSpecifier, "re-export", names);

        if (target && !clause) starReExports.set(from, (starReExports.get(from) ?? new Set()).add(target));

        if (target && clause) {
          const aliases: [string, string][] = ts.isNamedExports(clause)
            ? named.map((element) => [(element.propertyName ?? element.name).text, element.name.text])
            : [["*", clause.name.text]];

          for (const [source, alias] of aliases) recordReExport(from, target, source, alias);
        }

        // A production barrel hides which module owns a name; import it from that module.
        if (checkOnly && target && !clause && productionLayer(from))
          violations.add(`Barrel re-export: ${from} -> ${target}`);
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      reference(node.argument.literal, "type", node.qualifier ? [rootName(node.qualifier)] : ["*"]);
    } else if (ts.isJSDocImportTag(node)) {
      reference(node.moduleSpecifier, "type", importClauseNames(node.importClause));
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

  if ((checkOnly || exportReport) && productionLayer(from)) exportedNames.set(from, declaredExports(source));
}

function recordReExport(barrel: string, target: string, source: string, alias: string): void {
  const byTarget = namedReExports.get(barrel) ?? new Map<string, Map<string, Set<string>>>();
  const bySource = byTarget.get(target) ?? new Map<string, Set<string>>();

  bySource.set(source, (bySource.get(source) ?? new Set()).add(alias));
  byTarget.set(target, bySource);
  namedReExports.set(barrel, byTarget);
}

function rootName(name: ts.EntityName): string {
  return ts.isIdentifier(name) ? name.text : rootName(name.left);
}

function importClauseNames(clause: ts.ImportClause | undefined): string[] {
  if (!clause) return [];
  const bindings = clause.namedBindings;
  const names = clause.name ? ["default"] : [];

  if (bindings && ts.isNamespaceImport(bindings)) names.push("*");
  else if (bindings) names.push(...bindings.elements.map((element) => (element.propertyName ?? element.name).text));

  return names;
}

function declaredExports(source: ts.SourceFile): Map<string, number> {
  const names = new Map<string, number>();
  const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const add = (name: ts.Identifier | ts.StringLiteral) => names.set(name.text, line(name));

  const addBindings = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) add(name);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) addBindings(element.name);
  };

  // Types are exempt, including a local type later listed in `export { ... }`.
  const localTypes = new Set(
    source.statements.flatMap((statement) =>
      ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) ? [statement.name.text] : [],
    ),
  );

  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement)) {
      names.set("default", line(statement));
      continue;
    }

    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;

      if (!statement.isTypeOnly && clause && ts.isNamespaceExport(clause)) add(clause.name);

      if (!statement.isTypeOnly && clause && ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          const local = statement.moduleSpecifier ? undefined : (element.propertyName ?? element.name).text;

          if (!element.isTypeOnly && !(local && localTypes.has(local))) add(element.name);
        }
      }

      continue;
    }

    // Types document a module's interface, including names used in exported signatures.
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) continue;

    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;

    if (!modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;

    if (modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
      names.set("default", line(statement));
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) addBindings(declaration.name);
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) &&
      statement.name
    ) {
      add(statement.name);
    }
  }

  return names;
}

/** Names taken from a barrel that it does not declare itself come from its `export *` sources. */
function propagateStarReExports(): void {
  let changed = true;

  while (changed) {
    changed = false;

    for (const [barrel, sources] of starReExports) {
      const declared = exportedNames.get(barrel);
      const forwarded = [...(importedNames.get(barrel) ?? [])].filter((name) => name !== "default" && !declared?.has(name));

      for (const target of sources) {
        const used = importedNames.get(target) ?? new Set<string>();

        for (const name of forwarded) {
          if (!used.has(name)) {
            used.add(name);
            changed = true;
          }
        }

        importedNames.set(target, used);
      }
    }
  }
}

type ImporterKind = "production" | "test" | "tooling";

function importerKind(path: string): ImporterKind {
  if (productionLayer(path)) return "production";

  return /^e2e\/|[._](test|spec)\.[cm]?[jt]sx?$|(^|\/)(test|testSupport|testing)\//.test(path) ? "test" : "tooling";
}

/**
 * The kinds of module that reach `name` in `file`. A re-export counts the modules that import the
 * name from the barrel, through any number of barrels, rather than the barrel itself.
 */
function exportImporterKinds(file: string, name: string, seen = new Set<string>()): Set<ImporterKind> {
  const kinds = new Set<ImporterKind>();
  const key = `${file}\0${name}`;

  if (seen.has(key)) return kinds;
  seen.add(key);
  const byName = importers.get(file);

  for (const from of new Set([...(byName?.get(name) ?? []), ...(byName?.get("*") ?? [])])) {
    const forwarded = namedReExports.get(from)?.get(file);
    const aliases = [...(forwarded?.get(name) ?? []), ...(forwarded?.get("*") ?? [])];

    if (!aliases.length) kinds.add(importerKind(from));

    for (const alias of aliases) for (const kind of exportImporterKinds(from, alias, seen)) kinds.add(kind);
  }

  for (const [barrel, sources] of starReExports) {
    if (!sources.has(file) || name === "default" || exportedNames.get(barrel)?.has(name)) continue;

    for (const kind of exportImporterKinds(barrel, name, seen)) kinds.add(kind);
  }

  return kinds;
}

/** Report only: which production value exports only tests, only tooling or nothing imports. */
function printExportReport(): void {
  const categories = new Map<string, string[]>([["production", []], ["test-only", []], ["tooling-only", []], ["unused", []]]);

  for (const [file, names] of exportedNames) {
    for (const [name, line] of names) {
      const kinds = exportImporterKinds(file, name);

      const category = kinds.has("production") ? "production"
        : kinds.has("tooling") ? "tooling-only"
          : kinds.has("test") ? "test-only"
            : "unused";

      categories.get(category)?.push(`${file}:${line} ${name}`);
    }
  }

  for (const [category, exports] of categories) {
    if (category !== "production") for (const entry of exports.sort()) console.log(`${category} ${entry}`);
  }

  console.log(`Exports: ${[...categories].map(([category, exports]) => `${exports.length} ${category}`).join(", ")}.`);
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

  // Local runtime state and private settings never belong in the repository (AGENTS.md).
  if (checkOnly && (/^\.local\//.test(path) || /(^|\/)\.env(\.(?!example$)[^/]+)?$/.test(path))) {
    violations.add(`Local state or secret file in the repository: ${path}`);
  }

  if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path) && ts.sys.fileExists(file)) files.add(file);
}

for (const file of files) scanFile(file);

if (exportReport) {
  printExportReport();
  process.exit(0);
}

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

  propagateStarReExports();

  for (const [file, names] of exportedNames) {
    const used = importedNames.get(file);

    if (used?.has("*")) continue;

    for (const [name, line] of names) {
      if (!used?.has(name)) violations.add(`Unused export: ${file}:${line} ${name}`);
    }
  }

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
