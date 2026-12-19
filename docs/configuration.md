# Configuration

Out of the box, Document Extraction runs privately on your machine with email/password accounts and sensible defaults. Use this guide when you want to put it behind a reverse proxy, turn on Google sign-in or Cloudflare email, raise upload limits, or tune storage and concurrency.

- [How settings work](#how-settings-work)
- **Guides:** [Access from other machines](#access-from-other-machines) · [Connected apps (MCP)](#connected-apps-mcp) · [Google sign-in](#google-sign-in) · [Transactional email](#transactional-email) · [Larger uploads](#allow-larger-uploads) · [Original retention](#keep-original-documents)
- **Reference:** [Data & secrets](#installation-data-and-secrets) · [Network & access](#network-and-access) · [Accounts & sign-in](#accounts-and-sign-in) · [Email](#email) · [Uploads & extraction](#uploads-and-extraction) · [Resources & cleanup](#resources-and-cleanup)
- **Per-Workspace:** [Model gateway](#model-settings-are-per-workspace) · [Document processing](#workspace-document-processing)

---

## How settings work

Settings fall into two buckets: **machine settings** (read from `config.env` / `.env` at startup) and **installation-wide settings** (stored in PostgreSQL so every machine shares them).

- **Restart each app process** after changing settings — except `FAILED_SOURCE_RETENTION_MS` and [original document storage policy](#keep-original-documents), which apply live without a restart.
- **Installer setups:** Machine settings, DB/S3 connection details, and installation secrets live in `config.env`. Use `document-extraction config set NAME=value` (supports multiple pairs at once) to update installation-wide settings in PostgreSQL (auth, email, upload limits, MCP, analytics, retention).
- **Source checkouts:** `bun run services` writes `.local/services/config.env`, and `.env` holds local overrides. Update installation-wide settings with:
  ```bash
  bun --env-file="$(bun --env-file=.env scripts/developmentConfiguration.ts)" --env-file=.env backend/src/setInstallationSettings.ts NAME=value
  ```

A few syntax rules:

- `config.env` / `.env` use dotenv syntax — don't `source` them in a shell.
- Installed launchers read `config.env` before shell env vars; source checkouts let shell env vars override `.env`. PostgreSQL wins for installation-wide settings after migration.
- Empty optional values behave like unset values. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no`, `on`/`off`. Sizes are whole bytes; durations are whole milliseconds.
- Validate settings without starting the app using `document-extraction doctor` (or in source: `bun --env-file="$(bun --env-file=.env scripts/developmentConfiguration.ts)" --env-file=.env backend/src/checkConfiguration.ts`). Errors point out the bad key without printing secrets.

---

## Installation data and secrets

The app runs queries as a restricted PostgreSQL role over a shared pool, while migrations, Workspace erasure, and cross-Workspace cleanup use the owner role ([ADR 0005](adr/0005-shared-postgresql-and-object-storage.md)). Restored databases require their matching `BETTER_AUTH_SECRET` and `MODEL_CREDENTIAL_KEY`.

| Setting | Meaning |
| --- | --- |
| `DOCUMENT_EXTRACTION_MANAGED_SERVICES` | Comma-separated local services managed by the launcher: `postgres,objects`, one of them, or empty if both are external. |
| `DOCUMENT_EXTRACTION_POSTGRES_URL` | PostgreSQL 16+ URL with database name and credentials (`postgres://user:pass@host/db`). Needs `pg_trgm`, database ownership, and `CREATEROLE`. Remote hosts default to `sslmode=verify-full` (set `sslrootcert` for private CAs). Managed installs use a private Unix socket via `host=`. Keep statement logging off on external migration connections (or allow log-param overrides). |
| `DOCUMENT_EXTRACTION_POSTGRES_POOL_MAX` | Max app pool connections per machine (default `40`), plus 1 dedicated listener connection. Auto-capped against PostgreSQL's available slots. |
| `DOCUMENT_EXTRACTION_S3_ENDPOINT` | S3-compatible HTTPS origin (omit for AWS S3; loopback may use HTTP). |
| `DOCUMENT_EXTRACTION_ALLOW_INSECURE_DATA_SERVICES` | Set `true` to allow remote HTTP S3 or PostgreSQL SSL modes weaker than `verify-full`. Only use on a separately encrypted network. |
| `DOCUMENT_EXTRACTION_S3_REGION`, `DOCUMENT_EXTRACTION_S3_BUCKET` | Region and installation bucket (**versioning and Object Lock must be disabled**). |
| `DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID`, `DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY`, `DOCUMENT_EXTRACTION_S3_SESSION_TOKEN` | Bucket credentials (optional session token). Needs list/read/write/delete plus reading bucket versioning & Object Lock config during setup. |
| `DOCUMENT_EXTRACTION_S3_FORCE_PATH_STYLE`, `DOCUMENT_EXTRACTION_S3_PREFIX` | Addressing style (custom endpoints default to path-style) and key prefix (default `document-extraction/`). |
| `BETTER_AUTH_SECRET` | Session & verification signing secret (≥32 chars, auto-generated during setup). |
| `MODEL_CREDENTIAL_KEY` | 32-byte hex encryption key (64 hex chars, auto-generated). Encrypts model keys, Workspace bucket keys, Google OAuth secrets, and Cloudflare tokens. |
| `DOCUMENT_EXTRACTION_POSTGRES_RESERVE_BYTES`, `DOCUMENT_EXTRACTION_OBJECTS_RESERVE_BYTES` | Fallback RAM reservation per local service if RSS sampling fails (default `256 MiB` each). |
| `DOCUMENT_EXTRACTION_POSTGRES_RESERVE_MILLICORES`, `DOCUMENT_EXTRACTION_OBJECTS_RESERVE_MILLICORES` | Fallback CPU reservation per local service if sampling fails (default `250`, i.e. 0.25 core). |
| `DOCUMENT_EXTRACTION_SERVICE_STATE_DIR` | Path to local services' state folder if separate from the app state folder. |

---

## Access from other machines

By default the app only accepts connections from `127.0.0.1`. To expose it safely:

1. Put an **HTTPS reverse proxy** in front of it, forwarding `/api/auth`, `/v1`, and the Workspace live-update WebSocket (`/v1/workspaces/*/live`).
2. Set `BETTER_AUTH_URL` to your public HTTPS origin (e.g. `https://documents.example.com`).
3. Leave `HOST=127.0.0.1` if the proxy is on the same box. Only bind `0.0.0.0` behind strict firewall rules.
4. Configure the proxy to **overwrite** a client-IP header (e.g. `X-Real-IP` or `cf-connecting-ip` on Cloudflare) and list it in `AUTH_TRUSTED_IP_HEADERS` so visitors don't share one sign-in rate limit.

### Machine-to-machine settings

| Setting | Purpose |
| --- | --- |
| `DOCUMENT_EXTRACTION_LISTEN_ADDRESS`, `PORT` | Load-balancer-facing bind address (`HOST` fallback) and port (default `8787`). |
| `DOCUMENT_EXTRACTION_MACHINE_ADDRESS` | Private address/hostname advertised in `status` and used by `add-machine` for managed services. |
| `DOCUMENT_EXTRACTION_JOIN_PORT` | TCP port for online joins (default `8788`). |
| `DOCUMENT_EXTRACTION_MACHINE_ID` | Unique machine ID (name or UUID). Set it explicitly for read-only containers or before running `move-data`. |
| `DOCUMENT_EXTRACTION_MACHINE_STALE_AFTER_MS` | Heartbeat expiry before clearing stale registrations (default `600000` / 10 min). |

Startup waits up to 60s for configured local/overlay interfaces. Managed TLS certs (1-year) auto-renew within 30 days of expiry; the private CA lasts 10 years. See [private metrics listener](setup.md#private-metrics-listener) for Prometheus scraping.

### Load balancing across machines

- Forward WebSocket upgrades on `/v1/workspaces/*/live` (session affinity is optional; prefer least-connections routing).
- Set proxy idle timeouts above `MODEL_GATEWAY_REQUEST_TIMEOUT_MS` for `/mcp`, `/v1/templates/generate`, `/v1/templates/assist`, and `/v1/evaluations/run`.
- Set max request body size to at least `MAX_SOURCE_FILE_BYTES` + multipart overhead.
- Overwrite a trusted client-IP header, set `AUTH_TRUSTED_IP_HEADERS`, and block direct backend access.
- Point readiness checks at `GET /v1/ready` and remove machines from rotation before sending `SIGTERM`.

---

## Connected apps (MCP)

Off by default. See [Connected apps through MCP](mcp.md) for full proxy rules, OAuth flows, scopes, and browser approvals.

| Setting | Default | Meaning |
| --- | --- | --- |
| `MCP_ENABLED` | `false` | Enable OAuth-backed MCP at `/mcp` with dynamic client registration. (Listing/revoking existing grants still works when disabled.) |
| `MCP_SENSITIVE_ACTIONS_ENABLED` | `false` | Allow browser-approved Workspace settings changes, member/API-key actions, and deletions over MCP. |

`BETTER_AUTH_URL` sets the public OAuth issuer and resource origin (hosted clients need reachable HTTPS; no client callback allowlist is needed).

---

## Google sign-in

1. Create an OAuth web client in the [Google credentials console](https://console.cloud.google.com/apis/credentials) and configure its consent screen.
2. Add the redirect URI: `http://127.0.0.1:8787/api/auth/callback/google` (local) or `https://documents.example.com/api/auth/callback/google` (behind a proxy).
3. Save these settings and restart:
   ```dotenv
   AUTH_GOOGLE_ENABLED=true
   GOOGLE_CLIENT_ID=your-google-client-id
   GOOGLE_CLIENT_SECRET=your-google-client-secret
   BETTER_AUTH_URL=http://127.0.0.1:8787
   ```
4. Once verified, you can optionally disable password login with `AUTH_EMAIL_PASSWORD_ENABLED=false`.

*(Google is the only built-in external provider — OIDC, SAML, and Entra ID aren't supported out of the box. See [Better Auth's Google guide](https://better-auth.com/docs/authentication/google).)*

---

## Transactional email

The app sends verification, password-reset, and Workspace invitation emails. (Invitations are best-effort: even if email fails, the invite exists in-app and its link can be shared directly. Limit: 20 invite emails per Workspace per rolling 24h, and up to 3 resends per invite at least 10 minutes apart, refreshing the 7-day expiry. Note that invite emails show the Workspace name and inviter's name/email.)

**By default (`EMAIL_PROVIDER=local`), emails are never sent** — they're captured in PostgreSQL and logged so you can grab links with `document-extraction mail`. Keep those links private; they grant account access.

### Send email with Cloudflare

1. Add and verify a sending domain in [Cloudflare Email Service](https://developers.cloudflare.com/email-service/get-started/send-emails/) (domain must use Cloudflare DNS; no Worker needed).
2. Grab your [Account ID](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/) and create a scoped [API Token](https://dash.cloudflare.com/profile/api-tokens) with **Account → Email Sending → Edit** for that account only.
3. Configure and restart:
   ```dotenv
   EMAIL_PROVIDER=cloudflare
   EMAIL_FROM_ADDRESS=no-reply@your-domain.example
   EMAIL_FROM_NAME="Document Extraction"
   CLOUDFLARE_ACCOUNT_ID=your-account-id
   CLOUDFLARE_EMAIL_API_TOKEN=your-send-capable-token
   BETTER_AUTH_URL=https://documents.your-domain.example
   ```
4. Request a password reset to an inbox you own and confirm delivery (check Cloudflare's delivery logs if anything bounces).

### Require email verification

On by default (`AUTH_REQUIRE_EMAIL_VERIFICATION=true`). New accounts must click their verification link before signing in (unverified users get a fresh link if they try to sign in again). Don't set this to `false` on shared or invite-only installations — otherwise someone could register an invited or admin email they don't own.

---

## Allow larger uploads

The default max file size is **10 MiB**. To raise it, increase both the per-file limit and the shared in-flight upload budget (plus your reverse proxy's upload limit):

```dotenv
MAX_SOURCE_FILE_BYTES=52428800          # 50 MiB per file
SUBMISSION_MAX_RESERVED_BYTES=268435456 # 256 MiB shared across active uploads
```

Keep in mind that PDF inspection has a hard **32 MiB** cap (plus decoded-content bounds, so heavily compressed PDFs can still hit `pdf_source_file_limit_exceeded`), image preparation has its own memory cap, and your AI provider may enforce smaller payload limits.

---

## Keep original documents

By default, the app keeps extracted results, deletes working files right after successful extraction, and keeps failed working files for **7 days**.

Set `SOURCE_ORIGINAL_RETENTION_ENABLED=true` (or run `document-extraction storage configure`) to keep original files in the installation bucket so users can view them side-by-side and download them later. Changes apply live to **new uploads** across all machines without restarting; existing originals stay until deleted.

Each machine keeps a 512 MiB local cache under `scratch/source-cache` (automatically cleared on deletions, startup, and DB listener reconnects).

### Workspace buckets

Workspace owners and admins can route their Workspace's retained originals (uploads, packet originals, and Evaluation library files) to their own S3-compatible bucket under **Workspaces → Original document storage** (working staging stays in the installation bucket):

- Saving validates write/read/delete with a small test file and requires confirming versioning and Object Lock are disabled.
- Changing buckets only affects new uploads; existing originals stay readable from their old bucket until moved or deleted. Deleting a Document or Workspace cleans up whichever bucket holds its files.
- Keys are encrypted with `MODEL_CREDENTIAL_KEY` and never shown again. Workspace buckets aren't included in `.dxa` backups — back them up separately.
- Link-local / cloud metadata IPs (`169.254.169.254`, etc.) are blocked, while private network addresses are allowed — only make trusted people owners/admins.
- A Workspace bucket retains new originals unless the Workspace disables **Retain original documents** (even when installation-wide `SOURCE_ORIGINAL_RETENTION_ENABLED=false`). To block Workspace buckets globally, set `SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED=false`.

### Moving originals

On the same page, owners and admins can start a background move of existing originals (Documents, packets, children, and Evaluation library files) to the current destination bucket:

- Survives restarts, can be cancelled, and doesn't block uploads/downloads/deletes (throttled to 2 requests per bucket / 4 total).
- Copies through the server, verifies size + SHA-256, switches pointers, and cleans up old copies ~10 minutes later (watch for provider egress fees). Emptied legacy buckets and their keys are removed automatically.
- MCP clients can't trigger moves.

---

## Reference

### Network and access

| Setting | Default | Meaning |
| --- | --- | --- |
| `DOCUMENT_EXTRACTION_LISTEN_ADDRESS` / `HOST` | Loopback (local) / all interfaces (remote provisioning) | Listen address (`DOCUMENT_EXTRACTION_LISTEN_ADDRESS` wins). |
| `PORT` | `8787` | Listen port. |
| `BETTER_AUTH_URL` | App's local URL | Public browser origin (scheme + host + optional port; no path/query). |
| `DOCUMENT_EXTRACTION_STATE_DIR` | `.local/` (source) | Absolute path to data directory (must be a dedicated real folder — rejects `/`, `$HOME`, repo root, symlinks). |
| `DOCUMENT_EXTRACTION_ASSETS_DIR` | `frontend/dist/` (source) | Path to built frontend assets. |
| `DOCUMENT_EXTRACTION_ADMIN_EMAILS` | Empty | Comma-separated emails granted Application admin on **account creation** (also allowed to register in invite-only mode and create Workspaces). |
| `AUTH_TRUSTED_ORIGINS` | Empty | Extra allowed sign-in origins (comma-separated, no wildcards; Vite `:5173` allowed locally). |
| `AUTH_TRUSTED_IP_HEADERS` | Empty | Proxy client-IP header name(s). |
| `DEV_API_ORIGIN` | `http://127.0.0.1:<PORT>` | Dev only: Vite proxy target. |

*Notes:* Treat `localhost` and `127.0.0.1` as distinct origins. Sign-in rate limits are always on (HTTP `429` + `X-Retry-After`; IPv6 grouped by `/64`; resets on restart).

### Accounts and sign-in

| Setting | Default | Meaning |
| --- | --- | --- |
| `AUTH_EMAIL_PASSWORD_ENABLED` | `true` | Allow email + password sign-in. |
| `AUTH_GOOGLE_ENABLED` | `false` | Allow Google sign-in (needs both Google vars). |
| `AUTH_SIGNUP_ENABLED` | `true` | `true` = open sign-up; `false` = invite-only (configured admin emails + pending Workspace invites only). |
| `AUTH_REQUIRE_EMAIL_VERIFICATION` | `true` | Require email confirmation before sign-in. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Unset | Google OAuth credentials (supply both or neither). |

*Notes:* At least one sign-in method must be enabled. There is no built-in default admin user or password. Passwords require ≥8 chars with an uppercase letter, number, and special character; reset links last 1 hour and password changes sign out other sessions. In invite-only mode, only installation admins can create Workspaces; non-admin invitees auto-accept pending invites, don't get a personal Workspace, and can't leave their last Workspace.

### Email

| Setting | Default | Meaning |
| --- | --- | --- |
| `EMAIL_PROVIDER` | `local` | `local` (capture in PostgreSQL) or `cloudflare`. |
| `EMAIL_FROM_ADDRESS` | `no-reply@example.com` (local) | Sender address (must be on your Cloudflare sending domain when using Cloudflare). |
| `EMAIL_FROM_NAME` | `Document Extraction` | Sender display name. |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_EMAIL_API_TOKEN` | Unset | Required for Cloudflare (supply both or neither). |

### Uploads and extraction

| Setting | Default | Meaning |
| --- | --- | --- |
| `MAX_SOURCE_FILE_BYTES` | `10485760` (10 MiB) | Max uploaded PDF/PNG/JPEG/WebP size. |
| `MAX_JSON_REQUEST_BYTES` | `1048576` (1 MiB) | Max JSON body size. |
| `SUBMISSION_MAX_CONCURRENCY` | `24` | Max simultaneous incoming uploads. |
| `SUBMISSION_MAX_RESERVED_BYTES` | `301989888` (288 MiB) | Shared in-flight upload byte budget (must be ≥ `MAX_SOURCE_FILE_BYTES + 40960`). |
| `MODEL_GATEWAY_REQUEST_TIMEOUT_MS` | `300000` (5 min) | Per-request model gateway timeout. |
| `EXTRACTION_RETRY_DELAY_MS` | `1000` | Initial retry wait after transient model errors. |
| `EXTRACTION_MAX_CONCURRENCY`, `EXTRACTION_MAX_CONCURRENCY_LIMIT` | Derived from CPU/RAM | Initial and adaptive max local processing permits (released while waiting on providers). |
| `GO_MODEL_CONCURRENCY` | `2048` (or explicit `EXTRACTION_MAX_CONCURRENCY`) | Per-process ceiling for adaptive provider calls and the queue’s allowance for suspended jobs (`1`–`4096`). |
| `EXTRACTION_ADAPTIVE_CONCURRENCY` | `true` | Dynamically scale local permits with machine load. Provider throttling remains active independently. |
| `EXTRACTION_MAX_BUFFERED` | `10000` | Queued jobs buffered in memory (all jobs persist in PostgreSQL). |

See [Go processor controls](../backend-go/README.md#controls) for PDF worker counts and memory budgets.

**Fixed built-in limits:**

- Max **3 extraction attempts** per document. HTTP 429 retries stay within the current attempt for up to five minutes from the first 429, including any `Retry-After` wait. **Test connection** times out at 30s.
- Auto-selection: max **100** candidate templates and **64 KiB** candidate metadata. Smart splitting: max **128** selected PDF pages and **100** child documents. Split & classification each allow 1 initial pass + up to 2 targeted reassessments.
- PDF rendering: up to **144 DPI**, **2000 px** max side, **64 MiB** lossless PNGs per document.
- PDF inspection: **32 MiB**, **10,000 pages**, 5s timeout, 8 concurrent + 8 waiting (`503 pdf_validation_capacity_unavailable` when full; [limits](../backend/src/lib/pdfInspectionLimits.ts)).
- PDF page operations (subsets/previews): 4 active + 8 waiting, 20s timeout, **32 MiB** per derived PDF / **64 MiB** total, **16 MiB** per preview ([limits](../backend/src/lib/pdfPageOperations.ts)).
- Exports: max **500** documents, **32 MiB** of results, 2 concurrent exports.

### Resources and cleanup

| Setting | Default | Meaning |
| --- | --- | --- |
| `LOCAL_CPU_LIMIT_RATIO` | `0.85` | CPU fraction (0–1] above which new work throttles. |
| `LOCAL_MEMORY_LIMIT_RATIO` | `0.8` | RAM fraction (0–1] above which new work throttles. |
| `MODEL_PREPARATION_MAX_BYTES` | 90% of available memory budget | Cap for document preparation memory (can only be lowered). |
| `MEMORY_PRESSURE_LARGE_SUBMISSION_BYTES` | `4194304` (4 MiB) | Reject uploads at or above this size under OS low-memory pressure. |
| `LOCAL_DISK_RESERVE_BYTES` | `1073741824` (1 GiB) | Minimum free disk space before rejecting uploads (`0` disables). |
| `SOURCE_RETENTION_SWEEP_INTERVAL_MS` | `3600000` (1 hour) | Cleanup sweep interval for unretained working files. |
| `FAILED_SOURCE_RETENTION_MS` | `604800000` (7 days) | How long failed working files stay when retention is off (`0` = next sweep). |
| `SOURCE_ORIGINAL_RETENTION_ENABLED` | `false` | Installation-wide: keep originals for new uploads in installation storage. |
| `SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED` | `true` | Installation-wide: allow Workspace-owned S3 buckets. |
| `DOCUMENT_EXTRACTION_DRAIN_TIMEOUT_MS` | `120000` (2 min) | Graceful drain time on `SIGTERM` ([details](setup.md#drain-on-scale-in)). |
| `LOCAL_ANALYTICS_ENABLED` | `true` | Record privacy-filtered usage events in PostgreSQL. |

---

## Model settings are per Workspace

Each Workspace configures its own AI endpoint under **Workspaces → Model gateway** (owners and admins only; uploads are rejected until set up):

- **Extraction** — Extraction jobs and Evaluations.
- **Document classification & splitting** — Tag-based template selection and Smart splitting (inherits Extraction unless set to **Different model**; custom models don't fall back to Extraction on error).
- **Template assistant** — Draft assistance, prompt suggestions, and Auto generate (inherits Extraction unless set to **Different model**).

Custom role models share the Workspace gateway URL, encrypted API key, and sequential-call toggle, while keeping separate **Direct PDF input** and **Structured output** flags. **Test** verifies text connectivity to each distinct model — it does not verify image/PDF support or provider payload limits.

*Security note:* Workspace admins can point a gateway at any address (including private LAN IPs), so only assign owner/admin roles to trusted users.

## Workspace document processing

Under **Workspaces → Document processing** (right below Model gateway), owners and admins can toggle **Enable smart splitting** and **Exclude blank pages** (both off by default; changes save immediately and apply to future uploads only).

- Smart splitting splits multi-page PDFs into logical documents (images and 1-page PDFs skip splitting; API clients can pass `pages` to restrict input pages without overriding Workspace toggles).
- Blank exclusion requires Smart splitting and only drops pages independently verified as blank (if every selected page is verified blank, the packet completes as **No documents to extract**).
- Explicit template IDs pin one template version for every split child; tag-based selection classifies each child independently. Held items keep their working source until resolved in **Documents** ([browser guide](../mkdocs/docs/usage/document-extraction.md#progress-and-review) · [packet API](../mkdocs/docs/api/overview.md#document-packets-and-review)).
