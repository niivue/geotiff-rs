#!/bin/bash
# Runs mono's nv-ext-tile TIFF tests against the packed tarball installed under
# `@niivue/geotiff-rs`, then typechecks them with nv-ext-tile's tsconfig.
# MONO defaults to ~/src/mono.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
MONO=${MONO:-$HOME/src/mono}
WORK=$(mktemp -d)
cd "$ROOT" && TARBALL="$ROOT/$(npm pack --silent | tail -1)"
trap 'rm -rf "$WORK" "$TARBALL"' EXIT
mkdir "$WORK/nv-ext-tile" "$WORK/nv-ext-microscopy"
cp -R "$MONO/packages/nv-ext-tile/src" "$WORK/nv-ext-tile/src"
cp -R "$MONO/packages/nv-ext-microscopy/src" "$WORK/nv-ext-microscopy/src" # test fixtures
cp "$MONO/tsconfig.base.json" "$WORK/"
sed 's#"\.\./\.\./tsconfig.base.json"#"../tsconfig.base.json"#' "$MONO/packages/nv-ext-tile/tsconfig.json" > "$WORK/nv-ext-tile/tsconfig.json"
cd "$WORK"
echo '{"name":"consumer","type":"module","private":true}' > package.json
# mono's niivue version lags its source (nv-ext-tile imports newer exports): use @next.
NIIVUE=$(npm view @niivue/niivue@next version)
MICROSCOPY=$(npm view @niivue/nv-ext-microscopy@next version)
echo "@niivue/niivue $NIIVUE"
DCM=$(node -p "require('$MONO/packages/nv-ext-tile/package.json').devDependencies['@niivue/dcm2niix']")
ZARRITA=$(node -p "require('$MONO/packages/nv-ext-tile/package.json').dependencies['@niivue/zarrita-rs']")
bun add --silent "@niivue/geotiff-rs@$TARBALL" "@niivue/niivue@$NIIVUE" "@niivue/nv-ext-microscopy@$MICROSCOPY" "@niivue/dcm2niix@$DCM" "@niivue/zarrita-rs@$ZARRITA" typescript@~5.9.3 @types/bun vite@^6.3.2 >/dev/null
name=$(bun -e "console.log(require('@niivue/geotiff-rs/package.json').name)")
[ "$name" = "@niivue/geotiff-rs" ] || { echo "@niivue/geotiff-rs resolved to $name"; exit 1; }
bun test nv-ext-tile/src/tiff.test.ts
# Pool in Bun (upstream hangs here: Bun rejects its long data: worker URL).
cat > pool-smoke.mjs <<'JS'
import { readFileSync } from 'fs';
import { fromArrayBuffer, Pool } from '@niivue/geotiff-rs';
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
bunx tsc --noEmit -p nv-ext-tile && echo "typecheck ok"
