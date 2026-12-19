# Releasing

A release is qualified only after every required check passes **for its exact commit and pinned Bun version**. A script or CI job alone is not evidence of success. The [qualification log](releases/qualification-log.md) records previous results.

## 1. Qualify the candidate

For the commit to be tagged, verify these conditions:

- [ ] CI passes on Linux x64, Linux arm64, and macOS arm64. It includes typecheck, lint, tests, coverage, build, dependency hygiene, native PDF rendering, and installer tests. Intel macOS is unsupported.
- [ ] Browser journeys pass with `bun run test:e2e` or the Linux Chromium CI job.
- [ ] The complete Git history passes the secret scan.
- [ ] A clean checkout without `.env` or `.local/` installs frozen dependencies and passes the root checks.
- [ ] Fixtures pass installation, migration, email verification, and Workspace model setup. PDF and image extraction, export, shutdown, and restart also pass.
- [ ] The installer passes on macOS arm64 and glibc Linux x64 and arm64. Cases include first and repeated installs, custom directories, and paths with spaces. They also include occupied ports, invalid archives or checksums, download or build failures, and upgrades that preserve data.
- [ ] Native canvas and PDF rendering pass on **each** advertised architecture. Results for x64 do not qualify arm64, or the reverse.
- [ ] Stop, backup, and restore checks pass. Upgrades preserve both generated secrets.
- [ ] The README and configuration guides match the settings and installer.

If release notes claim verified external integrations, also verify these conditions:

- [ ] Google sign-in works with real credentials.
- [ ] Verification and password-reset email reach a real inbox through the configured Cloudflare account and domain.

CI results qualify only the operating systems used by their runners. Record the runner and workflow run for each result. Installer recognition does not qualify older operating systems or other Linux distributions.

## 2. Build the release locally (optional)

```bash
bun run package:release --version vX.Y.Z
```

This command requires a clean, committed checkout. It writes the installer, application archive and checksum, and the verified PostgreSQL and RustFS archives to `dist/release/`. See the [RustFS license](licenses/rustfs-1.0.7.txt).

Without `--version`, the release name is `development`. This mode permits uncommitted changes for local installer tests and records them in release metadata. Pass `--service-platform-current` to package managed service assets for this host only. Never publish a `development` build.

## 3. Publish

1. Write release notes in `docs/releases/vX.Y.Z.md`. Include supported and tested platforms, configuration changes, migrations, known limits, and backup instructions.
2. Tag the reviewed commit and push the tag:

   ```bash
   git tag vX.Y.Z <commit>
   git push origin vX.Y.Z
   ```

3. Wait for the [release workflow](../.github/workflows/release.yml). It reruns CI on the tag and builds release files once, concurrently with quality and browser checks. Packaging verifies `LICENSE`. Installer checks cover macOS and Linux on both architectures, including Debian 12 for the glibc floor. After every validation job passes, publication downloads the validated artifact by ID, checks it, and publishes it without rebuilding. If `docs/releases/<tag>.md` exists, its notes precede the generated change list. A manual workflow run on a branch produces artifacts without publishing a release; selecting a tag publishes that tag after validation.

Packaging uploads two artifacts from the same `dist/release/` directory: `release-application-<run attempt>` holds the application archive, its checksum and `install.sh`, and `release-assets-<run attempt>` holds every release file. Pull request runs skip the second one. The run attempt in the names means a rerun cannot overwrite an earlier archive. Installer jobs and publication use the packaging job's artifact IDs, including when rerunning failed jobs.

Installers validate the exact release this way:

- Packaging records the application archive's SHA-256. Each installer job requires its downloaded checksum file to match it, and the installer checks the archive against that file.
- Installer jobs add their platform's PostgreSQL and RustFS archives from a cache or upstream. Each archive must match the SHA-256 pinned in [scripts/managedServiceAssets.ts](../scripts/managedServiceAssets.ts) and recorded in the application archive. Packaging verifies the same pins, so these bytes are identical to the published archives.
- Publication requires the same application checksum, verifies every service archive against the checksums recorded in the application archive, and refuses a missing or extra file.

The container image builds natively on Linux x64 and arm64 runners. Each architecture must pass the PDFium check before the release tag points to both, and the tag must point to exactly the images that passed.

CI reruns on the exact tagged commit; a green PR run does not substitute for tag validation. The weekly/manual CI benchmark and randomized repetition jobs are excluded from release validation.

## 4. Verify the published release

- [ ] Verify asset names and checksums.
- [ ] Run the exact README installation command against the published release in an isolated installation.
- [ ] Run `document-extraction update vX.Y.Z` from the previous release.
- [ ] If possible, repeat installation on new macOS and Linux machines.

Record completed and omitted tests in the [qualification log](releases/qualification-log.md).

## Good to know

- Automatic PR CI runs only for branches in this repository. Fork PRs skip these jobs. Require approval for all external contributors in GitHub Actions settings. This prevents a fork PR from bypassing the restriction through workflow changes.
- Checksums establish that a download matches its published checksum file. They do not protect against a compromised repository, workflow, or maintainer account.
- Published files remain associated with their tagged commit. Later README and documentation corrections go to `main`.
- Never commit `.scratch/` content. This includes local PRDs, issues, research, and generated CI output. CI shares reports as workflow artifacts.
