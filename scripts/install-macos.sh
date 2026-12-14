#!/bin/bash
# Works with system Bash 3.2 and Apple-supplied applet tools on both architectures.
set -euo pipefail
umask 077
die() { printf '%s\n' "$*" >&2; exit 1; }
usage='Usage: scripts/install-macos.sh [--brew] [--open] | --verify | --uninstall'
brew_setup=no
launch=no
mode=install
for arg in "$@"; do
  case "$arg" in
    --help|-h) echo "$usage"; exit 0 ;;
    --brew) brew_setup=yes ;;
    --open) launch=yes ;;
    --verify|--uninstall) [[ $# == 1 ]] || die "$usage"; mode=$arg ;;
    *) die "$usage" ;;
  esac
done
[[ $(uname -s) == Darwin ]] || die 'Run this installer on macOS.'
base="${HOME:?}/.local/share/storybench-next"
launcher="$HOME/.local/bin/storybench-next"
entry="$base/current/scripts/macos/cli"
app="$HOME/Applications/Storybench Next.app"
app_entry="$base/current/Storybench Next.app"
managed() {
  [[ -d "$1" && ! -L "$1" && -f "$1/.storybench-release" && ! -L "$1/.storybench-release" ]] &&
    [[ $(<"$1/.storybench-release") = "storybench-next:$1" ]]
}
check_link() {
  if [[ -e "$1" || -L "$1" ]]; then
    [[ -L "$1" && $(readlink "$1") = "$2" ]] || die "Preserving unrelated item: $1"
  fi
}
check_install() {
  check_link "$launcher" "$entry"
  check_link "$app" "$app_entry"
  if [[ -e "$base/current" || -L "$base/current" ]]; then
    [[ -L "$base/current" ]] || die "Preserving unrelated directory: $base/current"
    local target
    target=$(readlink "$base/current")
    [[ "$target" =~ ^release-[a-zA-Z0-9._-]+$ ]] && managed "$base/$target" ||
      die "Unrecognized installation in $base"
  fi
}
check_runtime() (
  cd "$1"
  export PATH="$(<runtime-path):/usr/bin:/bin"
  node --input-type=module -e 'await import("./lib/server.js"); await import("./lib/mcp.js")' ||
    die 'Cannot load the Storybench runtime. Check Node.js 24+ and reinstall Storybench Next.'
)
verify() {
  [[ -x "$launcher" && -d "$app" ]] || die 'Storybench Next is not installed.'
  codesign --verify --strict "$app/Contents/MacOS/applet"
  codesign --verify --strict "$(cd "$app" && pwd -P)"
  env -i HOME="$HOME" PATH=/usr/bin:/bin "$launcher" --help
  check_runtime "$base/current"
  echo 'Verified Storybench Next app signature and CLI.'
}
check_install
if [[ $mode == --verify ]]; then verify; exit 0; fi
if [[ $mode == --uninstall ]]; then
  for link in "$launcher" "$app" "$base/current"; do
    if [[ -L "$link" ]]; then unlink "$link"; fi
  done
  for release in "$base"/release-*; do
    managed "$release" || continue
    # Keep even a library mistakenly created inside a managed release.
    if ! found=$(find "$release" \( -name .storybench -o -name .storybench.json \) -print) || [[ -n $found ]]; then
      printf 'Preserving possible library in %s\n' "$release" >&2
      continue
    fi
    rm -rf -- "$release"
  done
  rmdir "$base" 2>/dev/null || true
  echo 'Removed Storybench Next. Libraries, agent settings and dependencies are preserved.'
  exit 0
fi
brew_first=/opt/homebrew
brew_other=/usr/local
if [[ $(uname -m) == x86_64 ]]; then brew_first=/usr/local; brew_other=/opt/homebrew; fi
# Include both the versioned python3 bin and Homebrew's unversioned shims.
python_paths="$brew_first/opt/python@3.14/libexec/bin:$brew_first/opt/python@3.14/bin:$brew_other/opt/python@3.14/libexec/bin:$brew_other/opt/python@3.14/bin"
fallback="$brew_first/bin:$brew_other/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PATH="$PATH:$fallback"
if [[ $brew_setup == yes ]]; then
  command -v brew >/dev/null || die 'Install Homebrew first or provide Node.js 24+, npm, FFmpeg and Poppler yourself.'
  brew install node ffmpeg poppler
  export PATH="$(brew --prefix)/bin:$PATH"
fi
runtime=''
for cmd in node npm ffmpeg ffprobe pdftoppm pdfinfo; do
  tool=$(command -v "$cmd") || die "Missing $cmd. Install Node.js 24+, npm, FFmpeg and Poppler or use --brew."
  [[ "$tool" == /* ]] || die "Expected executable path for $cmd"
  dir=${tool%/*}
  case ":$runtime" in *":$dir:"*) ;; *) runtime="$runtime$dir:" ;; esac
done
node -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)' || die 'Node.js 24 or newer is required.'
src=$(cd "$(dirname "$0")/.." && pwd)
version=$(cd "$src" && node -p 'require("./package.json").version')
[[ "$version" =~ ^[a-zA-Z0-9._-]+$ ]] || die 'Invalid version.'
mkdir -p "$base" "$HOME/Applications" "$HOME/.local/bin"
release=$(mktemp -d "$base/release-$version.XXXXXXXX")
trap 'rm -rf -- "$release"' EXIT
(
  cd "$src"
  cp -R bin lib web plugins examples package.json package-lock.json "$release/"
  mkdir "$release/scripts" "$release/docs"
  cp -R scripts/install-macos.sh scripts/macos scripts/prepare-macos-plugins.js "$release/scripts/"
  cp docs/agents.md docs/desktop.md "$release/docs/"
  cd "$release"
  npm ci --prefer-offline --omit=dev --ignore-scripts --no-audit --no-fund
  chmod +x scripts/macos/cli scripts/install-macos.sh bin/storybench.js
  printf '%s\n' "$python_paths:$runtime$fallback" > runtime-path
  check_runtime "$release"
  bundle='Storybench Next.app'
  osacompile -x -s -o "$bundle" scripts/macos/Storybench.applescript
  plist="$bundle/Contents/Info.plist"
  plutil -replace CFBundleIdentifier -string dev.storybench.next "$plist"
  plutil -replace CFBundleShortVersionString -string "${version%%-*}" "$plist"
  plutil -replace CFBundleIconFile -string applet.icns "$plist"
  mkdir mark.iconset
  node scripts/macos/icon.js mark.png
  for n in 16 32 128 256 512; do
    sips -z "$n" "$n" mark.png --out "mark.iconset/icon_${n}x${n}.png" >/dev/null
    double=$((n * 2))
    sips -z "$double" "$double" mark.png --out "mark.iconset/icon_${n}x${n}@2x.png" >/dev/null
  done
  iconutil -c icns -o "$bundle/Contents/Resources/applet.icns" mark.iconset
  node scripts/macos/icon.js mark.png --template
  sips -z 40 40 mark.png --out "$bundle/Contents/Resources/StorybenchTemplate.png" >/dev/null
  rm -rf mark.iconset mark.png
  codesign --force --sign - "$bundle"
  codesign --verify --strict "$bundle"
  printf 'storybench-next:%s\n' "$release" > .storybench-release
  ln -s "${release##*/}" next
)
check_install
if [[ ! -L "$launcher" ]]; then ln -s "$entry" "$launcher"; fi
if [[ ! -L "$app" ]]; then ln -s "$app_entry" "$app"; fi
# BSD mv -h replaces the link itself, preserving a working version until promotion.
mv -fh "$release/next" "$base/current"
trap - EXIT
verify
printf 'Installed Storybench %s in %s\n' "$version" "$app"
printf 'To uninstall, quit Storybench Next and run %q --uninstall\n' "$base/current/scripts/install-macos.sh"
if [[ $launch == yes ]]; then open "$app"; fi
