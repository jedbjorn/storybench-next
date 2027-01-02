#!/bin/bash
# Run in Terminal on a signed-in graphical test desktop.
set -euo pipefail
umask 077
[[ $# == 1 && -t 0 && $(uname -s) == Darwin && $(id -u) != 0 &&
   $(stat -f %u /dev/console) == "$(id -u)" ]] || {
  echo 'Usage on the signed-in test desktop: macos-tray.sh /absolute/path/to/Storybench Next.app' >&2
  exit 1
}
app=$(cd "$1" && pwd -P)
menu="$app/Contents/MacOS/StorybenchMenu"
core="$app/Contents/MacOS/storybench"
[[ -x "$menu" && -x "$core" && ! "$menu" -ef "$core" ]] || {
  echo 'Expected separate executable files for StorybenchMenu and storybench.' >&2
  exit 1
}
port=$(node -e 'const s = require("node:net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close() })')
mkdir -p "$HOME/.cache/storybench-next"
run=$(mktemp -d "$HOME/.cache/storybench-next/tray.XXXXXXXX")
fixture="$run/fixture"
library="$fixture/Sample library"
mkdir -p "$fixture/home" "$fixture/tmp" "$library"
environment=(env -i "HOME=$fixture/home" "TMPDIR=$fixture/tmp" "PATH=/usr/bin:/bin:/usr/sbin:/sbin")
owner=

probe() {
  "${environment[@]}" "$core" probe --root "$library" --port "$port"
}

cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$owner" ]] && kill -0 "$owner" 2>/dev/null; then
    kill -TERM "$owner" 2>/dev/null || true
    wait "$owner" 2>/dev/null || true
  fi
  for ((i=0; i<20; i++)); do
    if [[ $(probe 2>/dev/null) != open ]]; then
      rm -rf -- "$fixture"
      exit "$status"
    fi
    sleep .25
  done
  echo "Disposable server still responds. Retained fixture at $fixture." >&2
  exit 1
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
printf 'Tray receipt directory %s\n' "$run"
[[ $(probe) == start ]]
"${environment[@]}" "STORYBENCH_ROOT=$library" "SC_DEV_PORT=$port" "$menu" >"$run/tray.log" 2>&1 &
owner=$!
for ((i=0; i<120; i++)); do
  kill -0 "$owner"
  [[ $(probe 2>/dev/null) != open ]] || break
  sleep .25
done
[[ $(probe) == open ]]
server=$(pgrep -P "$owner" -x storybench)
[[ "$server" =~ ^[0-9]+$ ]]
printf 'Check the menu bar icon and the browser at http://127.0.0.1:%s.\n' "$port"
printf 'Choose Open Storybench from the menu, then return to Terminal and press Return.\n'
IFS= read -r -t 120
[[ $(probe) == open && $(pgrep -P "$owner" -x storybench) == "$server" ]]
printf 'Choose Quit Storybench from the menu and close the test browser tabs.\n'
for ((i=0; i<120; i++)); do
  kill -0 "$owner" 2>/dev/null || break
  sleep .25
done
if kill -0 "$owner" 2>/dev/null; then
  echo 'AppKit shell did not quit within 30 seconds.' >&2
  exit 1
fi
wait "$owner"
owner=
for ((i=0; i<20; i++)); do
  [[ $(probe 2>/dev/null) != start ]] || break
  sleep .25
done
[[ $(probe) == start ]]
printf '%s\n' 'PASS AppKit menu bar launch, same-process reuse, quit and port release' | tee "$run/result.txt"
