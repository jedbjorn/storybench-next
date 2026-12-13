#!/usr/bin/env bash
# Install from a trusted checkout. Keep binaries separate from creative work.
set -euo pipefail
umask 077
die() { printf '%s\n' "$*" >&2; exit 1; }

base="${HOME:?}/.local/share/storybench-next"
launcher="$HOME/.local/bin/storybench-next"
entry="$base/current/bin/storybench.js"
managed() { [[ -d "$1" && ! -L "$1" && -f "$1/.storybench-release" && ! -L "$1/.storybench-release" ]] && [[ $(<"$1/.storybench-release") = "storybench-next:$1" ]]; }
check_links() {
  if [[ -e "$launcher" || -L "$launcher" ]]; then
    [[ -L "$launcher" && $(readlink "$launcher") = "$entry" ]] || die "Preserving unrelated launcher: $launcher"
  fi
  if [[ -e "$base/current" || -L "$base/current" ]]; then
    [[ -L "$base/current" ]] || die "Preserving unrelated directory: $base/current"
    local target
    target=$(readlink "$base/current")
    [[ "$target" =~ ^release-[a-zA-Z0-9._-]+$ ]] && managed "$base/$target" || die "Unrecognized Storybench installation in $base"
  fi
}
remove_release() {
  managed "$1" || return 0
  # A user who chose a library under an installed version must never lose it.
  if [[ -n $(find "$1" \( -name .storybench -o -name .storybench.json \) -print -quit) ]]; then
    printf 'Preserving possible library in %s\n' "$1" >&2
    return 0
  fi
  rm -rf -- "$1"
}

case "${1:-}" in
  --help|-h)
    echo 'Usage: scripts/install-arch.sh [--open [--root DIRECTORY] [--port PORT]] | --uninstall'
    exit ;;
  --uninstall)
    check_links
    if [[ -L "$launcher" ]]; then unlink "$launcher"; fi
    if [[ -L "$base/current" ]]; then unlink "$base/current"; fi
    for release in "$base"/release-*; do remove_release "$release"; done
    rmdir "$base" 2>/dev/null || true
    echo 'Storybench Next removed. Libraries and agent settings are preserved.'
    exit ;;
  --open|'') ;;
  *) die 'Run scripts/install-arch.sh --help for options.' ;;
esac

for cmd in node npm ffmpeg ffprobe pdftoppm pdfinfo xdg-open; do
  command -v "$cmd" >/dev/null || die "Missing $cmd. Arch packages: nodejs npm ffmpeg poppler xdg-utils"
done
node -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)' || die 'Node.js 24 or newer is required.'
src=$(cd "$(dirname "$0")/.." && pwd)
version=$(cd "$src" && node -p 'require("./package.json").version')
[[ "$version" =~ ^[a-zA-Z0-9._-]+$ ]] || die 'Invalid version.'
check_links
mkdir -p "$base" "$(dirname "$launcher")"
release=$(mktemp -d "$base/release-$version.XXXXXXXX")
trap 'rm -rf -- "$release"' EXIT
(
  cd "$src"
  cp -R bin lib web plugins examples package.json package-lock.json "$release/"
  mkdir "$release/scripts" "$release/docs"
  cp scripts/install-arch.sh "$release/scripts/"
  cp docs/agents.md "$release/docs/"
  cd "$release"
  npm ci --prefer-offline --omit=dev --ignore-scripts --no-audit --no-fund
  chmod +x bin/storybench.js
  node --input-type=module -e 'await import("./lib/server.js"); await import("./lib/mcp.js")'
  printf 'storybench-next:%s\n' "$release" > .storybench-release
  ln -s "${release##*/}" next
)
check_links
if [[ ! -L "$launcher" ]]; then ln -sT "$entry" "$launcher"; fi
mv -Tf "$release/next" "$base/current"
trap - EXIT
printf 'Installed Storybench %s. Launch with %q --open\n' "$version" "$launcher"
printf 'To uninstall, run %q --uninstall\n' "$base/current/scripts/install-arch.sh"
if [[ ${1:-} = --open ]]; then exec "$launcher" "$@"; fi
