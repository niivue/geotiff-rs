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
