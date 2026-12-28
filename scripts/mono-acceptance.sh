#!/bin/bash
# M7 packed drop-in acceptance in an isolated mono worktree (MONO, default
# ~/src/mono; its working tree is untouched). Every `geotiff` dependent is
# pointed at the packed tarball (manifests only) so one copy is hoisted, then:
# nv-ext-tile test/typecheck/build, demo-ext-tile build under a nested base,
# the demo in three browsers by URL and local file (Pool, Range), and format
# isolation. Extra slides: SLIDES="a.svs b.tiff".
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
MONO=${MONO:-$HOME/src/mono}
WORK=$(mktemp -d)
WT="$WORK/mono"
trap 'git -C "$MONO" worktree remove --force "$WT" 2>/dev/null; rm -rf "$WORK"' EXIT
cd "$ROOT" && TGZ="$WORK/$(npm pack --silent --pack-destination "$WORK" | tail -1)"
git -C "$MONO" worktree add --quiet --detach "$WT" HEAD
cd "$WT"
matched=0
for p in $(grep -rlE '"(@niivue/geotiff-rs|geotiff)"' --include=package.json packages apps | grep -v node_modules || true); do
  matched=1
  node -e "const f='$p',j=require('./'+f);for(const k of ['dependencies','devDependencies'])for(const dep of ['@niivue/geotiff-rs','geotiff'])if(j[k]?.[dep])j[k][dep]='file:$TGZ';require('fs').writeFileSync(f,JSON.stringify(j,null,2)+'\n')"
done
[ "$matched" -eq 1 ] || { echo "no consumer manifest matched @niivue/geotiff-rs or geotiff"; exit 1; }
bun install --silent
pkg=$([ -f node_modules/@niivue/geotiff-rs/package.json ] && echo "@niivue/geotiff-rs" || echo "geotiff")
[ "$(node -p "require('./node_modules/$pkg/package.json').name")" = "@niivue/geotiff-rs" ]
[ -d packages/uikit ] && (cd packages/uikit && bun run build >/dev/null)
(cd packages/niivue && bun run build >/dev/null)
[ -d packages/nv-ext-microscopy ] && (cd packages/nv-ext-microscopy && bun run build >/dev/null)
(cd packages/nv-ext-tile && bun test && bun run typecheck && bun run build >/dev/null)
cd apps/demo-ext-tile
bun run build >/dev/null
node "$ROOT/test/browser/isolation.mjs" "$PWD/dist" "$ROOT/fixtures/CMU-1-Small-Region.svs"
VITE_BASE=/a/b/demo/ bun run build >/dev/null
# shellcheck disable=SC2086
node "$ROOT/test/browser/demo.mjs" "$PWD/dist" "$ROOT/fixtures/CMU-1-Small-Region.svs" ${SLIDES:-}
echo "mono acceptance ok"
