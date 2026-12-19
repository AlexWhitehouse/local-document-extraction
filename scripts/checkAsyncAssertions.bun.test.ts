import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import ts from "typescript";
import { findUnawaitedAssertions } from "./checkAsyncAssertions";

const root = resolve(import.meta.dir, "..");

const fixtureFile = resolve(import.meta.dir, "asyncAssertionFixture.test.ts");

function projectOptions(): ts.CompilerOptions {
  const path = resolve(import.meta.dir, "tsconfig.json");

  return ts.parseJsonConfigFileContent(ts.readConfigFile(path, ts.sys.readFile).config, ts.sys, dirname(path)).options;
}

const options = projectOptions();

// Type-checks one in-memory test file against the scripts project's real Bun types.
function unawaitedLines(lines: string[]): number[] {
  const text = ['import { expect, test } from "bun:test";', "", ...lines].join("\n");
  const host = ts.createCompilerHost(options);
  const readSourceFile = host.getSourceFile.bind(host);

  host.getSourceFile = (fileName, languageVersion, onError) =>
    fileName === fixtureFile ? ts.createSourceFile(fileName, text, languageVersion) : readSourceFile(fileName, languageVersion, onError);
  host.fileExists = (fileName) => fileName === fixtureFile || ts.sys.fileExists(fileName);

  const program = ts.createProgram({ rootNames: [fixtureFile], options, host });

  return findUnawaitedAssertions(program, [fixtureFile], root).map((violation) => violation.line - 2);
}

describe("findUnawaitedAssertions", () => {
  test("reports a dropped toThrow on a function that returns a promise", () => {
    expect(
      unawaitedLines([
        "const fail = async () => { throw new Error('no'); };",
        "test('x', async () => {",
        "  expect(fail).toThrow('no');",
        "  expect(async () => fail()).not.toThrowError();",
        "  (expect(() => fail()).toThrow());",
        "});",
      ]),
    ).toEqual([3, 4, 5]);
  });

  test("reports dropped resolves, rejects, poll and void assertions", () => {
    expect(
      unawaitedLines([
        "test('x', async () => {",
        "  expect(Promise.reject(new Error('no'))).rejects.toThrow('no');",
        "  expect(Promise.resolve(1)).resolves.toBe(1);",
        "  expect.poll(() => 1).toBe(1);",
        "  void expect(Promise.resolve(1)).resolves.not.toBe(2);",
        "});",
      ]),
    ).toEqual([2, 3, 4, 5]);
  });

  test("accepts awaited, returned and stored assertions", () => {
    expect(
      unawaitedLines([
        "const fail = async () => { throw new Error('no'); };",
        "test('a', async () => {",
        "  await expect(fail).toThrow('no');",
        "  await expect(Promise.resolve(1)).resolves.toBe(1);",
        "  const pending = expect(Promise.reject(new Error('no'))).rejects.toThrow();",
        "  await Promise.all([pending, expect(fail).rejects.toThrow()]);",
        "});",
        "test('b', () => expect(fail).toThrow());",
        "test('c', () => { return expect(Promise.resolve(1)).resolves.toBe(1); });",
      ]),
    ).toEqual([]);
  });

  test("accepts synchronous assertions", () => {
    expect(
      unawaitedLines([
        "test('x', () => {",
        "  expect(() => { throw new Error('no'); }).toThrow('no');",
        "  expect(() => 1).not.toThrow();",
        "  expect(Promise.resolve(1)).toBeInstanceOf(Promise);",
        "});",
      ]),
    ).toEqual([]);
  });
});
