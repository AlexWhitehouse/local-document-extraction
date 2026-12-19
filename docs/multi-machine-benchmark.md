# Multi-machine extraction benchmark

Run the [coordinator](../backend/benchmarks/multiMachine.bench.ts) on the Mac that owns the dev services. Start one [agent](../backend/benchmarks/multiMachineAgent.ts) in each participating checkout. Each app is a real Bun server and Go processor with a unique machine UUID and state directory. The agent also runs load in process and exposes the loopback gateway child through a model-only HTTP listener.

Use disposable dev data on trusted hosts. The coordinator passes installation credentials to app agents in memory. All participants must be trusted with the dev database and bucket. HTTP and TCP rely on Tailscale for encryption. Restrict the following ports to the two peers with tailnet ACLs, even if the host firewall permits all traffic on tailscale0. Never publish them on a public interface.

| Listener | Default TCP port | Allowed callers |
|---|---|---|
| Agent on each host | 9876 | Coordinator |
| Local S3 forwarder | 9877 | Loopback only |
| PostgreSQL and RustFS relays on Mac | 9878, 9879 | App hosts |
| Model gateway on Mac | 9880 | App hosts |
| App at zero-based position i | 9900 + i | Coordinator and loaders or load balancer |

Set `MULTI_MACHINE_PORT` in every shell to move the whole range. Ports are relative to 9876. The benchmark does not use 8787. Use one run at a time per port range.

## Mac and vps-one

1. Use the same source revision on both machines. Transfer the local commit through your existing source transfer channel. Compare `git rev-parse HEAD` and check for local edits. On the Mac run `bun install --frozen-lockfile` and `bun run build:go` in the benchmark checkout. On Ubuntu, the existing checkout has built Go binaries. Rebuild them after any Go changes. Both hosts need `ps`.
2. Generate a fresh 32-byte token with `openssl rand -hex 32` in a private terminal. Share it through a secure channel. In **each** terminal below, run the following in Bash to paste it without shell history or echo.

   ```bash
   read -rsp 'Benchmark token: ' MULTI_MACHINE_TOKEN
   echo
   export MULTI_MACHINE_TOKEN
   export MULTI_MACHINE_PORT=9876
   ```

3. On vps-one (100.117.24.47, vps-one.tail0a453.ts.net), start the agent and leave it running.

   ```bash
   cd /home/administrator/.t3/projects/local-document-extraction
   . ~/.local/opt/local-document-extraction.env.sh
   bun install --frozen-lockfile
   bun --no-env-file backend/benchmarks/multiMachineAgent.ts 100.117.24.47
   ```

4. On the Mac, from the benchmark checkout, start the other agent.

   ```bash
   bun --no-env-file backend/benchmarks/multiMachineAgent.ts 100.100.124.45
   ```

5. In another Mac terminal, from the same checkout, select the already-running main checkout services and run the [two-host sweep](../backend/benchmarks/multiMachine.tailscale.json).

   ```bash
   export DOCUMENT_EXTRACTION_SERVICE_STATE_DIR=/Users/alex/local-document-extraction/.local
   export BACKEND_TEST_SERVICES_CONFIG_FILE="$DOCUMENT_EXTRACTION_SERVICE_STATE_DIR/services/config.env"
   bun --no-env-file backend/benchmarks/multiMachine.bench.ts backend/benchmarks/multiMachine.tailscale.json
   ```

6. Read the printed directory under `.scratch/multi-machine/`. Stop both agents with Ctrl-C and run `unset MULTI_MACHINE_TOKEN` in all shells. Agents also stop idle children after five minutes. Let the coordinator finish cleanup before closing it. A killed coordinator can leave a test schema and corresponding bucket prefix. Inspect isolated test schemas and matching bucket prefixes before manual cleanup.

For a Mac-only check, omit step 3, bind the agent to `127.0.0.1` and substitute [multiMachine.local.json](../backend/benchmarks/multiMachine.local.json) in step 5. It runs one and two nodes with zero and four milliseconds of added service latency.

## Shared services and workload

The dev configuration must point to PostgreSQL over a Unix socket and RustFS over loopback HTTP. The coordinator opens temporary TCP listeners for those services on the specified private interface. Each app host connects through local forwarders with a random per-run handshake. This keeps the S3 origin identical across machines, as required by the installation manifest. The coordinator creates and migrates a separate schema and gives the bucket a unique prefix for each point. It stops the apps, removes objects in that prefix and drops the schema. No service restart, database listener change or installer join is needed. For deployment use [Adding a machine](setup.md#adding-a-machine), which handles TLS and PostgreSQL access controls.

Edit a copy of the topology under `.scratch/`. Use only loopback or Tailscale IPv4 addresses. For each `extraRttMs` value the coordinator runs every nonempty prefix of `apps`. Repeat an address for multiple machines on the same host. Each node gets `workers` local permits and `modelConcurrency` model slots (default 512). Keep model slots well above permits, or the run measures the slot ceiling: slots ÷ provider latency. Each distinct loader uses `submitters` concurrent clients. They divide a fixed batch of `documents` synthetic one-page PDFs across the nodes. `routing` defaults to `round-robin`. Set it to `least-outstanding` to send each upload, and each retry after a `503`, to the node with the fewest uploads in flight from that loader. This models the [recommended balancer](setup.md#load-balancing). Optionally set `balancer` to a private HTTP origin with active health checks on `/v1/ready`. Include only live benchmark ports in its upstream pool. `gatewayProfile` names a provider profile in `backend/benchmarks/providerProfiles/` (default `default`, calibrated from live calls). The Template requests as many fields as the profile answers.

For a distance control, run with only the Mac in `apps` and `extraRttMs` set to `[0, 32]`. Repeat with only vps-one at zero added latency. The expected Mac–VPS RTT is 30–34 ms. The VPS has 8 AMD EPYC vCPUs, 15 GiB RAM and no swap, with shared workloads. Repeat measurements and compare host CPU. Remote placement also changes the path to the model and the loader. Injected delay affects only PostgreSQL and S3, approximately half each way per TCP chunk. The forwarding processes and timers add overhead even at zero delay.

## Reading the evidence

- `report.md` links each point's JSON and agent logs. A point fails validation if every requested upload did not yield exactly one attributed completion. Inspect individual HTTP statuses including zero for transport failures. No retries hide failed uploads. Increase submitters and batch size until throughput stabilizes, keeping each point below the four-minute load and drain deadline.
- Docs/s uses coordinator elapsed time from dispatch through observed terminal jobs, including admission and drain. Lifecycle latency uses persisted job timestamps. Keep host clocks synchronized. Worker rates credit the final claimant. Upload targets are recorded separately.
- A fixture-only PostgreSQL statement trigger records committed job claims, including empty attempts, and server time through the trigger. It matches the production claim CTE and adds a write per attempt. Repeated claims flag retries or recovery. Empty attempts can mean idle polling, admission limits or skipped locks. Lock counts sample waiting machine sessions in PostgreSQL roughly every 250 ms plus probe time. Short waits and rows skipped by SKIP LOCKED can escape observation.
- DB probes time a warmed SELECT 1 per node. S3 probes time a HEAD to RustFS health. These are network and service indicators. Logs also contain TCP connection and byte counts, including setup and probes, gateway stage totals, app readiness and exit information. CPU covers the whole host. Peak sampled RSS sums the agent and descendants, including Go and gateway children, and excludes separately started services. Shared pages can be counted more than once.
