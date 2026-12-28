/* global globalThis */
/* eslint-disable import/no-mutable-exports */
import { getDecoder } from '../compression/index.js';
import { setCoreModule } from '../wasm/index.js';

const worker = /** @type {Worker} */ (/** @type {unknown} */ (globalThis));

worker.addEventListener('message', async (e) => {
  if (e.data.wasmModule) {
    setCoreModule(e.data.name, e.data.wasmModule); // sent by Pool before the first job needing it
    return;
  }
  const { compression, decoderParameters, buffer, display, ...extra } = e.data;
  try {
    const decoder = await getDecoder(compression, decoderParameters);
    const decoded = await (display ? /** @type {any} */ (decoder).decodeBlock(buffer, true) : decoder.decode(buffer));
    const { tileWidth, tileHeight } = decoderParameters;
    // Frames the core returns as RGB stay bytes.
    if (display && decoded.byteLength === tileWidth * tileHeight * 4) {
      let bitmap;
      try {
        const image = new ImageData(new Uint8ClampedArray(decoded), tileWidth, tileHeight);
        bitmap = await createImageBitmap(image, { premultiplyAlpha: 'none' });
        worker.postMessage({ decoded: bitmap, ...extra }, [bitmap]);
        return;
      } catch {
        bitmap?.close(); // cannot be made or transferred here: send the bytes
      }
    }
    worker.postMessage({ decoded, ...extra }, [decoded]);
  } catch (error) {
    if (error instanceof Error) {
      worker.postMessage({ error: error.message, ...extra });
    } else {
      worker.postMessage({ error: String(error), ...extra });
    }
  }
});
