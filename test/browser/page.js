// Bundled by run.mjs. Reads a window of each file with and without a Pool.
import { fromArrayBuffer, Pool } from '../../dist-module/geotiff.js';

window.readFiles = async (cases) => {
  const pool = new Pool(2);
  const out = {};
  for (const [url, window_] of cases) {
    const image = await (await fromArrayBuffer(await (await fetch(url)).arrayBuffer())).getImage(0);
    const options = { window: window_, interleave: true };
    out[url] = {
      plain: Array.from(await image.readRasters(options)),
      pooled: Array.from(await image.readRasters({ ...options, pool })),
    };
  }
  pool.destroy();
  return out;
};

// Whole JPEG tiles must arrive as bitmaps with the raster read's exact pixels.
window.showTiles = async (cases) => {
  const pool = new Pool(2);
  const bad = [];
  for (const [url, window_] of cases) {
    const image = await (await fromArrayBuffer(await (await fetch(url)).arrayBuffer())).getImage(0);
    const [rgb, bitmap] = await Promise.all([
      image.readRGB({ window: window_, interleave: true, pool }),
      image.readRGBForDisplay({ window: window_, pool }),
    ]);
    if (!(bitmap instanceof ImageBitmap)) {
      bad.push(`${url} no bitmap`);
      continue;
    }
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const shown = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    const same = (/** @type {Uint8Array} */ a) => a.length === (rgb.length / 3) * 4
      && a.every((v, i) => v === (i % 4 === 3 ? 255 : rgb[(i >> 2) * 3 + (i % 4)]));
    if (!same(shown)) bad.push(`${url} bitmap`);
  }
  pool.destroy();
  return bad;
};
