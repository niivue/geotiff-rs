// Per-tile JPEG decode time, port vs pinned upstream, same tiles and runtime.
// Usage: node bench/jpeg-bench.mjs [file] [imageIndex]   (also runs under bun)
import { readFileSync } from 'fs';
import * as port from '../dist-module/geotiff.js';
import * as upstream from '../.upstream/dist-module/geotiff.js';
import { getDecoder as portDecoder, getDecoderParameters as portParams } from '../dist-module/compression/index.js';
import { getDecoder as upDecoder, getDecoderParameters as upParams } from '../.upstream/dist-module/compression/index.js';

const [path = 'fixtures/CMU-1-Small-Region.svs', index = '0'] = process.argv.slice(2);
const bytes = readFileSync(path);
const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);

async function tiles(lib) {
  const image = await (await lib.fromArrayBuffer(ab)).getImage(+index);
  const dir = image.fileDirectory;
  const offsets = await dir.loadValue(image.isTiled ? 'TileOffsets' : 'StripOffsets');
  const counts = await dir.loadValue(image.isTiled ? 'TileByteCounts' : 'StripByteCounts');
  return { dir, list: Array.from(offsets, (o, i) => ab.slice(Number(o), Number(o) + Number(counts[i]))) };
}

async function time(name, lib, getDecoder, getParams) {
  const { dir, list } = await tiles(lib);
  const decoder = await getDecoder(7, await getParams(7, dir));
  for (const t of list) await decoder.decode(t.slice(0)); // warm-up
  const runs = [];
  for (let r = 0; r < 7; r++) {
    const t0 = performance.now();
    for (const t of list) await decoder.decode(t.slice(0));
    runs.push((performance.now() - t0) / list.length);
  }
  runs.sort((a, b) => a - b);
  console.log(`${name}: ${list.length} tiles, median ${runs[3].toFixed(3)} ms/tile (min ${runs[0].toFixed(3)}, max ${runs[6].toFixed(3)})`);
  return runs[3];
}

const runtime = typeof Bun !== 'undefined' ? `bun ${Bun.version}` : `node ${process.version}`;
console.log(`${runtime} ${path}#${index}`);
const u = await time('upstream jpeg.js', upstream, upDecoder, upParams);
const p = await time('port rust/wasm ', port, portDecoder, portParams);
console.log(`speedup ${(u / p).toFixed(2)}x`);

// End to end: readRGB of the whole image (IFD access, tile reads, decode, assembly).
async function readAll(name, lib) {
  const image = await (await lib.fromArrayBuffer(ab)).getImage(+index);
  await image.readRGB({ interleave: true });
  const runs = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    await image.readRGB({ interleave: true });
    runs.push(performance.now() - t0);
  }
  runs.sort((a, b) => a - b);
  console.log(`${name} readRGB ${image.getWidth()}x${image.getHeight()}: median ${runs[2].toFixed(1)} ms`);
  return runs[2];
}
const ue = await readAll('upstream', upstream);
const pe = await readAll('port    ', port);
console.log(`end-to-end speedup ${(ue / pe).toFixed(2)}x`);
