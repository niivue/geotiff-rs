// In-page JPEG tile decode benchmark: upstream jpeg.js, Rust/WASM, native
// createImageBitmap, WebCodecs ImageDecoder. Bundled by run.mjs with bun build.
import { fromArrayBuffer } from '../../dist-module/geotiff.js';
import { getDecoder, getDecoderParameters } from '../../dist-module/compression/index.js';
import { getDecoder as upDecoder, getDecoderParameters as upParams } from '../../.upstream/dist-module/compression/index.js';
import { spliceJpeg } from '../../dist-module/compression/jpegwasm.js';
import { callDecoder, getCore } from '../../dist-module/wasm/index.js';

async function nativeBitmap(jpeg) {
  const bmp = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
}

async function webCodecs(jpeg) {
  const dec = new ImageDecoder({ data: jpeg, type: 'image/jpeg', colorSpaceConversion: 'none' });
  const { image } = await dec.decode();
  const out = new Uint8Array(image.codedWidth * image.codedHeight * 4);
  await image.copyTo(out, { format: 'RGBA' });
  image.close(); dec.close();
  return out;
}

function rgbaToRgb(rgba) {
  const n = rgba.length / 4; const rgb = new Uint8Array(n * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) { rgb[j] = rgba[i]; rgb[j + 1] = rgba[i + 1]; rgb[j + 2] = rgba[i + 2]; }
  return rgb;
}

async function run(url, index) {
  const ab = await (await fetch(url)).arrayBuffer();
  const image = await (await fromArrayBuffer(ab)).getImage(index);
  const dir = image.fileDirectory;
  const offsets = await dir.loadValue(image.isTiled ? 'TileOffsets' : 'StripOffsets');
  const counts = await dir.loadValue(image.isTiled ? 'TileByteCounts' : 'StripByteCounts');
  const tiles = Array.from(offsets, (o, i) => ab.slice(Number(o), Number(o) + Number(counts[i])));
  const tables = await dir.loadValue('JPEGTables');
  const rgbPhoto = dir.getValue('PhotometricInterpretation') === 2;
  const spliced = tiles.map((t) => spliceJpeg(tables, new Uint8Array(t), rgbPhoto));
  const params = await getDecoderParameters(7, dir);
  const port = await getDecoder(7, params);
  const up = await upDecoder(7, await upParams(7, dir));
  const core = await getCore();
  const rust = (i) => callDecoder(core, 'decode_jpeg', spliced[i], 4096, 4096).data;
  const ref = rust(0);
  const methods = {
    upstream: (i) => up.decode(tiles[i].slice(0)),
    rust: async (i) => rust(i),
    port: (i) => port.decode(tiles[i].slice(0)),
    bitmap: async (i) => rgbaToRgb(await nativeBitmap(spliced[i])),
    webcodecs: async (i) => rgbaToRgb(await webCodecs(spliced[i])),
  };
  const out = { tiles: tiles.length };
  // Throughput with every tile in flight at once (native may decode off-thread).
  for (const [name, fn] of [['rustAll', methods.rust], ['bitmapAll', methods.bitmap], ['webcodecsAll', methods.webcodecs]]) {
    try {
      await Promise.all(tiles.map((_, i) => fn(i)));
      const runs = [];
      for (let r = 0; r < 5; r++) {
        const t0 = performance.now();
        await Promise.all(tiles.map((_, i) => fn(i)));
        runs.push((performance.now() - t0) / tiles.length);
      }
      runs.sort((a, b) => a - b);
      out[name] = { ms: +runs[2].toFixed(3) };
    } catch (e) {
      out[name] = { error: String(e).slice(0, 120) };
    }
  }
  for (const [name, fn] of Object.entries(methods)) {
    try {
      const first = new Uint8Array(await fn(0));
      let max = 0;
      for (let k = 0; k < ref.length; k++) max = Math.max(max, Math.abs(first[k] - ref[k]));
      for (let i = 0; i < tiles.length; i++) await fn(i);
      const runs = [];
      for (let r = 0; r < 5; r++) {
        const t0 = performance.now();
        for (let i = 0; i < tiles.length; i++) await fn(i);
        runs.push((performance.now() - t0) / tiles.length);
      }
      runs.sort((a, b) => a - b);
      out[name] = { ms: +runs[2].toFixed(3), maxDiffVsRust: max };
    } catch (e) {
      out[name] = { error: String(e).slice(0, 120) };
    }
  }
  return out;
}

if (typeof window !== 'undefined') {
  window.runBench = run;
} else {
  self.onmessage = async (e) => self.postMessage(await run(...e.data));
}

// Whole-image readRasters, port vs upstream, and Deflate block decode: Rust core
// vs DecompressionStream (one at a time, and all blocks in flight).
import * as portLib from '../../dist-module/geotiff.js';
import * as upLib from '../../.upstream/dist-module/geotiff.js';

async function median(fn, n = 5) {
  await fn();
  const runs = [];
  for (let r = 0; r < n; r++) {
    const t0 = performance.now();
    await fn();
    runs.push(performance.now() - t0);
  }
  return +runs.sort((a, b) => a - b)[n >> 1].toFixed(1);
}

async function runRead(urls) {
  const out = {};
  for (const url of urls) {
    const ab = await (await fetch(url)).arrayBuffer();
    const row = {};
    for (const [name, lib] of [['upstream', upLib], ['port', portLib]]) {
      const image = await (await lib.fromArrayBuffer(ab.slice(0))).getImage(0);
      row[name] = await median(() => image.readRasters({ interleave: true }));
    }
    out[url] = row;
  }
  const ab = await (await fetch(urls.find((u) => u.includes('deflate.tiff')))).arrayBuffer();
  const image = await (await portLib.fromArrayBuffer(ab)).getImage(0);
  const offsets = await image.fileDirectory.loadValue('StripOffsets');
  const counts = await image.fileDirectory.loadValue('StripByteCounts');
  const blocks = Array.from(offsets, (o, i) => new Uint8Array(ab, Number(o), Number(counts[i])));
  const core = await getCore();
  const native = async (u) => new Uint8Array(await new Response(
    new Blob([u]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  out.deflateBlocks = {
    blocks: blocks.length,
    rust: await median(async () => { for (const b of blocks) callDecoder(core, 'decode_tile', b, 8, 1 << 20, 1, 1, 1, 1, 1); }),
    streamSequential: await median(async () => { for (const b of blocks) await native(b); }),
    streamAllInFlight: await median(() => Promise.all(blocks.map(native))),
  };
  return out;
}
if (typeof window !== 'undefined') window.runRead = runRead;
