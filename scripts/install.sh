#!/usr/bin/env bash
# Run directly or pipe into Bash. No root privileges are required.
# Bash reads this whole block before executing it, so an incomplete download
# cannot start installation or let a child process consume the script's input.
{
set -euo pipefail
umask 077

fail() { printf 'Installation failed: %s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'USAGE'
Usage: bash install.sh [options]
  --repo OWNER/REPO       GitHub repository (AlexWhitehouse/local-document-extraction)
  --version TAG          Published release tag (default: latest)
  --ref COMMIT           Source archive bootstrap; requires --sha256
  --archive PATH         Local release archive; requires --sha256
  --sha256 HEX           Expected archive checksum
  --service-assets DIR   Managed service release assets (default: next to --archive)
  --postgres-url URL     Use an existing PostgreSQL database
  --s3-endpoint URL      Use a custom S3-compatible endpoint (optional for AWS S3)
  --s3-region REGION     S3 bucket region
  --s3-bucket BUCKET     Existing S3 bucket
  --s3-access-key-id ID  S3 access key ID
  --s3-secret-access-key KEY  S3 secret access key
  --s3-session-token TOKEN   S3 session token (optional)
  --install-dir DIR      Application releases and launcher
  --config-dir DIR       Persistent config.env directory
  --state-dir DIR        Persistent databases, files, mail and secrets
  --join CODE            Join a running installation using a one-time code
  --join-file PATH       Join using a passphrase-encrypted bundle
  --restore FILE         Restore an encrypted installation export
  --recover [FILE]       Recover existing services, optionally using a recovery kit
  --no-start             Verify startup, then leave the application stopped
  --non-interactive      Skip first-install questions (also automatic without a terminal)
  --interactive          Require a terminal for first-install questions
USAGE
}

repo=AlexWhitehouse/local-document-extraction
version=latest
ref=
archive=
expected=
install_dir="${XDG_DATA_HOME:-$HOME/.local/share}/document-extraction"
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/document-extraction"
state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/document-extraction"
no_start=false
setup_mode=auto
service_assets=
release_url=
join_code=
join_file=
restore=
recover=false
recovery_kit=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --restore)
      [ "$#" -ge 2 ] && [[ "$2" != -* ]] || fail 'Missing value for --restore'
      restore=$2; shift 2 ;;
    --recover)
      recover=true; shift
      if [ "$#" -gt 0 ] && [[ "$1" != -* ]]; then recovery_kit=$1; shift; fi ;;
    --no-start) no_start=true; shift ;;
    --non-interactive|--interactive)
      [ "$setup_mode" = auto ] || [ "$setup_mode" = "${1#--}" ] || fail 'Choose --interactive or --non-interactive'
      setup_mode=${1#--}; shift ;;
    --join|--join-file|--repo|--version|--ref|--archive|--sha256|--install-dir|--config-dir|--state-dir|--service-assets|--postgres-url|--s3-endpoint|--s3-region|--s3-bucket|--s3-access-key-id|--s3-secret-access-key|--s3-session-token)
      [ "$#" -ge 2 ] || fail "Missing value for $1"
      case "$2" in -*) fail "Missing value for $1" ;; esac
      case "$1" in
        --join) join_code=$2 ;;
        --join-file) join_file=$2 ;;
        --repo) repo=$2 ;; --version) version=$2 ;; --ref) ref=$2 ;;
        --archive) archive=$2 ;; --sha256) expected=$2 ;;
        --install-dir) install_dir=$2 ;; --config-dir) config_dir=$2 ;; --state-dir) state_dir=$2 ;;
        --service-assets) service_assets=$2 ;;
        --postgres-url) export DOCUMENT_EXTRACTION_POSTGRES_URL="$2" ;;
        --s3-endpoint) export DOCUMENT_EXTRACTION_S3_ENDPOINT="$2" ;;
        --s3-region) export DOCUMENT_EXTRACTION_S3_REGION="$2" ;;
        --s3-bucket) export DOCUMENT_EXTRACTION_S3_BUCKET="$2" ;;
        --s3-access-key-id) export DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID="$2" ;;
        --s3-secret-access-key) export DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY="$2" ;;
        --s3-session-token) export DOCUMENT_EXTRACTION_S3_SESSION_TOKEN="$2" ;;
      esac
      shift 2 ;;
    *) fail 'Unexpected argument. Run with --help for supported options.' ;;
  esac
done
[ -z "$restore" ] || [ "$recover" = false ] || fail 'Choose --restore or --recover'
if [ -n "$restore" ] || [ "$recover" = true ]; then
  [ -z "$join_code$join_file" ] || fail 'Choose a machine join, restore or recovery'
  [ "$setup_mode" != non-interactive ] || fail 'Restore and recovery require interactive setup'
  setup_mode=interactive
fi
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail 'Invalid repository name'
[[ "$version" =~ ^[A-Za-z0-9_.-]+$ ]] || fail 'Invalid release tag'
[ -z "$ref" ] || [[ "$ref" =~ ^[a-fA-F0-9]{40}$ ]] || fail '--ref must be a full Git commit SHA'
[ -z "$archive" ] || [ -z "$ref" ] || fail 'Choose --archive or --ref'
[ -z "$join_code" ] || [ -z "$join_file" ] || fail 'Choose --join or --join-file'
case "$join_file" in
  ""|/*) ;;
  *) join_file="$PWD/$join_file" ;;
esac
if [ -n "$archive$ref" ]; then
  [[ "$expected" =~ ^[a-fA-F0-9]{64}$ ]] || fail 'Local/source archives require --sha256 with 64 hexadecimal characters'
fi
supported_platforms='Supported platforms are macOS arm64 and glibc Linux x64 or arm64'
host="$(uname -s):$(uname -m)"
case "$host" in
  Darwin:arm64|Darwin:aarch64) platform=darwin; architecture=aarch64 ;;
  Darwin:x86_64|Darwin:amd64) fail "Intel macOS is unsupported. $supported_platforms" ;;
  Linux:arm64|Linux:aarch64) platform=linux; architecture=aarch64 ;;
  Linux:x86_64|Linux:amd64) platform=linux; architecture=x64-baseline ;;
  *) fail "Unsupported platform $host. $supported_platforms" ;;
esac
if [ "$platform" = linux ] && ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
  fail "Linux requires glibc. $supported_platforms"
fi
for prerequisite in curl tar unzip ps; do
  command -v "$prerequisite" >/dev/null 2>&1 || fail "Install prerequisite: $prerequisite"
done
if command -v sha256sum >/dev/null 2>&1; then
  hash_file() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
  hash_file() { shasum -a 256 "$1" | awk '{print $1}'; }
else
  fail 'Install sha256sum or shasum'
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/document-extraction-install.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
download() { curl --fail --location --silent --show-error --retry 2 --connect-timeout 15 --max-time 300 "$1" -o "$2"; }

if [ -n "$archive" ]; then
  cp "$archive" "$work/application.tar.gz"
  service_assets=${service_assets:-"$(dirname "$archive")"}
elif [ -n "$ref" ]; then
  download "https://codeload.github.com/$repo/tar.gz/$ref" "$work/application.tar.gz"
else
  if [ "$version" = latest ]; then
    release_url="https://github.com/$repo/releases/latest/download"
  else
    release_url="https://github.com/$repo/releases/download/$version"
  fi
  download "$release_url/document-extraction.tar.gz" "$work/application.tar.gz" || fail 'Release archive unavailable. Publish a release first or use the documented source bootstrap.'
  download "$release_url/document-extraction.tar.gz.sha256" "$work/checksum"
  published=$(awk 'NR==1 {print $1}' "$work/checksum")
  [ -n "$expected" ] || expected=$published
fi
[[ "$expected" =~ ^[a-fA-F0-9]{64}$ ]] || fail 'Invalid archive checksum'
[ "$(hash_file "$work/application.tar.gz")" = "$(printf '%s' "$expected" | tr 'A-F' 'a-f')" ] || fail 'Archive checksum mismatch'
tar -tzf "$work/application.tar.gz" > "$work/entries"
if awk '/^\// || /(^|\/)\.\.(\/|$)/ {bad=1} END {exit !bad}' "$work/entries"; then
  fail 'Archive contains unsafe paths'
fi
mkdir "$work/source"
if [ -n "$ref" ]; then
  tar -xzf "$work/application.tar.gz" -C "$work/source" --strip-components=1
else
  tar -xzf "$work/application.tar.gz" -C "$work/source"
fi
[ -f "$work/source/package.json" ] && [ -f "$work/source/scripts/installApplication.ts" ] || fail 'Archive does not contain the application installer'
bun_version=$(sed -nE 's/.*"packageManager"[[:space:]]*:[[:space:]]*"bun@([0-9]+\.[0-9]+\.[0-9]+)".*/\1/p' "$work/source/package.json")
[[ "$bun_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Archive does not pin a stable Bun version'
if command -v bun >/dev/null 2>&1 && [ "$(bun --version)" = "$bun_version" ]; then
  cp "$(command -v bun)" "$work/bun"
else
  bun_asset="bun-$platform-$architecture"
  bun_release="https://github.com/oven-sh/bun/releases/download/bun-v$bun_version"
  download "$bun_release/$bun_asset.zip" "$work/bun.zip"
  download "$bun_release/SHASUMS256.txt" "$work/bun-checksums"
  bun_expected=$(awk -v asset="$bun_asset.zip" '$2==asset || $2=="*"asset {print $1}' "$work/bun-checksums")
  [ -n "$bun_expected" ] && [ "$(hash_file "$work/bun.zip")" = "$bun_expected" ] || fail 'Bun checksum mismatch'
  unzip -q "$work/bun.zip" -d "$work/runtime"
  cp "$work/runtime/$bun_asset/bun" "$work/bun"
fi
chmod 700 "$work/bun"
[ "$("$work/bun" --version)" = "$bun_version" ] || fail 'Pinned Bun runtime failed validation'
install_application() {
  "$work/bun" --no-env-file "$work/source/scripts/installApplication.ts" \
    --source "$work/source" --bun "$work/bun" --repo "$repo" --version "${ref:-$version}" \
    --sha256 "$expected" --install-dir "$install_dir" --config-dir "$config_dir" \
    --state-dir "$state_dir" --no-start "$no_start" --setup-mode "$setup_mode" \
    --service-assets "$service_assets" --release-url "$release_url" --join "$join_code" --join-file "$join_file" \
    --restore "$restore" --recover "$recover" --recovery-kit "$recovery_kit"
}
# A curl | bash install uses stdin for the script. Reconnect to the terminal
# for setup questions, while preserving unattended and --non-interactive use.
if [ "$setup_mode" != non-interactive ] && [ ! -t 0 ] && [ -t 1 ] && ( : </dev/tty ) 2>/dev/null; then
  # macOS cannot poll the /dev/tty alias with kqueue. Resolve the actual
  # terminal from stdout before capturing tty's output, then open that device.
  { terminal_device=$(tty <&3); } 3<&1 || fail 'Cannot resolve the setup terminal'
  install_application < "$terminal_device"
else
  install_application
fi
}
