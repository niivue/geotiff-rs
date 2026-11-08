// JPEG corpus: readRGB of the port and of pinned upstream (.upstream) against
// libjpeg-turbo via GDAL (fixtures/ref, scripts/make-refs.sh). Usage:
// node bench/jpeg-corpus.mjs
//
// Acceptance (owner, 2026-11-08): within 1 LSB of libjpeg-turbo, or no further
// from it than upstream in both max and RMS. 2x2-subsampled YCbCr needs the
// second rule: zune-jpeg's h2v2 upsampler rounds after its vertical pass (up
// to 4 LSB); upstream's nearest-neighbour chroma reaches 28+.
import { readFileSync } from 'fs';
import * as port from '../dist-module/geotiff.js';
import * as upstream from '../.upstream/dist-module/geotiff.js';

const CASES = [
  ['test/data/jpeg.tiff', 0, 'fixtures/ref/jpeg.tiff.raw.tif'],
  ['test/data/jpeg_ycbcr.tiff', 0, 'fixtures/ref/jpeg_ycbcr.tiff.raw.tif'],
  ['test/data/ycbcr.tif', 0, 'fixtures/ref/ycbcr.tif.raw.tif'],
  ['fixtures/CMU-1-Small-Region.svs', 0, 'fixtures/ref/svs0.raw.tif'],
  ['fixtures/CMU-1-Small-Region.svs', 1, 'fixtures/ref/svs1.raw.tif'],
  ['fixtures/CMU-1-Small-Region.svs', 3, 'fixtures/ref/svs3.raw.tif'],
  ['test/core/rgb_jpeg_ycbcr.tif', 0, 'test/core/ref/rgb_jpeg_ycbcr.tif'],
  ['test/core/rgb_jpeg_ycbcr_tiled.tif', 0, 'test/core/ref/rgb_jpeg_ycbcr_tiled.tif'],
  ['test/core/rgb_jpeg_bigtile.tif', 0, 'test/core/ref/rgb_jpeg_bigtile.tif'],
  ['test/data/RGBA.tiff', 0, 'fixtures/ref/RGBA.raw.tif'],
];

const load = (lib, path) => {
  const b = readFileSync(path);
  return lib.fromArrayBuffer(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
};

function compare(got, want) {
  let max = 0; let sq = 0; let over1 = 0;
  for (let i = 0; i < want.length; i++) {
    const d = Math.abs(got[i] - want[i]);
    if (d > max) max = d;
    if (d > 1) over1++;
    sq += d * d;
  }
  return { max, rms: Math.sqrt(sq / want.length).toFixed(3), over1 };
}

let failed = false;
for (const [path, index, refPath] of CASES) {
  const ref = await (await (await load(port, refPath)).getImage(0)).readRasters({ interleave: true });
  const row = [`${path}#${index}`];
  const stats = {};
  for (const [name, lib] of [['port', port], ['upstream', upstream]]) {
    const image = await (await load(lib, path)).getImage(index);
    const rgb = await image.readRGB({ interleave: true, enableAlpha: true });
    if (rgb.length !== ref.length) throw new Error(`${name} ${path}: length ${rgb.length} != ${ref.length}`);
    const c = compare(rgb, ref);
    row.push(`${name} max=${c.max} rms=${c.rms} >1:${c.over1}`);
    stats[name] = c;
  }
  const { port: p, upstream: u } = stats;
  const ok = p.max <= 1 || (p.max <= u.max && +p.rms <= +u.rms);
  if (!ok) { failed = true; row.push('FAIL'); }
  console.log(row.join(' | '));
}
process.exit(failed ? 1 : 0);
