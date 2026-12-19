# Setup and maintenance

Everything you need after the one-line install in the [README](../README.md): installer flags, daily commands, multi-machine setups, Docker/Kubernetes, backups, upgrades, and troubleshooting.

- [Installing](#installing)
- [Everyday commands](#everyday-commands)
- [Adding and removing machines](#adding-a-machine)
- [Automated provisioning (Docker, Kubernetes, VMs)](#automated-provisioning)
- [Running from source](#running-from-source)
- [Backing up and restoring](#backing-up-and-restoring)
- [Moving to hosted services](#moving-to-hosted-services)
- [Updating](#updating)
- [Uninstalling](#uninstalling)
- [Troubleshooting](#troubleshooting)

---

## Installing

### Supported systems

- **macOS:** Apple Silicon (`arm64`). Intel macOS is not supported.
- **Linux:** `x64` or `arm64` with **glibc 2.36+** (e.g. Debian 12+, Ubuntu 24.04+).
- **Prerequisites:** `bash`, `curl`, `tar`, `unzip`, and `ps`.

Everything else is bundled: the installer downloads its own Bun runtime, Go PDF processor, PDFium renderer, and (for local installs) PostgreSQL and RustFS. No `sudo`, Docker, Go compiler, or system service is needed. The app runs under your own user account and doesn't auto-start on login.

### Where files go

App binaries, settings, and data live in three separate folders (honouring `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, and `XDG_STATE_HOME` if set; spaces in paths are fine):

| What | Default path | Override |
| --- | --- | --- |
| App, runtime, binaries, launcher | `~/.local/share/document-extraction` | `--install-dir DIR` |
| Machine settings (`config.env`) | `~/.config/document-extraction` | `--config-dir DIR` |
| Data, accounts, results, managed PostgreSQL & RustFS | `~/.local/state/document-extraction` | `--state-dir DIR` |

Keep these three folders separate. Managed PostgreSQL stores data and logs under `services/postgres`, and RustFS under `services/objects` inside the state folder. Re-running the installer or updating preserves your existing settings and data.

### First-time setup questions

On a fresh install, the script asks up to six quick questions — press **Enter** to accept each default (Ctrl+C cancels without saving anything):

1. **Where should this installation keep its data?**
   - **On this machine (recommended)** — Runs managed PostgreSQL (over a private Unix socket) and RustFS (S3 on loopback, admin console off).
   - **Services I already run** — Connects to your existing PostgreSQL URL and S3 bucket/region/keys (leave S3 endpoint blank for AWS S3).
2. **Are you using a reverse proxy?** If yes, enter your public browser URL (e.g. `https://documents.example.com`). The app still listens locally; configure the proxy separately.
3. **Do you want Google sign-in?** Defaults to off. If enabled, enter your Google client ID/secret and choose whether to keep email/password login.
4. **Do you want to send email through Cloudflare?** Defaults to off (emails are captured locally in PostgreSQL instead; see [Transactional email](configuration.md#transactional-email)).
5. **Require new accounts to verify their email?** Shown only when both Cloudflare email and email/password login are on.
6. **Keep original documents?** Defaults to **No**. Choose **Yes** to retain originals in the installation bucket after extraction ([details](configuration.md#keep-original-documents)).

Secrets are hidden as you type, remote connections are tested, and PostgreSQL migrations run automatically. To tweak settings later, edit `config.env` for machine-local settings, run `document-extraction config set NAME=value` for installation-wide settings, or run `document-extraction storage configure` for live retention changes. See [Configuration](configuration.md).

### Installer options

Pass flags when piping to Bash using `bash -s --` (prompts still read from your terminal), or download `install.sh` from [Releases](https://github.com/AlexWhitehouse/local-document-extraction/releases) and run it directly:

```bash
curl -fsSL https://github.com/AlexWhitehouse/local-document-extraction/releases/latest/download/install.sh | bash -s -- --no-start
```

| Option | What it does |
| --- | --- |
| `--version vX.Y.Z` | Install a specific release instead of `latest`. |
| `--restore FILE` | Restore an encrypted `.dxa` backup archive. |
| `--recover [FILE]` | Reconnect to existing PostgreSQL & S3 (optionally using a recovery kit). |
| `--no-start` | Install without starting the app (skips startup check for automated provisioning). |
| `--install-dir`, `--config-dir`, `--state-dir` | Override the default folders. |
| `--non-interactive` | Skip prompts. Pass remote services, shared secrets, and public URL to join an existing installation, or omit them for local defaults. Restore/recovery still prompt when needed. |
| `--interactive` | Require a terminal and interactive prompts. |
| `--repo OWNER/REPO` | Download release assets from a compatible fork. |
| `--archive PATH --sha256 HASH` | Install from a local release archive after verifying its SHA-256 checksum. |
| `--service-assets DIR` | Directory containing verified PostgreSQL/RustFS archives (defaults to the `--archive` folder). |
| `--data-config-file PATH`, `--data-config-fd FD` | Load PostgreSQL and S3 settings from a private dotenv file or file descriptor ([var names](configuration.md#installation-data-and-secrets)). |
| `--s3-endpoint`, `--s3-region`, `--s3-bucket` | Pass non-secret S3 settings (omit endpoint for AWS S3). |
| `--join`, `--join-code-file PATH`, `--join-code-fd FD` | Join an existing installation with a one-time join code (prompt, file, or FD). |
| `--join-file PATH` | Join using a passphrase-encrypted offline bundle. |
| `--ref COMMIT --sha256 HASH` | Install from a commit's GitHub source archive using remote services. |

Examples:

```bash
bash install.sh --version v3.1.0 --no-start

bash install.sh \
  --install-dir "$HOME/Applications/Document Extraction" \
  --config-dir "$HOME/.config/document-extraction" \
  --state-dir "$HOME/.local/state/document-extraction"
```

> **Notes:** `--sha256` only proves integrity when the hash comes from a trusted channel separate from the archive. For unattended installs, prefer [environment variables](configuration.md#installation-data-and-secrets) or a pre-populated `config.env` over CLI credentials; you can also mix one remote service with one locally provisioned service.

---

## Everyday commands

Add the launcher folder to your `PATH` (and shell profile) so you can run `document-extraction` from anywhere:

```bash
export PATH="${XDG_DATA_HOME:-$HOME/.local/share}/document-extraction:$PATH"
```

| Command | What it does |
| --- | --- |
| `start` | Start managed PostgreSQL, RustFS, and the app. |
| `stop` | Stop the app, then managed RustFS and PostgreSQL. |
| `run` | Run in the foreground with logs on stdout (`SIGTERM` drains cleanly). Run `migrate` separately. |
| `migrate` | Apply pending PostgreSQL migrations under an advisory lock. |
| `status` | List registered machines, heartbeats, update status, and local service health. |
| `doctor` | Validate settings, test PostgreSQL/S3 connections, and check the running app. |
| `mail` | Show locally captured verification, reset, and invitation links (keep output private!). |
| `config set NAME=value` | Update installation-wide settings in PostgreSQL (restart app processes to apply). |
| `storage configure` | Change original-document retention and Workspace bucket policy live across all machines. |
| `export --output FILE` | Write a passphrase-encrypted online backup (`.dxa`). |
| `export schedule` | Set up automatic recurring backups to a local folder or S3 bucket. |
| `recovery-kit` | Write an encrypted recovery kit with connection details, secrets, and CA certs. |
| `add-machine` | Issue a one-time join code (or offline `--file` bundle) to add another machine. |
| `leave` | Drain this machine and remove it from the registry (local services keep running). |
| `remove-machine <id>` | Remove a dead/lost machine from the registry (get its ID from `status`). |
| `move-data` | Move installation data between on-machine and hosted PostgreSQL/S3. |
| `rotate-ca` | Rotate the private TLS CA used by managed services across peers. |
| `update [TAG]` | Upgrade to the latest or a specific release (see [Updating](#updating)). |
| `update --finish-postgres-upgrade` | Delete the old PostgreSQL cluster/binaries left over after a major upgrade. |

Restart the app after editing `config.env`. Give every app process its own scratch directory, and point load balancer readiness checks at `GET /v1/ready` (`503` during maintenance, drain, or schema mismatch). `GET /v1/health` exposes runtime diagnostics.

---

## Adding a machine

Run `document-extraction add-machine` on a running machine. You'll pick two addresses — one for your load balancer to reach the app and one for machines to talk to each other (these can be different networks, e.g. LAN + Tailscale / MagicDNS) — plus the load balancer's public HTTPS URL.

If that machine hosts managed PostgreSQL or RustFS, `add-machine` restarts them with TLS signed by a private installation CA (causing a brief dip). Keep the services host running — on-machine services are a single point of failure until you run [`move-data`](#moving-to-hosted-services) to hosted PostgreSQL and S3.

Run the printed installer command on the new machine within **30 minutes** (treat unused join codes like passwords). Enter the join code and the new machine's load balancer address, add the printed host:port to your load balancer, verify `GET /v1/ready`, and check `document-extraction status`.

**Firewall / overlay rules:**

| Destination | Allow from |
| --- | --- |
| App (`TCP 8787` default) | Load balancer |
| Join listener (`TCP 8788` default) | Joining machine |
| Managed PostgreSQL (`TCP 5432`) | Joined machines (machine-to-machine network) |
| Managed RustFS (port in `DOCUMENT_EXTRACTION_S3_ENDPOINT`) | Joined machines (machine-to-machine network) |

Managed PostgreSQL allows one source IP per joined machine, so make sure the joining machine reaches the issuer and PostgreSQL from the same source IP. If a join is interrupted (`.pending-machine-join` in the state dir), re-run the installer with the same directories for recovery instructions, stop any published launcher, request a fresh join code, and install into fresh directories (removing any custom machine ID first).

## Load balancing

Use least-connections or least-outstanding-requests balancing. Each machine admits a bounded number of uploads at a time, and machines can differ in speed. Round-robin keeps sending the same share of uploads to a slow machine after its admission queue is full. In one benchmark, a fast and a slow machine behind round-robin completed **5.9** Documents/s. The fast machine alone completed **31.6**. If your balancer offers only round-robin, give slower machines a lower weight.

- Point active health checks at `GET /v1/ready` and expect `200`.
- Under load, `POST /v1/extract` returns `503 local_submission_capacity_unavailable` with `Retry-After`. This is backpressure from a healthy machine. Don't count it as a failure in passive health checks or outlier detection, or the balancer removes healthy machines when they are busiest. Clients retry after the `Retry-After` delay.
- Keep WebSocket upgrades enabled for `/v1/workspaces/*/live`.

**Caddy**

```caddyfile
documents.example.com {
  reverse_proxy 10.0.0.11:8787 10.0.0.12:8787 {
    lb_policy least_conn
    health_uri /v1/ready
    health_interval 5s
  }
}
```

If you enable passive health checks with `fail_duration`, leave `503` out of `unhealthy_status`.

**nginx**

```nginx
upstream document_extraction {
  least_conn;
  server 10.0.0.11:8787;
  server 10.0.0.12:8787;
}
```

Leave `http_503` out of `proxy_next_upstream`, so a busy machine's `503` does not count towards `max_fails`. Open-source nginx has no active health checks. Remove a machine from the upstream before you drain it.

**HAProxy**

```haproxy
backend document_extraction
  balance leastconn
  option httpchk GET /v1/ready
  http-check expect status 200
  server app1 10.0.0.11:8787 check
  server app2 10.0.0.12:8787 check
```

Don't add `observe layer7` to the servers, because it counts `503` responses as errors.

**Cloud load balancers**

- AWS Application Load Balancer: set the target group attribute `load_balancing.algorithm.type` to `least_outstanding_requests`, with a health check on `/v1/ready`.
- Google Cloud Application Load Balancer (global external or regional, not classic): set the backend service `localityLbPolicy` to `LEAST_REQUEST`, with a health check on `/v1/ready`. If you enable outlier detection, set a high error threshold, because it counts `503` responses.

## Rotating certificates

Managed PostgreSQL and RustFS renew their server certificates automatically within 30 days of expiry; `status` and `doctor` warn within one year of the private CA expiring.

To rotate the CA (on expiry or suspected compromise), run `document-extraction rotate-ca` on the services host while peers are running. Peers install the dual-CA bundle, services switch to new certificates, peers verify fresh connections, and the old CA + key are deleted.

- If a peer is stopped, start it so rotation can finish — or remove a permanently lost peer from another shell with `document-extraction remove-machine <id>` (it will need a fresh join to return).
- If interrupted, re-run `document-extraction rotate-ca` to resume. You can run `document-extraction rotate-ca --abort` only before server certificate reissue starts.

## Removing a machine

Remove the machine from your load balancer, then run `document-extraction leave` on it to drain active work cleanly. For a lost machine, get its ID from `status` and run `document-extraction remove-machine <id>` on a surviving machine.

Both commands remove the registration, revoke its join, close PostgreSQL sessions tagged with its machine ID, and drop managed PostgreSQL network admission for unused IPs. **Shared credentials stay valid**, so if a machine was lost or compromised:

1. Block its IPs in hosted PostgreSQL/S3 firewalls and terminate any remaining DB sessions.
2. Rotate the shared PostgreSQL owner password and S3 access keys, update `DOCUMENT_EXTRACTION_POSTGRES_URL` and S3 keys on surviving machines, and revoke the old keys.
3. If `BETTER_AUTH_SECRET` or `MODEL_CREDENTIAL_KEY` were exposed, coordinate a shutdown and run kitless recovery (`install.sh --recover`) against your external services to regenerate all installation secrets (users will sign in again, MCP clients will reconnect, and saved provider/Workspace credentials must be re-entered).
4. Revoke any exposed provider secrets and generate a fresh recovery kit.

Move data off a services host before retiring it. Removing the very last machine requires `document-extraction leave --confirm-recovery-kit`.

---

## Automated provisioning

Autoscaling requires shared remote PostgreSQL and S3 — app machines self-register at startup without a manual join. Pass the same environment variables to both the migration job and every app instance ([details](configuration.md#installation-data-and-secrets)):

| Variable | Purpose |
| --- | --- |
| `DOCUMENT_EXTRACTION_POSTGRES_URL` | PostgreSQL owner connection URL. |
| `DOCUMENT_EXTRACTION_S3_REGION`, `DOCUMENT_EXTRACTION_S3_BUCKET` | S3 region and pre-created bucket. |
| `DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID`, `DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY` | Bucket credentials. |
| `DOCUMENT_EXTRACTION_S3_ENDPOINT` | S3-compatible endpoint (omit for AWS S3). |
| `BETTER_AUTH_SECRET`, `MODEL_CREDENTIAL_KEY` | Shared installation secrets (reuse existing values when scaling out). |
| `BETTER_AUTH_URL` | Public load balancer origin (e.g. `https://documents.example.com`). |

Run `document-extraction migrate` as a deploy step (5-minute statement timeout, 5-second lock timeout; rolls back cleanly on timeout), then start app instances with `document-extraction run`. Runtime queries use a 9s DB / 10s client timeout.

Useful machine-level overrides:

- `PORT` (default `8787`), `DOCUMENT_EXTRACTION_LISTEN_ADDRESS` (load-balancer bind), `DOCUMENT_EXTRACTION_MACHINE_ADDRESS` (private address advertised in `status`).
- `DOCUMENT_EXTRACTION_MACHINE_ID` — Set to a unique ID such as a Pod name or EC2 instance ID (defaults to a random UUID). Stale registrations clear after `DOCUMENT_EXTRACTION_MACHINE_STALE_AFTER_MS` (default `600000` ms / 10 min; keep consistent across machines).

Recurring maintenance runs at least once per interval across eligible machines using repeatable sweeps and stable export archive names.

### Rolling deploys

Upgrade **one stable release at a time** (note: the migration that first encrypts installation provider credentials requires stopping older machines first):

1. Run `document-extraction migrate` from the new release and wait for it to finish. The immediate previous release stays ready while schema versions overlap.
2. Start new machines with `document-extraction run`, wait for `GET /v1/ready` → `200`, and drain/replace old machines gradually out of load balancer rotation.
3. Check `document-extraction status` to verify no unsupported release registrations remain before later contract migrations.

Skipping a stable release causes old machines to fail readiness and drain after migration.

### Container image

Pull the multi-arch (`amd64` + `arm64`) digest published in the GitHub release notes (`ghcr.io/alexwhitehouse/local-document-extraction@sha256:…`). It runs as UID/GID `1000` on a read-only root filesystem — just mount a writable `/scratch` tmpfs or volume:

```bash
docker run --rm --read-only --env-file provisioning.env "$IMAGE" migrate
docker run --rm --name documents --read-only --env-file provisioning.env \
  --tmpfs /scratch:rw,uid=1000,gid=1000,mode=0700,size=2g -p 8787:8787 "$IMAGE"
docker exec documents document-extraction status
```

*(Repo maintainers: mark the GHCR package public after its first push so pulls don't require credentials.)*

### Kubernetes

Manifests in `deploy/kubernetes/` read installation env vars from a Secret named `document-extraction`. Create the Secret, replace the placeholder image digest in both [migrate.yaml](../deploy/kubernetes/migrate.yaml) and [app.yaml](../deploy/kubernetes/app.yaml) (requires Kubernetes 1.33+ for the `preStop` sleep hook), and apply:

```bash
kubectl apply -f deploy/kubernetes/migrate.yaml
kubectl wait --for=condition=complete job/document-extraction-migrate --timeout=10m
kubectl apply -f deploy/kubernetes/app.yaml
```

Delete the completed migration Job before applying the next release's Job.

### VM images and systemd

- **Packer / cloud-init:** Export your remote env vars and run `install.sh --non-interactive --no-start` to write `config.env` and install the launcher without starting or migrating. Omit machine-specific vars when baking a shared image.
- **systemd:** Create a `document-extraction` user owning `/opt/document-extraction`, `/etc/document-extraction`, and `/var/lib/document-extraction`, install as that user with `--install-dir`, `--config-dir`, and `--state-dir`, run migrations, copy [deploy/document-extraction.service](../deploy/document-extraction.service) to `/etc/systemd/system/`, and run `systemctl daemon-reload && systemctl enable --now document-extraction`. View logs with `journalctl -u document-extraction`.
- **AWS Auto Scaling:** [deploy/aws-launch-template.yaml](../deploy/aws-launch-template.yaml) reads Bash-compatible env assignments from an SSM SecureString, verifies `deploy/document-extraction.service` against `SystemdUnitSha256`, installs a pinned release under `/var/lib/document-extraction-home` (state in `/var/lib/document-extraction`), and starts systemd. Health-check `/v1/ready` on port `8787` and run migrations before rollout.
- **Validation scripts:** Validate manifests with `scripts/validateProvisioning.sh` (Ruby + optional `kubeconform`), or smoke-test against disposable Postgres/S3 with `scripts/containerSmoke.sh provisioning.env` or `sudo scripts/systemdSmoke.sh dist/release/document-extraction.tar.gz provisioning.env`.

### Drain on scale-in

Point load balancer readiness at `GET /v1/ready`. On `SIGTERM`, `/v1/ready` immediately returns `503`, new claims stop, and active work finishes for up to `DOCUMENT_EXTRACTION_DRAIN_TIMEOUT_MS` (default **2 minutes**). At the deadline, active jobs are cancelled (waiting up to 7s for processor acknowledgement), leases are handed back without burning a retry, WebSockets close with `1012` (so browsers reconnect elsewhere), and the machine deregisters. A second `SIGTERM` or `SIGKILL` skips cleanup and forces peers to wait for lease expiry.

Set your platform's termination grace period longer than the drain timeout (allowing for LB propagation, hooks, and cleanup; keep in mind model calls can run up to `MODEL_GATEWAY_REQUEST_TIMEOUT_MS`, default 5 minutes):

- **Kubernetes:** Uses a 5s `preStop` hook inside a 160s `terminationGracePeriodSeconds` and a `PodDisruptionBudget` keeping at least one Pod ready ([lifecycle hooks](https://kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/), [PDB](https://kubernetes.io/docs/tasks/run-application/configure-pdb/)).
- **AWS ASG:** Add an `autoscaling:EC2_INSTANCE_TERMINATING` lifecycle hook that removes the instance from new traffic, sends `SIGTERM`, waits for exit, and completes the action ([AWS docs](https://docs.aws.amazon.com/autoscaling/ec2/userguide/lifecycle-hooks.html)).
- **systemd:** Keep `KillMode=mixed` (so `SIGTERM` goes to Bun first) and `TimeoutStopSec` above the drain timeout.

### Private metrics listener

Enable Prometheus scraping per machine in `config.env` or the environment, then restart:

| Variable | Value |
| --- | --- |
| `DOCUMENT_EXTRACTION_METRICS_PORT` | Dedicated `/metrics` port (e.g. `9091`; `0` for ephemeral; unset to disable). |
| `DOCUMENT_EXTRACTION_METRICS_HOST` | Bind IP (default `127.0.0.1`). |
| `DOCUMENT_EXTRACTION_METRICS_TOKEN` | Bearer token (`openssl rand -hex 32`); required on non-loopback binds, optional on loopback. |

The listener speaks HTTP — keep it off the public load balancer (the main app returns `404` for `/metrics`) and either scrape over an encrypted overlay or put a local TLS proxy in front of loopback.

Every target exports local permits/jobs/WebSockets/drain state plus the installation-wide PostgreSQL queue (`scope="installation"`, cached 2s — aggregate with `max` across targets). Runnable counts exclude retry backoffs and jobs blocked by `sequential_calls`.

### Suggested scaling policy

Start with **2 machines**. Scale out by +1 when runnable jobs exceed `5 × machines` or the oldest waiting job exceeds `60s`. Scale in one at a time after the runnable queue stays empty for **10 minutes** (minimum 2). Cap max replicas to fit your PostgreSQL connection budget and model gateway capacity.

Each Go processor allows up to 2,048 provider calls by default so that slow requests can overlap while local permits remain available for CPU work. The processor lowers concurrency when the gateway throttles requests. If several machines share a known quota, set [`GO_MODEL_CONCURRENCY`](configuration.md#uploads-and-extraction) per machine to fit the total. Existing explicit values, including `96`, still apply. An explicit `EXTRACTION_MAX_CONCURRENCY` supplies the ceiling when `GO_MODEL_CONCURRENCY` is unset.

### Kubernetes with Prometheus

Scrape each Pod in a `document-extraction` Prometheus job with `metrics_path: /metrics` and your mounted bearer token (assuming Deployment `document-extraction` in namespace `documents`, with `kube-state-metrics`):

```yaml
groups:
  - name: document-extraction-scaling
    interval: 30s
    rules:
      - record: document_extraction_scaling_waiting
        expr: max(document_extraction_runnable_jobs_waiting{job="document-extraction",scope="installation"})
      - record: document_extraction_scaling_oldest_seconds
        expr: max(document_extraction_oldest_waiting_job_age_seconds{job="document-extraction",scope="installation"})
      - record: document_extraction_scaling_current_replicas
        expr: max(kube_deployment_status_replicas{namespace="documents",deployment="document-extraction"})
      - record: document_extraction_scaling_queue_idle
        expr: >-
          (max_over_time(document_extraction_scaling_waiting[10m30s]) == bool 0) *
          (count_over_time(document_extraction_scaling_waiting[10m30s]) >= bool 21)
      - record: document_extraction_scaling_desired_replicas
        expr: >-
          (1 - document_extraction_scaling_queue_idle) *
          (document_extraction_scaling_current_replicas +
            (((document_extraction_scaling_waiting > bool (5 * document_extraction_scaling_current_replicas)) +
              (document_extraction_scaling_oldest_seconds > bool 60)) > bool 0))
```

Pair those rules with either **KEDA** or **HPA + Prometheus Adapter** (both cap at 10 replicas and step by at most 1 Pod/min):

#### KEDA Prometheus scaler

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: document-extraction
  namespace: documents
spec:
  scaleTargetRef: {name: document-extraction}
  minReplicaCount: 2
  maxReplicaCount: 10
  advanced:
    horizontalPodAutoscalerConfig:
      behavior:
        scaleUp:
          policies: [{type: Pods, value: 1, periodSeconds: 60}]
        scaleDown:
          stabilizationWindowSeconds: 0
          policies: [{type: Pods, value: 1, periodSeconds: 60}]
  triggers:
    - type: prometheus
      metricType: AverageValue
      metadata:
        serverAddress: http://prometheus.monitoring.svc:9090
        query: document_extraction_scaling_desired_replicas
        threshold: "1"
        ignoreNullValues: "false"
```

*(If your KEDA version requires `metricName`, set it to `document_extraction_scaling_desired_replicas`. [KEDA docs](https://keda.sh/docs/latest/scalers/prometheus/))*

#### Horizontal Pod Autoscaler with Prometheus Adapter

Prometheus Adapter external rule:

```yaml
externalRules:
  - seriesQuery: 'document_extraction_scaling_desired_replicas'
    resources: {namespaced: false}
    name:
      matches: '^document_extraction_scaling_desired_replicas$'
      as: document_extraction_scaling_desired_replicas
    metricsQuery: document_extraction_scaling_desired_replicas
```

HPA manifest:

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: document-extraction
  namespace: documents
spec:
  scaleTargetRef: {apiVersion: apps/v1, kind: Deployment, name: document-extraction}
  minReplicas: 2
  maxReplicas: 10
  behavior:
    scaleUp:
      policies: [{type: Pods, value: 1, periodSeconds: 60}]
    scaleDown:
      stabilizationWindowSeconds: 0
      policies: [{type: Pods, value: 1, periodSeconds: 60}]
  metrics:
    - type: External
      external:
        metric: {name: document_extraction_scaling_desired_replicas}
        target: {type: AverageValue, averageValue: "1"}
```

#### CloudWatch with an EC2 Auto Scaling group

Set min capacity to `2`, enable 1-minute `GroupInServiceInstances`, and publish 1-minute `Maximum` samples for `RunnableJobsWaiting` and `OldestWaitingJobAgeSeconds` under namespace `DocumentExtraction` (dimension `AutoScalingGroupName`, publishing `0` only on successful scrapes):

| Alarm | Condition | Action |
| --- | --- | --- |
| **Scale out** | `IF((q > 5 * n) OR (a > 60), 1, 0) > 0` for 1 period (`notBreaching` on missing data). | +1 instance, 60s cooldown. |
| **Scale in** | `RunnableJobsWaiting < 1` for 10/10 periods (`notBreaching` on missing data). | -1 instance, ≥60s cooldown + drain time. |

---

## Running from source

Follow [Contributing](../CONTRIBUTING.md#set-up) to install dependencies, start services, and run the app, then [connect a Workspace model](configuration.md#model-settings-are-per-workspace).

`bun run services` downloads pinned PostgreSQL and RustFS binaries under `.local/services` and writes `.local/services/config.env`. Manage them with `bun run services status`, `doctor`, or `stop`. Override `.local/` with `DOCUMENT_EXTRACTION_STATE_DIR`.

---

## Backing up and restoring

Backups include accounts, sessions, documents, results, captured mail links, and encryption keys — **store them privately outside the app and repo directories.**

### Export and restore

Take an encrypted online backup anytime:

```bash
document-extraction export --output backup.dxa
```

You'll be prompted for a passphrase. The `.dxa` archive bundles a PostgreSQL snapshot, referenced installation-bucket objects, installation settings, and both secrets. *(Workspace-owned S3 buckets stay in their own providers — back them up separately and keep them reachable for restores.)* Exports wait for in-flight Source deletes before taking the snapshot.

Restore into **fresh directories** and an **empty database** using the **same release** (update afterward if needed):

```bash
bash install.sh --restore backup.dxa
```

Keep the same public URL if you want existing browser sessions to stay logged in. If a restore is interrupted, re-run `install.sh --restore` with the same archive, passphrase, and directories to resume — ordinary startup stays blocked until verification completes.

### Schedule automatic exports

Run `document-extraction export schedule` to configure recurring backups (defaults: daily at `02:00` local time, keeping 7 archives) to either:

- **A local folder** — Keep the hidden marker file created by setup. For multi-machine failover, mount the same writable path at the same absolute path on every export worker.
- **A separate S3 bucket** — Must be a different bucket from the installation bucket, with list/read/write/delete permissions under the backup prefix.

Store the passphrase in a password manager (the schedule encrypts it with `MODEL_CREDENTIAL_KEY`). Any online machine with matching PostgreSQL client tools can run scheduled exports (the container ships PG 16–19 clients; native installs fetch what they need). Old archives are pruned only after verifying the new one. Check `status` or `doctor` for last-run health, and re-create your schedule after a restore.

### Recover an installation from its existing services

Interactive setup writes a passphrase-encrypted **recovery kit** (re-run `document-extraction recovery-kit` whenever you rotate service credentials or after unattended setup):

```bash
document-extraction recovery-kit
bash install.sh --recover recovery.dxa
```

A recovery kit holds connection settings, both installation secrets, and public CA bundles (with SHA-256 verification) so you can reconnect a machine to surviving PostgreSQL + S3 without losing sessions or saved credentials.

Lost both your machines and your recovery kit? Run `bash install.sh --recover` and enter your surviving PostgreSQL and S3 details directly. Once it verifies no machines are live and the bucket matches the database, it regenerates the installation secrets and JWT signing key — users will sign in again, MCP clients will reconnect, and saved Google/Cloudflare/Workspace credentials must be re-entered.

---

## Moving to hosted services

To migrate between on-machine services and hosted PostgreSQL/S3 (in either direction), run on a registered machine while all peers are online:

```bash
document-extraction move-data
```

Pick a fresh PostgreSQL database and an unused bucket. The tool copies objects online first, then enters a short maintenance pause to drain active work, copy PostgreSQL, transfer delta objects, verify counts/sizes/checksums, and switch every machine. Environment-provisioned machines should be redeployed with the new settings using the same `DOCUMENT_EXTRACTION_MACHINE_ID`.

- If a peer fails to reconnect within 10 minutes, fence its access to both old and new services and run `document-extraction remove-machine <id> --confirm-access-revoked` on the destination (on the services host for managed PG) to end maintenance.
- If interrupted before cutover, run `document-extraction move-data --cleanup` from the source to delete partial copies.
- When moving back to shared on-machine services, run `move-data` on the new services host with TCP `5432` and the RustFS port open to peers.
- Once everything looks healthy, delete the old data with `document-extraction move-data --finish` (verifies retirement markers before deleting anything; Workspace-owned buckets stay untouched) and generate a new recovery kit.

---

## Updating

### Installer setup

1. Make a fresh encrypted backup (`document-extraction export --output backup.dxa`).
2. Stop the app (`document-extraction stop`).
3. Run `document-extraction update` (or `document-extraction update vX.Y.Z`).
4. Check `document-extraction status` and verify in the browser.

Updates refuse to run while the app is active, preserve settings/data, and snapshot state under `backups/before-*` in the app folder before migrating.

**Managed PostgreSQL major upgrades:** Run `update` from a terminal on the services host. The installer pauses the installation, drains peers, writes an encrypted `.dxa` fallback export (make sure you have disk space for the export + both clusters), and runs `pg_upgrade`. Update other machines afterward. If `pg_upgrade` fails, `document-extraction start` brings the previous release back up; once verified, clean up the old cluster with `document-extraction update --finish-postgres-upgrade`. If interrupted partway (leaving `postgres-upgrade-incomplete.json`), simply re-run the installer for the same release and directories to let the journal finish or roll back.

*(For external PostgreSQL, use your provider's upgrade process — PostgreSQL 16+ is required.)*

### Source checkout

1. Stop the app and back up data outside the repo.
2. Check out the target tag/commit and run `bun install --frozen-lockfile`.
3. Validate configuration, then run `bun run migrate && bun run build` and restart.

Always check the release notes first, and never run `git clean -xfd` in a checkout holding `.local/` or `.env`.

---

## Uninstalling

1. Run `document-extraction stop`.
2. Remove the app folder (default `~/.local/share/document-extraction`) and any shell aliases/shortcuts.

Your config (`~/.config/document-extraction`) and data (`~/.local/state/document-extraction`) folders are kept in case you reinstall. Delete them too if you want everything permanently wiped. (Before deleting a source checkout, move `.local/` and `.env` somewhere safe first.)

---

## Troubleshooting

### Joining when the listener is unreachable

If firewalls block the join listener (`TCP 8788`), use an encrypted offline bundle instead (the new machine still needs PostgreSQL and S3 access):

1. On a running machine: `document-extraction add-machine --file join.bundle` (for managed PostgreSQL, provide the new machine's source IP; store the printed passphrase separately).
2. Copy `join.bundle` to the new machine and run `bash install.sh --version <printed-release> --join-file join.bundle`.
3. Enter the passphrase and the new machine's load balancer address. Bundles are single-use and expire after **24 hours**.

### Common issues

| Symptom | Fix |
| --- | --- |
| **No verification email** | Email verification is on by default. Without Cloudflare, read captured links with `document-extraction mail` (or check the server log). |
| **Email or Google links point to the wrong URL** | Set `BETTER_AUTH_URL` to your exact browser origin (including port), restart, and request a fresh link. |
| **No Google sign-in button** | Set `AUTH_GOOGLE_ENABLED=true`, supply both Google credentials, and restart. |
| **Account sign-up fails** | With `AUTH_SIGNUP_ENABLED=false`, only `DOCUMENT_EXTRACTION_ADMIN_EMAILS` or emails with a pending Workspace invitation can register. |
| **Port already in use** | Stop the conflicting process or change `PORT` (and update `BETTER_AUTH_URL` if it includes the port). |
| **"Frontend build not found"** | Run `bun run build`, or check `DOCUMENT_EXTRACTION_ASSETS_DIR`. |
| **"Workspace model not configured"** | Configure the model under **Workspaces → Model gateway** (global model env vars aren't used). |
| **Saved model credentials unreadable** | Restore the matching `MODEL_CREDENTIAL_KEY` in `config.env`, or re-enter the key in Workspace settings. |
| **Upload too large** | Raise `MAX_SOURCE_FILE_BYTES`, `SUBMISSION_MAX_RESERVED_BYTES` ([limits](configuration.md#uploads-and-extraction)), and your reverse proxy's body limit. |
| **Uploads report busy / prep fails** | Check free RAM, free disk space, and PDF size. Inspect `GET /v1/health` for resource diagnostics. |
| **Cloudflare email fails** | Verify your sending domain, API token permissions, `EMAIL_FROM_ADDRESS`, and Cloudflare delivery logs. |

When opening an issue, include the app version, OS, CPU architecture, command, and error code — **never** include `.env`, `config.env`, data folders, captured mail links, model keys, or real documents.
