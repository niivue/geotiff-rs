#!/bin/bash
# Builds mono's nv-ext-tile /tiff as a standalone ES module (as on
# feat/tile-standalone: lib mode, @niivue/niivue external, geotiff bundled)
# against the packed tarball, then runs that branch's check-standalone.ts
# rules on it, prints emitted sizes, then decodes it in three browsers from a
# nested path (test/browser/standalone.mjs). MONO defaults to ~/src/mono.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
MONO=${MONO:-$HOME/src/mono}
# WORK keeps the build in a fresh subdir for inspection; otherwise a temp dir is removed on exit.
if [ -n "${WORK:-}" ]; then
  mkdir -p "$WORK"
  WORK=$(cd "$WORK" && pwd)
fi
cd "$ROOT" && TARBALL="$ROOT/$(npm pack --silent | tail -1)"
if [ -z "${WORK:-}" ]; then
  BUILD=$(mktemp -d)
  trap 'rm -rf "$BUILD" "$TARBALL"' EXIT
else
  BUILD=$(mktemp -d "$WORK/standalone.XXXXXX")
  trap 'rm -f "$TARBALL"' EXIT
fi
mkdir -p "$BUILD/scripts"
cp -R "$MONO/packages/nv-ext-tile/src" "$BUILD/src"
# The checker lives on feat/tile-standalone until that branch merges, then in HEAD.
CHECKER=packages/nv-ext-tile/scripts/check-standalone.ts
{ git -C "$MONO" show "feat/tile-standalone:$CHECKER" 2>/dev/null || git -C "$MONO" show "HEAD:$CHECKER"; } \
  | sed "s/const ENTRIES = \[.*\]/const ENTRIES = ['tiff.js']/" > "$BUILD/scripts/check-standalone.ts"
cd "$BUILD"
echo '{"name":"standalone","type":"module","private":true}' > package.json
# mono's niivue version lags its source (nv-ext-tile imports newer exports): use @next.
NIIVUE=$(npm view @niivue/niivue@next version)
echo "@niivue/niivue $NIIVUE"
# check-standalone.ts imports the private @niivue/dev-tooling (TS sources, run by Bun).
cp -R "$MONO/packages/dev-tooling" dev-tooling
bun add --silent "@niivue/geotiff-rs@$TARBALL" "@niivue/niivue@$NIIVUE" "@niivue/dev-tooling@file:./dev-tooling" vite@6 >/dev/null
cat > vite.config.mjs <<'CFG'
export default {
  build: {
    outDir: 'dist/standalone', emptyOutDir: true, target: 'es2022', minify: 'esbuild',
    lib: { entry: { tiff: 'src/tiff.ts' }, formats: ['es'] },
    rollupOptions: { external: ['@niivue/niivue', '@niivue/dcm2niix'], output: { chunkFileNames: 'chunks/[name]-[hash].js' } },
  },
}
CFG
bunx --bun vite build --logLevel error
bun scripts/check-standalone.ts
for f in $(find dist/standalone -name '*.js' | sort); do
  printf '%8d %8d gz  %s\n' "$(wc -c < "$f")" "$(gzip -9c "$f" | wc -c)" "${f#dist/standalone/}"
done
node "$ROOT/test/browser/standalone.mjs" "$BUILD"
[ -n "${WORK:-}" ] && echo "kept build in $BUILD" || true
