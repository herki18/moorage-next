#!/usr/bin/env bash
# Builds the server's release files for Linux x64 and Windows x64 from this checkout, on Linux, the
# way T3 Code's release does: build-release.sh <version> <output folder>. It writes the version into
# the checkout's package.json files, so run it only in a checkout made for it.
# .github/workflows/moorage-release.yml runs it; MOORAGE.md (Releases) explains the rest.
set -euo pipefail

version="$1"
mkdir -p "$2"
output="$(cd "$2" && pwd)"
cd "$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
for tool in vp node cargo cargo-xwin patchelf zip unzip curl; do
  command -v "$tool" >/dev/null || {
    echo "build-release.sh: $tool is missing." >&2
    exit 1
  }
done
work="$PWD/.moorage-next"
rm -rf "$work"
mkdir -p "$work"

node scripts/update-release-package-versions.ts "$version"
node_version="$(node -p 'require("./package.json").engines.node')"

vp run --filter t3 build
# The server build copies assets/dev's icons over the web app's; Moorage Next's go back on top.
cp apps/web/public/{favicon.ico,favicon-16x16.png,favicon-32x32.png,apple-touch-icon.png,icon-192x192.png,icon-512x512.png} \
  apps/server/dist/client/

monitor() {
  mkdir -p "$work/monitor-$1/$1"
  cp "$work/cargo/$2" "$work/monitor-$1/$1/"
}
manifest=native/resource-monitor/Cargo.toml
cargo build --locked --release --manifest-path "$manifest" --target-dir "$work/cargo"
monitor linux-x64 release/t3-resource-monitor
XWIN_ACCEPT_LICENSE=1 cargo xwin build --locked --release --manifest-path "$manifest" \
  --target x86_64-pc-windows-msvc --target-dir "$work/cargo"
windows="x86_64-pc-windows-msvc/release"
# The name moorage-next-identity.ts has the server look for.
cp "$work/cargo/$windows/t3-resource-monitor.exe" "$work/cargo/$windows/moorage-next-resource-monitor.exe"
node scripts/moorage-next/windows-details.ts "$version" "Moorage Next resource monitor" \
  "$work/cargo/$windows/moorage-next-resource-monitor.exe"
monitor win32-x64 "$windows/moorage-next-resource-monitor.exe"

cargo build --locked --release --manifest-path native/build-shim/Cargo.toml \
  --target-dir "$work/cargo"
manifest=native/turn/Cargo.toml
cargo build --locked --release --manifest-path "$manifest" --target-dir "$work/cargo"
XWIN_ACCEPT_LICENSE=1 cargo xwin build --locked --release --manifest-path "$manifest" \
  --target x86_64-pc-windows-msvc --target-dir "$work/cargo"

# The packer embeds Windows' own node.exe and would download it unverified, so a checked one goes
# into its cache first.
node_name="node-v$node_version-win-x64"
node_cache="${XDG_CACHE_HOME:-$HOME/.cache}/tsdown/node/v$node_version/win-x64"
if [[ ! -s "$node_cache/node.exe" ]]; then
  fetch=(curl -fsSL --retry 5 --retry-all-errors --connect-timeout 10)
  "${fetch[@]}" -o "$work/$node_name.zip" "https://nodejs.org/dist/v$node_version/$node_name.zip"
  "${fetch[@]}" -o "$work/SHASUMS256.txt" "https://nodejs.org/dist/v$node_version/SHASUMS256.txt"
  (cd "$work" && grep " $node_name.zip\$" SHASUMS256.txt | sha256sum -c -)
  mkdir -p "$node_cache"
  unzip -p "$work/$node_name.zip" "$node_name/node.exe" >"$node_cache/node.exe.partial"
  mv "$node_cache/node.exe.partial" "$node_cache/node.exe"
fi

archive() {
  local platform="$1"
  local key="$2"
  shift 2
  node scripts/build-cli-archive.ts --platform "$platform" --arch x64 --version "$version" \
    --resource-monitor-dir "$work/monitor-$key" --output-dir "$output" "$@"
}
node apps/server/scripts/cli.ts build-exe
archive linux linux-x64 --build-shim "$work/cargo/release/t3-build-shim" \
  --turn "$work/cargo/release/turn"
node apps/server/scripts/cli.ts build-exe --target win-x64
node scripts/moorage-next/windows-details.ts "$version" "Moorage Next server" \
  apps/server/dist-exe/t3-win-x64.exe
node scripts/moorage-next/windows-details.ts "$version" "Moorage Next turn" "$work/cargo/$windows/turn.exe"
archive win win32-x64 --turn "$work/cargo/$windows/turn.exe"

# The updater checks each download against this file, so it is written from the final files.
(cd "$output" && sha256sum "t3-$version-linux-x64.tar.gz" "t3-$version-win32-x64.zip" >SHA256SUMS)
node scripts/smoke-cli-archive.ts --archive "$output/t3-$version-linux-x64.tar.gz" \
  --expect-version "$version" --expect-build-shim
