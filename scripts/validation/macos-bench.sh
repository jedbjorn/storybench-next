#!/bin/bash
# Run this program with a reviewed Git tar archive on stdin.
set -euo pipefail
umask 077
export LC_ALL=C
die() { printf '%s\n' "$*" >&2; exit 1; }

[[ $# == 2 && "$1" =~ ^[0-9a-f]{40}$ && ( "$2" == native || "$2" == universal ) ]] ||
  die 'Usage: macos-bench.sh FULL_SHA native|universal < git-archive.tar'
[[ $(uname -s) == Darwin && $(uname -m) == arm64 && $(id -u) != 0 ]] ||
  die 'Run on an Apple silicon Mac under a standard account.'
sha=$1
mode=$2
# Noninteractive SSH can omit Rustup, Homebrew, and the Node package installer.
export PATH="${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}:$HOME/.cargo/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin"
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}"
cache="$HOME/.cache/storybench-next"
mkdir -p "$cache"
run=$(mktemp -d "$cache/macos.XXXXXXXX")
build="$run/work"
src="$build/source"
receipt="$run/desktop-validation.txt"
log="$build/build.log"
printf 'Run directory %s\n' "$run"
printf 'sha=%s\nlane=unsigned macOS %s\n' "$sha" "$mode" > "$receipt"

cleanup() {
  local status=$? size remaining
  trap - EXIT
  if [[ -f "$log" ]]; then tail -c 32768 "$log" > "$run/build-tail.log" || status=1; fi
  size=0
  if [[ -d "$build" ]]; then size=$(du -sk "$build" | awk '{print $1}') || status=1; fi
  if [[ "$status" != 0 ]]; then
    [[ ! -f "$run/build-tail.log" ]] || tail -30 "$run/build-tail.log" >&2
    # A failed run cannot leave an app represented as a tested release input.
    rm -rf -- "$run/Storybench Next.app" || status=1
  fi
  rm -rf -- "$build" || status=1
  remaining=$(du -sk "$run" | awk '{print $1}') || status=1
  printf 'exit=%s\nwork_removed_kib=%s\nrun_remaining_kib=%s\n' "$status" "$size" "$remaining" >> "$receipt"
  df -h "$run" >> "$receipt"
  cat "$receipt"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
export TMPDIR="$build/tmp"
export npm_config_cache="$build/npm-cache"
mkdir -p "$src" "$TMPDIR"

for tool in git cargo rustc node npm clang lipo codesign shasum; do
  command -v "$tool" >/dev/null || die "Missing $tool on the bench SSH PATH."
done
node -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)' ||
  die 'Node.js 24+ is required for the packaged browser assets.'
{
  rustc --version
  cargo --version
  node --version
  npm --version
  xcode-select -p
  printf 'ffmpeg=%s\npdfinfo=%s\n' "$(command -v ffmpeg || true)" "$(command -v pdfinfo || true)"
  df -h "$run"
} >> "$receipt"

cat > "$build/source.tar"
[[ $(git get-tar-commit-id < "$build/source.tar") == "$sha" ]] ||
  die 'The archive does not identify the requested commit.'
tar -xf "$build/source.tar" -C "$src"
rm "$build/source.tar"
cd "$src"

build_target() {
  local target=$1 libdir
  libdir=$(rustc --target "$target" --print target-libdir)
  compgen -G "$libdir/libstd-*.rlib" >/dev/null ||
    die "Missing the Rust standard library for $target. Use the native lane if only arm64 is installed."
  printf 'Building %s\n' "$target"
  if ! cargo fetch --offline --locked --target "$target" >> "$log" 2>&1; then
    # Keep new downloads with the test so they are removed even on failure.
    export CARGO_HOME="$build/cargo"
    printf 'Fetching locked dependencies for %s into the trial cache\n' "$target"
    cargo fetch --locked --target "$target" >> "$log" 2>&1
  fi
  CARGO_INCREMENTAL=0 cargo build --offline --locked --release --bin storybench \
    --target "$target" --target-dir "$build/target" >> "$log" 2>&1
  mv "$build/target/$target/release/storybench" "$build/$target"
  rm -rf -- "$build/target"
}

build_target aarch64-apple-darwin
binary="$build/aarch64-apple-darwin"
if [[ "$mode" == universal ]]; then
  build_target x86_64-apple-darwin
  binary="$build/storybench"
  lipo -create "$build/aarch64-apple-darwin" "$build/x86_64-apple-darwin" -output "$binary"
  rm "$build/aarch64-apple-darwin" "$build/x86_64-apple-darwin"
fi

/bin/bash scripts/macos/build-app.sh --binary "$binary" --output "$build/package" >> "$log" 2>&1
rm "$binary"
app="$build/package/Storybench Next.app"
core="$app/Contents/MacOS/storybench"
menu="$app/Contents/MacOS/StorybenchMenu"
plist="$app/Contents/Info.plist"
[[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$plist") == StorybenchMenu ]] ||
  die 'The Finder entry point must be StorybenchMenu.'
[[ -x "$menu" && -x "$core" && ! "$menu" -ef "$core" ]] ||
  die 'Expected separate executable files for StorybenchMenu and storybench.'
version=$(/usr/libexec/PlistBuddy -c 'Print :StorybenchReleaseVersion' "$plist")
[[ "$version" == 4.0.0 || "$version" == 4.0.0-* ]] || die 'Unexpected bundle version.'
[[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist") == dev.storybench.next ]] ||
  die 'Incorrect bundle ID.'
printf 'version=%s\n' "$version" >> "$receipt"
arches=(arm64)
if [[ "$mode" == universal ]]; then arches+=(x86_64); fi
for file in "$core" "$menu"; do
  for arch in "${arches[@]}"; do lipo "$file" -verify_arch "$arch"; done
  for arch in "${arches[@]}"; do
    if details=$(codesign --display --verbose=4 --arch "$arch" "$file" 2>&1); then
      [[ "$details" == *$'\n'Signature=adhoc* ]] || die "Expected an ad hoc signature on $arch ${file##*/}."
      signature=ad-hoc
    else
      [[ "$details" == *'code object is not signed at all'* ]] || die "$details"
      signature=unsigned
    fi
    printf '%s_%s_signature=%s\n' "${file##*/}" "$arch" "$signature" >> "$receipt"
  done
  hash=$(shasum -a 256 < "$file")
  printf '%s_sha256=%s\n' "${file##*/}" "${hash%% *}" >> "$receipt"
done

args=()
brave='/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
if [[ -x "$brave" ]]; then args=("$brave" "$src"); fi
node scripts/validation/native-smoke.mjs "$core" "$app/Contents/Resources" "$build" ${args[@]+"${args[@]}"} 2>&1 |
  tee "$run/native-smoke.log"
printf 'nativeSmoke=pass\nmenuBar=not run over SSH\n' >> "$receipt"

if [[ "$mode" == universal ]]; then
  cp scripts/validation/macos-tray.sh "$run/"
  mv "$app" "$run/"
  printf 'signingInput=%s\n' "$run/Storybench Next.app" >> "$receipt"
  # Match the signing helper's C-sorted manifest of relative paths and file hashes.
  payload=$(
    cd -- "$run/Storybench Next.app" || exit 1
    /usr/bin/find . -type f -exec /usr/bin/shasum -a 256 {} + |
      /usr/bin/sort | /usr/bin/shasum -a 256
  )
  printf 'unsigned_payload_sha256=%s\n' "${payload%% *}" >> "$receipt"
fi
