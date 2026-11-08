// Bundled by run.mjs. Reads one SVS tile window with and without a Pool.
import { fromArrayBuffer, Pool } from '../../dist-module/geotiff.js';

window.readTile = async (url) => {
  const tiff = await fromArrayBuffer(await (await fetch(url)).arrayBuffer());
  const image = await tiff.getImage(0);
  const window_ = [240, 240, 480, 480];
  const plain = await image.readRGB({ window: window_, interleave: true, enableAlpha: true });
  const pool = new Pool(2);
  const pooled = await image.readRGB({ window: window_, interleave: true, enableAlpha: true, pool });
  pool.destroy();
  return { plain: Array.from(plain), pooled: Array.from(pooled) };
};
