import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { Glob } from "bun";

/**
 * Agents navigate by the paths in the guides, context maps and ADRs. Relative Markdown links and
 * backticked repository paths there must name files that exist. Release notes are historical records
 * and keep the paths of their time; vendored and generated Markdown is out of scope.
 */
const GUIDES = /^([A-Z-]+\.md|(backend|frontend)\/(CONTEXT|README)\.md|backend-go\/README\.md|(backend\/)?docs\/(?!releases\/).+\.md)$/;

const LINK = /\]\(([^)#\s]+)(?:#[^)]*)?\)/g;

const REPOSITORY_PATH = /`((?:backend|frontend|shared|scripts|backend-go|e2e|tools|docs)\/[\w./-]+\.\w+)`/g;

// Placeholders such as vX.Y.Z describe a pattern rather than a file.
const PLACEHOLDER = /[A-Z]\.[A-Z]|<|\*/;

export function findMissingDocumentationPaths(file: string, text: string, exists: (path: string) => boolean): string[] {
  const directory = dirname(file);
  const missing: string[] = [];

  for (const [index, line] of text.split("\n").entries()) {
    for (const [, target] of line.matchAll(LINK)) {
      if (!target || /^[a-z][a-z+.-]*:/i.test(target) || target.startsWith("/") || PLACEHOLDER.test(target)) continue;

      if (!exists(normalize(join(directory, target)))) missing.push(`${file}:${index + 1} ${target}`);
    }

    for (const [, path] of line.matchAll(REPOSITORY_PATH)) {
      if (!path || PLACEHOLDER.test(path)) continue;

      if (!exists(path) && !exists(normalize(join(directory, path)))) missing.push(`${file}:${index + 1} ${path}`);
    }
  }

  return missing;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");

  // A release archive has no Git metadata, so it lists the Markdown files on disk instead.
  const listed = existsSync(join(root, ".git"))
    ? execFileSync("git", ["ls-files", "*.md"], { cwd: root, encoding: "utf8" }).split("\n")
    : [...new Glob("**/*.md").scanSync({ cwd: root })];

  const files = listed.filter((file) => GUIDES.test(file));

  const missing = files.flatMap((file) =>
    findMissingDocumentationPaths(file, readFileSync(join(root, file), "utf8"), (path) => existsSync(join(root, path))),
  );

  for (const message of missing) console.error(`Missing documentation path: ${message}`);

  if (missing.length) process.exit(1);
  console.log(`Documentation paths checked in ${files.length} files.`);
}
