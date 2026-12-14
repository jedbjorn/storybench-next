#!/bin/bash
# Keep this compatible with Apple's system bash. Run as the desktop user.
set -euo pipefail
die() { printf '%s\n' "$*" >&2; exit 1; }
usage='Usage: ./install.sh [--deps] [--plugins] [--no-open] | --verify | --uninstall
  Default: install the app and open your library.
  --deps     Install dependencies with Homebrew or Arch pacman.
  --plugins  Use a trusted ~/Repos/ai-plugins checkout or clone the tested revision there.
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
case "$(uname -s)" in
  Darwin)
    installer=./scripts/install-macos.sh
    first=/opt/homebrew
    second=/usr/local
    if [[ $(uname -m) == x86_64 ]]; then first=/usr/local; second=/opt/homebrew; fi
    export PATH="$first/opt/python@3.14/libexec/bin:$first/bin:$second/opt/python@3.14/libexec/bin:$second/bin:$PATH"
    packages=(node ffmpeg poppler)
    if [[ $plugins == yes ]]; then packages+=(python@3.14 pillow librsvg imagemagick fontconfig tesseract uv); fi
    ;;
  Linux)
    installer=./scripts/install-arch.sh
    packages=(nodejs npm ffmpeg poppler xdg-utils python-gobject libnotify chromium)
    if [[ $plugins == yes ]]; then packages+=(git python-pillow librsvg imagemagick fontconfig tesseract tesseract-data-eng uv ttf-dejavu); fi
    ;;
  *) die 'Supported systems are macOS and Arch Linux.' ;;
esac
# Some ZIP extractors drop executable bits. Support "bash install.sh" there too.
if [[ $mode != install ]]; then exec /bin/bash "$installer" "$mode"; fi
[[ $EUID != 0 ]] || die 'Run this installer as the desktop user.'
if [[ $deps == yes ]]; then
  if [[ $installer == *macos* ]]; then
    command -v brew >/dev/null || die 'Install Homebrew first or provide dependencies and omit --deps.'
    brew install "${packages[@]}"
  else
    [[ -e /etc/arch-release ]] && command -v pacman >/dev/null || die '--deps requires Arch Linux.'
    sudo pacman -S --needed "${packages[@]}"
  fi
fi
if [[ $plugins == yes ]]; then
  checkout="$HOME/Repos/ai-plugins"
  if [[ ! -e "$checkout" && ! -L "$checkout" ]]; then
    mkdir -p "$HOME/Repos"
    git clone --no-checkout https://github.com/jedbjorn/ai-plugins.git "$checkout"
    git -C "$checkout" checkout --detach 6231acae566ab782a92ac4f11677bcece53772ca
  fi
  tools="$checkout/plugins/arch-linux"
  for tool in video-pipeline/tools/channel.py presentation-pipeline/tools/deck.py; do
    [[ -f "$tools/$tool" ]] || die "Expected trusted ai-plugins checkout at $checkout"
  done
  if [[ $installer == *macos* ]]; then
    node scripts/prepare-macos-plugins.js "$checkout"
    tools="$HOME/.local/share/storybench-next/ai-plugins/plugins/macos"
  fi
  python3 -B "$tools/video-pipeline/tools/channel.py" check
  python3 -B "$tools/presentation-pipeline/tools/deck.py" check
fi
if [[ $launch == yes ]]; then exec /bin/bash "$installer" --open; fi
exec /bin/bash "$installer"
