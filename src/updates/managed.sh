#!/bin/bash
# Root install.sh in the signed source archive. The 3.19 updater has already
# verified this archive and runs it in a private, disposable directory.
set -euo pipefail
cd "$(dirname "$0")"
if [[ ${STORYBENCH_STAGE_UPDATE:-} != 1 || $# != 1 || $1 != --no-open ]]; then
  exec /bin/bash source/install.sh "$@"
fi

die() { printf '%s\n' "$*" >&2; exit 1; }
read -r tag linux mac < release.txt
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) asset=Storybench-Linux-x64.tar.gz; expected=$linux ;;
  Darwin:*) asset=Storybench-macOS.dmg; expected=$mac ;;
  *) die "See the installation instructions at https://github.com/jedbjorn/storybench-next/releases/tag/$tag" ;;
esac
curl -q --fail --location --silent --show-error --proto '=https' --max-time 180 \
  --max-filesize 160000000 --output "$asset" \
  "https://github.com/jedbjorn/storybench-next/releases/download/$tag/$asset"
if [[ $asset == *.dmg ]]; then
  actual=$(shasum -a 256 "$asset")
else
  actual=$(sha256sum "$asset")
fi
[[ ${actual%% *} == "$expected" ]] || die 'Update checksum mismatch. The download was discarded.'

if [[ $asset == *.tar.gz ]]; then
  mkdir payload
  tar -xzf "$asset" -C payload
  cd payload
  /usr/bin/python3 -IB - "${tag#v}" <<'PY'
import json, os, sys
with open("package.json", encoding="utf-8") as file:
    package = json.load(file)
if (package.get("name") != "storybench-next" or package.get("version") != sys.argv[1]
        or not os.path.isfile("storybench")):
    sys.exit("Incorrect native Storybench release.")
PY
  exec /bin/bash install.sh --no-open
fi

mount="$PWD/mounted"
mkdir "$mount"
hdiutil attach -nobrowse -readonly -mountpoint "$mount" "$asset"
trap 'hdiutil detach "$mount" || hdiutil detach -force "$mount"' EXIT
app="$mount/Storybench Next.app"
version=$(/usr/libexec/PlistBuddy -c 'Print :StorybenchReleaseVersion' "$app/Contents/Info.plist")
[[ $version == "${tag#v}" ]] || die 'Incorrect native Storybench release.'
/bin/bash source/scripts/install-macos.sh --install-app "$app"
