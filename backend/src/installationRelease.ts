export type InstallationReleaseTarget = {
  release: string;
  previousRelease?: string;
};

function stableVersion(release: string) {
  const match = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?: \([^)]+\))?$/.exec(release);

  if (!match) return null;

  return match.slice(1, 4).map((part) => BigInt(part));
}

export function compareInstallationReleases(left: string, right: string) {
  const a = stableVersion(left);
  const b = stableVersion(right);

  if (!a || !b) return null;

  for (const [index, part] of a.entries()) {
    const other = b[index];

    if (other === undefined) return null;

    if (part < other) return -1;

    if (part > other) return 1;
  }

  return 0;
}
