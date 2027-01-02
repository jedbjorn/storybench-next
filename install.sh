#!/bin/bash
# Keep this compatible with Apple's system bash. Run as the desktop user.
set -euo pipefail
die() { printf '%s\n' "$*" >&2; exit 1; }
usage='Usage: ./install.sh [--deps] [--plugins] [--no-open] | --verify | --uninstall
  Default: install the app and open your library.
  --deps     Install dependencies with Homebrew or Arch pacman.
  --plugins  Check the bundled plugins and local Whisper (about 1.6 GB for the model).
  --no-open  Install without launching the desktop app.'
cd "$(dirname "$0")"
deps=no
plugins=no
launch=yes
mode=install
for arg in "$@"; do
  case $arg in
    --help|-h) echo "$usage"; exit 0 ;;
    --deps) deps=yes ;;
    --plugins) plugins=yes ;;
    --no-open) launch=no ;;
    --verify|--uninstall) [[ $# == 1 ]] || die "$usage"; mode=$arg ;;
    *) die "$usage" ;;
  esac
done
system=$(uname -s)
case "$system" in
  Darwin)
    installer=./scripts/install-macos.sh
    ;;
  Linux)
    installer=./scripts/install-arch.sh
    ;;
  *) die 'Supported systems are macOS and Arch Linux.' ;;
esac
# Some ZIP extractors drop executable bits. Support "bash install.sh" there too.
if [[ $mode != install ]]; then exec /bin/bash "$installer" "$mode"; fi
[[ $EUID != 0 ]] || die 'Run this installer as the desktop user.'
set --
if [[ $system == Darwin && $deps == yes ]]; then set -- "$@" --brew; fi
if [[ $plugins == yes ]]; then set -- "$@" --plugins; fi
if [[ $launch == yes ]]; then set -- "$@" --open; fi
if [[ $system == Linux && $deps == yes ]]; then
  [[ -e /etc/arch-release ]] && command -v pacman >/dev/null || die '--deps requires Arch Linux.'
  packages=(python ffmpeg poppler xdg-utils python-gobject libnotify chromium)
  if [[ ! -f ./storybench ]]; then packages+=(rust nodejs npm); fi
  if [[ $plugins == yes ]]; then packages+=(python-pillow librsvg imagemagick fontconfig tesseract tesseract-data-eng uv ttf-dejavu); fi
  sudo pacman -S --needed "${packages[@]}"
fi
exec /bin/bash "$installer" "$@"
