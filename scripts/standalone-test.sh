#!/bin/bash
# Builds mono's nv-ext-tile /tiff as a standalone ES module (as on
# feat/tile-standalone: lib mode, @niivue/niivue external, geotiff bundled)
# against the packed tarball, then runs that branch's check-standalone.ts
# rules on it, prints emitted sizes, then decodes it in three browsers from a
# nested path (test/browser/standalone.mjs). MONO defaults to ~/src/mono.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
MONO=${MONO:-$HOME/src/mono}
# WORK keeps the build for inspection; otherwise a temp dir is removed on exit.
cd "$ROOT" && TARBALL="$ROOT/$(npm pack --silent | tail -1)"
if [ -z "${WORK:-}" ]; then WORK=$(mktemp -d); trap 'rm -rf "$WORK" "$TARBALL"' EXIT; else trap 'rm -f "$TARBALL"' EXIT; fi
mkdir -p "$WORK/src" "$WORK/scripts"
cp "$MONO/packages/nv-ext-tile/src/tiff.ts" "$WORK/src/"
# The checker lives on feat/tile-standalone until that branch merges, then in HEAD.
CHECKER=packages/nv-ext-tile/scripts/check-standalone.ts
{ git -C "$MONO" show "feat/tile-standalone:$CHECKER" 2>/dev/null || git -C "$MONO" show "HEAD:$CHECKER"; } \
  | sed "s/const ENTRIES = \['tiff.js', 'dicom.js', 'zarr.js'\]/const ENTRIES = ['tiff.js']/" > "$WORK/scripts/check-standalone.ts"
cd "$WORK"
echo '{"name":"standalone","type":"module","private":true}' > package.json
bun add --silent "geotiff@$TARBALL" vite@6 >/dev/null
cat > vite.config.mjs <<'CFG'
export default {
  build: {
    outDir: 'dist/standalone', emptyOutDir: true, target: 'es2022', minify: 'esbuild',
    lib: { entry: { tiff: 'src/tiff.ts' }, formats: ['es'] },
    rollupOptions: { external: ['@niivue/niivue'], output: { chunkFileNames: 'chunks/[name]-[hash].js' } },
  },
}
CFG
bunx --bun vite build --logLevel error
bun scripts/check-standalone.ts
for f in $(find dist/standalone -name '*.js' | sort); do
  printf '%8d %8d gz  %s\n' "$(wc -c < "$f")" "$(gzip -9c "$f" | wc -c)" "${f#dist/standalone/}"
done
node "$ROOT/test/browser/standalone.mjs" "$WORK"
