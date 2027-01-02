#!/bin/bash
# Run on the designated signing Mac with the Keychain profile already configured.
set -euo pipefail
umask 077
export LC_ALL=C
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
die() { printf '%s\n' "$*" >&2; exit 1; }
usage='Usage: sign-release.sh UNSIGNED_APP OUTPUT_DIRECTORY DEVELOPER_ID_IDENTITY NOTARY_PROFILE EXPECTED_TEAM_ID'
[[ $# == 5 ]] || die "$usage"
[[ $(/usr/bin/uname -s) == Darwin ]] || die 'Run release signing on macOS.'
input=$(cd "$1" && pwd -P)
mkdir -p "$2"
output=$(cd "$2" && pwd -P)
identity=$3
profile=$4
team=$5
[[ -n "$identity" && -n "$profile" && "$team" =~ ^[A-Z0-9]{10}$ ]] || die "$usage"
name='Storybench Next.app'
asset=Storybench-macOS.dmg
[[ ! -e "$output/$asset" && ! -L "$output/$asset" ]] || die "Output already exists: $output/$asset"
[[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$input/Contents/Info.plist") == dev.storybench.next ]] ||
  die 'Incorrect Storybench app identifier.'
for exe in StorybenchMenu storybench; do
  /usr/bin/lipo "$input/Contents/MacOS/$exe" -verify_arch arm64
  /usr/bin/lipo "$input/Contents/MacOS/$exe" -verify_arch x86_64
done

stage=$(mktemp -d "$output/.storybench-sign.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
records=$(mktemp -d "$output/notary-record.XXXXXXXX")
mkdir "$stage/image"
app="$stage/image/$name"
/usr/bin/ditto "$input" "$app"
# The image mount and its app must be accessible to a different Mac user.
chmod 755 "$stage/image"
rule='anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists'
rule+=' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
rule+=" and certificate leaf[subject.OU] = \"$team\""

sign() {
  local path=$1 id=$2
  shift 2
  /usr/bin/codesign --force --sign "$identity" --timestamp --identifier "$id" "$@" "$path"
  printf '%s\n' "$rule and identifier \"$id\"" |
    /usr/bin/codesign --verify --all-architectures --strict -R- "$path"
}
notarize() {
  local path=$1 label=$2 id status result=0
  /usr/bin/xcrun notarytool submit "$path" --keychain-profile "$profile" --wait --timeout 1h --output-format plist \
    > "$records/$label-submit.plist" || result=$?
  id=$(/usr/libexec/PlistBuddy -c 'Print :id' "$records/$label-submit.plist")
  status=$(/usr/libexec/PlistBuddy -c 'Print :status' "$records/$label-submit.plist")
  /usr/bin/xcrun notarytool log "$id" --keychain-profile "$profile" "$records/$label-log.json"
  [[ "$result" == 0 && "$status" == Accepted ]] || die "Notarization ended with $status. See $records."
}

sign "$app/Contents/MacOS/storybench" dev.storybench.next.cli --options runtime
sign "$app" dev.storybench.next --options runtime
/usr/bin/codesign --verify --deep --strict --all-architectures "$app"
/usr/bin/ditto -c -k --keepParent "$app" "$stage/Storybench-app-notary.zip"
notarize "$stage/Storybench-app-notary.zip" app
/usr/bin/xcrun stapler staple "$app"
/usr/bin/xcrun stapler validate "$app"

ln -s /Applications "$stage/image/Applications"
image="$stage/$asset"
/usr/bin/hdiutil create -srcfolder "$stage/image" -volname 'Storybench Next' -format UDZO "$image"
sign "$image" dev.storybench.next.dmg
notarize "$image" dmg
/usr/bin/xcrun stapler staple "$image"
/usr/bin/xcrun stapler validate "$image"
mv "$image" "$output/$asset"
(cd "$output" && /usr/bin/shasum -a 256 "$asset" > "$asset.sha256")
printf 'Release disk image %s\nNotarization records %s\n' "$output/$asset" "$records"
