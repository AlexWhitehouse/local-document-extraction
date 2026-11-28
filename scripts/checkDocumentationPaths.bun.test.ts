import { expect, test } from "bun:test";
import { findMissingDocumentationPaths } from "./checkDocumentationPaths";

test("documentation links and repository paths must exist", () => {
  const existing = new Set(["docs/adr/0001.md", "backend/src/server.ts"]);

  const text = [
    "[ADR](adr/0001.md) and [gone](adr/0009.md) and [site](https://example.com) and [anchor](#top)",
    "See `backend/src/server.ts`, `backend/src/removed.ts` and `docs/releases/vX.Y.Z.md`.",
  ].join("\n");

  expect(findMissingDocumentationPaths("docs/guide.md", text, (path) => existing.has(path))).toEqual([
    "docs/guide.md:1 adr/0009.md",
    "docs/guide.md:2 backend/src/removed.ts",
  ]);
});
