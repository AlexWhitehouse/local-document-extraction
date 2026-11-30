#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || ! -r $1 ]]; then
  printf '%s\n' 'Usage: scripts/containerSmoke.sh PROVISIONING_ENV' >&2
  exit 2
fi

runtime=${CONTAINER_RUNTIME:-docker}
repository=$(cd -- "$(dirname -- "$0")/.." && pwd)
name="document-extraction-smoke-$$"
image="$name:local"
port=${SMOKE_PORT:-18787}
options=(
  --network host --env-file "$1"
  --read-only --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges
  --tmpfs /scratch:rw,nosuid,nodev,noexec,uid=1000,gid=1000,mode=0700,size=256m
  --env "PORT=$port" --env "DOCUMENT_EXTRACTION_MACHINE_ID=$name"
)

cleanup() {
  local result=$?
  if (( result != 0 )); then
    "$runtime" logs "$name" >&2 || :
  fi
  "$runtime" rm --force "$name" >/dev/null 2>&1 || :
  "$runtime" image rm "$image" >/dev/null 2>&1 || :
}
trap cleanup EXIT

bun_version=$(sed -nE 's/.*"packageManager"[[:space:]]*:[[:space:]]*"bun@([0-9.]+)".*/\1/p' "$repository/package.json")
go_version=$(awk '$1 == "go" {print $2}' "$repository/backend-go/go.mod")
"$runtime" build --build-arg "BUN_VERSION=$bun_version" --build-arg "GO_VERSION=$go_version" --tag "$image" "$repository"
"$runtime" run --rm "${options[@]}" --entrypoint bun "$image" --no-env-file /app/scripts/nativeSmoke.ts
"$runtime" run --rm "${options[@]}" "$image" migrate
"$runtime" run --detach --name "$name" "${options[@]}" "$image"

ready="http://127.0.0.1:$port/v1/ready"
for ((attempt=0; attempt<60; attempt++)); do
  if curl --fail --silent --max-time 2 "$ready" >/dev/null; then break; fi
  if [[ $("$runtime" inspect --format '{{.State.Running}}' "$name") != true ]]; then exit 1; fi
  sleep 1
done
curl --fail --silent --show-error --max-time 2 "$ready"
status=$("$runtime" exec "$name" document-extraction status)
grep -q "^  $name  .* registered " <<<"$status"
"$runtime" stop --time 160 "$name"
[[ $("$runtime" inspect --format '{{.State.ExitCode}}' "$name") == 0 ]]
status=$("$runtime" run --rm "${options[@]}" "$image" status)
if grep -q "^  $name  " <<<"$status"; then exit 1; fi
printf '%s\n' 'Container readiness, registration, PDFium and graceful shutdown passed.'
