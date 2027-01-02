# Shared by the source installer and the Linux package builder.
browser_assets=(
  node_modules/lucide/dist/umd/lucide.min.js
  node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2
  node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2
)

asset_files_present() {
  local asset
  for asset in "${browser_assets[@]}"; do
    [[ -s "$1/$asset" ]] || return 1
  done
}

package_version() {
  /usr/bin/python3 -IB - "$1/package.json" <<'PY'
import json
import re
import sys

with open(sys.argv[1], encoding="utf-8") as file:
    package = json.load(file)
version = package.get("version", "")
if package.get("name") != "storybench-next" or not re.fullmatch(r"[a-zA-Z0-9._-]+", version):
    sys.exit("Invalid Storybench package metadata.")
print(version)
PY
}

check_payload() {
  local payload=$1 path
  for path in web/index.html web/mark.svg lib/templates.js lib/arc-choice.js \
    plugins/storybench-slides/SKILL.md plugins/storybench-video/SKILL.md \
    scripts/linux/desktop.py scripts/linux/tray.py; do
    [[ -s "$payload/$path" ]] || die "Incomplete Storybench runtime. Missing $path."
  done
  [[ -d "$payload/examples" ]] && asset_files_present "$payload" ||
    die 'Incomplete Storybench runtime. Missing examples or browser assets.'
  package_version "$payload" >/dev/null
  "$payload/storybench" help >/dev/null || die 'Cannot run the native Storybench CLI.'
}

copy_layout() {
  local source=$1 destination=$2
  cp -R -- "$source"/{web,examples,plugins,package.json,install.sh} "$destination/"
  mkdir -p "$destination"/{lib,docs,scripts/linux}
  cp -- "$source"/lib/{templates.js,arc-choice.js} "$destination/lib/"
  cp -- "$source"/docs/*.md "$destination/docs/"
  cp -- "$source/scripts/install-arch.sh" "$destination/scripts/"
  cp -- "$source"/scripts/linux/{desktop.py,tray.py,payload.sh} "$destination/scripts/linux/"
  chmod +x "$destination/install.sh" "$destination/scripts/install-arch.sh"
}

copy_browser_assets() {
  local source=$1 destination=$2
  mkdir -p "$destination/node_modules/"{lucide/dist/umd,@fontsource-variable}
  cp -L -- "$source/${browser_assets[0]}" "$destination/node_modules/lucide/dist/umd/"
  cp -L -- "$source/node_modules/lucide/LICENSE" "$destination/node_modules/lucide/"
  cp -RL -- "$source"/node_modules/@fontsource-variable/{inter,manrope} \
    "$destination/node_modules/@fontsource-variable/"
}

build_native() {
  local source=$1 info
  command -v cargo >/dev/null || die 'Source installation requires Rust and Cargo. Use the prebuilt archive to install without them.'
  info=$(cd "$source" && cargo metadata --locked --no-deps --format-version 1 |
    /usr/bin/python3 -IB -c '
import json, sys
metadata = json.load(sys.stdin)
package = next(p for p in metadata["packages"] if p["name"] == "storybench")
print(package["version"])
print(metadata["target_directory"])
')
  version=${info%%$'\n'*}
  native_binary=${info#*$'\n'}/release/storybench
  [[ "$version" =~ ^[a-zA-Z0-9._-]+$ && "$native_binary" = /* ]] || die 'Invalid Cargo build metadata.'
  (cd "$source" && cargo build --locked --release --bin storybench)
}

stage_source() {
  local source=$1 destination=$2
  local dependency_root=$source
  copy_layout "$source" "$destination"
  install -m 755 -- "$native_binary" "$destination/storybench"
  if ! asset_files_present "$source" || [[ ! -s "$source/node_modules/lucide/LICENSE" ]]; then
    command -v npm >/dev/null || die 'Source installation requires npm to obtain browser assets.'
    dependency_root="$destination/.npm-build"
    mkdir "$dependency_root"
    cp -- "$source"/{package.json,package-lock.json} "$dependency_root/"
    npm --prefix "$dependency_root" ci --prefer-offline --omit=dev --ignore-scripts --no-audit --no-fund
  fi
  copy_browser_assets "$dependency_root" "$destination"
  if [[ "$dependency_root" != "$source" ]]; then rm -rf -- "$dependency_root"; fi
  /usr/bin/python3 -IB - "$destination/package.json" "$version" <<'PY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
package = json.loads(path.read_text(encoding="utf-8"))
package["version"] = sys.argv[2]
package["bin"] = {"storybench": "storybench"}
path.write_text(json.dumps(package, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
}

stage_prebuilt() {
  local source=$1 destination=$2
  copy_layout "$source" "$destination"
  copy_browser_assets "$source" "$destination"
  install -m 755 -- "$source/storybench" "$destination/storybench"
}
