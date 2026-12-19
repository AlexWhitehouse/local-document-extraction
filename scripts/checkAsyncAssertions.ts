import { dirname, relative, resolve } from "node:path";
import ts from "typescript";

/**
 * Finds async test assertions whose promise is dropped. Under Bun 1.5, `.resolves`, `.rejects` and
 * `expect(fn).toThrow()` on a function that returns a promise all return promises, as do Playwright's
 * web-first matchers. An assertion statement that is not awaited or returned either times out or
 * passes without checking anything. Bun's types still declare `toThrow()` as synchronous, so the
 * type checker and lint rules cannot see the missing `await`; this check asks the checker for the
 * subject's return type instead.
 */
export interface AsyncAssertionViolation {
  file: string;
  line: number;
  column: number;
  text: string;
}

const projectConfigs = ["backend/tsconfig.json", "scripts/tsconfig.json", "e2e/tsconfig.json"];

const expectCallText = /\bexpect(?:\.\w+)?\(/;

const throwMatchers = new Set(["toThrow", "toThrowError", "toThrowErrorMatchingSnapshot", "toThrowErrorMatchingInlineSnapshot"]);

function isPromiseLike(type: ts.Type): boolean {
  if (type.isUnion()) return type.types.some(isPromiseLike);

  return type.getProperty("then") !== undefined;
}

// expect(value) and expect.soft(value) or expect.poll(value) in Playwright.
function isExpectCall(node: ts.Expression): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;

  const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.expression : node.expression;

  return ts.isIdentifier(callee) && callee.text === "expect";
}

// The expect(...) call at the root of a matcher chain such as expect(x).not.rejects.toThrow().
function assertionSubject(matcher: ts.PropertyAccessExpression): ts.CallExpression | undefined {
  let target = matcher.expression;

  while (ts.isPropertyAccessExpression(target)) target = target.expression;

  return isExpectCall(target) ? target : undefined;
}

// A dropped promise is a statement on its own or the operand of `void`.
function isDropped(node: ts.Node): boolean {
  let parent = node.parent;

  while (ts.isParenthesizedExpression(parent)) parent = parent.parent;

  return ts.isExpressionStatement(parent) || ts.isVoidExpression(parent);
}

function returnsPromise(checker: ts.TypeChecker, assertion: ts.CallExpression, subject: ts.CallExpression): boolean {
  const signature = checker.getResolvedSignature(assertion);

  if (signature && isPromiseLike(checker.getReturnTypeOfSignature(signature))) return true;

  if (!ts.isPropertyAccessExpression(assertion.expression) || !throwMatchers.has(assertion.expression.name.text)) return false;

  const [value] = subject.arguments;

  if (!value) return false;

  return checker
    .getTypeAtLocation(value)
    .getCallSignatures()
    .some((callSignature) => isPromiseLike(checker.getReturnTypeOfSignature(callSignature)));
}

export function findUnawaitedAssertions(program: ts.Program, files: Iterable<string>, root: string): AsyncAssertionViolation[] {
  const checker = program.getTypeChecker();
  const violations: AsyncAssertionViolation[] = [];

  for (const file of files) {
    const source = program.getSourceFile(file);

    if (!source) continue;

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && isDropped(node)) {
        const subject = assertionSubject(node.expression);

        if (subject && returnsPromise(checker, node, subject)) {
          const start = node.getStart(source);
          const { line, character } = source.getLineAndCharacterOfPosition(start);
          const [firstLine = ""] = node.getText(source).split("\n");

          violations.push({ file: relative(root, file), line: line + 1, column: character + 1, text: firstLine.slice(0, 120) });
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(source);
  }

  return violations;
}

/**
 * Each project's program starts from its files that call `expect`, so files without assertions are
 * parsed only when a test imports them. A shared cache parses files the projects share once.
 */
export function checkAsyncAssertions(root: string, configs: readonly string[] = projectConfigs): AsyncAssertionViolation[] {
  const parsedFiles = new Map<string, ts.SourceFile | undefined>();
  const checkedFiles = new Set<string>();
  const violations: AsyncAssertionViolation[] = [];

  for (const config of configs) {
    const path = resolve(root, config);
    const { config: json, error } = ts.readConfigFile(path, ts.sys.readFile);

    if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));

    const parsed = ts.parseJsonConfigFileContent(json, ts.sys, dirname(path));
    const host = ts.createCompilerHost(parsed.options);
    const readSourceFile = host.getSourceFile.bind(host);

    host.getSourceFile = (fileName, languageVersion, onError) => {
      const key = `${fileName}\0${JSON.stringify(languageVersion)}`;

      if (!parsedFiles.has(key)) parsedFiles.set(key, readSourceFile(fileName, languageVersion, onError));

      return parsedFiles.get(key);
    };

    const files = parsed.fileNames.filter((file) => !checkedFiles.has(file) && expectCallText.test(ts.sys.readFile(file) ?? ""));

    if (files.length === 0) continue;

    for (const file of files) checkedFiles.add(file);

    const program = ts.createProgram({ rootNames: files, options: parsed.options, host });

    violations.push(...findUnawaitedAssertions(program, files, root));
  }

  return violations;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const violations = checkAsyncAssertions(root);

  if (violations.length > 0) {
    for (const v of violations) console.error(`${v.file}:${v.line}:${v.column}: ${v.text}`);

    console.error(`\n${violations.length} async assertion(s) are not awaited. Add \`await\` or return the assertion.`);
    process.exit(1);
  }

  console.log("Async assertion check passed.");
}
