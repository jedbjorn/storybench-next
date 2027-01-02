#!/bin/sh
# Opt-in Linux QA with Node 24+, installed npm dependencies, Chromium, util-linux and iproute2.
# From the checkout: cargo build --locked --offline --bin storybench && sh test/tailnet/run.sh
set -eu
export LC_ALL=C
if ! reason=$(unshare --user --map-root-user --net ip -brief address show 2>&1); then
  case "$reason" in
    *"Operation not permitted"*|*"Permission denied"*|*"Invalid argument"*)
      echo "SKIP isolated relay browser test (user/network namespaces unavailable) $reason"
      exit 0 ;;
    *) echo "$reason" >&2; exit 1 ;;
  esac
fi

binary=$(realpath -e "${STORYBENCH_BIN:-${CARGO_TARGET_DIR:-target}/debug/storybench}")
cache="$HOME/.cache/storybench-next"
mkdir -p "$cache"
trial=$(mktemp -d "$cache/relay-XXXXXX")
short=
cleanup() {
  du -sh "$trial" || true
  rm -rf -- "$trial" ${short:+"$short"}
}
trap cleanup EXIT
# Chromium's singleton socket needs a short path to the same scratch directory.
short=$(mktemp -d /tmp/sb-relay-XXXXXX)
ln -s -- "$trial" "$short/tmp"
env -i HOME="$trial" TMPDIR="$short/tmp" PATH=/usr/bin:/bin LANG=C.UTF-8 \
  STORYBENCH_BIN="$binary" CHROMIUM="${CHROMIUM:-/usr/bin/chromium}" \
  unshare --user --map-root-user --net sh -ec '
    ip link set lo up
    ip address add 100.66.1.1/32 dev lo
    ip address add 100.66.1.2/32 dev lo
    exec "$@"
  ' relay "$(command -v node)" test/tailnet/relay.mjs
