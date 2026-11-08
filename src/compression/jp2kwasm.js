import BaseDecoder from './basedecoder.js';
import { callDecoder, getCore } from '../wasm/index.js';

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
    const { tileWidth, tileHeight, bitsPerSample, planarConfiguration } = this.parameters;
    const result = callDecoder(await getCore('j2k'), 'decode_j2k', new Uint8Array(buffer), tileWidth, tileHeight);
    if (typeof result === 'number') {
      throw new Error(`Invalid or unsupported JPEG 2000 tile, or frame larger than ${tileWidth}x${tileHeight}`);
    }
    // The frame must fill the tile's width with the TIFF's samples (a short
    // last strip is fine: the raster copy checks lengths).
    const samples = planarConfiguration === 2 || typeof bitsPerSample === 'number' ? 1 : bitsPerSample.length;
    if (result.width !== tileWidth || result.components !== samples) {
      throw new Error(`JPEG 2000 frame ${result.width} px x ${result.components} samples does not match the tile (${tileWidth} px x ${samples})`);
    }
    return result.data.buffer;
  }
}
