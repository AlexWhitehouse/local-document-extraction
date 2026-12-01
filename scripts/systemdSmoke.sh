#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 || ! -r $1 || ! -r $2 || $(id -u) != 0 ]]; then
  printf '%s\n' 'Usage: sudo scripts/systemdSmoke.sh RELEASE_ARCHIVE PROVISIONING_ENV' >&2
  exit 2
fi

repository=$(cd -- "$(dirname -- "$0")/.." && pwd)
port=${SMOKE_PORT:-18788}
work=$(mktemp -d /opt/document-extraction-smoke.XXXXXXXX)
name=$(basename "$work")
config="/etc/$name"
state="/var/lib/$name"
unit="$name.service"
unit_path="/run/systemd/system/$unit"
service_user="de-smoke-$$"
service_user_created=false

cleanup() {
  local result=$?
  if [[ -f $unit_path ]]; then
    if (( result != 0 )); then journalctl --unit "$unit" --lines 60 --no-pager >&2 || :; fi
    systemctl stop "$unit" || :
    rm -- "$unit_path"
    systemctl daemon-reload || :
  fi
  if [[ $service_user_created == true ]]; then userdel "$service_user" || :; fi
  rm -rf -- "$work" "$config" "$state"
}
trap cleanup EXIT

while IFS= read -r line || [[ -n $line ]]; do
  case "$line" in
    '' | '#'* ) ;;
    DOCUMENT_EXTRACTION_POSTGRES_URL=* | DOCUMENT_EXTRACTION_S3_*=* | BETTER_AUTH_SECRET=* | MODEL_CREDENTIAL_KEY=* | BETTER_AUTH_URL=* )
      export "$line"
      ;;
    * ) printf 'Unexpected setting in %s\n' "$2" >&2; exit 2 ;;
  esac
done < "$2"
export PORT="$port" DOCUMENT_EXTRACTION_MACHINE_ID="$name"

useradd --system --user-group --home-dir "$work" --shell /usr/sbin/nologin "$service_user"
service_user_created=true
chown "$service_user:$service_user" "$work"
install -d -m 0700 -o "$service_user" -g "$service_user" "$config" "$state"
install -m 0644 "$1" "$work/release.tar.gz"
install -m 0644 "$repository/scripts/install.sh" "$work/install.sh"
checksum=$(sha256sum "$work/release.tar.gz" | awk '{ print $1 }')
launcher="$work/app/document-extraction"
# The service user cannot read the checkout, so run its commands from its own folder.
cd "$work"
runuser -u "$service_user" -- bash "$work/install.sh" --archive "$work/release.tar.gz" --sha256 "$checksum" \
  --non-interactive --no-start --install-dir "$work/app" --config-dir "$config" --state-dir "$state"
runuser -u "$service_user" -- "$launcher" migrate

sed -e "s|^User=.*|User=$service_user|" -e "s|^Group=.*|Group=$service_user|" \
  -e "s|^WorkingDirectory=.*|WorkingDirectory=$work/app|" -e "s|^ExecStart=.*|ExecStart=$launcher run|" \
  -e "s|^StateDirectory=.*|StateDirectory=$name|" \
  -e "/^ExecStart=/a ExecStopPost=/bin/sh -c 'echo \"\$\$SERVICE_RESULT \$\$EXIT_CODE \$\$EXIT_STATUS\" > $state/exit'" \
  "$repository/deploy/document-extraction.service" > "$unit_path"
systemd-analyze verify "$unit_path"
systemctl daemon-reload
systemctl start "$unit"

ready="http://127.0.0.1:$port/v1/ready"
for ((attempt=0; attempt<60; attempt++)); do
  if curl --fail --silent --max-time 2 "$ready" >/dev/null; then break; fi
  if ! systemctl is-active --quiet "$unit"; then exit 1; fi
  sleep 1
done
curl --fail --silent --show-error --max-time 2 "$ready"
status=$(runuser -u "$service_user" -- "$launcher" status)
grep -q "^  $name  .* registered " <<<"$status"
systemctl stop "$unit"
# systemd may discard a stopped unit's properties, so ExecStopPost records how it exited.
[[ $(cat "$state/exit") == "success exited 0" ]]
status=$(runuser -u "$service_user" -- "$launcher" status)
if grep -q "^  $name  " <<<"$status"; then exit 1; fi
printf '%s\n' 'systemd readiness, registration and graceful shutdown passed.'
