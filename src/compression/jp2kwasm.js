import BaseDecoder from './basedecoder.js';
import { callDecoder, checkFrame, getCore } from '../wasm/index.js';

/**
 * JPEG 2000 tiles (Aperio 33003/33005, TIFF 34712) in the separate `j2k` WASM
 * module (hayro-jpeg2000), loaded on the first such tile. Output is
 * interleaved 8-bit gray or RGB: Aperio 33003's subsampled YCbCr and 33005's
 * MCT are converted by the decoder. Hosts with another decoder (e.g. dcm2niix's
 * OpenJPEG) can replace it with addDecoder.
 */
export default class Jpeg2000Decoder extends BaseDecoder {
  /** @param {ArrayBuffer} buffer */
  async decodeBlock(buffer) {
    const { tileWidth, tileHeight } = this.parameters;
    const result = callDecoder(await getCore('j2k'), 'decode_j2k', new Uint8Array(buffer), tileWidth, tileHeight);
    if (typeof result === 'number') {
      throw new Error(`Invalid or unsupported JPEG 2000 tile, or frame larger than ${tileWidth}x${tileHeight}`);
    }
    checkFrame('JPEG 2000', result, this.parameters);
    return result.data.buffer;
  }
}
