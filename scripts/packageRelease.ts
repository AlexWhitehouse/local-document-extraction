import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { compareInstallationReleases } from "../backend/src/installationRelease";
import { buildGoBinaries, goBinaries } from "./goBinaries";
import { installPdfium, pdfiumTargets } from "./pdfium";
import { MANAGED_POSTGRES_MAJOR, packageManagedServices, SERVICE_ASSET_MANIFEST } from "./managedServiceAssets";

const root = resolve(import.meta.dir, "..");

const canonicalRoot = await realpath(root);

function gitOutput(...command: string[]) {
  const result = spawnSync("git", command, { cwd: root, encoding: "utf8" });

  if (result.status !== 0) throw new Error(`Could not read Git release metadata using git ${command.join(" ")}`);

  return result.stdout.trim();
}

const args = process.argv.slice(2);

const option = (name: string, fallback: string) => (args.includes(name) ? args[args.indexOf(name) + 1]! : fallback);

const output = resolve(option("--output", join(root, "dist/release")));

const version = option("--version", "development");

if (!/^[A-Za-z0-9_.-]+$/.test(version)) throw new Error("Release version must be a simple tag name.");

const status = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });

if (status.status !== 0) throw new Error("Release packaging requires a Git checkout.");

const dirty = status.stdout.trim().length > 0;

if (version !== "development" && args.includes("--service-platform-current"))
  throw new Error("Versioned releases must include every managed service platform.");

if (version !== "development" && dirty)
  throw new Error(
    "Commit or remove all pending changes before packaging a versioned release. Use the default development version for local installer tests.",
  );

const listing = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
  cwd: root,
  encoding: "utf8",
});

if (listing.status !== 0) throw new Error("Release packaging requires a Git checkout.");

const roots = new Set([
  "package.json",
  "bun.lock",
  "bunfig.toml",
  ".node-version",
  ".env.example",
  ".gitignore",
  ".gitleaksignore",
  "README.md",
  "LICENSE",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "AGENTS.md",
  "CONTEXT-MAP.md",
  "Dockerfile",
  ".dockerignore",
  "eslint.config.mjs",
  "oxlint.config.ts",
  "playwright.config.ts",
]);

const files = [
  ...new Set(
    listing.stdout
      .split("\0")
      .filter(
        (file) =>
          roots.has(file) ||
          /^(backend-go|backend|frontend|shared|scripts|deploy|docs|mkdocs|e2e|postman|\.github)\//.test(file) ||
          file.startsWith("tools/oxlint/anti-slop/"),
      ),
  ),
]
  .filter((file) => !/(^|\/)(node_modules|dist|coverage|\.local|\.git|\.scratch)(\/|$)/.test(file))
  .filter(
    (file) =>
      !/(^|\/)(\.env(\.(?!example$)[^/]*)?|\.vars|\.dev\.vars|.*\.(sqlite|sqlite-wal|sqlite-shm|db|log))$/.test(file),
  );

for (const required of [
  "package.json",
  "bun.lock",
  ".env.example",
  "scripts/install.sh",
  "scripts/installApplication.ts",
  "backend/src/checkConfiguration.ts",
  "backend-go/go.mod",
  "backend-go/internal/pdfwire/contract.json",
  "backend-go/internal/pipeline/usage_receipt.json",
  "backend-go/internal/pipeline/bridge_contract.json",
  ...goBinaries.map(({ commandDirectory }) => `backend-go/${commandDirectory}/main.go`),
  "scripts/buildGo.ts",
  "scripts/goBinaries.ts",
  "scripts/pdfium.ts",
  "oxlint.config.ts",
  "tools/oxlint/anti-slop/index.ts",
  "tools/oxlint/anti-slop/LICENSE",
  "tools/oxlint/anti-slop/UPSTREAM.md",
]) {
  if (!files.includes(required) || !(await Bun.file(join(root, required)).exists())) throw new Error(`Required release file is missing: ${required}`);
}

const staging = await mkdtemp(join(tmpdir(), "document-extraction-release-"));

try {
  for (const file of files) {
    const source = join(root, file);

    if (!(await Bun.file(source).exists())) continue;

    if (!(await lstat(source)).isFile()) throw new Error(`Release entry is not a regular file: ${file}`);

    if (!(await realpath(source)).startsWith(`${canonicalRoot}/`))
      throw new Error(`Release entry escapes the checkout: ${file}`);
    await mkdir(dirname(join(staging, file)), { recursive: true });
    await copyFile(source, join(staging, file));
  }

  for (const { platform, architecture } of pdfiumTargets) {
    const directory = join(staging, "backend-go", "bin", `${platform}-${architecture}`);
    await mkdir(directory, { recursive: true });

    buildGoBinaries(
      join(root, "backend-go"),
      directory,
      (output) => `Could not build ${output} for ${platform}-${architecture}`,
      { GOOS: platform, GOARCH: architecture === "x64" ? "amd64" : architecture },
    );
    await installPdfium(platform, architecture, directory, join(root, "backend-go", "bin", ".cache"));
  }

  const revision = gitOutput("rev-parse", "HEAD");
  let previousTag: string | undefined;

  if (compareInstallationReleases(version, version) === 0) {
    for (const tag of gitOutput("tag", "--list", "v*").split("\n")) {
      if (compareInstallationReleases(tag, version) === -1 &&
          (!previousTag || compareInstallationReleases(tag, previousTag) === 1)) previousTag = tag;
    }
  }

  const release = { version, revision, dirty, postgresMajor: MANAGED_POSTGRES_MAJOR };

  await writeFile(join(staging, "release.json"), `${JSON.stringify(previousTag
    ? { ...release, previousRelease: `${previousTag} (${gitOutput("rev-parse", `refs/tags/${previousTag}^{commit}`)})` }
    : release, null, 2)}\n`);
  await mkdir(output, { recursive: true });

  const checksums = await packageManagedServices({
    output,
    cache: join(root, ".local/service-downloads"),
    currentOnly: args.includes("--service-platform-current"),
  });

  await writeFile(join(staging, SERVICE_ASSET_MANIFEST), checksums);
  const archive = join(output, "document-extraction.tar.gz");

  const result = spawnSync("tar", ["-czf", archive, "-C", staging, "."], {
    stdio: "inherit",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });

  if (result.status !== 0) throw new Error("Release archive creation failed.");
  const hash = new Bun.CryptoHasher("sha256").update(await readFile(archive)).digest("hex");
  await writeFile(`${archive}.sha256`, `${hash}  document-extraction.tar.gz\n`);
  await copyFile(join(root, "scripts/install.sh"), join(output, "install.sh"));
  console.log(`Release assets: ${output}\nSHA256: ${hash}`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
