import BaseDecoder from './basedecoder.js';
import { callDecoder, checkFrame, ErrorCode, getCore } from '../wasm/index.js';
import { warn } from '../logging.js';

const RGB_IDS = [0x52, 0x47, 0x42];
let warnedFallback = false;

/**
 * Relabels a 3-component frame's ids as 'R','G','B' in SOF and every SOS, so
 * decoders skip the YCbCr transform. Aperio SVS stores RGB JPEG tiles (ids
 * 0,1,2, no JFIF/Adobe marker) under PhotometricInterpretation RGB, which
 * decoders otherwise treat as YCbCr. (Adobe transform 0 would also say RGB,
 * but zune-jpeg reads it as CMYK.) Streams with JFIF or Adobe markers are left
 * as they declare.
 * @param {Uint8Array} jpeg modified in place
 */
function labelRgb(jpeg) {
  /** @type {Map<number, number>} */
  const ids = new Map();
  for (let i = 2; i + 4 <= jpeg.length;) {
    const marker = jpeg[i + 1];
    if (jpeg[i] !== 0xFF) {
      i = jpeg.indexOf(0xFF, i) >>> 0; // skip entropy-coded data; -1 ends the loop
    } else if (marker === 0xFF) {
      i++; // fill byte
    } else if (marker === 0x00 || (marker >= 0xD0 && marker <= 0xD7)) {
      i += 2; // stuffed byte or restart marker
    } else if (marker === 0xD9 || marker === 0xE0 || marker === 0xEE) {
      return;
    } else {
      if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
        if (jpeg[i + 9] !== 3) {
          return;
        }
        for (let c = 0; c < 3; c++) {
          ids.set(jpeg[i + 10 + (3 * c)], RGB_IDS[c]);
          jpeg[i + 10 + (3 * c)] = RGB_IDS[c];
        }
      } else if (marker === 0xDA) {
        for (let c = 0, p = i + 5; c < jpeg[i + 4]; c++, p += 2) {
          jpeg[p] = ids.get(jpeg[p]) ?? jpeg[p];
        }
      }
      i += 2 + ((jpeg[i + 2] << 8) | jpeg[i + 3]);
    }
  }
}

/**
 * Builds one self-contained JPEG: JPEGTables without EOI, then the tile
 * without SOI, with RGB ids when the TIFF says the samples are RGB.
 * @param {Uint8Array|undefined} tables
 * @param {Uint8Array} tile
 * @param {boolean} rgb
 * @returns {Uint8Array}
 */
export function spliceJpeg(tables, tile, rgb) {
  const hasSoi = tile[0] === 0xFF && tile[1] === 0xD8;
  if (!hasSoi || (!tables && !rgb)) {
    return tile;
  }
  const n = tables?.length ?? 0;
  const head = tables
    ? tables.subarray(0, tables[n - 2] === 0xFF && tables[n - 1] === 0xD9 ? n - 2 : n)
    : tile.subarray(0, 2);
  const out = new Uint8Array(head.length + tile.length - 2);
  out.set(head);
  out.set(tile.subarray(2), head.length);
  if (rgb) {
    labelRgb(out);
  }
  return out;
}

/**
 * JPEG decoder. Output is interleaved 8-bit: gray as 1 sample, YCbCr converted
 * to RGB (readRGB then skips its own YCbCr step), RGB as is. The Rust core
 * decodes; colour models it declines (CMYK, YCCK) go to upstream's JS decoder;
 * malformed or oversized frames throw, as do 12-bit and lossless JPEG (the
 * core reports them as malformed; NiiVue reads 8-bit only). Browser-native decoding measured slower than the core in Chromium,
 * Firefox and WebKit, and WebKit ignores RGB ids (bench/browser).
 */
export default class JpegWasmDecoder extends BaseDecoder {
  /**
   * @param {import('./basedecoder.js').BaseDecoderParameters & {
   *   JPEGTables?: Uint8Array, photometricInterpretation?: number }} parameters
   */
  constructor(parameters) {
    super(parameters);
    this.tables = parameters.JPEGTables;
    this.rgb = parameters.photometricInterpretation === 2;
    /** @type {Promise<BaseDecoder>|undefined} */
    this.fallback = undefined;
  }

  /**
   * @param {ArrayBuffer} buffer
   * @param {boolean} [rgba] ask for opaque RGBA; frames the core's baseline
   *   decoder declines still come as RGB, so check the length
   */
  async decodeBlock(buffer, rgba = false) {
    const jpeg = spliceJpeg(this.tables, new Uint8Array(buffer), this.rgb);
    const { tileWidth, tileHeight } = this.parameters;
    const result = callDecoder(await getCore(), 'decode_jpeg', jpeg, tileWidth, tileHeight, this.rgb ? 1 : 0, rgba ? 1 : 0);
    if (typeof result !== 'number') {
      checkFrame('JPEG', result, this.parameters);
      // A short RGBA frame could pass for a full RGB one.
      if (rgba && result.height !== tileHeight) {
        throw new Error(`JPEG frame of ${result.height} rows does not match the tile (${tileHeight})`);
      }
      return result.data.buffer;
    }
    // Only colour models the core declines after checking the frame size
    // (CMYK, YCCK) may fall back: the JS decoder has no size limit.
    if (result !== ErrorCode.Unsupported) {
      throw new Error(`Invalid or unsupported JPEG tile (12-bit and lossless are unsupported), or frame larger than ${tileWidth}x${tileHeight}`);
    }
    if (!warnedFallback) {
      warnedFallback = true;
      warn('JPEG colour model not supported by the WASM core (CMYK/YCCK); using the JS decoder');
    }
    this.fallback ??= import('./jpeg.js').then((m) => new m.default(this.parameters));
    const fallback = /** @type {any} */ (await this.fallback);
    // decodeBlock is synchronous: read the frame in the same tick, before another
    // decode on this shared decoder can reset it. Same layout rule as the core's output.
    const decoded = fallback.decodeBlock(buffer);
    const frame = fallback.reader.frames[0];
    checkFrame('JPEG', { width: frame.samplesPerLine, components: frame.componentsOrder.length }, this.parameters);
    return decoded;
  }
}
