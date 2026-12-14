#!/bin/bash
# Runs mono's nv-ext-tile TIFF tests, copied verbatim, against the packed
# tarball installed under the `geotiff` key, then typechecks them with
# nv-ext-tile's tsconfig (@niivue/niivue from npm at mono's version: mono's
# local dist may lack types).
# MONO defaults to ~/src/mono.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
MONO=${MONO:-$HOME/src/mono}
WORK=$(mktemp -d)
cd "$ROOT" && TARBALL="$ROOT/$(npm pack --silent | tail -1)"
trap 'rm -rf "$WORK" "$TARBALL"' EXIT
mkdir -p "$WORK/src"
cp "$MONO/packages/nv-ext-tile/src/tiff.ts" "$MONO/packages/nv-ext-tile/src/tiff.test.ts" "$WORK/src/"
cp "$MONO/packages/nv-ext-tile/tsconfig.json" "$WORK/"
cd "$WORK"
echo '{"name":"consumer","type":"module","private":true}' > package.json
NIIVUE=$(node -p "require('$MONO/packages/niivue/package.json').version")
bun add --silent "geotiff@$TARBALL" "@niivue/niivue@$NIIVUE" typescript@~5.8.3 @types/bun vite@^6.3.2 >/dev/null
name=$(bun -e "console.log(require('geotiff/package.json').name)")
[ "$name" = "@niivue/geotiff-rs" ] || { echo "geotiff resolved to $name"; exit 1; }
bun test src/tiff.test.ts
# Pool in Bun (upstream hangs here: Bun rejects its long data: worker URL).
cat > pool-smoke.mjs <<'JS'
import { readFileSync } from 'fs';
import { fromArrayBuffer, Pool } from 'geotiff';
const b = readFileSync(process.argv[2]);
const image = await (await fromArrayBuffer(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))).getImage(0);
const pool = new Pool(2);
const timer = setTimeout(() => { console.error('Pool hung'); process.exit(1); }, 20000);
const [plain, pooled] = [await image.readRGB({ interleave: true }), await image.readRGB({ interleave: true, pool })];
clearTimeout(timer);
await pool.destroy();
if (!plain.every((v, i) => v === pooled[i])) { console.error('Pool output differs'); process.exit(1); }
console.log('bun pool ok');
process.exit(0);
JS
bun pool-smoke.mjs "$ROOT/test/core/rgb_jpeg_rgb_tiled.tif"
bunx tsc --noEmit -p . && echo "typecheck ok"
