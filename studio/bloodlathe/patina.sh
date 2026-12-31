#!/bin/sh
# Post-process a finished Bloodlathe .glb with procedural PBR materials from Patina (potomotodev/patina-toolset).
#
#   ./bloodlathe patina check                             verify Patina CLI / Python Pillow / pinned commit
#   ./bloodlathe patina NAME inspect                      list material slots, textures, bones, and animations
#   ./bloodlathe patina NAME init                         write starter studio/creatures/NAME/patina.json
#   ./bloodlathe patina NAME [--dry] [--device cpu|gpu]   apply patina.json to out/.../NAME.glb
#   ./bloodlathe patina NAME undo                         restore NAME-pre-patina.glb back to NAME.glb
#
# Keeps the untouched build beside it as NAME-pre-patina.glb so iterating on Patina recipes or blend settings
# always composites cleanly against the original Bloodlathe bake rather than compounding on earlier passes.
set -eu
cd "$(dirname "$0")/../.."

if [ "${1:-}" = check ]; then
  shift
  exec node tools/patina/bridge.mjs check "$@"
fi

name=${1:?which character or prop? Try: ./bloodlathe patina NAME [inspect|init|undo]}
shift

me="studio/creatures/$name"
o=""
for cand in "out/figure/$name" "out/beast/$name" "out/prop/$name"; do
  if [ -f "$cand/$name.glb" ]; then
    o="$cand"
    break
  fi
done
[ -n "$o" ] || { echo "there is no finished $name.glb yet: build it first" >&2; exit 1; }

glb="$o/$name.glb"
orig="$o/$name-pre-patina.glb"
cfg="$me/patina.json"
cache="$o/patina-cache"

case "${1:-apply}" in
  inspect)
    shift
    exec node tools/patina/bridge.mjs inspect "$glb" "$@"
    ;;
  init)
    shift
    exec node tools/patina/bridge.mjs init "$glb" "$cfg" "$@"
    ;;
  undo)
    [ -f "$orig" ] || { echo "no backup found at $orig" >&2; exit 1; }
    mv "$orig" "$glb"
    echo "Restored: $glb"
    exit 0
    ;;
  apply)
    shift
    ;;
  --*)
    ;;
  *)
    echo "Unknown patina action: $1 (try inspect, init, undo, or flags like --dry / --device cpu)" >&2
    exit 1
    ;;
esac

[ -f "$cfg" ] || { echo "Missing $cfg. Create a starter manifest with: ./bloodlathe patina $name init" >&2; exit 1; }

is_dry=0
for arg in "$@"; do
  [ "$arg" = "--dry" ] && is_dry=1
done

# Always composite from the original untouched Bloodlathe bake so re-running never compounds detail twice.
if [ -f "$orig" ]; then
  src="$orig"
elif [ "$is_dry" -eq 1 ]; then
  src="$glb"
else
  cp -p "$glb" "$orig"
  src="$orig"
fi

if [ "$is_dry" -eq 1 ]; then
  node tools/patina/bridge.mjs apply "$src" "$glb" --config "$cfg" --cache-dir "$cache" "$@"
  exit 0
fi

tmp_out="$o/$name.patina-tmp.glb"
trap 'rm -f "$tmp_out"' EXIT

node tools/patina/bridge.mjs apply "$src" "$tmp_out" --config "$cfg" --cache-dir "$cache" "$@"
mv "$tmp_out" "$glb"
echo "Updated: $glb (original kept at $orig)"
