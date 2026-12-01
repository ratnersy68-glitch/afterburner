#!/bin/sh
# Rebuild all game models from assets-src/. Needs Blender 4+ and `npm install`.
set -e
cd "$(dirname "$0")/.."
BLENDER="${BLENDER:-/Applications/Blender.app/Contents/MacOS/Blender}"
RAW="$(mktemp -d)"
mkdir -p "$RAW/aircraft" "$RAW/weapons" public/models/aircraft public/models/weapons

"$BLENDER" -b --factory-startup --python-exit-code 1 --python tools/build_assets.py -- "$PWD/assets-src" "$RAW/aircraft"

GT="npx --no-install gltf-transform"
for f in "$RAW"/aircraft/*.glb; do
  name="$(basename "$f")"
  case "$name" in
    su30.glb|f15lp.glb) join=true ;;   # merge many small meshes (animated nodes stay separate)
    *) join=false ;;                    # keep named parts (Airframe, GearDown, ...)
  esac
  $GT optimize "$f" "public/models/aircraft/$name" --compress meshopt --simplify false \
    --join $join --flatten $join --instance false --palette false --texture-compress false >/dev/null
done
for f in "$RAW"/weapons/*.glb; do
  $GT optimize "$f" "public/models/weapons/$(basename "$f")" --compress meshopt --simplify false \
    --texture-compress webp --texture-size 512 >/dev/null
done
cp "$RAW/aircraft/geometry.json" tools/geometry.json
rm -rf "$RAW"
node tools/write-manifest.mjs
ls -l public/models/aircraft public/models/weapons
