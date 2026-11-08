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
  const { compression, decoderParameters, buffer, ...extra } = e.data;
  try {
    const decoder = await getDecoder(compression, decoderParameters);
    const decoded = await decoder.decode(buffer);
    worker.postMessage({ decoded, ...extra }, [decoded]);
  } catch (error) {
    if (error instanceof Error) {
      worker.postMessage({ error: error.message, ...extra });
    } else {
      worker.postMessage({ error: String(error), ...extra });
    }
  }
});
