#!/bin/bash
# Build the unsigned bundle. Rust and Node are build inputs.
set -euo pipefail
umask 022
die() { printf '%s\n' "$*" >&2; exit 1; }
usage='Usage: scripts/macos/build-app.sh [--binary STORYBENCH] [--output DIRECTORY]'
src=$(cd "$(dirname "$0")/../.." && pwd -P)
binary=
output="$src/dist"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h) echo "$usage"; exit 0 ;;
    --binary|--output)
      [[ $# -ge 2 && -n "$2" ]] || die "$usage"
      if [[ "$1" == --binary ]]; then binary=$2; else output=$2; fi
      shift 2 ;;
    *) die "$usage" ;;
  esac
done
[[ $(uname -s) == Darwin ]] || die 'Build the macOS app on macOS.'
version=$(awk '/^\[workspace.package\]/{package=1;next} /^\[/{package=0} package && /^version = /{gsub(/"/,"",$3); print $3; exit}' "$src/Cargo.toml")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || die 'Invalid Cargo workspace version.'
mkdir -p "$output"
output=$(cd "$output" && pwd -P)
name='Storybench Next.app'
[[ ! -e "$output/$name" && ! -L "$output/$name" ]] || die "Output already exists: $output/$name"

if [[ -z "$binary" ]]; then
  target=${CARGO_TARGET_DIR:-"$src/target"}
  mkdir -p "$target"
  target=$(cd "$target" && pwd -P)
  (cd "$src" && cargo build --locked --release --bin storybench --target-dir "$target")
  binary="$target/release/storybench"
fi
[[ -x "$binary" ]] || die "Missing Rust executable: $binary"
archs=$(lipo -archs "$binary")
[[ -n "$archs" ]] || die "No Mach-O architecture in $binary"
clang_archs=()
for arch in $archs; do
  case "$arch" in
    arm64|x86_64) clang_archs+=(-arch "$arch") ;;
    *) die "Unsupported macOS architecture: $arch" ;;
  esac
done

node -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)' ||
  die 'Node.js 24 or newer is required to build the app.'
lucide=node_modules/lucide/dist/umd/lucide.min.js
inter=node_modules/@fontsource-variable/inter
manrope=node_modules/@fontsource-variable/manrope
if [[ ! -f "$src/$lucide" || ! -f "$src/$inter/files/inter-latin-wght-normal.woff2" ||
      ! -f "$src/$manrope/files/manrope-latin-wght-normal.woff2" ]]; then
  (cd "$src" && npm ci --prefer-offline --omit=dev --ignore-scripts --no-audit --no-fund)
fi

stage=$(mktemp -d "$output/.storybench-bundle.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
contents="$stage/$name/Contents"
resources="$contents/Resources"
mkdir -p "$contents/MacOS" "$resources/lib" "$resources/${lucide%/*}" "$resources/${inter%/*}" "$resources/scripts"
clang -fobjc-arc -fblocks -O2 -mmacosx-version-min=11.0 "${clang_archs[@]}" \
  -framework AppKit "$src/scripts/macos/Storybench.m" -o "$contents/MacOS/StorybenchMenu"
install -m 755 "$binary" "$contents/MacOS/storybench"
cp "$src/scripts/macos/Info.plist" "$contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "${version%%-*}" "$contents/Info.plist"
plutil -replace CFBundleVersion -string "${version%%-*}" "$contents/Info.plist"
plutil -replace StorybenchReleaseVersion -string "$version" "$contents/Info.plist"
printf 'APPL????' > "$contents/PkgInfo"

(
  cd "$src"
  tar --exclude=.DS_Store --exclude=__pycache__ --exclude='*.pyc' -cf - web examples plugins
) | (cd "$resources" && tar -xf -)
cp "$src"/lib/{templates.js,arc-choice.js} "$resources/lib/"
cp "$src/$lucide" "$resources/$lucide"
cp "$src/node_modules/lucide/LICENSE" "$resources/node_modules/lucide/"
cp -RL "$src/$inter" "$src/$manrope" "$resources/${inter%/*}/"
install -m 755 "$src/scripts/install-macos.sh" "$resources/scripts/install-macos.sh"
mkdir "$resources/scripts/macos"
install -m 755 "$src/scripts/macos/cli" "$resources/scripts/macos/cli"
node --input-type=module - "$src/package.json" "$resources/package.json" "$version" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
const [, , source, target, version] = process.argv
const metadata = JSON.parse(readFileSync(source, 'utf8'))
metadata.version = version
writeFileSync(target, JSON.stringify(metadata, null, 2) + '\n')
JS

mkdir "$stage/mark.iconset"
node "$src/scripts/macos/icon.js" "$stage/mark.png"
for n in 16 32 128 256 512; do
  sips -z "$n" "$n" "$stage/mark.png" --out "$stage/mark.iconset/icon_${n}x${n}.png" >/dev/null
  double=$((n * 2))
  sips -z "$double" "$double" "$stage/mark.png" --out "$stage/mark.iconset/icon_${n}x${n}@2x.png" >/dev/null
done
iconutil -c icns -o "$resources/Storybench.icns" "$stage/mark.iconset"
node "$src/scripts/macos/icon.js" "$stage/mark.png" --template
sips -z 40 40 "$stage/mark.png" --out "$resources/StorybenchTemplate.png" >/dev/null
chmod -R u+rwX,go+rX,go-w "$stage/$name"
mv "$stage/$name" "$output/$name"
printf '%s\n' "$output/$name"
