// Port and upstream vs OpenSlide (the reference for the OpenSlide test slides):
// centre tile of the largest tiled IFD (OpenSlide level 0), rendered by
// `slidetool region read`, compared as RGB. Transparent OpenSlide pixels
// (missing tiles) are reported separately.
// Usage: node bench/openslide-compare.mjs <slide> [<slide>...]
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as port from '../dist-module/geotiff.js';
import * as upstream from '../.upstream/dist-module/geotiff.js';

const tmp = mkdtempSync(join(tmpdir(), 'osref-'));
const quiet = { log() {}, info() {}, debug() {}, error() {}, time() {}, timeEnd() {}, warn() {} };
port.setLogger(quiet);
upstream.setLogger(quiet);

async function level0(lib, path) {
  const tiff = await lib.fromFile(path);
  let best = null;
  for (let i = 0; i < 64; i++) {
    let image;
    try { image = await tiff.getImage(i); } catch { break; }
    if (image.isTiled && (!best || image.getWidth() > best.getWidth())) best = image;
    if (!image.fileDirectory.nextIFDByteOffset) break;
  }
  return best;
}

function stats(got, ref, alpha) {
  let max = 0; let sq = 0; let n = 0;
  for (let p = 0; p < alpha.length; p++) {
    if (alpha[p] === 0) continue; // OpenSlide: missing tile
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(got[(p * 3) + c] - ref[(p * 4) + c]);
      max = Math.max(max, d); sq += d * d; n++;
    }
  }
  return n ? `max ${max} rms ${Math.sqrt(sq / n).toFixed(2)}` : 'no opaque pixels';
}

try {
for (const path of process.argv.slice(2)) {
  const image = await level0(port, path);
  const tw = image.getTileWidth();
  const th = image.getTileHeight();
  const x0 = Math.floor(image.getWidth() / 2 / tw) * tw;
  const y0 = Math.floor(image.getHeight() / 2 / th) * th;
  const w = Math.min(tw, image.getWidth() - x0);
  const h = Math.min(th, image.getHeight() - y0);
  const png = join(tmp, 'ref.png');
  try {
    execFileSync('slidetool', ['region', 'read', path, String(x0), String(y0), '0', String(w), String(h), png], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e) {
    console.log(`${path.split('/').slice(-2).join('/')}: OpenSlide cannot read it (${String(e.stderr).trim().split(': ').pop()})`);
    continue;
  }
  const ref = execFileSync('magick', [png, '-depth', '8', 'rgba:-'], { maxBuffer: 1 << 28 });
  const alpha = Uint8Array.from({ length: w * h }, (_, p) => ref[(p * 4) + 3]);
  const missing = alpha.filter((a) => a === 0).length;
  const window_ = [x0, y0, x0 + w, y0 + h];
  const row = [`${path.split('/').slice(-2).join('/')} tile ${x0},${y0} ${w}x${h} c=${image.fileDirectory.getValue('Compression')}`];
  try {
    row.push(`port ${stats(await image.readRGB({ window: window_, interleave: true }), ref, alpha)}`);
  } catch (e) {
    row.push(`port ERROR ${e.message.slice(0, 50)}`);
  }
  try {
    const up = await level0(upstream, path);
    row.push(`upstream ${stats(await up.readRGB({ window: window_, interleave: true }), ref, alpha)}`);
  } catch (e) {
    row.push(`upstream ERROR ${e.message.slice(0, 50)}`);
  }
  if (missing) row.push(`${missing} transparent px in OpenSlide`);
  console.log(row.join(' | '));
}
} finally {
  rmSync(tmp, { recursive: true });
}
