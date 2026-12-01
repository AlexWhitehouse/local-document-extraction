# Setup and maintenance

This guide follows the quick installation in the [README](../README.md). It covers installer options, daily commands, source checkouts, backups, updates, and fault correction.

- [Installing](#installing)
- [Everyday commands](#everyday-commands)
- [Automated provisioning](#automated-provisioning)
- [Running from source](#running-from-source)
- [Backing up and restoring](#backing-up-and-restoring)
- [Moving to hosted services](#moving-to-hosted-services)
- [Updating](#updating)
- [Uninstalling](#uninstalling)
- [Troubleshooting](#troubleshooting)

## Installing

### Supported systems

The installer supports **macOS arm64** and **Linux x64 and arm64 with glibc 2.36 or later**, including Debian 12 and Ubuntu 24.04. Intel macOS is unsupported. Installation requires Bash, `curl`, `tar`, `unzip`, and `ps`. The installer downloads its own Bun runtime. Release archives include the Go document processor and its PDFium renderer; a Go compiler is not needed for release installations. Source builds download a pinned, checksum-verified PDFium library once.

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

To change machine settings later, edit `config.env`. Use `document-extraction config set NAME=value` for installation-wide settings. Use `storage configure` to change original document storage policy on running machines. [Configuration](configuration.md)

### Installer options

To pass options through the installation pipe, use `bash -s --`:

```bash
curl -fsSL https://github.com/AlexWhitehouse/local-document-extraction/releases/latest/download/install.sh | bash -s -- --no-start
```

Setup questions still use the terminal when the script is piped into Bash. You can also download `install.sh` from the [releases page](https://github.com/AlexWhitehouse/local-document-extraction/releases). Review the script before running it with these options:

| Option | Function |
| --- | --- |
| `--version vX.Y.Z` | Install the specified release instead of the latest release. |
| `--restore FILE` | Restore an encrypted installation export. |
| `--recover [FILE]` | Reconnect to existing data services, with an optional recovery kit. |
| `--no-start` | Leave the app stopped. The installer skips startup verification for automatically provisioned machines. |
| `--install-dir`, `--config-dir`, `--state-dir` | Use different folders. See [Where files go](#where-files-go). |
| `--non-interactive` | Skip first-install questions. Supply both remote services, both shared secrets and the public URL to provision a machine for an existing installation. With no remote settings, use on-machine services. Restore and recovery still prompt for required information. |
| `--interactive` | Require setup questions. Installation fails without a terminal. |
| `--repo OWNER/REPO` | Install from a fork with compatible release files. |
| `--archive PATH --sha256 HASH` | Install from a downloaded release archive. |
| `--service-assets DIR` | Read the verified service assets from this folder. With `--archive`, the default is the archive’s folder. |
| `--data-config-file PATH`, `--data-config-fd FD` | Read existing PostgreSQL and S3 settings from a private dotenv file or an open file descriptor. See [Installation data and secrets](configuration.md#installation-data-and-secrets) for the variable names. |
| `--s3-endpoint`, `--s3-region`, `--s3-bucket` | Supply non-secret S3 settings. Omit the endpoint for AWS S3. |
| `--join`, `--join-code-file PATH`, `--join-code-fd FD` | Read a one-time machine join code from a hidden prompt, a private file or an open file descriptor. |
| `--join-file PATH` | Read a passphrase-encrypted offline join bundle. |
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
| `run` | Serve in the foreground with logs on standard output. Send SIGTERM to drain and stop. Run database migrations as a separate deploy step. |
| `migrate` | Apply pending PostgreSQL migrations and record the release version. Concurrent invocations share a PostgreSQL advisory lock. |
| `status` | Show registered machines, their last heartbeat and whether they need an update. Installer-managed background services also report local status. |
| `leave` | Stop this app process from claiming work, finish or release its claims, and remove it from the machine registry. Local PostgreSQL and RustFS keep running. |
| `remove-machine <id>` | Remove a lost machine from the registry using its ID from `status`. Any leases it held expire on their usual schedule. |
| `doctor` | Validate settings, test connections to PostgreSQL and S3, and check the running app. |
| `mail` | Read captured verification, reset and invitation links from the installation's PostgreSQL database when Cloudflare delivery is disabled. Keep this output private. These links provide account access. |
| `config set NAME=value` | Save installation settings in PostgreSQL. Restart each app process to apply them. |
| `update [TAG]` | Install the latest or specified release. See [Updating](#updating). |
| `update --finish-postgres-upgrade` | Delete retained PostgreSQL data and binaries after confirmation. |
| `storage configure` | Change whether to keep new originals and allow Workspace buckets across the installation. Running machines apply changes automatically. See [Keep original documents](configuration.md#keep-original-documents). |

To use `document-extraction start` without the full path, add the launcher folder to `PATH`:

```bash
export PATH="${XDG_DATA_HOME:-$HOME/.local/share}/document-extraction:$PATH"
```

For future terminals, add this line to your shell profile.

The app reads `config.env` at startup. Restart after edits. Give each app process its own scratch directory. App processes sharing the same installation connect to the same PostgreSQL database and S3 bucket.

Configure load balancers to use `GET /v1/ready`. It returns 503 while the installation is in maintenance mode, while the machine is draining, or when the machine's release is outside the schema's supported release range. `GET /v1/health` serves runtime diagnostics.

## Adding a machine

Run `document-extraction add-machine` on a running machine. Select the address the load balancer uses to reach the app and the address the machines use to reach each other. The two can be on different networks, such as a LAN and Tailscale. The command lists available addresses and accepts a local hostname such as a MagicDNS name. When prompted for the public URL, enter the HTTPS origin of the load balancer.

If the issuing machine runs PostgreSQL or RustFS, the command restarts those services with TLS using a private installation CA. The existing app may be briefly unavailable. Keep the services host running. On-machine services make it a single point of failure. Use `move-data` to transfer the data to services that can survive the loss of that machine.

Paste the printed installer command on the new machine within 30 minutes. It installs the same release and prompts for the join code, then verifies the join listener certificate and prompts for the new machine's load balancer address. Add the address and port it prints to the load balancer and check `GET /v1/ready`. Run `document-extraction status` to see the new machine. Treat an unused join code as a credential.

An interrupted join leaves a `.pending-machine-join` directory in the state directory. Rerun the installer with the same directories to see the recovery instructions. If the launcher was published, stop the interrupted machine with the printed `stop` command. Request a fresh join code or bundle and use the fresh installation, configuration and state directories printed by the installer. If the interrupted machine registered with a custom ID, remove it from a surviving machine before reusing that ID.

Allow the following connections in your firewall or overlay ACLs.

| Destination | Allow traffic from |
| --- | --- |
| App, TCP 8787 by default | The load balancer |
| Join listener, TCP 8788 by default | The machine joining the installation |
| Managed PostgreSQL, TCP 5432 | Joined machines on the machine-to-machine network |
| Managed RustFS S3 API, the port shown in `DOCUMENT_EXTRACTION_S3_ENDPOINT` | Joined machines on the machine-to-machine network |

PostgreSQL allows one source IP per joined machine. Make sure the joining machine reaches the issuer and PostgreSQL using the same machine-to-machine source IP. For external services, open the ports required by your providers. Run `document-extraction doctor` on the new machine if PostgreSQL's round trip is above 10 ms or an overlay address is missing.

## Rotating certificates

The installation renews managed PostgreSQL and RustFS server certificates automatically within 30 days of expiry. `document-extraction status` and `document-extraction doctor` warn within one year of the private CA's expiry. Rotate the CA before it expires or when you suspect its key has been compromised.

Run `document-extraction rotate-ca` on the services host while the installation is running. Each enrolled peer installs a bundle containing both CAs. Once all peers confirm, the services reload certificates signed by the new CA. After each peer verifies fresh connections, the installation removes the old CA and deletes its private key on the services host.

The command lists stopped peers by machine ID. Start them to continue the rotation. If a peer is lost, run `document-extraction remove-machine <id>` from another administrator shell on the installation, then resume the rotation. A removed peer needs a fresh join to return.

If interrupted, rerun `document-extraction rotate-ca` on the services host to resume. Use `document-extraction rotate-ca --abort` to restore the original trust bundle before server certificate reissue begins. After reissue begins, resume the rotation through completion.

The command lists any machines it is waiting for. Start an offline machine so it can confirm, or take it out of the load balancer and run `document-extraction remove-machine <id>` if you need to proceed without it. To return it to the installation, use a fresh join code or [join bundle file](#joining-when-the-listener-is-unreachable) with fresh installation directories. Codes and files issued during rotation carry the replacement CA fingerprint. If you abort, issue fresh joins using the restored CA.

## Removing a machine

Take the machine out of the load balancer, then run `document-extraction leave` on it. It stops taking work and finishes or releases in-progress claims. If a machine is lost, get its ID from `status` and run `document-extraction remove-machine <id>` on a surviving machine.

Both commands revoke the machine registration and its join and close PostgreSQL sessions tagged with its machine ID. Managed PostgreSQL removes network admission when an address no longer belongs to any admitted join. Older runtimes and separate clients may have untagged sessions. Shared credentials stay valid after either command.

If a machine was lost or compromised, isolate it and complete revocation at the data services.

1. Remove its source addresses from hosted PostgreSQL and S3 allowlists or security groups where you can identify them. Use the PostgreSQL provider's session controls to close any remaining sessions associated with the lost host.
2. Rotate the shared PostgreSQL owner password and update `DOCUMENT_EXTRACTION_POSTGRES_URL` on surviving machines. Rotate the S3 access keys, update the surviving machines, then revoke the old access keys and any session tokens. Use the same installation bucket and prefix.
3. For exposed installation secrets, coordinate a shutdown and use the kitless recovery procedure for surviving external data services. It replaces `BETTER_AUTH_SECRET`, the derived PostgreSQL application password and `MODEL_CREDENTIAL_KEY`. For managed services, plan the credential change with access to the services host. Update or rejoin every trusted machine with the new settings and keys. Sign in again, reconnect MCP clients, and re-enter saved provider, Workspace model and bucket credentials.
4. Revoke any provider secrets exposed on the lost host and create a fresh recovery kit after the rotation.

Move the data services before removing a services host that other machines still use. To remove the last machine, confirm that you have a current recovery kit with `document-extraction leave --confirm-recovery-kit`.

## Automated provisioning

Autoscaling requires shared remote PostgreSQL and S3. App machines register themselves when they start. For a manual join, see [Adding a machine](#adding-a-machine).

Supply these environment variables to the migration job and every machine. Use the same database, bucket, prefix, secrets and public URL across the installation. [Installation data and secrets](configuration.md#installation-data-and-secrets)

| Setting | Value |
| --- | --- |
| `DOCUMENT_EXTRACTION_POSTGRES_URL` | PostgreSQL owner connection URL for the installation database. |
| `DOCUMENT_EXTRACTION_S3_REGION`, `DOCUMENT_EXTRACTION_S3_BUCKET` | S3 region and pre-created bucket. |
| `DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID`, `DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY` | Credentials for the shared bucket. |
| `DOCUMENT_EXTRACTION_S3_ENDPOINT` | Endpoint URL for S3-compatible storage. Omit for AWS S3. |
| `BETTER_AUTH_SECRET`, `MODEL_CREDENTIAL_KEY` | Shared installation secrets. Use the existing values when adding capacity. |
| `BETTER_AUTH_URL` | Public origin served by the load balancer, such as `https://documents.example.com`. |

`document-extraction migrate` initializes PostgreSQL and applies pending migrations under an advisory lock. Run it for the release you intend to deploy, then start app machines with `document-extraction run`. Installation settings are loaded from PostgreSQL. The migration job seeds those settings when it creates a fresh installation, and `document-extraction config set` changes them on an installed machine.

PostgreSQL allows five minutes per migration statement and five seconds per lock acquisition. A timed-out migration rolls back. Retry after the blocking transaction ends. Runtime statements have a nine-second PostgreSQL deadline and a ten-second client deadline.

The app listens on port 8787 by default. Remote machines detect the network interface to advertise and listen on all interfaces by default. Use `DOCUMENT_EXTRACTION_LISTEN_ADDRESS` for a specific load balancer-facing bind and `DOCUMENT_EXTRACTION_MACHINE_ADDRESS` for the private address published in `status`. Both take a hostname or IP address without a port. Use `PORT` to override 8787.

Set `DOCUMENT_EXTRACTION_MACHINE_ID` to an identifier unique among running machines, such as an EC2 instance ID or a Pod name. The runtime generates a UUID if the variable is absent. `status` lists active registrations. A recurring task clears machines whose last heartbeat is older than `DOCUMENT_EXTRACTION_MACHINE_STALE_AFTER_MS`, which defaults to `600000` milliseconds. Use the same threshold on all machines.

Recurring maintenance uses at-least-once execution for each due interval while an eligible machine is available. If a machine loses its lease before it records completion, another machine can repeat that occurrence. After downtime, the scheduler resumes due work from the stored schedule. Maintenance sweeps use repeatable changes, and scheduled exports use a stable archive name for each occurrence.

### Rolling deploys

The first upgrade that encrypts installation provider credentials requires a coordinated restart. Stop earlier runtimes and confirm their machine registrations have cleared before running the migration. The migration reads existing provider settings, encrypts them with the installation key, and removes the runtime role's permission to update installation settings.

Upgrade one stable release at a time. The first release with rolling upgrade support establishes the compatibility baseline. Schedule a maintenance window when upgrading from a release that requires all machines to match the schema release.

1. Run `document-extraction migrate` from the new release and wait for it to succeed. The previous release stays ready if it is the immediate predecessor recorded in the new package and was already migrated with rolling upgrade support.
2. Start new machines with `document-extraction run` and wait for `/v1/ready` to return HTTP 200. Replace the old machines gradually, taking each out of load balancer rotation before stopping it. Keep healthy machines serving throughout the rollout.
3. Run `document-extraction status` to see the supported releases and machines registered under each. Machines outside the supported range fail readiness and drain. Stop and remove leftover registrations before applying a contract migration that excludes their release.

During the rollout you can start machines from either supported release against the migrated database. Run the migration job only from the new release. If a deployment skips a stable release, plan for the existing machines to drain after migration. A managed PostgreSQL major upgrade uses the maintenance procedure described under [Updating](#updating).

### Container image

Use the `ghcr.io/alexwhitehouse/local-document-extraction@sha256:…` image reference in the GitHub release notes. The digest identifies the image for both Linux amd64 and arm64. The image runs as UID and GID 1000. Mount a writable temporary volume at `/scratch` for the app on a read-only filesystem. PostgreSQL and S3 keep installation data.

```bash
docker run --rm --read-only --env-file provisioning.env "$IMAGE" migrate
docker run --rm --name documents --read-only --env-file provisioning.env \
  --tmpfs /scratch:rw,uid=1000,gid=1000,mode=0700,size=2g -p 8787:8787 "$IMAGE"
docker exec documents document-extraction status
```

Set `IMAGE` to the digest reference first. The publishing repository owner must make the GHCR package public after its first publication so deployments can pull it without credentials.

### Kubernetes

The [migration Job](../deploy/kubernetes/migrate.yaml) and [Deployment, Service and PodDisruptionBudget](../deploy/kubernetes/app.yaml) read the installation variables from a Secret named `document-extraction`. Create it in the deployment namespace and replace the placeholder digest in both manifests. The Deployment uses the Pod name and IP to register each replica and mounts a disposable scratch volume. Point your ingress or load balancer at the Service.

Apply the Job and wait for it to finish before applying the Deployment. For subsequent releases, remove the completed Job before applying its replacement. Use Kubernetes 1.33 or newer for the example's `preStop` sleep hook.

```bash
kubectl apply -f deploy/kubernetes/migrate.yaml
kubectl wait --for=condition=complete job/document-extraction-migrate --timeout=10m
kubectl apply -f deploy/kubernetes/app.yaml
```

### VM images and systemd

For Packer or cloud-init, export the installation variables before running the native installer. With complete remote configuration, `--non-interactive --no-start` writes a private `config.env` and installs the launcher without starting the server or migrating PostgreSQL. Leave machine-specific variables unset when baking an image shared by multiple instances. Supply them on each instance at launch if needed.

The [systemd unit](../deploy/document-extraction.service) runs as the `document-extraction` user. Create the account and give it ownership of the app, configuration and state directories before running the installer as that user. For the unit's paths, pass `--install-dir /opt/document-extraction --config-dir /etc/document-extraction --state-dir /var/lib/document-extraction`. Apply migrations as a deploy step, copy the unit to `/etc/systemd/system/document-extraction.service`, then run `systemctl daemon-reload` and `systemctl enable --now document-extraction`. Read foreground logs with `journalctl -u document-extraction`.

The [AWS launch template and Auto Scaling group](../deploy/aws-launch-template.yaml) use cloud-init to read the environment from an SSM SecureString, install a pinned release, and start the systemd unit. Supply an AMI with AWS CLI, `curl`, `unzip`, `sha256sum` and systemd. Set `SystemdUnitSha256` to the lowercase SHA-256 of `deploy/document-extraction.service` from the trusted checkout of the exact release tag. The instance verifies the unit as root before installing the application under the service account. The account's home is `/var/lib/document-extraction-home`, and the service's state is `/var/lib/document-extraction`. Allow the instance profile to read and decrypt the SecureString. Store Bash-compatible environment assignments in that parameter. Configure the target group to check `/v1/ready` on port 8787 and run the release's migrations before deploying the stack. For scale-in, configure the lifecycle hook described below.

Validate the example YAML with `scripts/validateProvisioning.sh` using Ruby and, when installed, kubeconform. Run `scripts/containerSmoke.sh provisioning.env` on Linux with Docker or Podman, or `sudo scripts/systemdSmoke.sh dist/release/document-extraction.tar.gz provisioning.env` on a Linux host with systemd. Use a disposable PostgreSQL database and S3 bucket reachable from the test host. For these scripts, the environment file uses unquoted `KEY=value` lines.

### Drain on scale-in

Use `GET /v1/ready` as the load balancer's readiness check. On `SIGTERM`, it immediately returns `503` and the machine stops claiming jobs and scheduled tasks. The machine finishes active requests, uploads and jobs for up to `DOCUMENT_EXTRACTION_DRAIN_TIMEOUT_MS` (two minutes by default). At the deadline, it cancels active Document processing and waits up to seven seconds for the processor to acknowledge cancellation before releasing its leases. Other machines resume interrupted attempts with the same retry budget and any model usage already reported by the gateway. The machine closes live connections with code `1012`, which prompts browsers to reconnect through the load balancer and refresh job state, then deregisters. A second `SIGTERM` or `SIGKILL` leaves other machines to wait for the original leases to expire.

Set the platform's grace period longer than the drain timeout. Include time for load balancer propagation, lifecycle hooks, lease release and process cleanup. A model request can run for up to `MODEL_GATEWAY_REQUEST_TIMEOUT_MS` (five minutes by default). A shorter drain lets you scale in sooner, but an interrupted call may already be billable and the next machine may pay for a replacement call. Usage the gateway never returned stays unknown.

Replace `LOCAL_SHUTDOWN_TIMEOUT_MS` with `DOCUMENT_EXTRACTION_DRAIN_TIMEOUT_MS` in existing deployment configuration.

The Kubernetes Deployment uses a 5-second `preStop` hook to let terminating endpoints propagate before the kubelet sends `SIGTERM`. The hook counts toward its 160-second termination grace period. Adjust the allowance for your load balancer. [Kubernetes container lifecycle hooks](https://kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/)

The PodDisruptionBudget preserves one ready Pod during voluntary evictions. Configure the autoscaler's minimum replica count and scale-in rate separately because the budget applies to evictions. [Kubernetes PodDisruptionBudget](https://kubernetes.io/docs/tasks/run-application/configure-pdb/)

For an AWS Auto Scaling group, add an `autoscaling:EC2_INSTANCE_TERMINATING` lifecycle hook. In the hook handler, remove the instance from new load balancer traffic, ask the service manager to send `SIGTERM`, and complete the lifecycle action after the process exits. Configure the hook's heartbeat timeout and the service manager's stop timeout above the drain timeout with room for cleanup. Allow established connections to the target to remain open during the drain. [EC2 Auto Scaling lifecycle hooks](https://docs.aws.amazon.com/autoscaling/ec2/userguide/lifecycle-hooks.html)

For systemd, set `KillMode=mixed` to send the initial `SIGTERM` to the Bun main process, which coordinates shutdown of its workers. Set `TimeoutStopSec` above the drain timeout with room for cleanup.

### Private metrics listener

Set these machine settings in `config.env` or the process environment, then restart the app. For machines added manually, set them in the new machine's configuration as well.

| Setting | Value |
| --- | --- |
| `DOCUMENT_EXTRACTION_METRICS_PORT` | TCP port for the dedicated `/metrics` listener, for example `9091`. Leave it unset to disable metrics. A value of `0` selects an ephemeral port. |
| `DOCUMENT_EXTRACTION_METRICS_HOST` | IP address to bind, default `127.0.0.1`. Keep the loopback default when using a local TLS proxy, or bind to the encrypted overlay interface. |
| `DOCUMENT_EXTRACTION_METRICS_TOKEN` | Bearer token required for a non-loopback bind and optional on loopback. Use a random secret, such as one generated with `openssl rand -hex 32`. |

The built-in metrics listener uses HTTP. For remote scraping, bind it to loopback and use a local TLS proxy that forwards `GET /metrics` and `Authorization: Bearer <token>`. Configure the collector to use HTTPS and verify the proxy certificate. You can also bind the listener to an encrypted overlay interface and scrape it over that overlay. Restrict ingress to your collectors and keep the metrics port out of the public load balancer. The app listener returns 404 for `/metrics`.

Each target reports local processing permits, active jobs, uploads, WebSockets and drain state. Every target also reports the same PostgreSQL queue with `scope="installation"`. Use the maximum across targets for each gauge. Samples can differ briefly because each machine caches its read for two seconds. The runnable count and oldest age reflect work eligible for a claim, excluding jobs in retry backoff and work held by `sequential_calls`. A sequential Workspace with a free slot contributes at most one runnable job.

### Suggested scaling policy

Start with two machines. Add one when runnable jobs exceed five per machine or the oldest runnable job exceeds 60 seconds. Remove machines one at a time after the runnable queue has stayed empty for ten minutes, with a minimum of two. Set an upper bound that fits the database connection budget and model capacity, and give the platform time to drain a machine before it terminates the process.

### Kubernetes with Prometheus

Scrape each Pod as a separate target in the `document-extraction` Prometheus job over the TLS proxy or encrypted overlay. Set `metrics_path` to `/metrics` and `authorization.credentials_file` to the mounted scrape token. This example uses one installation and a Deployment named `document-extraction` in the `documents` namespace. It uses kube-state-metrics for the Deployment's current replica count.

Save these Prometheus recording rules. The last rule asks for one more replica above either threshold and holds the current count until it has 21 consecutive empty readings at 30-second intervals. It then asks the autoscaler to return to its minimum. If a current source metric is missing, the rule has no sample.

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

Use one of the following autoscalers for the Deployment. Both examples cap the Deployment at ten replicas and change the count by at most one Pod per minute. The Prometheus rule enforces the ten-minute wait before either autoscaler scales down.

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

For KEDA releases that require `metricName` in the Prometheus trigger, set it to `document_extraction_scaling_desired_replicas`. [KEDA Prometheus scaler](https://keda.sh/docs/latest/scalers/prometheus/)

#### Horizontal Pod Autoscaler with Prometheus Adapter

Add this external rule to the Prometheus Adapter configuration.

```yaml
externalRules:
  - seriesQuery: 'document_extraction_scaling_desired_replicas'
    resources: {namespaced: false}
    name:
      matches: '^document_extraction_scaling_desired_replicas$'
      as: document_extraction_scaling_desired_replicas
    metricsQuery: document_extraction_scaling_desired_replicas
```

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

Set the group's minimum capacity to two and enable one-minute `GroupInServiceInstances` metrics. Every minute, have a collector publish `RunnableJobsWaiting` and `OldestWaitingJobAgeSeconds` in the `DocumentExtraction` CloudWatch namespace, dimensioned by `AutoScalingGroupName`. Take the maximum across successful scrapes for each gauge. Publish a zero only when a successful scrape reports it.

| Alarm | Inputs and condition | Scaling action |
| --- | --- | --- |
| Scale out | Use 60-second `Maximum` samples `q` and `a` for the queue and age, and `n` for `GroupInServiceInstances`. Alarm when `IF((q > 5 * n) OR (a > 60), 1, 0)` is greater than `0` for one period. | Add one instance with a simple scaling policy and a 60-second cooldown. |
| Scale in | Alarm when the 60-second `Maximum` for `RunnableJobsWaiting` is below `1` for ten out of ten periods. Set missing data to `notBreaching` on both alarms. | Remove one instance with a simple scaling policy. Set a cooldown of at least 60 seconds and allow time for the instance to drain. |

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

`bun run services` downloads the pinned service binaries for the host, starts them under `.local/services`, and creates private connection settings in `.local/services/config.env`. Run `bun run services status`, `bun run services doctor`, or `bun run services stop` to manage them. The source app commands load the service settings and your `.env`. Set `DOCUMENT_EXTRACTION_STATE_DIR` to use a different folder for the app and its managed services.

For development with live reload, see [Contributing](../CONTRIBUTING.md#run-the-app-for-development).

## Backing up and restoring

Backups contain accounts, sessions, documents, results, account-action links, and keys for saved model credentials. Store backups privately, **outside** the app and repository folders.

### Export and restore

Run an export while the installation is online.

```bash
document-extraction export --output backup.dxa
```

The command asks for a passphrase and writes an encrypted PostgreSQL snapshot with the referenced installation bucket objects, installation settings and both installation secrets. Relative output paths resolve from the directory where you ran the launcher. Keep the file and passphrase somewhere you can reach if every machine is lost. Workspace-owned bucket objects stay in their buckets. Back them up through their storage providers and keep their original locations available for a restore.

Exports wait for in-flight Source deletes before taking the PostgreSQL snapshot. If an interrupted delete needs a retry, run the export again after deferred cleanup succeeds. During a rolling upgrade that introduces Source delete reservations, use the new release for manual exports and schedule the rollout between automatic exports. Earlier exporters cannot see the new reservations.

Use the same release to restore, then update normally if needed. Pick fresh installation directories and an empty destination PostgreSQL database. The installer authenticates the complete archive before configuring the destination.

```bash
bash install.sh --restore backup.dxa
```

Enter the archive passphrase and choose on-machine or hosted services. The installer checks PostgreSQL row counts and installation bucket objects before starting. Keep the existing public URL if browsers should continue to send their saved session cookies.

If a restore is interrupted, rerun `install.sh --restore` with the same archive, passphrase, and installation, configuration and state directories. Keep the saved service configuration. The installer verifies objects already uploaded and resumes the restore. Startup and ordinary migration are blocked until verification finishes.

### Schedule automatic exports

Run `document-extraction export schedule` to choose an interval, start time and destination. The defaults are daily at 02:00 in the setup machine's time zone and seven retained archives. Other intervals repeat after the chosen number of hours. Interactive setup also offers daily exports to a local folder when you choose **On this machine**.

- **Local folder.** Relative folder paths resolve from the directory where you ran `document-extraction export schedule`. To let another machine take over, mount the same writable folder at the same absolute path on every export worker. Workers skip a missing mount. Keep the hidden marker file the setup command creates in the folder. A folder on a single machine can only receive exports while that machine can access it and is running the app.
- **S3-compatible bucket.** Create a backup bucket with a different name from the installation bucket. The backup credentials need to list, write, read and delete objects under the backup prefix. Each export worker needs access to the endpoint.

The command verifies the destination before saving it. Keep the passphrase somewhere outside the installation, such as a password manager. The schedule stores it encrypted with the installation's `MODEL_CREDENTIAL_KEY`. Restore a scheduled `.dxa` file with `install.sh --restore` and its passphrase. Set up automatic exports again after a restore.

One eligible machine runs each export while the app is online. The installer prepares matching PostgreSQL client tools on joined peers. The container includes clients for PostgreSQL 16 through 19. Other native installations can fetch the matching client when an export becomes due, including after a PostgreSQL major-version change. If a machine lacks a client for the server's major version, `document-extraction status` and `document-extraction doctor` report that it cannot run scheduled exports.

After a successful export, the app removes the oldest scheduled archives for that destination past the retention count. If an archive already has the due name, the app authenticates it through the end of the file before counting it as a success. If verification fails, it reports the run as failed and leaves older archives in place. Run `document-extraction status` or `document-extraction doctor` to see the last success and warnings for failed or overdue exports. Check `server.log` on the machine that ran a failed export.

### Recover an installation from its existing services

Interactive setup writes a recovery kit using a passphrase you choose. Make another kit after changing service credentials or after unattended setup.
Relative paths you enter in `document-extraction recovery-kit` resolve from the directory where you ran the launcher.

```bash
document-extraction recovery-kit
bash install.sh --recover recovery.dxa
```

A kit contains service connection details, both installation secrets, and any configured public service CA bundles with their SHA-256 fingerprints. The installer verifies the fingerprints and writes the bundles to the recovery machine. It can reconnect a machine to the surviving PostgreSQL and object storage and preserve sessions and saved credentials. For on-machine services, recover on the host that can reach the saved socket and bucket. Keep the recovery kit and passphrase somewhere available after a machine loss. Use an export when you also need a copy of the data.

If every machine is gone and no kit is available, use `bash install.sh --recover` and enter the existing service connection details. The installer checks that the bucket matches the destination recorded in PostgreSQL and that no machines are live before resetting credentials. Everyone signs in again, and MCP clients must reconnect. The installer replaces the JWT signing key during recovery. Re-enter any encrypted Google and Cloudflare credentials in installation settings. Workspace owners and admins re-enter saved model and bucket credentials in Workspace settings. Queued work that needs those credentials waits for the replacement.

## Moving to hosted services

Run the move on a registered machine with service settings saved in `config.env` while every registered machine is available. Choose a fresh PostgreSQL database and a bucket that the installation has yet to use. For a move back to managed services, run the same command and choose **On this machine**.

```bash
document-extraction move-data
```

The command checks the destination and shows its estimate before asking to proceed. The first copy runs online. During maintenance the app pauses writes and new work, waits for active work, copies PostgreSQL, and transfers object changes since the first pass. It verifies counts, sizes and checksums. Machines with an installer config file save the new connection settings and reconnect. Once the switch is published, redeploy machines provisioned through environment variables with the new service settings and the same `DOCUMENT_EXTRACTION_MACHINE_ID`. Keep their destination CA configuration if the move uses managed TLS. Startup on the destination confirms their receipts.

The command prints the IDs still waiting to reconnect and gives up waiting after ten minutes. The published switch stays in effect. To retire a lost machine, first fence its access to both sets of services. This may require isolating the host or revoking its credentials or network access through your providers. On the destination, run `document-extraction remove-machine <id> --confirm-access-revoked`. For managed PostgreSQL, run this on its services host. If the move command still holds the launcher lock, interrupt its wait first. Maintenance ends when every receipt is confirmed or retired. Create a recovery kit for the destination once it is running.

If a move is interrupted before publication, run `document-extraction move-data --cleanup` from the source to remove its destination object copies. A new move also attempts this cleanup. Workspace erasure stays pending until the copies are reconciled. Keep the destination reachable with its saved credentials until cleanup finishes.

For on-machine services shared across hosts, run the move on the machine that will host the services. Use the machine-to-machine interface selected during `add-machine`. Allow PostgreSQL TCP port 5432 and the assigned RustFS TCP port from registered peers on that interface. The move installs the service CA on each peer and verifies its PostgreSQL and RustFS connections before entering maintenance.

The previous services retain their data until you confirm deletion. Run this from the machine that started the move once the new services are working.

```bash
document-extraction move-data --finish
```

This deletes the installation data on the previous service sets and removes the whole data directory of each retired managed service. Workspace-owned buckets remain available at their existing locations. Before deleting data, the command checks the PostgreSQL inventory and verifies that the retirement marker is visible in the old bucket and absent from the current bucket. It discards records that the source database proves were never published. Moves made before marker recording require manual retirement of the old services. Retired external databases keep a receipt so the command can resume object cleanup after an interruption.

## Updating

### Installer setup

1. Stop the app.
2. Keep a current encrypted export. Make it before stopping if the managed services stop with the app.
3. Run `document-extraction update` for the latest release, or `document-extraction update v1.0.0` for that release. Alternatively, rerun the installer with `--version` and the original folder options.
4. Run `status`.
5. Open the app and verify operation.

Updates refuse to run while the app is running. They preserve settings and data. For updates that keep the PostgreSQL major version, the installer backs up state under `backups/before-*` in the app folder before migration. Before removing the app, copy required backups elsewhere. Old app files alone do not permit a downgrade.

When the release pins a newer managed PostgreSQL major, run the update from a terminal on the managed services host. The installer prompts for a passphrase, puts the installation in maintenance, and waits for other machines to drain. It writes the encrypted export to the state folder after the write barrier, prints its path, and uses `pg_upgrade` to copy the database. Allow disk space for the export and both database clusters. The installer records the new application release in PostgreSQL before allowing network connections to the new cluster. Update the other machines to the same release after the services host finishes.

If `pg_upgrade` fails, the previous application release and PostgreSQL cluster are available through `document-extraction start`. You can also restore the encrypted export into fresh installation directories with `install.sh --restore FILE`. After a successful upgrade, verify the app and run `document-extraction update --finish-postgres-upgrade` to delete the previous PostgreSQL cluster and binaries. The command asks for confirmation and keeps the export. For PostgreSQL you manage separately, follow your provider's upgrade procedure. The application requires PostgreSQL 16 or later.

**If an update fails partway**, keep the marker files. If `postgres-upgrade-incomplete.json` is present, rerun the installer for the same release and directories. It uses the journal to finish a committed switch or restore the retained cluster and retry the upgrade. If the retained cluster is unavailable, use the completed encrypted export named in the journal to restore into fresh directories. For other interrupted updates, correct the problem and rerun the update, or restore your encrypted export.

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

### Joining when the listener is unreachable

Use a passphrase-encrypted file when firewall rules prevent the new machine from reaching the join listener. The new machine still needs access to PostgreSQL and S3.

1. On a running machine, run `document-extraction add-machine --file join.bundle`. For managed PostgreSQL, enter the new machine's source IP as seen by PostgreSQL. Keep the printed passphrase separately from the file.
2. Transfer the file and run `bash install.sh --version <printed-release> --join-file join.bundle` on the new machine.
3. Enter the passphrase and the new machine's load balancer address when prompted. A file is valid once and expires after 24 hours.

If a join was used or the file expired, create a fresh join. If PostgreSQL is unreachable with managed services, verify the source IP and make sure the app on the services host is running so it can reload the PostgreSQL access rules.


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
