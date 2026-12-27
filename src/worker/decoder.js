/* global globalThis */
/* eslint-disable import/no-mutable-exports */
import { getDecoder } from '../compression/index.js';
import { setCoreModule } from '../wasm/index.js';

const worker = /** @type {Worker} */ (/** @type {unknown} */ (globalThis));
/** @type {Map<number, Promise<import('../compression/basedecoder.js').default>>} */
const decoders = new Map();

worker.addEventListener('message', async (e) => {
  if (e.data.wasmModule) {
    setCoreModule(e.data.name, e.data.wasmModule); // sent by Pool before the first job needing it
    return;
  }
  const { paramId, compression, decoderParameters, buffer, ...extra } = e.data;
  try {
    let decoderPromise = paramId ? decoders.get(paramId) : undefined;
    if (!decoderPromise) {
      if (decoderParameters === undefined) {
        throw new Error('Missing decoder parameters');
      }
      decoderPromise = getDecoder(compression, decoderParameters);
      if (paramId) {
        if (decoders.size >= 128) {
          decoders.delete(/** @type {number} */ (decoders.keys().next().value));
        }
        decoders.set(paramId, decoderPromise);
        decoderPromise.catch(() => {
          if (decoders.get(paramId) === decoderPromise) {
            decoders.delete(paramId);
          }
        });
      }
    }
    const decoder = await decoderPromise;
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
