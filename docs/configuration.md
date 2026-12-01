# Configuration

The default settings provide a private app on your machine, with email and password accounts. Use this guide when you need to change a setting.

- [How settings work](#how-settings-work)
- Guides: [access from other machines](#access-from-other-machines) · [Google sign-in](#google-sign-in) · [transactional email](#transactional-email) · [larger uploads](#allow-larger-uploads)
- Reference: [network and access](#network-and-access) · [accounts and sign-in](#accounts-and-sign-in) · [email](#email) · [uploads and extraction](#uploads-and-extraction) · [resources and cleanup](#resources-and-cleanup)
- [Model settings are per Workspace](#model-settings-are-per-workspace)

## How settings work

The app loads machine configuration and installation settings at startup. Changes to `FAILED_SOURCE_RETENTION_MS` and [original document storage policy](#keep-original-documents) take effect on running machines. **Restart each app process after changing other settings.**

| Setup | Settings file |
| --- | --- |
| Installer | `config.env` holds machine settings, connection details and the installation secrets. The installer's [setup questions](setup.md#first-time-setup-questions) seed PostgreSQL with installation-wide settings. |
| Source checkout | `.local/services/config.env` from `bun run services` and local overrides in `.env`. The first `bun run migrate` seeds PostgreSQL with installation settings. |

Use `document-extraction config set NAME=value` for sign-in providers, sign-up rules, email, upload limits, MCP, analytics and original document storage policy. You can supply several assignments in one command. From a source checkout, run `bun --env-file="$(bun --env-file=.env scripts/developmentConfiguration.ts)" --env-file=.env backend/src/setInstallationSettings.ts NAME=value`.

Use these rules for all settings:

- The file uses dotenv syntax. Do not `source` it as a shell script.
- The installed launcher uses saved machine settings before falling back to shell environment variables. In a source checkout, shell environment variables override the machine settings file. PostgreSQL supplies installation-wide values after migration.
- An empty optional value has the same effect as an unset value.
- Boolean settings accept `true`/`false`, `1`/`0`, `yes`/`no`, or `on`/`off`. Give sizes as whole numbers of bytes. Give durations as whole numbers of milliseconds.
- Never put secrets in frontend files, source code, issue reports, or Git.

To validate settings without starting the app, run the launcher’s `doctor` command. For a source checkout, run `bun --env-file="$(bun --env-file=.env scripts/developmentConfiguration.ts)" --env-file=.env backend/src/checkConfiguration.ts`. Errors identify the incorrect setting and do not show secret values.

## Installation data and secrets

The runtime uses a restricted PostgreSQL role and a shared pool sized to the maximum processing permits plus eight connections for HTTP and background work. Migrations, batched Workspace erasure and cross-Workspace cleanup discovery use the installation owner through `postgresConnection.ts`. Product writes use synchronous commit. The restored database needs its matching `BETTER_AUTH_SECRET` and `MODEL_CREDENTIAL_KEY`. [Shared PostgreSQL and object storage](adr/0005-shared-postgresql-and-object-storage.md)

| Setting | Meaning |
| --- | --- |
| `DOCUMENT_EXTRACTION_MANAGED_SERVICES` | Comma-separated names of services the launcher runs locally. Use `postgres,objects` for both, one name for mixed hosting, or leave it empty when both services are external. |
| `DOCUMENT_EXTRACTION_POSTGRES_URL` | PostgreSQL URL including a database name. Put credentials in the URL authority, as in `postgres://user:password@host/database`. Remote PostgreSQL must be 16 or later and provide the `pg_trgm` extension. The connection user must own the installation database and be able to create the application role with `CREATEROLE`. For external servers, keep statement logging disabled on the migration connection or grant the owner permission to set the provisioning log parameters. Role creation sends a SCRAM verifier. Remote hosts use `sslmode=verify-full`. Set `sslrootcert` to the provider’s public CA bundle when it uses a private CA. Managed setup uses a URL with the private socket directory in the `host` query parameter. |
| `DOCUMENT_EXTRACTION_POSTGRES_POOL_MAX` | Maximum application pool connections per machine, default 40. Each machine also needs one dedicated PostgreSQL listener connection. When machines share a database, budget for each machine's application pool, listener and maintenance connections, plus other clients. The runtime caps the local pool against PostgreSQL's usable slots after allowing for the listener and maintenance headroom. |
| `DOCUMENT_EXTRACTION_S3_ENDPOINT` | S3-compatible HTTPS origin. Omit it for AWS S3. Loopback endpoints may use HTTP. |
| `DOCUMENT_EXTRACTION_ALLOW_INSECURE_DATA_SERVICES` | Set to `true` to permit remote HTTP S3 and explicit PostgreSQL URL modes weaker than `verify-full`, such as `sslmode=disable`. Use only over a trusted, separately encrypted network. Unix sockets and loopback connections do not require this setting. |
| `DOCUMENT_EXTRACTION_S3_REGION`, `DOCUMENT_EXTRACTION_S3_BUCKET` | Region and installation bucket. An existing bucket must have versioning and Object Lock disabled. |
| `DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID`, `DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY`, `DOCUMENT_EXTRACTION_S3_SESSION_TOKEN` | Bucket credentials and optional temporary session token. The setup credential needs permissions to read the bucket's versioning and Object Lock configuration and to write, read, and delete a test object. Runtime credentials also need to list objects. |
| `DOCUMENT_EXTRACTION_S3_FORCE_PATH_STYLE`, `DOCUMENT_EXTRACTION_S3_PREFIX` | Addressing style and object key prefix. Custom endpoints default to path-style. The default prefix is `document-extraction/`. |
| `BETTER_AUTH_SECRET` | Session and verification signing secret with at least 32 characters. Generated during setup. |
| `MODEL_CREDENTIAL_KEY` | 32-byte encryption key encoded as 64 hexadecimal characters. Generated during setup. |
| `DOCUMENT_EXTRACTION_POSTGRES_RESERVE_BYTES`, `DOCUMENT_EXTRACTION_OBJECTS_RESERVE_BYTES` | Memory reservation per on-machine service when resident memory cannot be measured. Each defaults to 256 MiB. |
| `DOCUMENT_EXTRACTION_POSTGRES_RESERVE_MILLICORES`, `DOCUMENT_EXTRACTION_OBJECTS_RESERVE_MILLICORES` | CPU reservation per on-machine service when sampling fails. Each defaults to 250, one quarter of a CPU core. |
| `DOCUMENT_EXTRACTION_SERVICE_STATE_DIR` | Optional path to the state folder of services on the same host when app and service state folders differ. Defaults to the app state folder. |

Google OAuth client secrets and Cloudflare email API tokens in PostgreSQL are encrypted with `MODEL_CREDENTIAL_KEY`. The installation database owner can update installation settings through the launcher. Keep the two installation secrets with the matching data backup. When starting the app outside the installer or development commands, provide both values in its environment or pass the relevant config file to Bun.

## Access from other machines

By default, the app accepts connections only from its own machine. To allow access from other machines, use this procedure:

1. Put an HTTPS reverse proxy in front of the app.
2. Configure the proxy to forward `/api/auth`, `/v1`, and the Workspace live-update WebSocket.
3. Set `BETTER_AUTH_URL` to the public HTTPS address, for example `https://documents.example.com`. Account emails and Google sign-in use this address.
4. Keep `HOST` at `127.0.0.1` if the proxy runs on the same machine. Use `HOST=0.0.0.0` only with firewall rules that control network access.
5. If the proxy supplies the visitor’s IP address, specify its header in `AUTH_TRUSTED_IP_HEADERS`. The proxy must always overwrite this header to prevent forged addresses. Without a trusted header, all visitors share the proxy’s sign-in rate limit. Use `cf-connecting-ip` only when traffic comes through Cloudflare.

### Machine-to-machine settings

| Setting | Purpose |
| --- | --- |
| `DOCUMENT_EXTRACTION_LISTEN_ADDRESS` and `PORT` | Address and port where the machine accepts app traffic from the load balancer. `HOST` is also accepted when no listen address is set. |
| `DOCUMENT_EXTRACTION_MACHINE_ADDRESS` | Private address or hostname advertised in the machine registry. `add-machine` configures it and uses it for managed services and the join listener. |
| `DOCUMENT_EXTRACTION_JOIN_PORT` | TCP port used while an online join is available. The default is 8788. |
| `DOCUMENT_EXTRACTION_MACHINE_ID` | Unique machine registry ID. Set a name or UUID when installing, joining, restoring or recovering to save it in `config.env`. The installer assigns an ID when this setting is omitted. A provisioned machine can leave it unset and supply a Pod name or instance ID at launch. |
| `DOCUMENT_EXTRACTION_MACHINE_STALE_AFTER_MS` | Time since the last heartbeat after which a machine is eligible for cleanup. Defaults to 10 minutes (`600000`). |

With a configured machine ID, startup can read `config.env` on a read-only filesystem. A config-file runtime that supplies no ID generates a persistent ID beside the settings file and needs write access there on its first start.

When enabled, the metrics listener uses the selected machine-to-machine IP after `add-machine`. A remote metrics listener requires a bearer token. See the [private metrics listener](setup.md#private-metrics-listener) for the port and authentication settings.

Give each environment-provisioned machine a stable `DOCUMENT_EXTRACTION_MACHINE_ID` before moving data. Keep that ID when redeploying it with the destination PostgreSQL and S3 settings. For managed TLS, use the destination services host's network listener and configure the destination CA file. See [Moving to hosted services](setup.md#moving-to-hosted-services).

Start waits up to 60 seconds for configured local addresses, including overlay interfaces. `status` and `doctor` report missing addresses and managed service certificates within 30 days of expiry. The services host renews its one-year certificates at startup and through a daily scheduled task. The private CA is valid for ten years. Joined machines receive its public certificate to verify service connections.

### Load balancing across machines

- Forward WebSocket upgrades on `/v1/workspaces/*/live`. Any ready machine can serve a WebSocket or HTTP request, so session affinity is optional.
- Set the idle timeout above `MODEL_GATEWAY_REQUEST_TIMEOUT_MS` for `/mcp`, `/v1/templates/generate`, `/v1/templates/assist` and `/v1/evaluations/run`.
- Set the request body limit to at least `MAX_SOURCE_FILE_BYTES` plus multipart overhead.
- Configure the load balancer to overwrite a header such as `X-Real-IP` with a single client IP address on every request, and set `AUTH_TRUSTED_IP_HEADERS=x-real-ip` on each machine. Restrict direct access to the backend so clients cannot bypass the load balancer and supply that header themselves.
- Set the shared `BETTER_AUTH_URL` to the load balancer's public HTTPS address. The installer stores it in PostgreSQL.
- Use `GET /v1/ready` for readiness. Remove a machine from rotation before sending it SIGTERM.
- Prefer least-connections routing to account for long-lived WebSockets and model requests.

## Connected apps (MCP)

MCP is disabled by default. [Connected apps through MCP](mcp.md) describes public HTTPS/proxy setup, callbacks, permissions, approvals, file transfer and client qualification.

| Setting | Default | Meaning |
| --- | --- | --- |
| `MCP_ENABLED` | `false` | Enable OAuth-backed MCP at exact `/mcp` and dynamic client registration with validated callbacks. Connection listing/revocation stays available when disabled. |
| `MCP_SENSITIVE_ACTIONS_ENABLED` | `false` | Enable browser-approved delegated Workspace changes and deletion. |

`BETTER_AUTH_URL` fixes both the public issuer and protected resource origin. Hosted clients need a reachable HTTPS installation. Clients register their own HTTPS or loopback callbacks; no deployment allowlist is required. The former `MCP_ALLOWED_REDIRECT_URIS` setting is ignored and can be removed. Claude Desktop and ChatGPT are the intended compatibility targets; users must qualify their specific client/deployment before enabling sensitive administration.

## Google sign-in

1. Create an OAuth web client in the [Google credentials console](https://console.cloud.google.com/apis/credentials).
2. Configure its consent screen and test users as Google requires.
3. Register the redirect address with your host and port. Use `http://127.0.0.1:8787/api/auth/callback/google` locally, or `https://documents.example.com/api/auth/callback/google` behind a proxy.
4. Add these settings.

```dotenv
AUTH_GOOGLE_ENABLED=true
GOOGLE_CLIENT_ID=your-google-client-id
GOOGLE_CLIENT_SECRET=your-google-client-secret
BETTER_AUTH_URL=http://127.0.0.1:8787
```

5. Restart the app.
6. Verify that Google sign-in works.

To permit only Google sign-in, set `AUTH_EMAIL_PASSWORD_ENABLED=false` after you verify Google sign-in. Google is the only supported sign-in provider. OIDC, SAML, and Microsoft Entra ID require code changes. See [Better Auth’s Google guide](https://better-auth.com/docs/authentication/google).

## Transactional email

The app sends account verification, password reset and Workspace invitation emails. Invitation email is best effort: if delivery fails, the invitation still exists and its link can be shared directly. Each Workspace can attempt 20 invitation emails in a rolling 24 hours. Each invitation allows 3 resends, at least 10 minutes apart; resending refreshes expiry to 7 days.

Invitation emails reveal the Workspace name and the inviter’s name and email address to the invited address. Check the recipient before sending. Cancelling an invitation sends no email.

**By default, the app does not send emails.** It saves them on this machine. Email links appear in the server log and in `mail/YYYY-MM-DD.jsonl` inside the data folder. Installer users can read them with the launcher’s `mail` command.

Open each link in the browser you use for the app. These links give access to accounts. Do not share them or include them in screenshots.

Local email is suitable for a single user or a machine you control. Configure Cloudflare delivery when other users need to receive their own emails.

### Send email with Cloudflare

1. Add a sending domain in Cloudflare Email Service.
2. Complete its DNS configuration. The domain must use Cloudflare DNS. See [Cloudflare’s setup guide](https://developers.cloudflare.com/email-service/get-started/send-emails/).
3. Find your account ID in the [Cloudflare dashboard](https://dash.cloudflare.com/). Search for **Copy account ID**, or see [where to find it](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/).
4. Under [API Tokens](https://dash.cloudflare.com/profile/api-tokens), create a custom token. Give it **Account → Email Sending → Edit** permission for that account only.
5. Add these settings with your values.

```dotenv
EMAIL_PROVIDER=cloudflare
EMAIL_FROM_ADDRESS=no-reply@your-domain.example
EMAIL_FROM_NAME="Document Extraction"
CLOUDFLARE_ACCOUNT_ID=your-account-id
CLOUDFLARE_EMAIL_API_TOKEN=your-send-capable-token
BETTER_AUTH_URL=https://documents.your-domain.example
```

6. Restart the app.
7. Request a password reset for an inbox you control.
8. Verify that the email arrives.

`BETTER_AUTH_URL` must be accessible to the email recipient. With Cloudflare enabled, the app does not save email links locally. Cloudflare acceptance does not guarantee delivery. Examine Cloudflare’s delivery logs if an email does not arrive. This configuration does not need a Cloudflare Worker.

### Require email verification

By default, new accounts must verify their email before signing in:

```dotenv
AUTH_REQUIRE_EMAIL_VERIFICATION=true
```

With local email, use the `mail` command to retrieve verification links and give them to the account owners. Cloudflare delivery sends these links directly. An unverified account receives a new link when its owner tries to sign in. Existing signed-in sessions remain active. Operators who explicitly set `AUTH_REQUIRE_EMAIL_VERIFICATION=false` keep immediate sign-in and accept that someone could register an invited or admin address they do not control. Verification protects the email match used by invitations.

Upgrades preserve explicit installation settings. Remove an explicit `false` or set it to `true` to enable verification on an existing installation.

## Allow larger uploads

The default upload limit is 10 MiB per file. To permit larger files, increase the file limit and the shared upload budget. The budget must hold at least one maximum-size file:

```dotenv
MAX_SOURCE_FILE_BYTES=52428800         # 50 MiB per file
SUBMISSION_MAX_RESERVED_BYTES=268435456 # 256 MiB shared between uploads in progress
```

A higher limit does not guarantee a file can be processed:

- PDF limits are fixed at 32 MiB per file, with additional limits on decoded content. A small, heavily compressed PDF can fail with `pdf_source_file_limit_exceeded`.
- Separate memory limits apply when the app prepares images for the model.
- Your model provider may have its own request size limit.

If you use a reverse proxy, raise its upload limit too.

## Keep original documents

The installation bucket stores working Sources and uploads. By default, the app keeps extraction results, deletes working files after successful processing, and keeps failed working files for seven days. Set `SOURCE_ORIGINAL_RETENTION_ENABLED=true` to let users view and download originals after processing. The setting affects new uploads. Existing originals remain until their Document or Workspace is deleted.

On an installed app, run `document-extraction storage configure` to change retention and whether to allow Workspace buckets. Both settings are shared in PostgreSQL and apply to new uploads on every machine without a restart. You can also change either setting with `config set`, including from a [source checkout](#how-settings-work).

On first install or when upgrading from machine-local storage policy, migration seeds any missing values from the configuration of the machine running it. Run that migration from the machine whose policy you want to keep. After migration, PostgreSQL supplies both values and machines ignore copies in `config.env`, `.env` or the shell environment.

Setup provisions RustFS or accepts an existing S3-compatible installation bucket. Configure it with the [installation data settings](#installation-data-and-secrets). The bucket needs versioning and Object Lock disabled, and the runtime needs permissions to list the bucket and read, write and delete objects. Credentials can rotate. Keep the endpoint, bucket, prefix and addressing style fixed while using this installation.

Each machine keeps a 512 MiB reusable Source cache under `scratch/source-cache`. Workspace and Document deletions clear that Workspace's cache entries on connected machines. Each runtime clears its cache before serving and when its PostgreSQL event listener reconnects, so missed deletion notifications do not leave stale entries. Removing cached files causes any Sources still needed to be fetched from object storage. Working storage failures can prevent uploads and processing until the bucket returns. Existing results remain available.

### Workspace buckets

Workspace owners and admins can store their Workspace's originals in its own S3-compatible bucket, under **Workspaces → Original document storage**. A Workspace bucket holds that Workspace's new retained uploads, packet originals and Evaluation library saves. Working Sources and staging remain in the installation bucket.

- Before saving, the app writes, reads, and deletes a small test file in the bucket. If a step fails, it saves nothing. The admin must confirm that the bucket uses neither object versioning nor Object Lock.
- A changed endpoint, bucket, prefix, or addressing style affects new uploads only. Originals already saved stay in their earlier location and remain available until they are moved or deleted. Changing only the access keys keeps the location.
- **Use default storage** sends new uploads back to installation storage. Originals in the Workspace bucket stay there and remain available.
- Deleting a Document or Workspace deletes its originals from whichever bucket holds them. The app keeps each bucket's settings until it has deleted everything it stored there, even after the Workspace is gone.
- Access keys are encrypted with `MODEL_CREDENTIAL_KEY` and never shown again. Include the private settings file in backups. Workspace buckets themselves are not part of application backups.
- Endpoints on link-local or cloud metadata addresses, such as `169.254.169.254`, are refused. Private network addresses are allowed, so give the owner and admin roles only to people you trust.
- If one Workspace's bucket is slow or unavailable, other Workspaces' uploads, downloads, and cleanup carry on.

A Workspace bucket keeps new originals unless the Workspace turns off **Retain original documents**. `SOURCE_ORIGINAL_RETENTION_ENABLED` applies to installation storage only.

To turn Workspace buckets off, set `SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED=false`. Saved Workspace buckets then take no new originals. New uploads use installation storage instead, and existing originals stay readable.

With the default `SOURCE_ORIGINAL_RETENTION_ENABLED=false`, Workspaces can retain new originals by configuring their own bucket.

### Moving originals

The same page shows how many originals each bucket holds. Owners and admins can move originals to the current destination, either the Workspace bucket or the installation bucket.

- The move runs in the background, survives restarts and can be cancelled. Uploads, downloads and deletion keep working.
- It covers Document, packet, packet child and Evaluation library originals. Documents still processing wait and are retried, up to six passes.
- Each original is copied through the server, read back and compared by size and SHA-256. The Document is then pointed at the new copy, and the old copy is deleted by background cleanup about 10 minutes later. Providers may charge egress for data leaving the old bucket.
- An unreachable bucket only holds back the originals in it. If the new location is unreachable, the move pauses and retries.
- Emptied earlier Workspace buckets are forgotten automatically, along with their keys.
- Moves share each bucket with uploads and downloads, so each takes at most two requests per bucket at once and four overall. They don't count against `SUBMISSION_MAX_CONCURRENCY`.
- MCP clients can't start moves.

## Reference

### Network and access

| Setting | Default | Meaning |
| --- | --- | --- |
| `DOCUMENT_EXTRACTION_LISTEN_ADDRESS` or `HOST` | Loopback for personal use. All interfaces for remote provisioning with a public URL. | Address the app listens on. `DOCUMENT_EXTRACTION_LISTEN_ADDRESS` takes precedence. |
| `PORT` | `8787` | Port the app listens on. |
| `BETTER_AUTH_URL` | The app's own local address | The address people open in their browser. Used in email links and Google sign-in. Must be just an origin: no path, query, or login details. |
| `DOCUMENT_EXTRACTION_STATE_DIR` | `.local/` in a source checkout | Where data is stored. The installer manages this for you. Use an absolute path. |
| `DOCUMENT_EXTRACTION_ASSETS_DIR` | `frontend/dist/` in a source checkout | Where the built web app is. The installer manages this for you. |
| `DOCUMENT_EXTRACTION_ADMIN_EMAILS` | Empty | Comma-separated emails that become Application admins **when their account is created**. Adding an email later does not promote an existing account; an existing admin can do that in the app. |
| `AUTH_TRUSTED_ORIGINS` | Empty | Extra comma-separated browser addresses allowed to sign in, such as a development server. The app's own address is always allowed. Wildcards are not supported. |
| `AUTH_TRUSTED_IP_HEADERS` | Empty | Header names a trusted proxy uses for the visitor's IP address. See [access from other machines](#access-from-other-machines). |
| `DEV_API_ORIGIN` | `http://127.0.0.1:<PORT>` | Development only: where the Vite dev server forwards API requests. |

Notes:

- Browsers treat `localhost` and `127.0.0.1` as different addresses. Use one address consistently. Local installations automatically permit the usual Vite development addresses on port 5173.
- Use a dedicated, real data folder. The app rejects the filesystem root, home folder, repository root, and symlinks. During startup, it restricts folder access to the owner.
- Sign-in rate limits are always enabled. Too many attempts return HTTP 429 with `X-Retry-After` in seconds. Restarting the app resets these limits. IPv6 visitors share a limit within each `/64` network.

### Accounts and sign-in

| Setting | Default | Meaning |
| --- | --- | --- |
| `AUTH_EMAIL_PASSWORD_ENABLED` | `true` | Allow email and password sign-in. |
| `AUTH_GOOGLE_ENABLED` | `false` | Allow Google sign-in. Needs both Google settings below. |
| `AUTH_SIGNUP_ENABLED` | `true` | `true`: open sign-up. `false`: invite-only sign-up for configured admin emails and pending, unexpired Workspace invitations; existing accounts need installation admin status, a pending invitation, or Workspace membership to sign in. |
| `AUTH_REQUIRE_EMAIL_VERIFICATION` | `true` | Require people to confirm their email before signing in. |
| `GOOGLE_CLIENT_ID` | Not set | Google OAuth client ID. |
| `GOOGLE_CLIENT_SECRET` | Not set | Google OAuth client secret. Never sent to the browser. |

Notes:

- Enable at least one sign-in method. Supply both Google values or neither, even when Google sign-in is disabled.
- In invite-only mode, only installation admins (Application admins or accounts whose emails are in `DOCUMENT_EXTRACTION_ADMIN_EMAILS`) can create Workspaces. Other accounts automatically accept pending invitations when they have no memberships, receive no personal Workspace, and cannot leave their last Workspace. Removing their last membership locks out existing sessions unless they still have a pending invitation. Listing an existing email grants installation access and Workspace creation without changing its Application admin role.
- Without `AUTH_REQUIRE_EMAIL_VERIFICATION=true`, anyone who knows an admin or invited email address could register it first. Require email verification on shared installations.
- The app has no built-in admin account or default password. Set `DOCUMENT_EXTRACTION_ADMIN_EMAILS` to allow those emails to register even in invite-only mode.
- Passwords require at least eight characters, including an uppercase letter, a number, and a special character. Password reset links expire after one hour. A password change signs out the account’s other sessions.
- Setup generates `BETTER_AUTH_SECRET` and saves it in the private settings file. Include that file in backups.

### Email

| Setting | Default | Meaning |
| --- | --- | --- |
| `EMAIL_PROVIDER` | `local` | `local` saves emails on this machine; `cloudflare` sends them. |
| `EMAIL_FROM_ADDRESS` | `no-reply@example.com` (local only) | Sender address. With Cloudflare, it must be on your sending domain. |
| `EMAIL_FROM_NAME` | `Document Extraction` | Sender name. |
| `CLOUDFLARE_ACCOUNT_ID` | Not set | 32-character Cloudflare account ID. Required for Cloudflare. |
| `CLOUDFLARE_EMAIL_API_TOKEN` | Not set | Cloudflare API token that can send email. Required for Cloudflare. |

Set both Cloudflare values or neither, even with local email.

### Uploads and extraction

| Setting | Default | Meaning |
| --- | --- | --- |
| `MAX_SOURCE_FILE_BYTES` | 10 MiB (`10485760`) | Largest PDF, PNG, JPEG, or WebP file that can be uploaded. |
| `MAX_JSON_REQUEST_BYTES` | 1 MiB (`1048576`) | Largest JSON request body (everything except file uploads). |
| `SUBMISSION_MAX_CONCURRENCY` | `24` | How many uploads can be received at once. |
| `SUBMISSION_MAX_RESERVED_BYTES` | 288 MiB (`301989888`) | Total space shared by uploads in progress. Must be at least `MAX_SOURCE_FILE_BYTES + 40960` (40 KiB of multipart overhead). |
| `MODEL_GATEWAY_REQUEST_TIMEOUT_MS` | 5 minutes (`300000`) | How long to wait for the model to answer. |
| `EXTRACTION_RETRY_DELAY_MS` | `1000` | Wait before retrying after a temporary model failure. |
| `EXTRACTION_MAX_CONCURRENCY` | CPU/RAM-derived | Initial local processing permits; provider waits release these permits. |
| `EXTRACTION_MAX_CONCURRENCY_LIMIT` | CPU/RAM-derived | Maximum local permits when adaptive concurrency scales up. |
| `GO_MODEL_CONCURRENCY` | `96`, or explicit `EXTRACTION_MAX_CONCURRENCY` | Independent maximum simultaneous model requests, from 1 to 4096. An explicit value also limits jobs waiting on the provider. Startup fails when the value, or its fallback, is outside that range. An empty value counts as unset. |
| `EXTRACTION_ADAPTIVE_CONCURRENCY` | `true` | Scale the number of simultaneous extractions up or down with the machine's load. |
| `EXTRACTION_MAX_BUFFERED` | `10000` | How many queued jobs are held in memory. All jobs are also stored in the database. |

The upload and model-call concurrency defaults match the measured throughput
benchmark. The 288 MiB upload reservation accommodates 24 uploads at the default
10 MiB file limit, including the metadata allowance reserved for streamed uploads
without a Content-Length. Local processing and rendering still scale
with CPU and RAM, and adaptive slowdown remains enabled. Lower
`GO_MODEL_CONCURRENCY` when your provider supports fewer simultaneous requests.
Jobs that exceed the 10,000-job memory buffer stay queued in PostgreSQL. The benchmark uses a separate offered-load backlog.

Some limits are fixed in the code rather than configurable:

- Each document has at most three extraction attempts. Retry delays cannot exceed 60 seconds.
- Automatic selection permits at most 100 matching templates and 64 KiB of candidate metadata. Narrow the tags if the scope exceeds these limits. Smart splitting assesses at most 128 selected PDF pages and creates at most 100 child Documents. Work above these limits stops with an actionable result. The app never silently truncates pages or candidates.
- Split planning and each child classification have separate durable budgets. Each permits one initial assessment and at most two targeted reassessments. Separate bounds apply to transport retries.
- PDF subsets, previews, and derived files use isolated, cancellable processing. Limits are four active operations, eight waiting operations, and 20 seconds per operation. Isolated workers recycle after 32 operations, 64 MiB of input, 128 MiB sampled RSS, or five seconds idle. Derived PDFs are limited to 32 MiB each and 64 MiB in total. Previews are limited to 16 MiB. Parser bounds also apply.
- The **Test** button times out after 30 seconds.
- PDF pages sent as images are rendered with PDFium at up to 144 DPI and at most 2000 pixels on each side, with at most 64 MiB of lossless PNG images per document. Some providers reject larger edges in requests with more than 20 images.
- PDF validation permits 32 MiB per PDF, 16 MiB per decoded stream, and 32 MiB of total decoding work. Other limits are 10,000 pages and five seconds per validation. Eight PDFs can be validated concurrently. Validation workers use the same bounded recycling policy. Eight more can wait for up to five seconds. A full queue rejects uploads with `503 pdf_validation_capacity_unavailable`.
- Excel exports: at most 500 documents and 32 MiB of results, with two exports running at a time.

### Resources and cleanup

| Setting | Default | Meaning |
| --- | --- | --- |
| `LOCAL_CPU_LIMIT_RATIO` | `0.85` | CPU usage, as a fraction of the machine's capacity, above which the app slows down new work. |
| `LOCAL_MEMORY_LIMIT_RATIO` | `0.8` | Memory usage, as a fraction of the machine's RAM, above which the app slows down new work. |
| `MODEL_PREPARATION_MAX_BYTES` | 90% of the memory allowance | Memory set aside for preparing documents for the model. Can only be lowered. |
| `MEMORY_PRESSURE_LARGE_SUBMISSION_BYTES` | 4 MiB (`4194304`) | Uploads at least this size are refused while the operating system reports low memory. |
| `LOCAL_DISK_RESERVE_BYTES` | 1 GiB (`1073741824`) | Free disk space to keep; uploads are refused below it. `0` turns this off. |
| `SOURCE_RETENTION_SWEEP_INTERVAL_MS` | 1 hour (`3600000`) | How often uploaded files that are not kept as originals are cleaned up. |
| `FAILED_SOURCE_RETENTION_MS` | 7 days (`604800000`) | How long to keep the uploaded file of a failed job when originals are not kept. `0` removes it at the next cleanup. |
| `SOURCE_ORIGINAL_RETENTION_ENABLED` | `false` | Installation-wide. Keep originals of new uploads in installation storage. `false` stops keeping new ones without removing existing ones. Workspace buckets are not affected. |
| `SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED` | `true` | Installation-wide. Let Workspace owners and admins keep their originals in their own S3-compatible bucket. See [Workspace buckets](#workspace-buckets). |
| `DOCUMENT_EXTRACTION_DRAIN_TIMEOUT_MS` | 2 minutes (`120000`) | How long to let active requests, uploads and processing finish after `SIGTERM`. Set the platform's termination grace period above this value. [Drain on scale-in](setup.md#drain-on-scale-in) |
| `LOCAL_ANALYTICS_ENABLED` | `true` | Write privacy-filtered usage events to the installation database. |

Notes:

- Ratios must be greater than 0 and no greater than 1. Other values must be positive whole numbers. The disk reserve and failed-file retention also permit 0.
- Document preparation defaults to 90% of the memory allowance left after reserving resident memory for managed PostgreSQL and RustFS. Service CPU usage also counts towards the CPU limit. `/v1/health` reports `reservedForServicesBytes` and `serviceCpuRatio` under resource diagnostics. PostgreSQL receives RAM-based `shared_buffers`, `work_mem`, and `max_connections` settings during initialisation.
- Without original retention, successful jobs lose their working files immediately. Failed jobs keep them for the retention period. The app keeps installation mail and analytics until deleted. Deleted PostgreSQL records can remain in write-ahead logs and backups until their retention periods expire.

#### Object storage capacity

Managed RustFS uses strict durability on a single local data volume. On the tested macOS host, it sustained 50–64 durable PUTs/s and 24–26 DELETEs/s. The Linux ext4 host reached 110 PUTs/s and about 71 DELETEs/s for the 1 MiB PDF, with PUTs reaching about 180/s in a separate probe.

With original retention disabled, an explicit-Template job uses one PUT and one DELETE. Those delete rates bound throughput at roughly 25 jobs/s on that Mac and 70 jobs/s on that Linux host. Mixed storage traffic can lower the rate. Hosted S3 configured with **Services I already run** scales independently of the app machine's disk. See [the storage benchmarks](performance.md#rustfs-write-and-cleanup-investigation).

## Model settings are per Workspace

Configure the AI model separately for each Workspace. An owner or admin sets its gateway URL, credential, and models under **Workspaces → Model gateway**. The Workspace rejects uploads until this configuration is complete.

After you save, the panel shows a summary. Select **Edit** to change the settings. The **Models** table shows each role’s model and declared capabilities: direct PDF input and structured output.

- **Extraction** runs Extraction jobs and Evaluations.
- **Document classification & splitting** selects tag-matching Templates and identifies PDF boundaries, including targeted reassessments. It inherits Extraction settings unless you select **Different model**. A different model has its own direct PDF and structured-output settings. It shares the Workspace gateway, credential, and sequential-call policy. Failure of a custom model does not cause a fallback to Extraction.
- **Template assistant** supplies assistance, suggested requests, and Auto generate. It inherits the extraction model unless you select **Different model**. A different model shares the gateway, credential, and call behavior, with its own capabilities. **Test** tests each distinct model.

The app encrypts model credentials with `MODEL_CREDENTIAL_KEY`. Include the private settings file in backups. Workspace admins can select any gateway address, including private network addresses. Give this role only to people you trust.

Select model routes that support the required document input. Without Direct PDF input, each assessment sends selected pages as images in one request. Provider limits on image count, payload, context, or output can be lower than application limits. The app does not automatically batch requests to meet provider limits.

A successful text-only connection test does not verify document capabilities. Configure a suitable Document classification & splitting model. If necessary, narrow the PDF page selection through the API.

The app ignores these old global settings and lists their names during startup: `MODEL_GATEWAY_URL`, `AI_MODEL`, `LITELLM_KEY`, `MODEL_GATEWAY_ROUTE_LABEL`, `MODEL_GATEWAY_SEQUENTIAL_CALLS`, `MODEL_SUPPORTS_PDF_INPUT`, `MODEL_SUPPORTS_STRUCTURED_OUTPUT`, and `MODEL_GATEWAY_USE_MANAGED_FILES`. It does not import old global credentials.

## Workspace document processing

Workspace owners and admins can change **Enable smart splitting** and **Exclude blank pages** under **Workspaces → Document processing**. These controls are immediately below Model gateway. Each toggle saves immediately and shows a notification. A failed save restores the previous value.

Both settings default to **off** for new and existing Workspaces. They apply to later browser uploads and API submissions. Each accepted item records its effective policy. Later changes do not alter accepted work. Uploads and requests cannot override the policy.

Smart splitting identifies logical documents within PDFs. Image uploads continue to produce one document. API clients can supply PDF `pages` to limit source pages before processing. Browser uploads use all pages. Page selection does not override Workspace settings.

With splitting disabled, the selected pages produce one extraction job. No blank pages are removed. With splitting enabled, blank pages remain unless **Exclude blank pages** is also enabled. Nonblank cover pages remain.

With both settings enabled, a packet can complete as **No documents to extract**. This requires independent verification that every selected page is blank. The packet records exclusions and creates no child jobs.

Automatic template selection has no enable/disable setting. Supply an explicit Template ID or one or more Template tags. Without an ID, the candidate pool includes templates that match **any** supplied tag. The classification model receives the document and candidate IDs, names, and descriptions. It does not receive field definitions or field guidance.

An explicit ID takes priority and fixes the same Template version for all children. Splitting still runs. With tags, each child selects a template independently after splitting. No candidates or unresolved ambiguity eventually requires manual selection. You do not need to upload the file again.

Held packets and documents keep the working source necessary for resolution, even with completed-original retention disabled. Each child Document owns a separate derived PDF. Deleting a child keeps its siblings and the packet original. Deleting a packet removes the group. Deleting a child does not redact its pages from a retained packet original.

The browser shows a single-page upload or an accepted one-document split as a normal Document. It has its own results, download, and export. Multiple documents or unresolved packets use the packet overview. Deleting a Document created by a one-document split also deletes its hidden parent and original.

One-page PDF uploads skip splitting and blank-page checks and create ordinary extraction jobs. The API exposes a packet for multi-page PDF uploads accepted with splitting enabled, even if only one page is selected. This includes one-child and all-blank results.

Members can view effective settings under **Workspaces → Document processing**. Owners and admins can change the toggles. To resolve a held document, open it in **Documents**. Select a Template or confirm its page groups. See [Reviewing documents](../mkdocs/docs/usage/document-extraction.md#progress-and-review) for browser steps. See the [packet API](../mkdocs/docs/api/overview.md#document-packets-and-review) to poll progress from an integration.

The standard [Go document processor](../backend-go/README.md) uses separate renderer, upload, provider, response-memory and prepared-file budgets. Local permits default to the minimum of 16×CPU count, 256, and RAM divided by 128 MiB (at least one). PDFium renderer workers are isolated processes that recycle after 128 operations or 384 MiB peak RSS and stop at 1 GiB. Downgrades to application versions without logical PDF Sources are unsupported.
