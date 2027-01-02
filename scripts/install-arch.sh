#!/usr/bin/env bash
# Install from a trusted checkout or the prebuilt Linux package.
set -euo pipefail
umask 077
die() { printf '%s\n' "$*" >&2; exit 1; }

src=$(cd "$(dirname "$0")/.." && pwd -P)
source "$src/scripts/linux/payload.sh"
base="${HOME:?}/.local/share/storybench-next"
launcher="$HOME/.local/bin/storybench-next"
entry="$base/current/storybench"
old_entry="$base/current/bin/storybench.js"
app="${XDG_DATA_HOME:-$HOME/.local/share}/applications/storybench-next.desktop"
app_entry="$base/current/storybench-next.desktop"
desktop="$base/current/scripts/linux/desktop.py"
python=/usr/bin/python3

managed() {
  [[ -d "$1" && ! -L "$1" && -f "$1/.storybench-release" && ! -L "$1/.storybench-release" ]] &&
    [[ $(<"$1/.storybench-release") = "storybench-next:$1" ]]
}

check_links() {
  if [[ -e "$app" || -L "$app" ]]; then
    [[ -L "$app" && $(readlink "$app") = "$app_entry" ]] || die "Preserving unrelated desktop entry: $app"
  fi
  if [[ -e "$launcher" || -L "$launcher" ]]; then
    local target
    [[ -L "$launcher" ]] || die "Preserving unrelated launcher: $launcher"
    target=$(readlink "$launcher")
    [[ "$target" = "$entry" || "$target" = "$old_entry" ]] || die "Preserving unrelated launcher: $launcher"
  fi
  if [[ -e "$base/current" || -L "$base/current" ]]; then
    [[ -L "$base/current" ]] || die "Preserving unrelated directory: $base/current"
    local target
    target=$(readlink "$base/current")
    [[ "$target" =~ ^release-[a-zA-Z0-9._-]+$ ]] && managed "$base/$target" ||
      die "Unrecognized Storybench installation in $base"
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
    "$python" -IB "$src/scripts/linux/desktop.py" quit
  fi
}

check_entry() {
  "$python" -IB "$1/scripts/linux/desktop.py" entry "$base/current" | cmp -s - "$2" ||
    die 'Desktop entry mismatch. Reinstall Storybench Next.'
  if command -v desktop-file-validate >/dev/null; then desktop-file-validate "$2"; fi
}

verify() {
  check_links
  [[ -L "$launcher" && $(readlink "$launcher") = "$entry" && -x "$launcher" && -f "$app" ]] ||
    die 'Incomplete Storybench Next installation.'
  check_payload "$base/current"
  check_entry "$base/current" "$app"
  if ! "$python" -IBc 'from gi.repository import Gio, GLib' 2>/dev/null; then
    echo 'Install python-gobject for the tray icon. Show Library and Quit are also in the application menu.' >&2
  fi
  echo 'Verified Storybench Next CLI and desktop entry.'
}

lock_installation() {
  exec {installation_lock}<"$base"
  flock "$installation_lock"
  [[ "$base" -ef "/proc/$$/fd/$installation_lock" ]] || die 'The installation changed. Run the command again.'
}

case "${1:-}" in
  --help|-h)
    echo 'Usage: scripts/install-arch.sh [--plugins] [--open [--root DIRECTORY] [--port PORT]] | --verify | --uninstall'
    exit ;;
  --verify)
    if [[ -d "$base" ]]; then lock_installation; fi
    verify
    exit ;;
  --uninstall)
    if [[ -d "$base" ]]; then lock_installation; fi
    check_links
    stop_desktop
    if [[ -L "$app" ]]; then unlink "$app"; fi
    if [[ -L "$launcher" ]]; then unlink "$launcher"; fi
    if [[ -L "$base/current" ]]; then unlink "$base/current"; fi
    for release in "$base"/release-*; do remove_release "$release"; done
    rmdir "$base" 2>/dev/null || true
    echo 'Storybench Next removed. Libraries and agent settings are preserved.'
    exit ;;
esac
plugins=no
if [[ ${1:-} = --plugins ]]; then plugins=yes; shift; fi
case "${1:-}" in
  --open|'') ;;
  *) die 'Run scripts/install-arch.sh --help for options.' ;;
esac

for cmd in ffmpeg ffprobe pdftoppm pdfinfo xdg-open; do
  command -v "$cmd" >/dev/null || die "Missing $cmd. Arch packages: ffmpeg poppler xdg-utils"
done
[[ -x "$python" ]] || die 'Missing /usr/bin/python3. Install Arch package python.'
native_binary=''
if [[ -f "$src/storybench" ]]; then
  version=$(package_version "$src")
else
  build_native "$src"
fi

mkdir -p "$base" "$(dirname "$launcher")" "$(dirname "$app")"
lock_installation
check_links
previous=$(readlink "$base/current" || true)
previous_launcher=$(readlink "$launcher" || true)
release=$(mktemp -d "$base/release-$version.XXXXXXXX")
cli_stage=''
app_linked=no
cli_linked=no
promoted=no
rollback() {
  set +e
  if [[ "$promoted" == yes ]]; then
    if [[ -n "$previous" ]]; then
      ln -s "$previous" "$release/restore" && mv -Tf "$release/restore" "$base/current" || return
    else
      unlink "$base/current" || return
    fi
  fi
  if [[ "$cli_linked" == yes ]]; then
    if [[ -n "$previous_launcher" ]]; then
      ln -s "$previous_launcher" "$cli_stage/restore" &&
        mv -Tf "$cli_stage/restore" "$launcher"
    else
      unlink "$launcher"
    fi
  fi
  if [[ "$app_linked" == yes ]]; then unlink "$app"; fi
  if [[ -n "$cli_stage" ]]; then rm -rf -- "$cli_stage"; fi
  rm -rf -- "$release"
}
trap rollback EXIT

if [[ -n ${native_binary:-} ]]; then
  stage_source "$src" "$release"
else
  stage_prebuilt "$src" "$release"
fi
"$python" -IB "$release/scripts/linux/desktop.py" entry "$base/current" > "$release/storybench-next.desktop"
check_entry "$release" "$release/storybench-next.desktop"
check_payload "$release"
if [[ "$plugins" == yes ]]; then "$release/storybench" production-tools "$release/plugins"; fi
printf 'storybench-next:%s\n' "$release" > "$release/.storybench-release"
ln -s "${release##*/}" "$release/next"
check_links

# In-app staging leaves the original desktop server running until Quit.
if [[ ${STORYBENCH_STAGE_UPDATE:-} != 1 ]]; then stop_desktop; fi
if [[ ! -L "$app" ]]; then ln -sT "$app_entry" "$app"; app_linked=yes; fi
if [[ ! -L "$launcher" ]]; then
  ln -sT "$entry" "$launcher"
  cli_linked=yes
elif [[ "$previous_launcher" == "$old_entry" ]]; then
  cli_stage=$(mktemp -d "$(dirname "$launcher")/.storybench-cli.XXXXXXXX")
  ln -s "$entry" "$cli_stage/launcher"
  mv -Tf "$cli_stage/launcher" "$launcher"
  cli_linked=yes
fi
mv -Tf "$release/next" "$base/current"
promoted=yes
verify
if [[ -n "$cli_stage" ]]; then rmdir "$cli_stage"; fi
trap - EXIT
exec {installation_lock}<&-
printf 'Installed Storybench %s. Open Storybench Next from Applications or run %q --open\n' "$version" "$launcher"
printf 'To uninstall, run %q --uninstall\n' "$base/current/scripts/install-arch.sh"
if [[ ${1:-} = --open ]]; then
  if [[ $# == 1 ]]; then exec "$python" -IB "$desktop"; fi
  exec "$launcher" "$@"
fi
