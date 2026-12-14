#!/usr/bin/env bash
# Install from a trusted checkout. Keep binaries separate from creative work.
set -euo pipefail
umask 077
die() { printf '%s\n' "$*" >&2; exit 1; }

base="${HOME:?}/.local/share/storybench-next"
launcher="$HOME/.local/bin/storybench-next"
entry="$base/current/bin/storybench.js"
app="${XDG_DATA_HOME:-$HOME/.local/share}/applications/storybench-next.desktop"
app_entry="$base/current/storybench-next.desktop"
desktop="$base/current/scripts/linux/desktop.js"
managed() { [[ -d "$1" && ! -L "$1" && -f "$1/.storybench-release" && ! -L "$1/.storybench-release" ]] && [[ $(<"$1/.storybench-release") = "storybench-next:$1" ]]; }
check_links() {
  if [[ -e "$app" || -L "$app" ]]; then
    [[ -L "$app" && $(readlink "$app") = "$app_entry" ]] || die "Preserving unrelated desktop entry: $app"
  fi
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
  local found
  if ! found=$(find "$1" \( -name .storybench -o -name .storybench.json \) -print -quit) || [[ -n "$found" ]]; then
    printf 'Preserving possible library in %s\n' "$1" >&2
    return 0
  fi
  rm -rf -- "$1"
}

stop_desktop() {
  if [[ -S "$base/desktop.sock" ]]; then
    [[ -f "$desktop" ]] || die 'Quit Storybench Next before changing this installation.'
    node "$desktop" quit
  fi
}
check_runtime() (
  cd "$1"
  node --input-type=module -e 'await import("./lib/server.js"); await import("./lib/mcp.js")' ||
    die 'Cannot load the Storybench runtime. Check Node.js 24+ and reinstall Storybench Next.'
)
verify() {
  check_links
  [[ -x "$launcher" && -f "$app" && -f "$desktop" && -f "$base/current/scripts/linux/tray.py" ]] || die 'Incomplete Storybench Next installation.'
  "$launcher" --help >/dev/null
  check_runtime "$base/current"
  node --check "$desktop"
  node "$base/current/scripts/linux/entry.js" "$base/current" | cmp -s - "$app" || die 'Desktop entry mismatch. Reinstall Storybench Next.'
  if command -v desktop-file-validate >/dev/null; then desktop-file-validate "$app"; fi
  if ! /usr/bin/python -IBc 'from gi.repository import Gio, GLib' 2>/dev/null; then
    echo 'Install python-gobject for the tray icon. Show Library and Quit are also in the application menu.' >&2
  fi
  echo 'Verified Storybench Next CLI and desktop entry.'
}
case "${1:-}" in
  --help|-h)
    echo 'Usage: scripts/install-arch.sh [--open [--root DIRECTORY] [--port PORT]] | --verify | --uninstall'
    exit ;;
  --verify) verify; exit ;;
  --uninstall)
    check_links
    stop_desktop
    if [[ -L "$app" ]]; then unlink "$app"; fi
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
mkdir -p "$base" "$(dirname "$launcher")" "$(dirname "$app")"
release=$(mktemp -d "$base/release-$version.XXXXXXXX")
trap 'rm -rf -- "$release"' EXIT
(
  cd "$src"
  cp -R bin lib web plugins examples package.json package-lock.json "$release/"
  mkdir "$release/scripts" "$release/docs"
  cp -R scripts/install-arch.sh scripts/linux "$release/scripts/"
  cp docs/agents.md docs/desktop.md "$release/docs/"
  cd "$release"
  npm ci --prefer-offline --omit=dev --ignore-scripts --no-audit --no-fund
  chmod +x bin/storybench.js scripts/install-arch.sh
  node scripts/linux/entry.js "$base/current" > storybench-next.desktop
  if command -v desktop-file-validate >/dev/null; then desktop-file-validate storybench-next.desktop; fi
  check_runtime "$release"
  printf 'storybench-next:%s\n' "$release" > .storybench-release
  ln -s "${release##*/}" next
)
check_links
# An in-app update switches the launcher and keeps this server alive until Quit.
if [[ ${STORYBENCH_STAGE_UPDATE:-} != 1 ]]; then stop_desktop; fi
if [[ ! -L "$app" ]]; then ln -sT "$app_entry" "$app"; fi
if [[ ! -L "$launcher" ]]; then ln -sT "$entry" "$launcher"; fi
mv -Tf "$release/next" "$base/current"
trap - EXIT
verify
printf 'Installed Storybench %s. Open Storybench Next from Applications or run %q --open\n' "$version" "$launcher"
printf 'To uninstall, run %q --uninstall\n' "$base/current/scripts/install-arch.sh"
if [[ ${1:-} = --open ]]; then
  if [[ $# == 1 ]]; then exec node "$desktop"; fi
  exec "$launcher" "$@"
fi
