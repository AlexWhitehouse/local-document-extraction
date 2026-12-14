import { execFileSync, spawnSync } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { hasFilesystemErrorCode } from "../backend/src/localStatePaths";

// Anchor each path to its deepest existing directory. APFS volume aliases
// can have distinct canonical pathnames and still identify the same directory.
async function directoryAncestry(path: string) {
  let directory: string = sep;
  const ancestors = new Set<string>();
  let identity = "";

  for (const component of path.split(sep)) {
    const next = join(directory, component);

    try {
      const info = await stat(next, { bigint: true });
      identity = `${info.dev}:${info.ino}`;
    } catch (error) {
      if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;
      break;
    }

    ancestors.add(identity);
    directory = next;
  }

  return { path, ancestors, identity, directory, suffix: relative(directory, path) };
}

type DirectoryAncestry = Awaited<ReturnType<typeof directoryAncestry>>;

function containsDirectory(parent: DirectoryAncestry, child: DirectoryAncestry) {
  // This comparison is independent of another installer creating a missing
  // directory between the two identity lookups.
  if (parent.path === child.path || child.path.startsWith(parent.path + sep)) return true;

  if (!parent.suffix) return child.ancestors.has(parent.identity);

  if (parent.identity !== child.identity || !child.suffix) return false;

  if (child.suffix === parent.suffix || child.suffix.startsWith(parent.suffix + sep)) return true;

  // Ask the filesystem to compare prospective names. Run inside the existing
  // parent so the private probe adds no prefix to the pathname syscall limit.
  const result = spawnSync("/bin/sh", ["-c", `
    set -eu
    umask 077
    probe=$(mktemp -d .document-extraction-paths-XXXXXXXX)
    trap 'rm -rf "./$probe" || exit 1' EXIT
    trap 'exit 1' HUP INT TERM
    (cd "./$probe" && mkdir -p "./$2" && { test -d "./$1" || exit 3; })
  `, "directory-comparison", parent.suffix, child.suffix], { cwd: parent.directory, encoding: "utf8" });

  if (result.status === 3) return false;

  if (result.error || result.status !== 0) throw new Error("Could not compare installation directories", { cause: result.error ?? result.stderr });

  return true;
}

// Resolve symlink ancestors even when the destination does not exist yet.
export async function canonicalInstallationPath(path: string): Promise<string> {
  const absolute = resolve(path);

  try {
    if (process.platform === "darwin") {
      // stat preserves ENOENT for the recursion below. macOS realpath resolves
      // automounts and protected home directories without opening them in Bun.
      await stat(absolute);

      return execFileSync("/bin/realpath", [absolute], { encoding: "utf8" }).slice(0, -1);
    }

    return await realpath(absolute);
  } catch (error) {
    if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;
    const parent = dirname(absolute);

    if (parent === absolute) throw error;

    return join(await canonicalInstallationPath(parent), relative(parent, absolute));
  }
}

export async function resolveInstallationDirectories(input: { root: string; configDirectory: string; state: string; source: string }) {
  const [root, configDirectory, state] = await Promise.all([
    canonicalInstallationPath(input.root),
    canonicalInstallationPath(input.configDirectory),
    canonicalInstallationPath(input.state),
  ]);

  const protectedRoots = await Promise.all(
    [
      "/",
      "/tmp",
      "/var/tmp",
      "/var",
      "/usr",
      "/opt",
      "/etc",
      "/bin",
      "/sbin",
      "/Applications",
      "/Library",
      "/Users",
      "/home",
      "/root",
      homedir(),
      tmpdir(),
      process.cwd(),
      input.source,
      dirname(input.source),
      ...[
        "Documents",
        "Downloads",
        "Desktop",
        "Library",
        "Applications",
        ".config",
        ".local/share",
        ".local/state",
        ".local/bin",
      ].map((path) => join(homedir(), path)),
      ...[process.env.XDG_CONFIG_HOME, process.env.XDG_DATA_HOME, process.env.XDG_STATE_HOME].filter(
        (path): path is string => Boolean(path),
      ),
    ].map(async (path) => directoryAncestry(await canonicalInstallationPath(path))),
  );

  const destinations = await Promise.all([root, configDirectory, state].map(directoryAncestry));

  for (const destination of destinations) {
    for (const protectedRoot of protectedRoots) {
      if (containsDirectory(destination, protectedRoot))
        throw new Error(
          "Choose dedicated application, configuration, and state subdirectories; broad filesystem/home/working/temporary roots are not allowed.",
        );
    }
  }

  for (let first = 0; first < destinations.length; first += 1) {
    for (let second = first + 1; second < destinations.length; second += 1) {
      const a = destinations[first]!;
      const b = destinations[second]!;

      if (containsDirectory(a, b) || containsDirectory(b, a)) {
        throw new Error(
          "Application, configuration, and state directories must be separate, non-overlapping directories.",
        );
      }
    }
  }

  return { root, configDirectory, state };
}
