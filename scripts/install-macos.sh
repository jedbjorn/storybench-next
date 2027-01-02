#!/bin/bash
# Keep compatible with the macOS system Bash 3.2.
set -euo pipefail
umask 077
die() { printf '%s\n' "$*" >&2; exit 1; }
usage='Usage: scripts/install-macos.sh [--brew] [--plugins] [--open] | --verify | --uninstall
       scripts/install-macos.sh --install-app APP'
brew_setup=no
plugins=no
launch=no
mode=source
candidate=
installed_app=
expected=
server_pid=
case "${1:-}" in
  --verify|--uninstall) [[ $# == 1 ]] || die "$usage"; mode=$1; shift ;;
  --install-app) [[ $# == 2 ]] || die "$usage"; mode=$1; candidate=$2; shift 2 ;;
  --update-app)
    [[ $# == 4 ]] || die "$usage"
    mode=$1; installed_app=$2; candidate=$3; expected=$4
    if [[ ${STORYBENCH_STAGE_UPDATE:-} == 1 ]]; then server_pid=$PPID; fi
    shift "$#" ;;
esac
for arg in "$@"; do
  case "$arg" in
    --help|-h) echo "$usage"; exit 0 ;;
    --brew) brew_setup=yes ;;
    --plugins) plugins=yes ;;
    --open) launch=yes ;;
    *) die "$usage" ;;
  esac
done
[[ $(uname -s) == Darwin ]] || die 'Run this installer on macOS.'
export PATH="${PATH:-/usr/bin:/bin}:/usr/libexec"
base="${HOME:?}/.local/share/storybench-next"
launcher="$HOME/.local/bin/storybench-next"
entry="$base/current/scripts/macos/cli"
bundle='Storybench Next.app'
user_app="$HOME/Applications/$bundle"
system_app="/Applications/$bundle"
app_entry="$base/current/$bundle"
app="$user_app"
previous=
release=
build=
stage=
linked=no
promoted=no
replaced=no
committed=no
lock=
adopt=no

# An isolated HOME must never move a machine-wide app.
account_home=$(/usr/bin/dscl . -read "/Users/$(id -un)" NFSHomeDirectory 2>/dev/null || true)
real_account=no
if [[ "$account_home" == "NFSHomeDirectory: $HOME" && -d /Applications && ! -L /Applications ]]; then
  real_account=yes
fi
managed() {
  [[ -d "$1" && ! -L "$1" && -f "$1/.storybench-release" && ! -L "$1/.storybench-release" ]] &&
    [[ $(<"$1/.storybench-release") = "storybench-next:$1" ]]
}
check_link() {
  if [[ -e "$1" || -L "$1" ]]; then
    [[ -L "$1" && $(readlink "$1") = "$2" ]] || die "Preserving unrelated item: $1"
  fi
}
read_current() {
  previous=
  if [[ -e "$base/current" || -L "$base/current" ]]; then
    [[ -L "$base/current" ]] || die "Preserving unrelated directory: $base/current"
    previous=$(readlink "$base/current")
    [[ "$previous" =~ ^release-[a-zA-Z0-9._-]+$ ]] && managed "$base/$previous" ||
      die "Unrecognized installation in $base"
  fi
}
choose_app() {
  local record="$base/current/app-path" marker
  if [[ -f "$record" && ! -L "$record" ]]; then
    app=$(<"$record")
    [[ "$app" == "$user_app" || ( "$real_account" == yes && "$app" == "$system_app" ) ]] ||
      die "Unrecognized application location in $record"
  elif [[ "$real_account" == yes ]]; then
    marker="$system_app/Contents/Resources/storybench-launcher"
    if [[ ! -L "$system_app" && -f "$marker" && ! -L "$marker" && $(<"$marker") == "$base" ]]; then
      app="$system_app"
    elif [[ "$mode" == source || "$mode" == --install-app ]]; then
      if [[ -w /Applications && ! -e "$system_app" && ! -L "$system_app" && ( ! -e "$user_app" || -L "$user_app" ) ]]; then
        app="$system_app"
      fi
    fi
  fi
}
check_install() {
  check_link "$launcher" "$entry"
  if [[ -L "$app" ]]; then
    check_link "$app" "$app_entry"
  elif [[ -e "$app" ]]; then
    local stamp="$app/Contents/Resources/storybench-launcher"
    if [[ "$adopt" == yes ]]; then
      [[ "$app" -ef "$candidate" ]] || die "Preserving unrelated item: $app"
    else
      [[ -d "$app" && -d "$app_entry" && ! -L "$app_entry" ]] &&
        { [[ -f "$base/current/app-path" ]] || [[ -f "$stamp" && ! -L "$stamp" && $(<"$stamp") == "$base" ]]; } &&
        diff -qr "$app_entry" "$app" >/dev/null ||
        die "Preserving unrelated item or changed application: $app"
    fi
  fi
  if [[ "$app" != "$user_app" && -L "$user_app" ]]; then
    check_link "$user_app" "$app_entry"
  fi
}
verify_bundle() {
  local path=$1
  [[ -d "$path" && ! -L "$path" && -x "$path/Contents/MacOS/StorybenchMenu" &&
     -x "$path/Contents/MacOS/storybench" && -f "$path/Contents/Resources/web/index.html" ]] ||
    die "Invalid Storybench Next app: $path"
  codesign --verify --deep --strict "$path"
  [[ $(PlistBuddy -c 'Print :CFBundleIdentifier' "$path/Contents/Info.plist") == dev.storybench.next ]] ||
    die "Incorrect Storybench app identifier: $path"
}
app_version() {
  local version
  version=$(PlistBuddy -c 'Print :StorybenchReleaseVersion' "$1/Contents/Info.plist")
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || die 'Invalid Storybench version.'
  printf '%s\n' "$version"
}
verify() {
  [[ -x "$launcher" ]] || die 'Storybench Next is not installed.'
  verify_bundle "$app"
  verify_bundle "$app_entry"
  env -i HOME="$HOME" PATH=/usr/bin:/bin "$launcher" --help
  echo 'Verified Storybench Next app signature and CLI.'
}
take_lock() {
  mkdir -p "$base"
  mkdir "$base/.install-lock" 2>/dev/null || die 'Another Storybench installation is in progress.'
  lock="$base/.install-lock"
}
cleanup() {
  local status=$?
  set +e
  if [[ "$status" != 0 && "$committed" != yes ]]; then
    if [[ "$promoted" == yes ]]; then
      if [[ -n "$previous" ]]; then
        ln -s "$previous" "$release/restore" && mv -fh "$release/restore" "$base/current" || return "$status"
      else
        unlink "$base/current"
      fi
    fi
    if [[ "$linked" == yes ]]; then unlink "$launcher"; fi
    if [[ "$replaced" == yes ]]; then mv "$app" "$stage/incomplete" || return "$status"; fi
    if [[ -n "$stage" && ( -e "$stage/previous" || -L "$stage/previous" ) ]]; then
      mv "$stage/previous" "$app" || return "$status"
    fi
    if [[ -n "$release" ]]; then rm -rf -- "$release"; fi
  fi
  if [[ -n "$build" ]]; then rm -rf -- "$build"; fi
  if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi
  if [[ -n "$lock" ]]; then
    rmdir "$lock"
    rmdir "$base" 2>/dev/null || true
  fi
  return "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
stage_app() {
  stage=$(mktemp -d "${app%/*}/.storybench-install.XXXXXXXX")
  ditto "$1" "$stage/$bundle"
  verify_bundle "$stage/$bundle"
}
replace_app() {
  if [[ -e "$app" || -L "$app" ]]; then mv "$app" "$stage/previous"; fi
  mv "$stage/$bundle" "$app"
  replaced=yes
}

if [[ "$mode" == --verify ]]; then
  read_current
  choose_app
  check_install
  verify
  exit 0
fi
if [[ "$mode" == --uninstall ]]; then
  [[ ! -d "$base" ]] || take_lock
  read_current
  choose_app
  check_install
  if [[ -d "$app" && ! -L "$app" ]]; then rm -rf -- "$app"; fi
  for link in "$launcher" "$user_app" "$base/current"; do
    if [[ -L "$link" ]]; then unlink "$link"; fi
  done
  for old in "$base"/release-*; do
    managed "$old" || continue
    # Keep even a library mistakenly created inside a managed release.
    if ! found=$(find "$old" \( -name .storybench -o -name .storybench.json \) -print) || [[ -n "$found" ]]; then
      printf 'Preserving possible library in %s\n' "$old" >&2
      continue
    fi
    rm -rf -- "$old"
  done
  echo 'Removed Storybench Next. Libraries, agent settings and dependencies are preserved.'
  exit 0
fi

if [[ "$mode" == --update-app ]]; then
  verify_bundle "$candidate"
  [[ $(app_version "$candidate") == "$expected" ]] || die 'Incorrect Storybench update version.'
  verify_bundle "$installed_app"
  installed_app=$(cd "$installed_app" && pwd -P)
  if [[ -d "$base" ]]; then
    physical_base=$(cd "$base" && pwd -P)
    if [[ "$installed_app" == "$physical_base"/release-*/"$bundle" && ! "$installed_app" -ef "$app_entry" ]]; then
      die 'Reopen the current installed app before updating.'
    fi
  fi
  # A drag install has no immutable release directory. Stage beside the app
  # and defer the swap until the serving CLI has exited.
  if [[ ! "$installed_app" -ef "$app_entry" && ! "$installed_app" -ef "$user_app" &&
        ( "$real_account" != yes || ! "$installed_app" -ef "$system_app" ) ]] ||
     [[ ! -f "$base/current/app-path" ]]; then
    app=$(cd "${installed_app%/*}" && pwd -P)/${installed_app##*/}
    stage_app "$candidate"
    if [[ -n "$server_pid" ]]; then
      [[ "$server_pid" =~ ^[1-9][0-9]*$ ]] || die 'Invalid Storybench server process.'
      start=$(ps -p "$server_pid" -o lstart= || true)
      old_version=$(app_version "$app")
      (
        trap '' HUP
        trap cleanup EXIT
        while [[ -n "$start" && $(ps -p "$server_pid" -o lstart= 2>/dev/null) == "$start" ]]; do
          sleep 0.1
        done
        take_lock
        verify_bundle "$app"
        [[ $(app_version "$app") == "$old_version" ]] || die 'Storybench changed while the update was staged.'
        replace_app
      ) </dev/null >/dev/null 2>&1 &
      stage=
    else
      replace_app
    fi
    exit 0
  fi
fi

take_lock
read_current
choose_app
if [[ "$mode" == --update-app ]]; then
  [[ "$installed_app" -ef "$app" || "$installed_app" -ef "$app_entry" ]] ||
    die 'Reopen the current installed app before updating.'
elif [[ "$mode" == --install-app ]]; then
  # Adopt the exact dragged copy if it is already in an Applications folder.
  if [[ -z "$previous" && "$candidate" -ef "$user_app" ]]; then
    app="$user_app"
    adopt=yes
  elif [[ -z "$previous" && "$real_account" == yes && "$candidate" -ef "$system_app" ]]; then
    app="$system_app"
    adopt=yes
  fi
fi
check_install
if [[ "$mode" == source ]]; then
  first=/opt/homebrew
  second=/usr/local
  if [[ $(uname -m) == x86_64 ]]; then first=/usr/local; second=/opt/homebrew; fi
  python_paths="$first/opt/python@3.14/libexec/bin:$first/opt/python@3.14/bin:$second/opt/python@3.14/libexec/bin:$second/opt/python@3.14/bin"
  export PATH="$PATH:$HOME/.cargo/bin:$first/bin:$second/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  if [[ "$brew_setup" == yes ]]; then
    command -v brew >/dev/null || die 'Install Homebrew first or provide the build and review tools yourself.'
    packages=(node ffmpeg poppler)
    if ! command -v cargo >/dev/null || ! command -v rustc >/dev/null; then packages+=(rust); fi
    if [[ "$plugins" == yes ]]; then packages+=(python@3.14 pillow librsvg imagemagick fontconfig tesseract uv); fi
    brew install "${packages[@]}"
    export PATH="$(brew --prefix)/bin:$PATH"
  fi
  runtime=
  for cmd in ffmpeg ffprobe pdftoppm pdfinfo; do
    tool=$(command -v "$cmd" || true)
    [[ "$tool" == /* ]] || continue
    dir=${tool%/*}
    case ":${runtime}" in *":$dir:"*) ;; *) runtime="$runtime$dir:" ;; esac
  done
  export PATH="$python_paths:$PATH"
  src=$(cd "$(dirname "$0")/.." && pwd -P)
  build=$(mktemp -d "$base/.storybench-build.XXXXXXXX")
  /bin/bash "$src/scripts/macos/build-app.sh" --output "$build"
  candidate="$build/$bundle"
  codesign --force --sign - --identifier dev.storybench.next.cli "$candidate/Contents/MacOS/storybench"
  codesign --force --sign - "$candidate"
fi

verify_bundle "$candidate"
version=$(app_version "$candidate")
release=$(mktemp -d "$base/release-$version.XXXXXXXX")
if [[ "$mode" == source ]]; then
  mv "$candidate" "$release/$bundle"
  rm -rf -- "$build"
  build=
else
  ditto "$candidate" "$release/$bundle"
fi
verify_bundle "$release/$bundle"
mkdir -p "$release/scripts/macos"
resources="$release/$bundle/Contents/Resources"
install -m 755 "$resources/scripts/install-macos.sh" "$release/scripts/install-macos.sh"
install -m 755 "$resources/scripts/macos/cli" "$release/scripts/macos/cli"
if [[ "$mode" == source ]]; then
  printf '%s\n' "$python_paths${runtime:+:${runtime%:}}" > "$release/runtime-path"
elif [[ -r "$base/current/runtime-path" ]]; then
  cp "$base/current/runtime-path" "$release/runtime-path"
fi
if [[ "$plugins" == yes ]]; then "$release/$bundle/Contents/MacOS/storybench" production-tools; fi
printf '%s\n' "$app" > "$release/app-path"
printf 'storybench-next:%s\n' "$release" > "$release/.storybench-release"
ln -s "${release##*/}" "$release/next"
mkdir -p "${app%/*}" "$HOME/.local/bin"
stage_app "$release/$bundle"
check_install
if [[ ! -L "$launcher" ]]; then ln -s "$entry" "$launcher"; linked=yes; fi
replace_app
mv -fh "$release/next" "$base/current"
promoted=yes
adopt=no
check_install
verify
committed=yes
if [[ "$app" != "$user_app" && -L "$user_app" && $(readlink "$user_app") == "$app_entry" ]]; then
  unlink "$user_app"
fi

# Make the real app discoverable immediately in Spotlight and Open With.
register='/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
if [[ -x "$register" && "$real_account" == yes ]]; then "$register" -f "$app" || true; fi
printf 'Installed Storybench %s in %s\n' "$version" "$app"
printf 'To uninstall, quit Storybench Next and run %q --uninstall\n' "$base/current/scripts/install-macos.sh"
if [[ "$launch" == yes ]]; then open "$app"; fi
