#!/usr/bin/env bash
# Build the RustFS target absent from the upstream 1.0.7 release.
set -euo pipefail

output=$(cd "${1:?Supply the artifact output directory}" && pwd)
version=1.0.7
source_sha=d1ffa465481d7541c10a2c5ea216ce6d69bc2853b36d981104d5595ada888408
target=x86_64-apple-darwin
toolchain=1.99.0
protoc_version=36.2
protoc_sha=228cc7add4616cc14ca5e80dee83209d44449a7aee95a914ae748fa374efb078
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# RustFS compiles protobuf definitions, so the build needs a pinned protoc.
curl -fsSL --retry 2 "https://github.com/protocolbuffers/protobuf/releases/download/v$protoc_version/protoc-$protoc_version-osx-x86_64.zip" -o "$work/protoc.zip"
printf '%s  %s\n' "$protoc_sha" "$work/protoc.zip" | shasum -a 256 -c -
unzip -q "$work/protoc.zip" -d "$work/protoc"
export PROTOC="$work/protoc/bin/protoc"
"$PROTOC" --version

curl -fsSL --retry 2 "https://codeload.github.com/rustfs/rustfs/tar.gz/refs/tags/$version" -o "$work/source.tar.gz"
printf '%s  %s\n' "$source_sha" "$work/source.tar.gz" | shasum -a 256 -c -
mkdir "$work/source"
tar -xzf "$work/source.tar.gz" --strip-components=1 -C "$work/source"
cd "$work/source"

rustup toolchain install "$toolchain" --profile minimal
rustup target add --toolchain "$toolchain" "$target"
# Upstream builds release with one codegen unit, which exceeds the CI time
# limit on Intel runners. Sixteen units keep thin LTO and finish in time.
CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 RUSTFS_BUILD_VERSION="$version" cargo "+$toolchain" build --release --locked --target "$target" -p rustfs --bin rustfs
binary="target/$target/release/rustfs"
"$binary" --version
archive="rustfs-macos-x86_64-v$version.zip"
zip -j "$output/$archive" "$binary"
cd "$output"
shasum -a 256 "$archive" > "$archive.sha256"
