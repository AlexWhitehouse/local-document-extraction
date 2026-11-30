import { copyFile, cp, mkdir, chmod } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildGoBinaries, goBinaries } from "./goBinaries";
import { installPdfium, pdfiumLibraryName, PDFIUM_LICENSES_DIRECTORY, requireSupportedPlatform } from "./pdfium";

requireSupportedPlatform(process.platform, process.arch);

const root = resolve(import.meta.dir, "..");

const bin = join(root, "backend-go", "bin");

const packaged = join(bin, `${process.platform}-${process.arch}`);

const files = [...goBinaries.map(({ output }) => output), pdfiumLibraryName(process.platform)];

await mkdir(bin, { recursive: true });

if (await Bun.file(join(packaged, goBinaries[0].output)).exists()) {
  for (const file of files) await copyFile(join(packaged, file), join(bin, file));

  await cp(join(packaged, PDFIUM_LICENSES_DIRECTORY), join(bin, PDFIUM_LICENSES_DIRECTORY), { recursive: true });

  for (const { output } of goBinaries) await chmod(join(bin, output), 0o755);
} else {
  buildGoBinaries(
    join(root, "backend-go"),
    bin,
    () => "Building the document processor requires Go matching backend-go/go.mod. Install Go and run bun run build again.",
  );

  await installPdfium(process.platform, process.arch, bin, join(bin, ".cache"));
}
