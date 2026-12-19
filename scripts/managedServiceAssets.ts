import { copyFile, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { isJsonObject, parseJson } from "../shared/json";
import type { ManagedService } from "../backend/src/localConfiguration";
import { requireSupportedPlatform } from "./pdfium";

const POSTGRES_VERSION = "19.0.0";

export const MANAGED_POSTGRES_MAJOR = Number(POSTGRES_VERSION.split(".")[0]);

const RUSTFS_VERSION = "1.0.7";

const POSTGRES_BASE = "https://github.com/theseus-rs/postgresql-binaries/releases/download";

const RUSTFS_BASE = `https://github.com/rustfs/rustfs/releases/download/${RUSTFS_VERSION}`;

export const SERVICE_ASSET_MANIFEST = "managed-service-checksums.json";

const targets = [
  {
    platform: "darwin", arch: "arm64", postgres: "aarch64-apple-darwin", rustfs: "macos-aarch64",
    postgresHash: "3165a453906bb345f54e189f65db828a76d60e7696191afd26fca6dc73ba51a4",
    transferHashes: {
      "16.16.0": "b7f002d554cd8a916d189e24b8f885d088b7909bb6d2de092f82c10274cb8251",
      "17.12.0": "2f752033b208f9a6a12ef64a9ee23bf19149cff160841980db1e221bf7d24809",
      "18.7.0": "86456c0ed99d2466524eaa074db6580cf7d748b91042e252c83eaca9a9d216e7",
    },
    rustfsHash: "4b8c7cf06c9b1c640bf48efdb92f0ab6857cac2836f591f3642c81d2d2f0813f",
  },
  {
    platform: "linux", arch: "arm64", postgres: "aarch64-unknown-linux-gnu", rustfs: "linux-aarch64-gnu",
    postgresHash: "256ae47d0e9e0e6e22586643e10ed554b54d5679b6f401ef63d09a0fbc3368d2",
    transferHashes: {
      "16.16.0": "05f13472e1da9df11e801fc7b1ad92408ba02fb6af7f7cbaffd346934a5e5b0a",
      "17.12.0": "9b3ca376cbdecb297711f9b09bfe834ae0f7c231042de58b7cb4bb2c0a526301",
      "18.7.0": "6fcf45163aa044fe58597885b0e27c4b1614c53ad088d4d0ebbbfdf5df510eaf",
    },
    rustfsHash: "147ef56079be712a242c4db43866ab269a6441a14214d66bac7ed22ef5db419e",
  },
  {
    platform: "linux", arch: "x64", postgres: "x86_64-unknown-linux-gnu", rustfs: "linux-x86_64-gnu",
    postgresHash: "ec7044fb9e2f1126383a869e463c8028d403d161c6a4a88501f43ca64112b623",
    transferHashes: {
      "16.16.0": "f668fbc685cdcb71d6a82f57035bed7d97b059e2d8a1d3adf317ec36c5e861d2",
      "17.12.0": "af316b6e42266ec0a153bdc9194e0b1b5f12c9ce4f0b13d9a96dfca77d9aaecc",
      "18.7.0": "53ca01952cb581145e4fb16b6b3b675da345a82879f350707b9f65863a0642f4",
    },
    rustfsHash: "4cd2ee55b75f7cb7c935eeb20f8c22f17e1453009cf1af1ff8b42f7986cba201",
  },
] as const;

type Asset = {
  service: ManagedService;
  name: string;
  sha256: string;
  upstream: string;
};

type Target = (typeof targets)[number];

function postgresAsset(target: Target, version: string, sha256: string): Asset {
  const name = `postgresql-${version}-${target.postgres}.tar.gz`;

  return { service: "postgres", name, sha256, upstream: `${POSTGRES_BASE}/${version}/${name}` };
}

function assetsFor(target: Target): Asset[] {
  const rustfs = `rustfs-${target.rustfs}-v${RUSTFS_VERSION}.zip`;

  return [
    postgresAsset(target, POSTGRES_VERSION, target.postgresHash),
    { service: "objects", name: rustfs, sha256: target.rustfsHash, upstream: `${RUSTFS_BASE}/${rustfs}` },
  ];
}

function legacyTransferAssets(target: Target) {
  return Object.entries(target.transferHashes).map(([version, sha256]) => postgresAsset(target, version, sha256));
}

function currentTarget() {
  requireSupportedPlatform(process.platform, process.arch);
  const target = targets.find(({ platform, arch }) => platform === process.platform && arch === process.arch);

  if (!target) throw new Error(`Managed services are unavailable for ${process.platform}-${process.arch}.`);

  return target;
}

async function readDigest(file: string) {
  const hasher = new Bun.CryptoHasher("sha256");

  for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);

  return hasher.digest("hex");
}

async function verify(file: string, sha256: string, name: string) {
  if (await readDigest(file) !== sha256) throw new Error(`Managed service archive checksum mismatch: ${name}`);
}

async function download(url: string, output: string) {
  const result = spawnSync("curl", ["-fsSL", "--retry", "2", "--connect-timeout", "15", "--max-time", "300", url, "-o", output], {
    stdio: "inherit",
  });

  if (result.status !== 0) throw new Error(`Managed service download failed: ${url}`);
}

async function stageUpstream(asset: Asset, destination: string, cache: string) {
  const cached = join(cache, asset.name);

  if (await Bun.file(cached).exists()) {
    await copyFile(cached, destination);
    await verify(destination, asset.sha256, asset.name);
  } else {
    await download(asset.upstream, destination);
    await verify(destination, asset.sha256, asset.name);
    const temporary = await mkdtemp(join(cache, ".download-"));

    try {
      const stagedCacheFile = join(temporary, asset.name);
      await copyFile(destination, stagedCacheFile);
      await rename(stagedCacheFile, cached);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}

export async function packageManagedServices({
  output, cache, currentOnly,
}: { output: string; cache: string; currentOnly: boolean }) {
  const assets = (currentOnly ? [currentTarget()] : targets).flatMap((target) => [...assetsFor(target), ...legacyTransferAssets(target)]);
  const checksums = await stageAssets(assets, output, cache);

  return `${JSON.stringify(checksums, null, 2)}\n`;
}

/**
 * Copies this host's archives for a packaged release next to its application archive: the current PostgreSQL
 * and RustFS, plus, for the installer tests, the previous PostgreSQL major that the major-update test starts from.
 * Each archive comes from `cache` or upstream and must match its pinned SHA-256, so it is byte-identical to the
 * archive that release packaging publishes.
 */
export async function stageHostServiceAssets({
  output, cache, previousPostgresMajor,
}: { output: string; cache: string; previousPostgresMajor: boolean }) {
  const target = currentTarget();
  const previous = `postgresql-${MANAGED_POSTGRES_MAJOR - 1}.`;

  const assets = [
    ...assetsFor(target),
    ...(previousPostgresMajor ? legacyTransferAssets(target).filter(({ name }) => name.startsWith(previous)) : []),
  ];

  if (previousPostgresMajor && assets.length !== 3) throw new Error(`No pinned PostgreSQL ${MANAGED_POSTGRES_MAJOR - 1} archive.`);

  return stageAssets(assets, output, cache);
}

async function stageAssets(assets: Asset[], output: string, cache: string) {
  await mkdir(cache, { recursive: true });
  await mkdir(output, { recursive: true });
  const checksums: Record<string, string> = {};
  const temporary = await mkdtemp(join(output, ".verify-"));

  try {
    for (const asset of assets) {
      const archive = join(temporary, asset.name);
      await stageUpstream(asset, archive, cache);
      checksums[asset.name] = asset.sha256;
    }

    for (const asset of assets) await rename(join(temporary, asset.name), join(output, asset.name));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }

  return checksums;
}

type BinarySource =
  | { developmentCache: string }
  | { manifest: string; assetsDirectory?: string; releaseUrl?: string };

export async function installManagedBinaries(
  services: ManagedService[],
  destination: string,
  source: BinarySource,
) {
  if (!services.length) return;

  for (const asset of assetsFor(currentTarget())) {
    if (services.includes(asset.service)) await installServiceAsset(asset, destination, asset.service, source);
  }
}

export async function installPostgresTransferTools(major: number, destination: string, source: BinarySource) {
  const target = currentTarget();

  const asset = major === MANAGED_POSTGRES_MAJOR
    ? postgresAsset(target, POSTGRES_VERSION, target.postgresHash)
    : legacyTransferAssets(target).find(({ name }) => name.startsWith(`postgresql-${major}.`));

  if (!asset) throw new Error(`Install PostgreSQL ${major} client tools to enable scheduled exports on this machine.`);
  await installServiceAsset(asset, destination, `postgres-${major}`, source, retainTransferFiles);
}

export function bundledPostgresTransferMajors() {
  return [MANAGED_POSTGRES_MAJOR, ...Object.keys(currentTarget().transferHashes).map((version) => Number.parseInt(version, 10))];
}

async function retainTransferFiles(unpacked: string, destination: string) {
  await mkdir(join(destination, "bin"), { recursive: true });
  await mkdir(join(destination, "lib"));

  for (const program of ["pg_dump", "pg_restore", "psql"]) {
    await rename(join(unpacked, "bin", program), join(destination, "bin", program));
  }

  for (const name of await readdir(join(unpacked, "lib"))) {
    if (/^lib(?!LLVM).+\.(?:dylib|so(?:\.\d+)*)$/.test(name)) {
      await rename(join(unpacked, "lib", name), join(destination, "lib", name));
    }
  }
}

async function installServiceAsset(
  asset: Asset, destination: string, name: string, source: BinarySource,
  prepare?: (unpacked: string, destination: string) => Promise<void>,
) {
  await mkdir(destination, { recursive: true, mode: 0o700 });

  const manifest = "manifest" in source
    ? parseJson(await Bun.file(source.manifest).text())
    : undefined;

  const target = join(destination, name);

  if ("manifest" in source && (!isJsonObject(manifest) || manifest[asset.name] !== asset.sha256))
    throw new Error(`The application release has no valid checksum for ${asset.name}.`);

  const stamp = `${asset.name} ${asset.sha256}`;

  if ((await Bun.file(join(target, ".archive")).text().catch(() => "")) === stamp) return;
  const temporary = await mkdtemp(join(destination, ".extract-"));

  try {
    const archive = join(temporary, asset.name);

    if ("developmentCache" in source) {
      await mkdir(source.developmentCache, { recursive: true });
      await stageUpstream(asset, archive, source.developmentCache);
    } else {
      if (source.assetsDirectory) await copyFile(join(source.assetsDirectory, asset.name), archive);
      else if (source.releaseUrl) await download(`${source.releaseUrl}/${asset.name}`, archive);
      else throw new Error("Supply the managed service release assets with --service-assets.");
      await verify(archive, asset.sha256, asset.name);
    }

    const unpacked = join(temporary, "unpacked");
    await mkdir(unpacked, { mode: 0o700 });

    const result = asset.service === "postgres"
      ? spawnSync("tar", ["-xzf", archive, "--strip-components", "1", "-C", unpacked], { stdio: "inherit" })
      : spawnSync("unzip", ["-q", archive, "-d", unpacked], { stdio: "inherit" });

    if (result.status !== 0) throw new Error(`Could not extract ${asset.name}.`);
    const staging = prepare ? join(temporary, "prepared") : unpacked;

    if (prepare) await prepare(unpacked, staging);
    await Bun.write(join(staging, ".archive"), stamp);
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const output = args[args.indexOf("--output") + 1];

  if (!args.includes("--output") || !output) {
    throw new Error("Usage: bun scripts/managedServiceAssets.ts --output DIRECTORY [--cache DIRECTORY] [--previous-postgres-major]");
  }

  const cache = args.includes("--cache") ? args[args.indexOf("--cache") + 1]! : join(import.meta.dir, "..", ".local/service-downloads");
  const staged = await stageHostServiceAssets({ output, cache, previousPostgresMajor: args.includes("--previous-postgres-major") });

  for (const [name, sha256] of Object.entries(staged)) console.log(`${sha256}  ${name}`);
}
