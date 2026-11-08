import BaseDecoder from './basedecoder.js';
import { applyPredictor } from '../predictor.js';
import { callDecoder, getCore } from '../wasm/index.js';

/**
 * Lossless codecs in the Rust core: decompression and predictor in one call,
 * output capped at the tile's byte size, predictor words in the file's byte
 * order. Replaces upstream's lzw.js, deflate.js (pako) and packbits.js.
 * @param {number} compression TIFF Compression value the core decodes
 */
function wasmCodec(compression) {
  return class extends BaseDecoder {
    /** @param {ArrayBufferLike} buffer */
    async decode(buffer) {
      const {
        tileWidth, tileHeight, predictor, bitsPerSample, planarConfiguration, littleEndian,
      } = this.parameters;
      const bits = typeof bitsPerSample === 'number' ? [bitsPerSample] : Array.from(bitsPerSample);
      const pixelBits = planarConfiguration === 2 ? Math.max(...bits) : bits.reduce((a, b) => a + b, 0);
      const maxLength = Math.ceil((tileWidth * pixelBits) / 8) * tileHeight;
      if (predictor !== 1) {
        // Upstream's checks and messages for unsupported predictor layouts.
        applyPredictor(new ArrayBuffer(0), predictor, tileWidth, tileHeight, bits, planarConfiguration);
        if (predictor === 2 && ![8, 16, 32].includes(bits[0])) {
          throw new Error(`Predictor 2 not allowed with ${bits[0]} bits per sample.`);
        }
      }
      const stride = planarConfiguration === 2 ? 1 : bits.length;
      const result = callDecoder(await getCore(), 'decode_tile', new Uint8Array(buffer),
        compression, maxLength, predictor || 1, tileWidth, bits[0] / 8, stride, littleEndian === false ? 0 : 1);
      if (typeof result === 'number') {
        throw new Error(`Invalid compressed data (TIFF compression ${compression})`);
      }
      return result.data.buffer;
    }
  };
}

export const LzwDecoder = wasmCodec(5);
export const DeflateDecoder = wasmCodec(8);
export const PackbitsDecoder = wasmCodec(32773);
