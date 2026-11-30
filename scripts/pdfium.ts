import { copyFile, cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

/** Prebuilt PDFium (BSD-3-Clause/Apache-2.0) from bblanchon/pdfium-binaries, pinned by digest. */
const PDFIUM_RELEASE = "chromium/8086";

export const PDFIUM_LICENSES_DIRECTORY = "pdfium-licenses";

export const pdfiumTargets = [
  {
    platform: "linux",
    architecture: "x64",
    asset: "pdfium-linux-x64.tgz",
    sha256: "588577cf52dabc1a444988bac841920df54cc2f141801424de97ab04f4fbb935",
  },
  {
    platform: "linux",
    architecture: "arm64",
    asset: "pdfium-linux-arm64.tgz",
    sha256: "e7e2fe4686925618330103cb167950aca5a84bb00fd977a41b86be59dd1480a2",
  },
  {
    platform: "darwin",
    architecture: "arm64",
    asset: "pdfium-mac-arm64.tgz",
    sha256: "e98679e052c07edbb5a627980902abb823d4b3f35744d877bd21668bd9fc13ab",
  },
] as const;

export function requireSupportedPlatform(platform: string, architecture: string) {
  const target = pdfiumTargets.find((candidate) => candidate.platform === platform && candidate.architecture === architecture);

  if (!target)
    throw new Error(`Unsupported platform ${platform}-${architecture}. Supported platforms are macOS arm64 and glibc Linux x64 or arm64.`);

  return target;
}

export function pdfiumLibraryName(platform: string) {
  return platform === "darwin" ? "libpdfium.dylib" : "libpdfium.so";
}

/** Places the library and its third-party licenses in destination. Downloads are cached and verified. */
export async function installPdfium(platform: string, architecture: string, destination: string, cacheDirectory: string) {
  const archive = requireSupportedPlatform(platform, architecture);
  const library = pdfiumLibraryName(archive.platform);
  const licenseDirectory = join(destination, PDFIUM_LICENSES_DIRECTORY);
  await mkdir(cacheDirectory, { recursive: true });
  const cached = join(cacheDirectory, `${PDFIUM_RELEASE.replace("/", "-")}-${archive.asset}`);

  if (!(await Bun.file(cached).exists()) || (await digest(cached)) !== archive.sha256) {
    const url = `https://github.com/bblanchon/pdfium-binaries/releases/download/${PDFIUM_RELEASE}/${archive.asset}`;
    const bytes = await downloadWithRetries(url);

    if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== archive.sha256)
      throw new Error(`PDFium archive checksum mismatch: ${url}`);
    await Bun.write(cached, bytes);
  }

  const staging = await mkdtemp(join(tmpdir(), "pdfium-"));

  try {
    const result = spawnSync("tar", ["-xzf", cached, "-C", staging, `lib/${library}`, "LICENSE", "licenses"], { stdio: "inherit" });

    if (result.error || result.status !== 0) throw new Error(`Could not extract ${archive.asset}`);
    await mkdir(destination, { recursive: true });
    await copyFile(join(staging, "lib", library), join(destination, library));
    await rm(licenseDirectory, { recursive: true, force: true });
    await cp(join(staging, "licenses"), licenseDirectory, { recursive: true });
    await copyFile(join(staging, "LICENSE"), join(licenseDirectory, "pdfium-binaries.txt"));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** GitHub's release downloads occasionally fail with transient errors, including non-standard status codes. */
async function downloadWithRetries(url: string, attempts = 4) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url).catch(() => undefined);

    if (response?.ok) return new Uint8Array(await response.arrayBuffer());
    const reason = response ? `status ${response.status}` : "network error";
    const transient = !response || response.status >= 500 || response.status === 429;

    if (!transient || attempt >= attempts) throw new Error(`PDFium download failed (${reason}): ${url}`);
    console.warn(`PDFium download attempt ${attempt} failed (${reason}); retrying`);
    await Bun.sleep(2 ** attempt * 1000);
  }
}

async function digest(path: string) {
  return new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");
}
