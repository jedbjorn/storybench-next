#!/usr/bin/env bash
# Build the unsigned Linux x64 package for local verification and release staging.
set -euo pipefail
umask 022
die() { printf '%s\n' "$*" >&2; exit 1; }

[[ $# == 1 ]] || die 'Usage: scripts/linux/package.sh OUTPUT_DIRECTORY'
[[ $(uname -s) = Linux && $(uname -m) = x86_64 ]] || die 'Build this package on Linux x86_64.'
source_dir=$(cd "$(dirname "$0")/../.." && pwd -P)
source "$source_dir/scripts/linux/payload.sh"

mkdir -p -- "$1"
output=$(cd -- "$1" && pwd -P)
archive="$output/Storybench-Linux-x64.tar.gz"
[[ ! -e "$archive" && ! -L "$archive" ]] || die "Package already exists: $archive"
build_native "$source_dir"

stage=$(mktemp -d "$output/.storybench-package.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/payload"
stage_source "$source_dir" "$stage/payload"
/usr/bin/python3 -IB - "$stage/payload/storybench" <<'PY'
import sys

with open(sys.argv[1], "rb") as executable:
    header = executable.read(20)
if header[:6] != b"\x7fELF\x02\x01" or header[18:20] != b"\x3e\x00":
    sys.exit("Expected a Linux x86-64 Storybench executable.")
PY
check_payload "$stage/payload"
# Sort members and use stable metadata so the same payload produces the same archive.
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@${SOURCE_DATE_EPOCH:-0}" \
  -C "$stage/payload" -czf "$stage/package.tar.gz" \
  install.sh storybench package.json scripts web examples plugins lib node_modules docs
ln -T -- "$stage/package.tar.gz" "$archive"
printf 'Built Storybench %s package at %s\n' "$version" "$archive"
