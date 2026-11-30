import { copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { isJsonObject, isString, parseJson } from "../shared/json";
import type { ManagedService } from "../backend/src/localConfiguration";

const POSTGRES_VERSION = "19.0.0";

const RUSTFS_VERSION = "1.0.7";

const POSTGRES_BASE = `https://github.com/theseus-rs/postgresql-binaries/releases/download/${POSTGRES_VERSION}`;

const RUSTFS_BASE = `https://github.com/rustfs/rustfs/releases/download/${RUSTFS_VERSION}`;

export const SERVICE_ASSET_MANIFEST = "managed-service-checksums.json";

const targets = [
  {
    platform: "darwin", arch: "arm64", postgres: "aarch64-apple-darwin", rustfs: "macos-aarch64",
    postgresHash: "3165a453906bb345f54e189f65db828a76d60e7696191afd26fca6dc73ba51a4",
    rustfsHash: "4b8c7cf06c9b1c640bf48efdb92f0ab6857cac2836f591f3642c81d2d2f0813f",
  },
  {
    platform: "darwin", arch: "x64", postgres: "x86_64-apple-darwin", rustfs: "macos-x86_64",
    postgresHash: "f255a9c1a3489b4125794c7d2221ff6d82466d5da24876a3a9655c5a596e2efd",
    rustfsHash: null,
  },
  {
    platform: "linux", arch: "arm64", postgres: "aarch64-unknown-linux-gnu", rustfs: "linux-aarch64-gnu",
    postgresHash: "256ae47d0e9e0e6e22586643e10ed554b54d5679b6f401ef63d09a0fbc3368d2",
    rustfsHash: "147ef56079be712a242c4db43866ab269a6441a14214d66bac7ed22ef5db419e",
  },
  {
    platform: "linux", arch: "x64", postgres: "x86_64-unknown-linux-gnu", rustfs: "linux-x86_64-gnu",
    postgresHash: "ec7044fb9e2f1126383a869e463c8028d403d161c6a4a88501f43ca64112b623",
    rustfsHash: "4cd2ee55b75f7cb7c935eeb20f8c22f17e1453009cf1af1ff8b42f7986cba201",
  },
] as const;

type Asset = {
  service: ManagedService;
  name: string;
  sha256: string | null;
  upstream: string;
};

function assetsFor(target: (typeof targets)[number]): Asset[] {
  const postgres = `postgresql-${POSTGRES_VERSION}-${target.postgres}.tar.gz`;
  const rustfs = `rustfs-${target.rustfs}-v${RUSTFS_VERSION}.zip`;

  return [
    { service: "postgres", name: postgres, sha256: target.postgresHash, upstream: `${POSTGRES_BASE}/${postgres}` },
    { service: "objects", name: rustfs, sha256: target.rustfsHash, upstream: `${RUSTFS_BASE}/${rustfs}` },
  ];
}

function currentAssets() {
  const target = targets.find(({ platform, arch }) => platform === process.platform && arch === process.arch);

  if (!target) throw new Error(`Managed services are unavailable for ${process.platform}-${process.arch}.`);

  return assetsFor(target);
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

async function stageUpstream(asset: Asset, destination: string, cache: string, rustfsIntelDirectory?: string) {
  if (!asset.sha256) {
    if (!rustfsIntelDirectory) throw new Error("Supply the pinned RustFS Intel build with --rustfs-intel-dir.");
    const file = join(rustfsIntelDirectory, asset.name);
    const sha256 = (await Bun.file(`${file}.sha256`).text()).trim().split(/\s+/)[0];

    if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Invalid RustFS Intel build checksum.");
    await copyFile(file, destination);
    await verify(destination, sha256, asset.name);

    return sha256;
  }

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

  return asset.sha256;
}

export async function packageManagedServices({
  output, cache, currentOnly, rustfsIntelDirectory,
}: { output: string; cache: string; currentOnly: boolean; rustfsIntelDirectory?: string }) {
  await mkdir(cache, { recursive: true });
  const assets = currentOnly ? currentAssets() : targets.flatMap(assetsFor);
  const checksums: Record<string, string> = {};
  const temporary = await mkdtemp(join(output, ".verify-"));

  try {
    for (const asset of assets) {
      const archive = join(temporary, asset.name);
      checksums[asset.name] = await stageUpstream(asset, archive, cache, rustfsIntelDirectory);
    }

    for (const asset of assets) await rename(join(temporary, asset.name), join(output, asset.name));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }

  return `${JSON.stringify(checksums, null, 2)}\n`;
}

type BinarySource =
  | { developmentCache: string; rustfsIntelDirectory?: string }
  | { manifest: string; assetsDirectory?: string; releaseUrl?: string };

export async function installManagedBinaries(
  services: ManagedService[],
  destination: string,
  source: BinarySource,
) {
  if (!services.length) return;
  await mkdir(destination, { recursive: true, mode: 0o700 });
  const assets = currentAssets();

  const manifest = "manifest" in source
    ? parseJson(await Bun.file(source.manifest).text())
    : undefined;

  for (const asset of assets) {
    if (!services.includes(asset.service)) continue;
    const target = join(destination, asset.service);

    const checksum = isJsonObject(manifest) ? manifest[asset.name] : asset.sha256;

    if (isString(checksum) &&
        (await Bun.file(join(target, ".archive")).text().catch(() => "")) === `${asset.name} ${checksum}`)
      continue;
    const temporary = await mkdtemp(join(destination, ".extract-"));

    try {
      const archive = join(temporary, asset.name);

      let sha256: string;

      if ("developmentCache" in source) {
        await mkdir(source.developmentCache, { recursive: true });
        sha256 = await stageUpstream(asset, archive, source.developmentCache, source.rustfsIntelDirectory);
      } else {
        if (!isString(checksum) || !/^[a-f0-9]{64}$/.test(checksum) || (asset.sha256 && checksum !== asset.sha256))
          throw new Error(`The application release has no valid checksum for ${asset.name}.`);

        if (source.assetsDirectory) await copyFile(join(source.assetsDirectory, asset.name), archive);
        else if (source.releaseUrl) await download(`${source.releaseUrl}/${asset.name}`, archive);
        else throw new Error("Supply the managed service release assets with --service-assets.");
        sha256 = checksum;
        await verify(archive, sha256, asset.name);
      }

      const unpacked = join(temporary, "unpacked");
      await mkdir(unpacked, { mode: 0o700 });

      const result = asset.service === "postgres"
        ? spawnSync("tar", ["-xzf", archive, "--strip-components", "1", "-C", unpacked], { stdio: "inherit" })
        : spawnSync("unzip", ["-q", archive, "-d", unpacked], { stdio: "inherit" });

      if (result.status !== 0) throw new Error(`Could not extract ${asset.name}.`);
      await Bun.write(join(unpacked, ".archive"), `${asset.name} ${sha256}`);
      await rm(target, { recursive: true, force: true });
      await rename(unpacked, target);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}
