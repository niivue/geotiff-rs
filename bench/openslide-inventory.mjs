// Real-slide inventory: every TIFF-based file under a directory (default
// /Volumes/TB5/openslide). Per IFD: layout, then readRGB of the centre tile
// (as nv-ext-tile reads a tile) with port and pinned upstream: time, agreement,
// JS-fallback count. Stripped IFDs only when a strip decodes to < 64 MB.
// Usage: node bench/openslide-inventory.mjs [dir] [--json out.json]
import { openSync, readSync, closeSync, readdirSync, statSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import * as port from '../dist-module/geotiff.js';
import * as upstream from '../.upstream/dist-module/geotiff.js';

const args = process.argv.slice(2);
const jsonAt = args.indexOf('--json');
const jsonOut = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : null;
const root = args[0] ?? '/Volumes/TB5/openslide';
const MAX_IFDS = 64;
const MAX_STRIP_BYTES = 64 << 20;

let fallbacks = 0;
const quiet = { log() {}, info() {}, debug() {}, error() {}, time() {}, timeEnd() {} };
port.setLogger({ ...quiet, warn: () => fallbacks++ });
upstream.setLogger({ ...quiet, warn() {} });

const isTiff = (path) => {
  const fd = openSync(path, 'r');
  const b = Buffer.alloc(4);
  readSync(fd, b, 0, 4, 0);
  closeSync(fd);
  return (b[0] === 0x49 && b[1] === 0x49 && (b[2] === 42 || b[2] === 43) && b[3] === 0)
    || (b[0] === 0x4D && b[1] === 0x4D && b[2] === 0 && (b[3] === 42 || b[3] === 43));
};
const files = (dir) => readdirSync(dir).flatMap((name) => {
  if (name.startsWith('.') || name.endsWith('.part')) return [];
  const p = join(dir, name);
  if (statSync(p).isDirectory()) return files(p);
  return isTiff(p) ? [p] : [];
});

async function timedRGB(image, window_) {
  const t0 = performance.now();
  const rgb = await image.readRGB({ window: window_, interleave: true, enableAlpha: true });
  return { rgb, ms: performance.now() - t0 };
}

const rows = [];
for (const path of files(root)) {
  const name = relative(root, path);
  let tiff;
  let up;
  try {
    tiff = await port.fromFile(path);
    up = await upstream.fromFile(path);
  } catch (e) {
    rows.push({ name, error: `open: ${e.message}` });
    console.log(`${name}: OPEN FAILED ${e.message}`);
    continue;
  }
  for (let i = 0; i < MAX_IFDS; i++) {
    let image;
    try {
      image = await tiff.getImage(i);
    } catch {
      break; // end of the IFD chain
    }
    const d = image.fileDirectory;
    const row = {
      name, ifd: i, width: image.getWidth(), height: image.getHeight(), tiled: image.isTiled,
      tile: image.isTiled ? `${image.getTileWidth()}x${image.getTileHeight()}` : `rows ${image.getTileHeight()}`,
      compression: d.getValue('Compression'), photometric: d.getValue('PhotometricInterpretation'),
      spp: image.getSamplesPerPixel(), bps: image.getBitsPerSample(0), format: image.getSampleFormat(0),
    };
    const tw = image.getTileWidth();
    const th = image.getTileHeight();
    const blockBytes = tw * Math.min(th, image.getHeight()) * row.spp * Math.ceil(row.bps / 8);
    if (!image.isTiled && blockBytes > MAX_STRIP_BYTES) {
      row.skipped = `strip ${(blockBytes / 2 ** 20).toFixed(0)} MB`;
    } else {
      const x0 = Math.floor(image.getWidth() / 2 / tw) * tw;
      const y0 = Math.floor(image.getHeight() / 2 / th) * th;
      const win = [x0, y0, Math.min(x0 + tw, image.getWidth()), Math.min(y0 + Math.min(th, 4096), image.getHeight())];
      const before = fallbacks;
      try {
        await timedRGB(image, win); // warm-up (decoder import, WASM compile)
        const p = await timedRGB(image, win);
        row.portMs = +p.ms.toFixed(2);
        row.fallbacks = fallbacks - before;
        try {
          const upImage = await up.getImage(i);
          await timedRGB(upImage, win);
          const u = await timedRGB(upImage, win);
          row.upstreamMs = +u.ms.toFixed(2);
          let max = 0;
          for (let k = 0; k < p.rgb.length; k++) max = Math.max(max, Math.abs(p.rgb[k] - u.rgb[k]));
          row.maxDiff = p.rgb.length === u.rgb.length ? max : `length ${p.rgb.length} vs ${u.rgb.length}`;
        } catch (e) {
          row.upstreamError = e.message.slice(0, 80);
        }
      } catch (e) {
        row.error = e.message.slice(0, 100);
      }
    }
    rows.push(row);
    const speed = row.upstreamMs ? ` ${(row.upstreamMs / row.portMs).toFixed(1)}x` : '';
    console.log(`${name}#${i} ${row.width}x${row.height} ${row.tile} c=${row.compression} pi=${row.photometric} `
      + `spp=${row.spp} bps=${row.bps} | ${row.error ? `ERROR ${row.error}` : row.skipped ?? `port ${row.portMs} ms, upstream ${row.upstreamMs ?? row.upstreamError} ms${speed}, maxDiff ${row.maxDiff}, fallbacks ${row.fallbacks}`}`);
    if (!d.nextIFDByteOffset) break;
  }
  await tiff.close?.();
  await up.close?.();
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 1));
