// End-to-end read time, port vs pinned upstream: readRasters (interleaved) of
// whole images, median of 7 after warm-up. Usage: node bench/read-bench.mjs [files...]
import { readFileSync } from 'fs';
import * as port from '../dist-module/geotiff.js';
import * as upstream from '../.upstream/dist-module/geotiff.js';

const files = process.argv.slice(2);
const FILES = files.length ? files : [
  'test/data/stripped.tiff', 'test/data/float32.tiff', 'test/data/packbits.tiff', 'test/data/lzw.tiff',
  'test/data/lzw_predictor.tiff', 'test/data/deflate.tiff', 'test/data/deflate_predictor_tiled.tiff',
  'test/data/float32zstd.tiff', 'test/data/rgb.tiff', 'fixtures/CMU-1-Small-Region.svs',
];

async function median(lib, path) {
  const b = readFileSync(path);
  const image = await (await lib.fromArrayBuffer(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))).getImage(0);
  await image.readRasters({ interleave: true });
  const runs = [];
  for (let r = 0; r < 7; r++) {
    const t0 = performance.now();
    await image.readRasters({ interleave: true });
    runs.push(performance.now() - t0);
  }
  return runs.sort((a, b) => a - b)[3];
}

const runtime = typeof Bun !== 'undefined' ? `bun ${Bun.version}` : `node ${process.version}`;
console.log(`${runtime}: readRasters ms (median of 7)`);
for (const path of FILES) {
  const u = await median(upstream, path);
  const p = await median(port, path);
  console.log(`${path.padEnd(44)} upstream ${u.toFixed(1).padStart(7)}  port ${p.toFixed(1).padStart(7)}  ${(u / p).toFixed(2)}x`);
}
