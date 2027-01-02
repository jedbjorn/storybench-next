#!/bin/bash
# Verify a downloaded artifact independently. No signing identity is required.
set -euo pipefail
umask 077
export LC_ALL=C
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
die() { printf '%s\n' "$*" >&2; exit 1; }
usage='Usage: verify-release.sh STORYBENCH_DMG EXPECTED_TEAM_ID EXPECTED_SHA256'
[[ $# == 3 && -f "$1" && "$2" =~ ^[A-Z0-9]{10}$ && "$3" =~ ^[a-f0-9]{64}$ ]] || die "$usage"
[[ $(/usr/bin/uname -s) == Darwin ]] || die 'Run release verification on macOS.'
image=$(cd "$(dirname "$1")" && pwd -P)/${1##*/}
team=$2
expected=$3
actual=$(/usr/bin/shasum -a 256 < "$image")
actual=${actual%% *}
[[ "$actual" == "$expected" ]] || die 'Disk image SHA-256 does not match the release record.'

temp=$(mktemp -d "${TMPDIR:-/tmp}/storybench-mac-verify.XXXXXXXX")
mount="$temp/mount"
mkdir "$mount"
attached=no
cleanup() {
  if [[ "$attached" == yes ]]; then /usr/bin/hdiutil detach "$mount" -quiet || return 1; fi
  rm -rf -- "$temp"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
rule='anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists'
rule+=' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
rule+=" and certificate leaf[subject.OU] = \"$team\""

check_signature() {
  local path=$1 id=$2 arch display
  shift 2
  printf '%s\n' "$rule and identifier \"$id\"" |
    /usr/bin/codesign --verify --all-architectures --strict -R- "$path"
  if [[ $# == 0 ]]; then
    display=$(/usr/bin/codesign --display --verbose=4 "$path" 2>&1)
    [[ "$display" == *$'\n'Timestamp=* ]] || die "Missing secure timestamp for $id."
  fi
  for arch in "$@"; do
    display=$(/usr/bin/codesign --display --verbose=4 --arch "$arch" "$path" 2>&1)
    [[ "$display" == *$'\n'Timestamp=* && "$display" == *'flags='*'(runtime)'* ]] ||
      die "Missing hardened runtime or secure timestamp for $id ($arch)."
  done
}

/usr/bin/hdiutil verify "$image" -quiet
check_signature "$image" dev.storybench.next.dmg
/usr/bin/xcrun stapler validate "$image" >/dev/null
/usr/sbin/spctl --assess --type open --context context:primary-signature "$image"
/usr/bin/hdiutil attach "$image" -readonly -nobrowse -mountpoint "$mount" -quiet
attached=yes
app="$mount/Storybench Next.app"
[[ -d "$app" && ! -L "$app" && -L "$mount/Applications" &&
   $(/usr/bin/readlink "$mount/Applications") == /Applications ]] || die 'Unexpected disk image contents.'
for exe in StorybenchMenu storybench; do
  /usr/bin/lipo "$app/Contents/MacOS/$exe" -verify_arch arm64
  /usr/bin/lipo "$app/Contents/MacOS/$exe" -verify_arch x86_64
done
/usr/bin/codesign --verify --deep --strict --all-architectures "$app"
check_signature "$app" dev.storybench.next arm64 x86_64
check_signature "$app/Contents/MacOS/storybench" dev.storybench.next.cli arm64 x86_64
/usr/bin/xcrun stapler validate "$app" >/dev/null
if [[ -x /usr/bin/syspolicy_check ]]; then
  /usr/bin/syspolicy_check distribution "$app" >"$temp/gatekeeper" 2>&1 || { cat "$temp/gatekeeper" >&2; exit 1; }
else
  /usr/sbin/spctl --assess --type execute "$app"
fi
version=$(/usr/libexec/PlistBuddy -c 'Print :StorybenchReleaseVersion' "$app/Contents/Info.plist")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || die 'Invalid Storybench version.'
cleanup
trap - EXIT
printf 'Verified UTC: %s\nArtifact: %s\nSHA-256: %s\nVersion: %s\n' \
  "$(date -u +%FT%TZ)" "${image##*/}" "$actual" "$version"
printf '%s\n' 'Developer ID: verified against expected team' 'Architectures: arm64 x86_64' \
  'Code identifiers: dev.storybench.next.dmg dev.storybench.next dev.storybench.next.cli' \
  'Secure timestamps: verified for disk image, app and CLI' 'Hardened runtime: verified for app and CLI' \
  'Notarization tickets: verified for disk image and app' 'Gatekeeper: accepted disk image and app'
