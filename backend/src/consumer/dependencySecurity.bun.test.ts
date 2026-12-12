import { parseJson } from "../../../shared/json";
import { jsonObject, jsonText } from "../testing/jsonFixture";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "bun:test";

const require = createRequire(import.meta.url);

describe("security-sensitive parser dependencies", () => {
  it("ships no JavaScript PDF parser; PDFium in isolated workers is the only PDF engine", () => {
    const manifest = jsonObject(parseJson(readFileSync(new URL("../../package.json", import.meta.url), "utf8")));
    const dependencies = jsonObject(manifest.dependencies);

    for (const parser of ["pdfjs-dist", "pdf-lib"]) expect(dependencies[parser]).toBeUndefined();
  });

  it("uses a UUID release containing the buffer-bounds fix", () => {
    const excelJsPackagePath = require.resolve("exceljs/package.json");
    const excelJsRequire = createRequire(excelJsPackagePath);
    const packagePath = excelJsRequire.resolve("uuid/package.json");

    const packageMetadata = jsonObject(parseJson(readFileSync(packagePath, "utf8")));

    expect(Bun.semver.order(jsonText(packageMetadata.version), "11.1.1")).toBeGreaterThanOrEqual(0);
  });
});
