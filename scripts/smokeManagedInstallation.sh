#!/usr/bin/env bash
# Smoke-test a release directory as an unprivileged installation user.
set -euo pipefail

release=$(cd "${1:?Supply the packaged release directory}" && pwd)
work=$(mktemp -d)
launcher="$work/app/document-extraction"
cleanup() {
  if [ -x "$launcher" ]; then "$launcher" stop || return; fi
  rm -rf "$work"
}
trap cleanup EXIT
read -r checksum _ < "$release/document-extraction.tar.gz.sha256"
export PORT=0
bash "$release/install.sh" --archive "$release/document-extraction.tar.gz" --sha256 "$checksum" \
  --install-dir "$work/app" --config-dir "$work/config" --state-dir "$work/state" --non-interactive
"$launcher" status
"$launcher" doctor
bun_path=$(find "$work/app/runtimes" -type f -name bun -print -quit)
"$bun_path" -e '
  const running = await Bun.file(process.argv[1]).json();
  const health = await (await fetch(`${running.origin}/v1/health`)).json();
  if (!health.ok || !(health.diagnostics?.resources.memory.reservedForServicesBytes > 0)) {
    throw new Error("Health did not report the managed service memory reservation.");
  }
  console.log(`Managed service memory reservation: ${health.diagnostics.resources.memory.reservedForServicesBytes} bytes`);
' "$work/app/running.json"
"$launcher" stop
status=0
"$launcher" status || status=$?
test "$status" -eq 3
"$launcher" start
"$launcher" doctor
