# Setup and maintenance

This guide follows the quick installation in the [README](../README.md). It covers installer options, daily commands, source checkouts, backups, updates, and fault correction.

- [Installing](#installing)
- [Everyday commands](#everyday-commands)
- [Running from source](#running-from-source)
- [Backing up and restoring](#backing-up-and-restoring)
- [Updating](#updating)
- [Uninstalling](#uninstalling)
- [Troubleshooting](#troubleshooting)

## Installing

### Supported systems

The installer supports **macOS** and **Linux distributions with glibc 2.36 or later**, including Debian 12 and Ubuntu 24.04. Supported processors are Intel/AMD (x64) and ARM (arm64). Installation requires Bash, `curl`, `tar`, `unzip`, and `ps`. The installer downloads its own Bun runtime. Release archives include the Go document processor and its PDFium renderer; a Go compiler is not needed for release installations. Source builds download a pinned, checksum-verified PDFium library once.

The installer uses your user account. It does not use `sudo` or install a system service. The app does not start automatically at login.

### Where files go

The app separates application files, settings, and data:

| What | Default location | Change with |
| --- | --- | --- |
| App, runtime, managed binaries, and launcher | `~/.local/share/document-extraction` | `--install-dir DIR` |
| Settings (`config.env`) | `~/.config/document-extraction` | `--config-dir DIR` |
| Accounts, documents, results, and managed service data | `~/.local/state/document-extraction` | `--state-dir DIR` |

If set, `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, and `XDG_STATE_HOME` determine the corresponding defaults. Paths can contain spaces.

Managed PostgreSQL stores data in `services/postgres`, and RustFS stores objects in `services/objects` under the state folder. Their logs are in those directories. Setup writes the service credentials and both installation secrets to private `config.env`. Keep the three installation folders separate. Repeated installation and updates preserve existing settings and data.

### First-time setup questions

A new installation asks these questions:

1. **Where should this installation keep its data?** **On this machine (recommended)** starts PostgreSQL and RustFS. PostgreSQL accepts connections through a private Unix socket under the state folder. RustFS serves S3 on loopback and its console is off. **Services I already run** asks for a PostgreSQL URL and S3 endpoint, region, bucket, and keys. Leave the S3 endpoint blank for AWS.
2. **Are you using a reverse proxy?** If yes, enter the browser address, such as `https://documents.example.com`. The app still listens only on your machine. Configure the proxy separately.
3. **Do you want Google sign-in?** If yes, enter the Google client ID and secret. The installer shows the redirect address to register with Google. It then asks whether to keep email and password login.
4. **Do you want to send email through Cloudflare?** If yes, enter the Cloudflare account ID, API token, and sender details. Otherwise, the app saves account email locally without sending it. See [Transactional email](configuration.md#transactional-email).
5. **Require new accounts to verify their email?** This question appears only with Cloudflare email and email/password login enabled.
6. **Keep original documents?** Choose **Yes** to keep originals in the installation bucket after processing. The default is **No**. See [Keep original documents](configuration.md#keep-original-documents).

Press Enter to accept each default. Google and Cloudflare default to off. The installer hides secrets as you type. It saves answers only after all questions are complete. Ctrl+C cancels without saving answers.

The installer verifies PostgreSQL version 16 or later, checks that S3 has no versioning or Object Lock, and verifies a conditional write, read and delete of a temporary S3 object before it saves remote settings. During setup, `migrate` provisions the shared PostgreSQL schema. PostgreSQL stores accounts, Workspace access, installation settings, captured mail, analytics and Workspace product data, including Templates, extraction jobs, results and the Evaluation library. Working Sources and staged uploads use the installation bucket.

To change machine settings later, edit `config.env`. Use `document-extraction config set NAME=value` for installation-wide settings, then restart each app process. For document storage, use `storage configure`. [Configuration](configuration.md)

### Installer options

To pass options through the installation pipe, use `bash -s --`:

```bash
curl -fsSL https://github.com/AlexWhitehouse/local-document-extraction/releases/latest/download/install.sh | bash -s -- --no-start
```

Setup questions still use the terminal when the script is piped into Bash. You can also download `install.sh` from the [releases page](https://github.com/AlexWhitehouse/local-document-extraction/releases). Review the script before running it with these options:

| Option | Function |
| --- | --- |
| `--version vX.Y.Z` | Install the specified release instead of the latest release. |
| `--no-start` | Verify startup, then leave the app stopped. |
| `--install-dir`, `--config-dir`, `--state-dir` | Use different folders. See [Where files go](#where-files-go). |
| `--non-interactive` | Skip questions and use on-machine services unless remote settings are supplied. This is automatic when no terminal is available. |
| `--interactive` | Require setup questions. Installation fails without a terminal. |
| `--repo OWNER/REPO` | Install from a fork with compatible release files. |
| `--archive PATH --sha256 HASH` | Install from a downloaded release archive. |
| `--service-assets DIR` | Read the verified service assets from this folder. With `--archive`, the default is the archive’s folder. |
| `--postgres-url URL` | Use an existing PostgreSQL 16+ database. |
| `--s3-endpoint`, `--s3-region`, `--s3-bucket`, `--s3-access-key-id`, `--s3-secret-access-key`, `--s3-session-token` | Use an existing S3 bucket. The endpoint and session token are optional. |
| `--ref COMMIT --sha256 HASH` | Install from a commit's GitHub source archive using remote services. To use managed services for local qualification, build a development release archive. |

Examples:

```bash
bash install.sh --version v1.0.0 --no-start

bash install.sh --install-dir "$HOME/Applications/Document Extraction" \
  --config-dir "$HOME/.config/document-extraction" \
  --state-dir "$HOME/.local/state/document-extraction"
```

Additional installation information:

- **Checksums.** `--sha256` verifies that the archive matches a trusted hash. A hash from the same compromised source as the archive does not prove safety.
- **Forks.** `--repo` changes the application download source. Workspace model settings still determine where documents are sent.
- **Unattended installs.** Set the PostgreSQL URL or the S3 settings to use a remote service and let the installer provision the other service locally. Prefer [environment variables](configuration.md#installation-data-and-secrets) over command-line credentials. A prepared `config.env` in the configuration directory takes the place of the setup questions.
- **What the installer does.** It downloads the release, installs dependencies, and builds the web app. It validates settings and prepares the data folder. It then starts the app and waits for a response. Failure at any step produces an installation error.

## Everyday commands

The installer prints the full launcher path. At the default location, start the app with:

```bash
~/.local/share/document-extraction/document-extraction start
```

| Command | Function |
| --- | --- |
| `start` | Start managed PostgreSQL, then RustFS, then the app. |
| `stop` | Stop the app, then managed RustFS and PostgreSQL. |
| `status` | Show local service status and the installation's registered machines, including their last heartbeat and whether they need an update. |
| `leave` | Stop this app process from claiming work, finish or release its claims, and remove it from the machine registry. Local PostgreSQL and RustFS keep running. |
| `remove-machine <id>` | Remove a lost machine from the registry using its ID from `status`. Any leases it held expire on their usual schedule. |
| `doctor` | Validate settings, test connections to PostgreSQL and S3, and check the running app. |
| `mail` | Read captured verification, reset and invitation links from the installation's PostgreSQL database when Cloudflare delivery is disabled. Keep this output private. These links provide account access. |
| `config set NAME=value` | Save installation settings in PostgreSQL. Restart each app process to apply them. |
| `update [TAG]` | Install the latest or specified release. See [Updating](#updating). |
| `storage configure` | Change whether the installation keeps new originals. Stop the app first. See [Keep original documents](configuration.md#keep-original-documents). |

To use `document-extraction start` without the full path, add the launcher folder to `PATH`:

```bash
export PATH="${XDG_DATA_HOME:-$HOME/.local/share}/document-extraction:$PATH"
```

For future terminals, add this line to your shell profile.

The app reads `config.env` at startup. Restart after edits. Give each app process its own scratch directory. App processes sharing the same installation connect to the same PostgreSQL database and S3 bucket.

Configure load balancers to use `GET /v1/ready`. It returns 503 while the installation is in maintenance mode, while the machine is draining, or when the machine's release differs from the schema release. `GET /v1/health` serves runtime diagnostics.

## Running from source

Install the Bun version in [package.json](../package.json) and Go matching [backend-go/go.mod](../backend-go/go.mod). See the [Bun installation guide](https://bun.com/docs/installation). Then run:

```bash
git clone https://github.com/AlexWhitehouse/local-document-extraction.git
cd local-document-extraction
bun install --frozen-lockfile
cp .env.example .env          # first time only; don't overwrite it later
bun run services
bun run migrate
bun run build
bun run start
```

Open http://127.0.0.1:8787. Startup, account creation, and Template editing do not require a model or API key. Each Workspace requires a configured model before extraction.

`bun run services` downloads the pinned service binaries for the host, starts them under `.local/services`, and creates private connection settings in `.local/services/config.env`. Run `bun run services status`, `bun run services doctor`, or `bun run services stop` to manage them. The source app commands load the service settings and your `.env`. Set `DOCUMENT_EXTRACTION_STATE_DIR` to use a different folder for the app and its managed services. Intel macOS requires the RustFS asset and its checksum from the pinned build script. Set `DOCUMENT_EXTRACTION_RUSTFS_INTEL_DIR` to that artifact directory.

For development with live reload, see [Contributing](../CONTRIBUTING.md#run-the-app-for-development).

## Backing up and restoring

Backups contain accounts, sessions, documents, results, account-action links, and keys for saved model credentials. Store backups privately, **outside** the app and repository folders.

### Make a backup

1. Stop every app process that uses the installation. Stop its managed services before copying their data directories.
2. Copy the complete state folder and the matching settings file. The state folder includes managed PostgreSQL and RustFS data and the per-machine Source cache, which can be discarded.
3. For remote PostgreSQL, take a PostgreSQL backup with your provider or use a compatible `pg_dump` client. Back up remote buckets, including Workspace buckets, with the provider’s tools.

For a default installation:

```bash
umask 077
backup="$HOME/document-extraction-backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$backup"
cp -R "${XDG_STATE_HOME:-$HOME/.local/state}/document-extraction" "$backup/state"
cp "${XDG_CONFIG_HOME:-$HOME/.config}/document-extraction/config.env" "$backup/config.env"
```

For a source checkout, copy `.local/` or the custom data folder, and `.env`.

Keep the matching `BETTER_AUTH_SECRET` and `MODEL_CREDENTIAL_KEY` with each backup so the restored app can verify sessions and decrypt saved model credentials.

### Restore a backup

1. Stop all app processes and managed services.
2. Move the current state folder to a safe location.
3. Copy the backed-up state folder into place and restore its matching settings file.
4. If using remote services, restore PostgreSQL and the bucket data from the same backup window. Verify that the configured service addresses and credentials match the restored services.
5. Start the app version used for the backup, or a newer version.

Do not combine database files from different backups. An older app might not read a database upgraded by a newer version. Before a downgrade, restore a backup from before the upgrade. If moving to another machine, verify the address settings in `config.env`.

## Updating

### Installer setup

1. Stop the app.
2. Make a backup.
3. Run `document-extraction update` for the latest release, or `document-extraction update v1.0.0` for that release. Alternatively, rerun the installer with `--version` and the original folder options.
4. Run `status`.
5. Open the app and verify operation.

Updates refuse to run while the app is running. They preserve settings and data. Before database migration, they create a backup under `backups/before-*` in the app folder. Before removing the app, copy required backups elsewhere. Old app files alone do not permit a downgrade.

**If an update fails partway**, the launcher writes `upgrade-incomplete.json`. It blocks `start` and `doctor` for the old version until recovery. Correct the problem and rerun the update. Alternatively, stop the app and restore the automatic backup identified in that file. Do not delete the file to bypass recovery. The database might already be upgraded.

### Source checkout

1. Stop the app.
2. Make a backup outside the checkout.
3. Check out the required tag or commit.
4. Run `bun install --frozen-lockfile`.
5. Run `bun backend/src/checkConfiguration.ts`.
6. Run `bun run migrate`.
7. Run `bun run build`.
8. Start the app.

Before each update, read its release notes. Never run `git clean -xfd` in a checkout that contains `.local/` or `.env`.

### Upgrading from the early source-only versions

- Enable Google sign-in explicitly with `AUTH_GOOGLE_ENABLED=true`.
- Set `BETTER_AUTH_URL` and any additional trusted origins. No maintainer address is trusted by default.
- Invalid settings now stop startup. Examples include invalid booleans, incomplete credential pairs, and inconsistent limits. The app no longer ignores them.

## Uninstalling

1. Stop the app.
2. Delete the app folder, which defaults to `~/.local/share/document-extraction`.
3. Delete any shortcut you created.

Settings and data folders remain available for reinstallation. Deleting them permanently removes accounts and documents. If required, back them up before deletion.

Before deleting a source checkout, move `.local/` and `.env` to a safe location.

## Troubleshooting

| Problem | Action |
| --- | --- |
| No verification email | Verification is enabled by default. Without Cloudflare, read saved links with the launcher's `mail` command or server log. |
| Email or Google links use the wrong address | Set `BETTER_AUTH_URL` to the browser address, including its port. Then request a new link. |
| No Google sign-in button | Set `AUTH_GOOGLE_ENABLED=true`. Supply both Google credentials. Restart the app. |
| Account creation fails | With `AUTH_SIGNUP_ENABLED=false`, register using a configured admin email or an email with a pending, unexpired Workspace invitation. Existing accounts need installation admin status, a pending invitation, or Workspace membership. |
| Port is already in use | Stop the other app instance, or select another `PORT`. Update addresses that include the port. |
| "Frontend build not found" | Run `bun run build`, or verify `DOCUMENT_EXTRACTION_ASSETS_DIR`. |
| "Workspace model not configured" | Open the Workspace's **Model gateway** settings. Global model environment variables no longer apply. |
| Saved model credentials cannot be read | Restore the matching `MODEL_CREDENTIAL_KEY` in `config.env`, or enter the credential again in Workspace settings. |
| Upload is too large | Verify `MAX_SOURCE_FILE_BYTES`, related [limits](configuration.md#uploads-and-extraction), and the proxy upload limit. |
| Uploads report busy or preparation fails | Inspect free memory, free disk space, other large processes, and PDF size. `/v1/health` shows resource use. |
| Cloudflare email fails | Verify the sending domain, token permissions, sender address, and Cloudflare delivery logs. |

For support, include the app version, operating system, processor type, command, and error code. Remove private information first. Never share `.env`, `config.env`, data folders, saved mail, model credentials, or real documents.
