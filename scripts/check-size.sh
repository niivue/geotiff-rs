#!/bin/bash
# Size report (no thresholds): WASM, worker bundle, tarball, and mono's
# standalone /tiff build (Vite lib mode, geotiff bundled) with the port vs
# pinned upstream 3.1.0. Bytes raw / gzip -9. MONO defaults to ~/src/mono.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
MONO=${MONO:-$HOME/src/mono}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
gz() { gzip -9c "$1" | wc -c | tr -d ' '; }
row() { printf '%-34s %9s %9s\n' "$1" "$2" "$3"; }

cd "$ROOT"
row "artifact" "raw" "gzip"
row "core.wasm" "$(wc -c < target/core.wasm | tr -d ' ')" "$(gz target/core.wasm)"
row "core.wasm.js (inlined, gzip+base64)" "$(wc -c < src/wasm/core.wasm.js | tr -d ' ')" "$(gz src/wasm/core.wasm.js)"
row "j2k.wasm" "$(wc -c < target/j2k.wasm | tr -d ' ')" "$(gz target/j2k.wasm)"
row "j2k.wasm.js (inlined, gzip+base64)" "$(wc -c < src/wasm/j2k.wasm.js | tr -d ' ')" "$(gz src/wasm/j2k.wasm.js)"
row "worker bundle (port)" "$(wc -c < dist-module/worker/create.js | tr -d ' ')" "$(gz dist-module/worker/create.js)"
row "worker bundle (upstream)" "$(wc -c < .upstream/dist-module/worker/create.js | tr -d ' ')" "$(gz .upstream/dist-module/worker/create.js)"
PORT_TGZ="$WORK/$(npm pack --silent --pack-destination "$WORK" | tail -1)"
UP_TGZ="$WORK/$(cd .upstream && npm pack --silent --ignore-scripts --pack-destination "$WORK" | tail -1)"
row "npm tarball (port)" "$(wc -c < "$PORT_TGZ" | tr -d ' ')" "-"
row "npm tarball (upstream)" "$(wc -c < "$UP_TGZ" | tr -d ' ')" "-"

# Standalone /tiff: entry closure (loaded at import) vs lazy chunks (codecs).
for which in port upstream; do
  dir="$WORK/$which"
  mkdir -p "$dir/src"
  cp "$MONO/packages/nv-ext-tile/src/tiff.ts" "$dir/src/"
  tgz=$([ $which = port ] && echo "$PORT_TGZ" || echo "$UP_TGZ")
  (cd "$dir" && echo '{"name":"s","type":"module","private":true}' > package.json \
    && bun add --silent "geotiff@$tgz" vite@6 >/dev/null \
    && printf '%s\n' "export default { build: { outDir: 'out', target: 'es2022', minify: 'esbuild'," \
      "lib: { entry: { tiff: 'src/tiff.ts' }, formats: ['es'] }," \
      "rollupOptions: { external: ['@niivue/niivue'], output: { chunkFileNames: 'chunks/[name]-[hash].js' } } } }" > vite.config.mjs \
    && bunx --bun vite build --logLevel error)
  total=0; totalgz=0
  for f in $(find "$dir/out" -name '*.js'); do
    total=$((total + $(wc -c < "$f"))); totalgz=$((totalgz + $(gz "$f")))
  done
  big=$(find "$dir/out/chunks" -name '*.js' -exec wc -c {} + | sort -rn | sed -n 2p | awk '{print $2}')
  row "standalone /tiff all chunks ($which)" "$total" "$totalgz"
  row "  largest chunk $(basename "$big" | cut -c1-20)" "$(wc -c < "$big" | tr -d ' ')" "$(gz "$big")"
done
