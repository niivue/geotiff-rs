/** @module geotiffimage */
import { getFloat16, setFloat16 } from '@petamoriken/float16';
// @ts-expect-error
import getAttribute from 'xml-utils/get-attribute'; // eslint-disable-line import/extensions
// @ts-expect-error
import findTagsByName from 'xml-utils/find-tags-by-name'; // eslint-disable-line import/extensions

import { photometricInterpretations, ExtraSamplesValues, resolveTag } from './globals.js';
import { fromWhiteIsZero, fromBlackIsZero, fromPalette, fromCMYK, fromYCbCr, fromCIELab } from './rgb.js';
import { getDecoder, getDecoderParameters, wasmModuleFor } from './compression/index.js';
import { resample, resampleInterleaved } from './resample.js';
import { AbortError } from './utils.js';
import { fetchExact } from './source/fetchexact.js';

/** @import {DecoderWorker, TypedArray} from "./geotiff.js" */
/** @import {ReadRasterResult} from "./geotiff.js" */
/** @import {ReadRastersOptions} from "./geotiff.js" */
/** @import {ReadRGBOptions} from "./geotiff.js" */

/**
 * Unsigned 24-bit samples as GDAL writes and reads them: high byte first in a
 * little-endian file, low byte first in a big-endian one.
 * @this {DataView}
 * @param {number} offset
 * @param {boolean} littleEndian
 * @returns {number}
 */
function getUint24(offset, littleEndian) {
  return littleEndian
    ? (this.getUint16(offset) << 8) | this.getUint8(offset + 2)
    : this.getUint16(offset, true) | (this.getUint8(offset + 2) << 16);
}

const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * Copies `count` 2- or 4-byte samples, swapping their byte order.
 * @param {TypedArray} dst
 * @param {number} j
 * @param {number} dstStep
 * @param {TypedArray} src
 * @param {number} i
 * @param {number} srcStep
 * @param {number} count
 */
function copySwapped(dst, j, dstStep, src, i, srcStep, count) {
  if (src.BYTES_PER_ELEMENT === 2) {
    for (let k = 0; k < count; ++k, i += srcStep, j += dstStep) {
      const v = src[i];
      dst[j] = ((v & 0xff) << 8) | (v >>> 8);
    }
  } else {
    for (let k = 0; k < count; ++k, i += srcStep, j += dstStep) {
      const v = src[i];
      dst[j] = ((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | (v >>> 24);
    }
  }
}

/**
 * @param {1|2|3} format
 * @param {number} bitsPerSample
 * @param {number|ArrayBufferLike} sizeOrData
 * @returns {TypedArray}
 */
function arrayForType(format, bitsPerSample, sizeOrData) {
  let TypedArrayConstructor;
  switch (format) {
    case 1: // unsigned integer data
      if (bitsPerSample <= 8) {
        TypedArrayConstructor = Uint8Array;
      } else if (bitsPerSample <= 16) {
        TypedArrayConstructor = Uint16Array;
      } else if (bitsPerSample <= 32) {
        TypedArrayConstructor = Uint32Array;
      }
      break;
    case 2: // twos complement signed integer data
      if (bitsPerSample === 8) {
        TypedArrayConstructor = Int8Array;
      } else if (bitsPerSample === 16) {
        TypedArrayConstructor = Int16Array;
      } else if (bitsPerSample === 32) {
        TypedArrayConstructor = Int32Array;
      }
      break;
    case 3: // floating point data
      switch (bitsPerSample) {
        case 16:
        case 32:
          TypedArrayConstructor = Float32Array;
          break;
        case 64:
          TypedArrayConstructor = Float64Array;
          break;
        default:
          break;
      }
      break;
    default:
      break;
  }

  if (TypedArrayConstructor) {
    if (typeof sizeOrData === 'number') {
      return new TypedArrayConstructor(sizeOrData);
    } else if (sizeOrData instanceof ArrayBuffer) {
      return new TypedArrayConstructor(sizeOrData);
    }
  }
  throw Error('Unsupported data format/bitsPerSample');
}

/**
 * @param {1|2|3} format
 * @param {number} bitsPerSample
 * @returns {boolean}
 */
function needsNormalization(format, bitsPerSample) {
  if ((format === 1 || format === 2) && bitsPerSample <= 32 && bitsPerSample % 8 === 0) {
    return false;
  } else if (format === 3 && (bitsPerSample === 16 || bitsPerSample === 32 || bitsPerSample === 64)) {
    return false;
  }
  return true;
}

/**
 * @param {ArrayBufferLike} inBuffer
 * @param {1|2|3} format
 * @param {1|2} planarConfiguration
 * @param {number} samplesPerPixel
 * @param {number} bitsPerSample
 * @param {number} tileWidth
 * @param {number} tileHeight
 * @returns {ArrayBufferLike}
 */
function normalizeArray(inBuffer, format, planarConfiguration, samplesPerPixel, bitsPerSample, tileWidth, tileHeight) {
  // const inByteArray = new Uint8Array(inBuffer);
  const view = new DataView(inBuffer);
  const outSize = planarConfiguration === 2
    ? tileHeight * tileWidth
    : tileHeight * tileWidth * samplesPerPixel;
  const samplesToTransfer = planarConfiguration === 2
    ? 1 : samplesPerPixel;
  const outArray = arrayForType(format, bitsPerSample, outSize);
  // let pixel = 0;

  const bitMask = parseInt('1'.repeat(bitsPerSample), 2);

  if (format === 1) { // unsigned integer
    // Fast path for 12-bit packed samples (2 samples per 3 bytes, common in fluorescence cameras).
    const samplesPerRow = tileWidth * samplesToTransfer;
    const bytesPerLine12 = ((samplesPerRow * 3) + 1) >> 1;
    if (bitsPerSample === 12 && inBuffer.byteLength >= tileHeight * bytesPerLine12) {
      const src = new Uint8Array(inBuffer);
      for (let y = 0; y < tileHeight; ++y) {
        let p = y * bytesPerLine12;
        let d = y * samplesPerRow;
        const dEnd = d + (samplesPerRow & ~1);
        for (; d < dEnd; d += 2, p += 3) {
          const b0 = src[p];
          const b1 = src[p + 1];
          const b2 = src[p + 2];
          outArray[d] = (b0 << 4) | (b1 >> 4);
          outArray[d + 1] = ((b1 & 0x0f) << 8) | b2;
        }
        if (samplesPerRow & 1) {
          outArray[d] = (src[p] << 4) | (src[p + 1] >> 4);
        }
      }
      return outArray.buffer;
    }

    // translation of https://github.com/OSGeo/gdal/blob/master/gdal/frmts/gtiff/geotiff.cpp#L7337
    let pixelBitSkip;
    // let sampleBitOffset = 0;
    if (planarConfiguration === 1) {
      pixelBitSkip = samplesPerPixel * bitsPerSample;
      // sampleBitOffset = (samplesPerPixel - 1) * bitsPerSample;
    } else {
      pixelBitSkip = bitsPerSample;
    }

    // Bits per line rounds up to next byte boundary.
    let bitsPerLine = tileWidth * pixelBitSkip;
    if ((bitsPerLine & 7) !== 0) {
      bitsPerLine = (bitsPerLine + 7) & (~7);
    }

    for (let y = 0; y < tileHeight; ++y) {
      const lineBitOffset = y * bitsPerLine;
      for (let x = 0; x < tileWidth; ++x) {
        const pixelBitOffset = lineBitOffset + (x * samplesToTransfer * bitsPerSample);
        for (let i = 0; i < samplesToTransfer; ++i) {
          const bitOffset = pixelBitOffset + (i * bitsPerSample);
          const outIndex = (((y * tileWidth) + x) * samplesToTransfer) + i;

          const byteOffset = Math.floor(bitOffset / 8);
          const innerBitOffset = bitOffset % 8;
          if (innerBitOffset + bitsPerSample <= 8) {
            outArray[outIndex] = (view.getUint8(byteOffset) >> (8 - bitsPerSample) - innerBitOffset) & bitMask;
          } else if (innerBitOffset + bitsPerSample <= 16) {
            outArray[outIndex] = (view.getUint16(byteOffset) >> (16 - bitsPerSample) - innerBitOffset) & bitMask;
          } else if (innerBitOffset + bitsPerSample <= 24) {
            const raw = (view.getUint16(byteOffset) << 8) | (view.getUint8(byteOffset + 2));
            outArray[outIndex] = (raw >> (24 - bitsPerSample) - innerBitOffset) & bitMask;
          } else if (innerBitOffset + bitsPerSample <= 32) {
            outArray[outIndex] = (view.getUint32(byteOffset) >> (32 - bitsPerSample) - innerBitOffset) & bitMask;
          } else { // five bytes: more than bitwise operators hold
            const raw = (view.getUint32(byteOffset) * 256) + view.getUint8(byteOffset + 4);
            outArray[outIndex] = Math.floor(raw / (2 ** (40 - bitsPerSample - innerBitOffset))) % (2 ** bitsPerSample);
          }

          // let outWord = 0;
          // for (let bit = 0; bit < bitsPerSample; ++bit) {
          //   if (inByteArray[bitOffset >> 3]
          //     & (0x80 >> (bitOffset & 7))) {
          //     outWord |= (1 << (bitsPerSample - 1 - bit));
          //   }
          //   ++bitOffset;
          // }

          // outArray[outIndex] = outWord;
          // outArray[pixel] = outWord;
          // pixel += 1;
        }
        // bitOffset = bitOffset + pixelBitSkip - bitsPerSample;
      }
    }
  } else if (format === 3) { // floating point
    // Float16 is handled elsewhere
    // normalize 16/24 bit floats to 32 bit floats in the array
    // console.time();
    // if (bitsPerSample === 16) {
    //   for (let byte = 0, outIndex = 0; byte < inBuffer.byteLength; byte += 2, ++outIndex) {
    //     outArray[outIndex] = getFloat16(view, byte);
    //   }
    // }
    // console.timeEnd()
  }

  return outArray.buffer;
}

/**
 * GeoTIFF sub-file image.
 */
/**
 * Awaits a shared promise, rejecting early with an AbortError if this caller's
 * own signal aborts (the shared work continues for other callers).
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} [signal]
 * @returns {Promise<T>}
 */
function abortable(promise, signal) {
  if (!signal) {
    return promise;
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new AbortError('Request aborted'));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

class GeoTIFFImage {
  /**
   * @constructor
   * @param {import("./imagefiledirectory.js").ImageFileDirectory} fileDirectory The parsed file directory
   * @param {Boolean} littleEndian Whether the file is encoded in little or big endian
   * @param {Boolean} cache Whether or not decoded tiles shall be cached
   * @param {import('./source/basesource.js').BaseSource} source The datasource to read from
   */
  constructor(fileDirectory, littleEndian, cache, source) {
    this.fileDirectory = fileDirectory;
    this.littleEndian = littleEndian;
    /** @type {Array<Promise<ArrayBufferLike>>|null} */
    this.tiles = cache ? [] : null;
    this.isTiled = !fileDirectory.hasTag('StripOffsets');
    const planarConfiguration = fileDirectory.getValue('PlanarConfiguration') ?? 1;
    if (planarConfiguration !== 1 && planarConfiguration !== 2) {
      throw new Error('Invalid planar configuration.');
    }
    /** @type {1 | 2} */
    this.planarConfiguration = planarConfiguration;

    this.source = source;

    // TIFF 6 default: bilevel.
    if (!fileDirectory.hasTag('BitsPerSample') && this.getSamplesPerPixel() === 1) {
      fileDirectory.actualizedFields.set(resolveTag('BitsPerSample'), [1]);
    }
  }

  /**
   * Returns the associated parsed file directory.
   * @returns {import("./imagefiledirectory.js").ImageFileDirectory} the parsed file directory
   */
  getFileDirectory() {
    return this.fileDirectory;
  }

  /**
   * Returns the associated parsed geo keys.
   * @returns {Partial<Record<import('./globals.js').GeoKeyName, *>>|null} the parsed geo keys
   */
  getGeoKeys() {
    return this.fileDirectory.parseGeoKeyDirectory();
  }

  /**
   * Returns the width of the image.
   * @returns {Number} the width of the image
   */
  getWidth() {
    return this.fileDirectory.getValue('ImageWidth') || 0;
  }

  /**
   * Returns the height of the image.
   * @returns {Number} the height of the image
   */
  getHeight() {
    return this.fileDirectory.getValue('ImageLength') || 0;
  }

  /**
   * Returns the number of samples per pixel.
   * @returns {number} the number of samples per pixel
   */
  getSamplesPerPixel() {
    return this.fileDirectory.getValue('SamplesPerPixel') ?? 1;
  }

  /**
   * Returns the width of each tile.
   * @returns {number} the width of each tile
   */
  getTileWidth() {
    return this.isTiled ? (this.fileDirectory.getValue('TileWidth') || 0) : this.getWidth();
  }

  /**
   * Returns the height of each tile.
   * @returns {number} the height of each tile
   */
  getTileHeight() {
    if (this.isTiled) {
      return this.fileDirectory.getValue('TileLength') || 0;
    }
    const rowsPerStrip = this.fileDirectory.hasTag('RowsPerStrip') && this.fileDirectory.getValue('RowsPerStrip');
    if (rowsPerStrip) {
      return Math.min(rowsPerStrip, this.getHeight());
    }
    return this.getHeight();
  }

  getBlockWidth() {
    return this.getTileWidth();
  }

  /**
   * @param {number} y
   * @returns {number}
   */
  getBlockHeight(y) {
    if (this.isTiled || (y + 1) * this.getTileHeight() <= this.getHeight()) {
      return this.getTileHeight();
    } else {
      return this.getHeight() - (y * this.getTileHeight());
    }
  }

  /**
   * Calculates the number of bytes for each pixel across all samples. Only full
   * bytes are supported, an exception is thrown when this is not the case.
   * @returns {Number} the bytes per pixel
   */
  getBytesPerPixel() {
    let bytes = 0;

    // this is a short list, so we assume this is already loaded
    const bitsPerSample = this.fileDirectory.getValue('BitsPerSample') || [];
    for (let i = 0; i < bitsPerSample.length; ++i) {
      bytes += this.getSampleByteSize(i);
    }
    return bytes;
  }

  /**
   * Bytes per sample once decoded: packed samples are unpacked to whole words.
   * @param {number} i
   * @returns {number}
   */
  getSampleByteSize(i) {
    const bitsPerSample = this.fileDirectory.getValue('BitsPerSample') || [];
    if (i >= bitsPerSample.length) {
      throw new RangeError(`Sample index ${i} is out of range.`);
    }
    const bits = bitsPerSample[i];
    return bits > 16 && bits < 32 && bits !== 24 ? 4 : Math.ceil(bits / 8);
  }

  /**
   * @param {number} sampleIndex
   * @returns {(this: DataView, byteOffset: number, littleEndian: boolean) => number}
   */
  getReaderForSample(sampleIndex) {
    const sampleFormat = this.fileDirectory.getValue('SampleFormat');
    const format = sampleFormat
      ? sampleFormat[sampleIndex] : 1;
    const bitsPerSample = (this.fileDirectory.getValue('BitsPerSample') || [])[sampleIndex];
    switch (format) {
      case 1: // unsigned integer data
        if (bitsPerSample <= 8) {
          return DataView.prototype.getUint8;
        } else if (bitsPerSample <= 16) {
          return DataView.prototype.getUint16;
        } else if (bitsPerSample === 24) {
          return getUint24;
        } else if (bitsPerSample <= 32) {
          return DataView.prototype.getUint32;
        }
        break;
      case 2: // twos complement signed integer data
        if (bitsPerSample <= 8) {
          return DataView.prototype.getInt8;
        } else if (bitsPerSample <= 16) {
          return DataView.prototype.getInt16;
        } else if (bitsPerSample <= 32) {
          return DataView.prototype.getInt32;
        }
        break;
      case 3:
        switch (bitsPerSample) {
          case 16:
            return function (offset, littleEndian) {
              return getFloat16(this, offset, littleEndian);
            };
          case 32:
            return DataView.prototype.getFloat32;
          case 64:
            return DataView.prototype.getFloat64;
          default:
            break;
        }
        break;
      default:
        break;
    }
    throw Error('Unsupported data format/bitsPerSample');
  }

  getSampleFormat(sampleIndex = 0) {
    const sampleFormat = this.fileDirectory.getValue('SampleFormat');
    return sampleFormat ? sampleFormat[sampleIndex] : 1;
  }

  getBitsPerSample(sampleIndex = 0) {
    const bitsPerSample = this.fileDirectory.getValue('BitsPerSample');
    return bitsPerSample ? bitsPerSample[sampleIndex] : 0;
  }

  /**
   * @param {number} sampleIndex
   * @param {number|ArrayBufferLike} sizeOrData
   * @returns {TypedArray}
   */
  getArrayForSample(sampleIndex, sizeOrData) {
    const format = /** @type {1|2|3} */ (this.getSampleFormat(sampleIndex));
    const bitsPerSample = this.getBitsPerSample(sampleIndex);
    return arrayForType(format, bitsPerSample, sizeOrData);
  }

  /**
   * Returns the decoded strip or tile.
   * @param {Number} x the strip or tile x-offset
   * @param {Number} y the tile y-offset (0 for stripped images)
   * @param {Number} sample the sample to get for separated samples
   * @param {DecoderWorker|import("./geotiff.js").BaseDecoder} poolOrDecoder the decoder or decoder pool
   * @param {AbortSignal} [signal] An AbortSignal that may be signalled if the request is
   *                               to be aborted
   * @returns {Promise.<{x: number, y: number, sample: number, data: ArrayBufferLike}>} the decoded strip or tile
   */
  async getTileOrStrip(x, y, sample, poolOrDecoder, signal) {
    const numTilesPerRow = Math.ceil(this.getWidth() / this.getTileWidth());
    const numTilesPerCol = Math.ceil(this.getHeight() / this.getTileHeight());
    let index;
    const { tiles } = this;
    if (this.planarConfiguration === 1) {
      index = (y * numTilesPerRow) + x;
    } else if (this.planarConfiguration === 2) {
      index = (sample * numTilesPerRow * numTilesPerCol) + (y * numTilesPerRow) + x;
    }
    if (index === undefined) {
      throw new Error('Could not determine tile or strip index.');
    }

    const [rawOffset, rawByteCount] = await Promise.all(
      this.isTiled
        ? [
          this.fileDirectory.loadValueIndexed('TileOffsets', index),
          this.fileDirectory.loadValueIndexed('TileByteCounts', index),
        ]
        : [
          this.fileDirectory.loadValueIndexed('StripOffsets', index),
          this.fileDirectory.loadValueIndexed('StripByteCounts', index),
        ],
    );
    const offset = Number(rawOffset);
    const byteCount = Number(rawByteCount);

    const nPixels = this.getBlockHeight(y) * this.getTileWidth();
    const bytesPerPixel = (this.planarConfiguration === 2) ? this.getSampleByteSize(sample) : this.getBytesPerPixel();
    const blockBytes = nPixels * bytesPerPixel;
    if (byteCount === 0) {
      const block = new Uint8Array(blockBytes);
      const noData = this.getGDALNoData() ?? 0;
      if (noData !== 0) {
        // Encode one pixel as the file would, then repeat it.
        for (let i = sample, at = 0; at < bytesPerPixel; ++i) {
          // Some files state one SampleFormat for all samples.
          const format = /** @type {1|2|3} */ (this.getSampleFormat(i) ?? this.getSampleFormat());
          const bits = this.getBitsPerSample(i);
          const fill = format === 3 ? noData : Math.sign(noData) * Math.floor(Math.abs(noData) + 0.5);
          const value = arrayForType(format, bits, 1);
          value[0] = fill;
          if (format !== 3 && value[0] !== fill) { // out of range: clamp, as GDAL does
            const top = 2 ** ((value.BYTES_PER_ELEMENT * 8) - (format === 2 ? 1 : 0));
            value[0] = Math.min(Math.max(fill, format === 2 ? -top : 0), top - 1);
          }
          if (bits === 24 && format === 1 && value[0] >= 2 ** 24) {
            throw new RangeError(`NoData value ${noData} cannot be represented in 24-bit samples.`);
          }
          if (format === 3 && bits === 16) {
            setFloat16(new DataView(value.buffer), 0, noData, true);
          }
          const bytes = new Uint8Array(value.buffer, 0, this.getSampleByteSize(i));
          if ((bits === 24) === this.littleEndian && !needsNormalization(format, bits)) {
            bytes.reverse(); // see getUint24
          }
          block.set(bytes, at);
          at += bytes.length;
        }
        for (let n = bytesPerPixel; n < blockBytes; n *= 2) {
          block.copyWithin(n, 0, n);
        }
      }
      return { x, y, sample, data: block.buffer };
    }

    let request;
    if (tiles === null || !tiles[index]) {
    // resolve each request by potentially applying array normalization
      request = (async () => {
        // Fetched only on a cache miss: a cached tile needs no source read.
        // A block that claims more bytes than its pixels take may be damaged or hostile.
        const slice = byteCount > blockBytes
          ? await fetchExact(this.source, offset, byteCount, signal)
          : (await this.source.fetch([{ offset, length: byteCount, exact: true }], signal))[0];
        let data = await poolOrDecoder.decode(slice);
        const sampleFormat = /** @type {1|2|3} */ (this.getSampleFormat());
        const bitsPerSample = this.getBitsPerSample();
        if (needsNormalization(sampleFormat, bitsPerSample)) {
          data = normalizeArray(
            data,
            sampleFormat,
            this.planarConfiguration,
            this.getSamplesPerPixel(),
            bitsPerSample,
            this.getTileWidth(),
            this.getBlockHeight(y),
          );
        }
        return data;
      })();

      // set the cache; a failed (e.g. aborted) request is evicted so a later read retries
      if (tiles !== null) {
        const slot = /** @type {number} */ (index);
        const shared = request.catch((error) => {
          if (tiles[slot] === shared) {
            delete tiles[slot];
          }
          // fetch rejects with the abort reason, whatever its type: readers sharing the tile must know to retry
          throw signal?.aborted ? new AbortError('Request aborted') : error;
        });
        shared.catch(() => {}); // it may have no other reader
        tiles[slot] = shared;
      }
    } else {
      // A cached or in-flight request: this caller keeps its own cancellation.
      try {
        return { x, y, sample, data: await abortable(tiles[index], signal) };
      } catch (error) {
        // Aborted by the reader that started it (and evicted): retry with our own signal.
        if (/** @type {Error} */ (error).name === 'AbortError' && !signal?.aborted) {
          return this.getTileOrStrip(x, y, sample, poolOrDecoder, signal);
        }
        throw error;
      }
    }

    return { x, y, sample, data: await request };
  }

  /**
   * Internal read function.
   * @private
   * @param {Array<number>} imageWindow The image window in pixel coordinates
   * @param {Array<number>} samples The selected samples (0-based indices)
   * @param {TypedArray|TypedArray[]} valueArrays The array(s) to write into
   * @param {boolean|undefined} interleave Whether or not to write in an interleaved manner
   * @param {DecoderWorker|import("./geotiff.js").BaseDecoder} poolOrDecoder the decoder or decoder pool
   * @param {number} [width] the width of window to be read into
   * @param {number} [height] the height of window to be read into
   * @param {string} [resampleMethod] the resampling method to be used when interpolating
   * @param {AbortSignal} [signal] An AbortSignal that may be signalled if the request is
   *                               to be aborted
   * @returns {Promise<ReadRasterResult>}
   */
  async _readRaster(imageWindow, samples, valueArrays, interleave, poolOrDecoder, width,
    height, resampleMethod, signal) {
    const tileWidth = this.getTileWidth();
    const tileHeight = this.getTileHeight();
    const imageWidth = this.getWidth();
    const imageHeight = this.getHeight();

    const minXTile = Math.max(Math.floor(imageWindow[0] / tileWidth), 0);
    const maxXTile = Math.min(
      Math.ceil(imageWindow[2] / tileWidth),
      Math.ceil(imageWidth / tileWidth),
    );
    const minYTile = Math.max(Math.floor(imageWindow[1] / tileHeight), 0);
    const maxYTile = Math.min(
      Math.ceil(imageWindow[3] / tileHeight),
      Math.ceil(imageHeight / tileHeight),
    );
    const windowWidth = imageWindow[2] - imageWindow[0];

    const bytesPerPixel = this.getBytesPerPixel();
    const loadedBitsPerSample = this.planarConfiguration === 1
      ? await this.fileDirectory.loadValue('BitsPerSample')
      : null;
    if (this.planarConfiguration === 1 && typeof loadedBitsPerSample !== 'object') {
      throw new Error('Expected BitsPerSample to be an array or typed array.');
    }

    const sampleOffsets = [0];
    for (let i = 0; this.planarConfiguration === 1 && i < this.getSamplesPerPixel(); ++i) {
      sampleOffsets.push(sampleOffsets[i] + this.getSampleByteSize(i));
    }

    /** @type {Array<number>} */
    const srcSampleOffsets = [];
    /** @type {Array<(this: DataView, byteOffset: number, littleEndian: boolean) => number>} */
    const sampleReaders = [];
    for (let i = 0; i < samples.length; ++i) {
      srcSampleOffsets.push(this.planarConfiguration === 1 ? sampleOffsets[samples[i]] : 0);
      sampleReaders.push(this.getReaderForSample(samples[i]));
    }

    const promises = [];
    // normalizeArray writes unpacked samples little-endian, whatever the file's byte order.
    const littleEndian = this.littleEndian
      || needsNormalization(/** @type {1|2|3} */ (this.getSampleFormat()), this.getBitsPerSample());

    // Fast path, decided once per read: pixels whose samples all share one
    // byte-aligned stored type, read into an output array of exactly that type
    // (not merely the same width), in either byte order for 16 and 32 bits,
    // copy through typed-array views. Anything else, and any decoded block too
    // short for the window, takes the per-sample DataView loop below (which
    // throws on short blocks, as upstream).
    const bitsPerSample = this.fileDirectory.getValue('BitsPerSample') || [8];
    const sampleBits = bitsPerSample[0];
    const sampleBytes0 = this.getSampleByteSize(0);
    const normalized = needsNormalization(/** @type {1|2|3} */ (this.getSampleFormat(samples[0])), sampleBits);
    // normalizeArray writes unpacked samples in host byte order, whatever the file's byte order.
    const dataLittleEndian = normalized ? HOST_LITTLE_ENDIAN : littleEndian;
    const SourceArray = /** @type {any} */ (
      interleave ? valueArrays : /** @type {TypedArray[]} */ (valueArrays)[0]).constructor;
    const swapBytes = dataLittleEndian !== HOST_LITTLE_ENDIAN && (sampleBytes0 === 2 || sampleBytes0 === 4);
    const fastCopy = Array.from(bitsPerSample).every((b) => b === sampleBits)
      && samples.every((s) => this.getSampleFormat(s) === this.getSampleFormat(samples[0]))
      && SourceArray.BYTES_PER_ELEMENT === sampleBytes0
      && this.getArrayForSample(samples[0], 0).constructor === SourceArray
      && (dataLittleEndian === HOST_LITTLE_ENDIAN || sampleBytes0 === 1 || swapBytes);
    const ViewArray = swapBytes ? (sampleBytes0 === 2 ? Uint16Array : Uint32Array) : SourceArray;
    const dstView = (/** @type {TypedArray} */ a) => (
      swapBytes ? new ViewArray(a.buffer, a.byteOffset, a.length) : a
    );
    const samplesPerPixel = bitsPerSample.length;
    const n = samples.length;
    const wholePixels = fastCopy && this.planarConfiguration === 1 && interleave
      && n === samplesPerPixel && samples.every((s, i) => s === i);
    const planarRgb = fastCopy && this.planarConfiguration === 1 && !interleave && !swapBytes
      && n === 3 && samplesPerPixel === 3 && samples[0] === 0 && samples[1] === 1 && samples[2] === 2;

    /** @param {number} tx @param {number} ty */
    const tileBounds = (tx, ty) => {
      const blockHeight = this.getBlockHeight(ty);
      const firstLine = ty * tileHeight;
      const firstCol = tx * tileWidth;
      const y0 = Math.max(0, imageWindow[1] - firstLine);
      const x0 = Math.max(0, imageWindow[0] - firstCol);
      return {
        firstCol,
        y0,
        x0,
        ymax: Math.min(blockHeight, imageWindow[3] - firstLine, imageHeight - firstLine),
        xmax: Math.min(tileWidth, imageWindow[2] - firstCol, imageWidth - firstCol),
        dstX: x0 + firstCol - imageWindow[0],
        dy: firstLine - imageWindow[1],
      };
    };

    /** @param {ArrayBufferLike} buffer @param {ReturnType<typeof tileBounds>} b @param {number} pixelStride @param {number} siStart @param {number} siEnd */
    const copySlow = (buffer, b, pixelStride, siStart, siEnd) => {
      const dataView = new DataView(buffer);
      for (let si = siStart; si < siEnd; ++si) {
        const reader = sampleReaders[si];
        const sampleOffset = srcSampleOffsets[si];
        for (let y = b.y0; y < b.ymax; ++y) {
          for (let x = b.x0; x < b.xmax; ++x) {
            const pixelOffset = ((y * tileWidth) + x) * pixelStride;
            const value = reader.call(dataView, pixelOffset + sampleOffset, dataLittleEndian);
            if (interleave) {
              const windowCoordinate = ((y + b.dy) * windowWidth * n)
                + ((x + b.firstCol - imageWindow[0]) * n) + si;
              valueArrays[windowCoordinate] = value;
            } else {
              const windowCoordinate = ((y + b.dy) * windowWidth) + x + b.firstCol - imageWindow[0];
              /** @type {TypedArray} */ (valueArrays[si])[windowCoordinate] = value;
            }
          }
        }
      }
    };

    for (let yTile = minYTile; yTile < maxYTile; ++yTile) {
      for (let xTile = minXTile; xTile < maxXTile; ++xTile) {
        if (this.planarConfiguration === 1) {
          const promise = this.getTileOrStrip(xTile, yTile, 0, poolOrDecoder, signal).then((tile) => {
            const buffer = tile.data;
            const b = tileBounds(tile.x, tile.y);
            const src = fastCopy
              ? new ViewArray(buffer, 0, Math.floor(buffer.byteLength / ViewArray.BYTES_PER_ELEMENT))
              : null;
            if (src && src.length >= (((b.ymax - 1) * tileWidth) + b.xmax) * samplesPerPixel) {
              const count = b.xmax - b.x0;
              if (wholePixels) {
                const dst = dstView(/** @type {TypedArray} */ (valueArrays));
                const rowCount = count * samplesPerPixel;
                for (let y = b.y0; y < b.ymax; ++y) {
                  const srcRow = ((y * tileWidth) + b.x0) * samplesPerPixel;
                  const dstRow = (((y + b.dy) * windowWidth) + b.dstX) * samplesPerPixel;
                  if (swapBytes) {
                    copySwapped(dst, dstRow, 1, src, srcRow, 1, rowCount);
                  } else {
                    dst.set(src.subarray(srcRow, srcRow + rowCount), dstRow);
                  }
                }
              } else if (planarRgb) {
                const [r, g, bl] = /** @type {TypedArray[]} */ (valueArrays);
                for (let y = b.y0; y < b.ymax; ++y) {
                  let i = ((y * tileWidth) + b.x0) * 3;
                  let j = ((y + b.dy) * windowWidth) + b.dstX;
                  const jEnd = j + count;
                  for (; j < jEnd; ++j, i += 3) {
                    r[j] = src[i];
                    g[j] = src[i + 1];
                    bl[j] = src[i + 2];
                  }
                }
              } else if (!interleave) {
                const dsts = /** @type {TypedArray[]} */ (valueArrays).map(dstView);
                for (let y = b.y0; y < b.ymax; ++y) {
                  const srcRow = ((y * tileWidth) + b.x0) * samplesPerPixel;
                  const dstRow = ((y + b.dy) * windowWidth) + b.dstX;
                  for (let si = 0; si < n; ++si) {
                    const dst = dsts[si];
                    if (swapBytes) {
                      copySwapped(dst, dstRow, 1, src, srcRow + samples[si], samplesPerPixel, count);
                    } else {
                      for (let k = 0, i = srcRow + samples[si]; k < count; ++k, i += samplesPerPixel) {
                        dst[dstRow + k] = src[i];
                      }
                    }
                  }
                }
              } else {
                const dst = dstView(/** @type {TypedArray} */ (valueArrays));
                for (let y = b.y0; y < b.ymax; ++y) {
                  const srcRow = ((y * tileWidth) + b.x0) * samplesPerPixel;
                  const dstRow = (((y + b.dy) * windowWidth) + b.dstX) * n;
                  for (let si = 0; si < n; ++si) {
                    if (swapBytes) {
                      copySwapped(dst, dstRow + si, n, src, srcRow + samples[si], samplesPerPixel, count);
                    } else {
                      for (let k = 0, i = srcRow + samples[si], j = dstRow + si; k < count; ++k, i += samplesPerPixel, j += n) {
                        dst[j] = src[i];
                      }
                    }
                  }
                }
              }
              return;
            }
            copySlow(buffer, b, bytesPerPixel, 0, n);
          });
          promises.push(promise);
        } else {
          for (let sampleIndex = 0; sampleIndex < n; ++sampleIndex) {
            const si = sampleIndex;
            const sample = samples[sampleIndex];
            const sampleBytes = this.getSampleByteSize(sample);
            const promise = this.getTileOrStrip(xTile, yTile, sample, poolOrDecoder, signal).then((tile) => {
              const buffer = tile.data;
              const b = tileBounds(tile.x, tile.y);
              const src = fastCopy
                ? new ViewArray(buffer, 0, Math.floor(buffer.byteLength / ViewArray.BYTES_PER_ELEMENT))
                : null;
              if (src && src.length >= ((b.ymax - 1) * tileWidth) + b.xmax) {
                const dst = dstView(interleave ? /** @type {TypedArray} */ (valueArrays) : /** @type {TypedArray[]} */ (valueArrays)[si]);
                const count = b.xmax - b.x0;
                if (!interleave || n === 1) {
                  for (let y = b.y0; y < b.ymax; ++y) {
                    const srcRow = (y * tileWidth) + b.x0;
                    const dstRow = ((y + b.dy) * windowWidth) + b.dstX;
                    if (swapBytes) {
                      copySwapped(dst, dstRow, 1, src, srcRow, 1, count);
                    } else {
                      dst.set(src.subarray(srcRow, srcRow + count), dstRow);
                    }
                  }
                } else {
                  for (let y = b.y0; y < b.ymax; ++y) {
                    const srcRow = (y * tileWidth) + b.x0;
                    const dstRow = (((y + b.dy) * windowWidth) + b.dstX) * n;
                    if (swapBytes) {
                      copySwapped(dst, dstRow + si, n, src, srcRow, 1, count);
                    } else {
                      for (let k = 0, j = dstRow + si; k < count; ++k, j += n) {
                        dst[j] = src[srcRow + k];
                      }
                    }
                  }
                }
                return;
              }
              copySlow(buffer, b, sampleBytes, si, si + 1);
            });
            promises.push(promise);
          }
        }
      }
    }
    await Promise.all(promises);

    if ((width && (imageWindow[2] - imageWindow[0]) !== width)
        || (height && (imageWindow[3] - imageWindow[1]) !== height)) {
      let resampled;
      if (interleave) {
        resampled = resampleInterleaved(
          /** @type {TypedArray} */ (valueArrays),
          imageWindow[2] - imageWindow[0],
          imageWindow[3] - imageWindow[1],
          /** @type {number} */ (width), /** @type {number} */ (height),
          samples.length,
          resampleMethod,
        );
      } else {
        resampled = resample(
          /** @type {TypedArray[]} */ (valueArrays),
          imageWindow[2] - imageWindow[0],
          imageWindow[3] - imageWindow[1],
          /** @type {number} */ (width), /** @type {number} */ (height),
          resampleMethod,
        );
      }

      const resampledWithDimensions = /** @type {ReadRasterResult} */ (resampled);
      resampledWithDimensions.width = width ?? imageWindow[2] - imageWindow[0];
      resampledWithDimensions.height = height ?? imageWindow[3] - imageWindow[1];
      return resampledWithDimensions;
    }

    const valueArraysWithDimensions = /** @type {ReadRasterResult} */ (valueArrays);

    valueArraysWithDimensions.width = width || imageWindow[2] - imageWindow[0];
    valueArraysWithDimensions.height = height || imageWindow[3] - imageWindow[1];

    return valueArraysWithDimensions;
  }

  /**
   * @overload
   * @param {ReadRastersOptions & {interleave: true}} options optional parameters
   * @returns {Promise<import("./geotiff.js").TypedArrayWithDimensions>} the decoded arrays as a promise
   */

  /**
   * @overload
   * @param {ReadRastersOptions & {interleave: false}} options optional parameters
   * @returns {Promise<import("./geotiff.js").TypedArrayArrayWithDimensions>} the decoded arrays as a promise
   */

  /**
   * @overload
   * @param {ReadRastersOptions & {interleave: boolean}} options optional parameters
   * @returns {Promise<ReadRasterResult>} the decoded arrays as a promise
   */

  /**
   * @overload
   * @param {ReadRastersOptions} [options={}] optional parameters
   * @returns {Promise<import("./geotiff.js").TypedArrayArrayWithDimensions>} the decoded arrays as a promise
   */

  /**
   * Reads raster data from the image. This function reads all selected samples
   * into separate arrays of the correct type for that sample or into a single
   * combined array when `interleave` is set. When provided, only a subset
   * of the raster is read for each sample.
   *
   * @param {ReadRastersOptions} [options={}] optional parameters
   * @returns {Promise<ReadRasterResult>} the decoded arrays as a promise
   */
  async readRasters(options = {}) {
    const {
      window: wnd, samples = [], pool = null,
      width, height, resampleMethod, fillValue, signal,
    } = options;
    const interleave = 'interleave' in options && options.interleave;
    const imageWindow = wnd || [0, 0, this.getWidth(), this.getHeight()];

    // check parameters
    if (imageWindow[0] > imageWindow[2] || imageWindow[1] > imageWindow[3]) {
      throw new Error('Invalid subsets');
    }

    const imageWindowWidth = imageWindow[2] - imageWindow[0];
    const imageWindowHeight = imageWindow[3] - imageWindow[1];
    const numPixels = imageWindowWidth * imageWindowHeight;
    const samplesPerPixel = this.getSamplesPerPixel();

    if (!samples || !samples.length) {
      for (let i = 0; i < samplesPerPixel; ++i) {
        samples.push(i);
      }
    } else {
      for (let i = 0; i < samples.length; ++i) {
        if (samples[i] >= samplesPerPixel) {
          return Promise.reject(new RangeError(`Invalid sample index '${samples[i]}'.`));
        }
      }
    }
    const compression = this.fileDirectory.getValue('Compression') || 1;
    const decoderParameters = await getDecoderParameters(compression, this.fileDirectory);
    decoderParameters.littleEndian = this.littleEndian;
    const poolOrDecoder = pool
      ? pool.bindParameters(compression, decoderParameters)
      : await getDecoder(compression, decoderParameters);

    // Zero-copy single-tile fast path: when not caching decoded tiles, a single
    // uncropped tile whose samples match the output typed array directly wraps
    // the decoded ArrayBuffer instead of allocating and copying valueArrays.
    const tileWidth = this.getTileWidth();
    const tileHeight = this.getTileHeight();
    const imageWidth = this.getWidth();
    const imageHeight = this.getHeight();
    const noResample = (!width || width === imageWindowWidth) && (!height || height === imageWindowHeight);
    if (this.tiles === null && noResample
      && imageWindow[0] >= 0 && imageWindow[1] >= 0
      && imageWindow[2] <= imageWidth && imageWindow[3] <= imageHeight
      && imageWindow[0] % tileWidth === 0 && imageWindow[1] % tileHeight === 0
      && imageWindowWidth === tileWidth) {
      const tx = imageWindow[0] / tileWidth;
      const ty = imageWindow[1] / tileHeight;
      if (imageWindowHeight > 0 && imageWindowHeight === this.getBlockHeight(ty)) {
        const bitsPerSample = this.fileDirectory.getValue('BitsPerSample') || [8];
        const sampleBits = bitsPerSample[0];
        const sampleFormat = /** @type {1|2|3} */ (this.getSampleFormat(samples[0]));
        const SourceArray = /** @type {any} */ (this.getArrayForSample(samples[0], 0).constructor);
        const { littleEndian } = this;
        const swapBytes = littleEndian !== HOST_LITTLE_ENDIAN && (sampleBits === 16 || sampleBits === 32);
        const uniform = Array.from(bitsPerSample).every((b) => b === sampleBits)
          && samples.every((s) => this.getSampleFormat(s) === sampleFormat)
          && SourceArray.BYTES_PER_ELEMENT * 8 === sampleBits
          && (littleEndian === HOST_LITTLE_ENDIAN || sampleBits === 8 || swapBytes);
        const direct = this.planarConfiguration === 2
          ? !interleave && samples.length === 1
          : (interleave || samples.length === 1) && samples.length === samplesPerPixel && samples.every((s, i) => s === i);
        if (uniform && direct) {
          const tile = await this.getTileOrStrip(tx, ty, samples[0], poolOrDecoder, signal);
          const expectedElems = numPixels * samples.length;
          const expectedBytes = expectedElems * SourceArray.BYTES_PER_ELEMENT;
          if (tile.data.byteLength < expectedBytes) {
            throw new RangeError('Decoded tile is shorter than its pixels');
          }
          // Only the core's buffers are known to be ours: raw data may be the source's, and a registered
          // decoder may keep its own. Padding past the pixels is cut, not kept alive by the view.
          const data = /** @type {ArrayBuffer} */ (
            wasmModuleFor(compression) && tile.data.byteLength === expectedBytes
              ? tile.data : tile.data.slice(0, expectedBytes));
          if (swapBytes) {
            const ViewArray = sampleBits === 16 ? Uint16Array : Uint32Array;
            const view = new ViewArray(data);
            copySwapped(view, 0, 1, view, 0, 1, expectedElems);
          }
          const arr = new SourceArray(data);
          /** @type {ReadRasterResult} */
          const out = interleave ? arr : [arr];
          out.width = imageWindowWidth;
          out.height = imageWindowHeight;
          return out;
        }
      }
    }

    /** @type {TypedArray|TypedArray[]} */
    let valueArrays;
    if (interleave) {
      const { fileDirectory } = this;
      const sampleFormat = fileDirectory.getValue('SampleFormat');
      const format = sampleFormat
        ? Math.max.apply(null, Array.from(sampleFormat)) : 1;
      if (format !== 1 && format !== 2 && format !== 3) {
        throw new Error('Unsupported sample format for interleaved data. Must be 1, 2, or 3.');
      }
      const bitsPerSample_ = fileDirectory.getValue('BitsPerSample');
      const bitsPerSample = bitsPerSample_
        ? Math.max.apply(null, Array.from(bitsPerSample_)) : 8;
      valueArrays = arrayForType(format, bitsPerSample, numPixels * samples.length);
      if (fillValue) {
        if (Array.isArray(fillValue)) {
          throw new Error('When reading interleaved data, fillValue must be a single number.');
        }
        valueArrays.fill(fillValue);
      }
    } else {
      valueArrays = [];
      for (let i = 0; i < samples.length; ++i) {
        const valueArray = this.getArrayForSample(samples[i], numPixels);
        if (Array.isArray(fillValue) && i < fillValue.length) {
          valueArray.fill(fillValue[i]);
        } else if (fillValue && !Array.isArray(fillValue)) {
          valueArray.fill(fillValue);
        }
        valueArrays.push(valueArray);
      }
    }

    const result = await this._readRaster(
      imageWindow, samples, valueArrays, interleave, poolOrDecoder, width, height, resampleMethod, signal,
    );
    return result;
  }

  /**
   * @overload
   * @param {ReadRGBOptions & {interleave: true}} options optional parameters
   * @returns {Promise<import("./geotiff.js").TypedArrayWithDimensions>} the RGB array as a Promise
   */

  /**
   * @overload
   * @param {ReadRGBOptions & {interleave: false}} options optional parameters
   * @returns {Promise<import("./geotiff.js").TypedArrayArrayWithDimensions>} the RGB array as a Promise
   */

  /**
   * @overload
   * @param {ReadRGBOptions & {interleave: boolean}} options optional parameters
   * @returns {Promise<ReadRasterResult>} the RGB array as a Promise
   */

  /**
   * @overload
   * @param {ReadRGBOptions} [options={}] optional parameters
   * @returns {Promise<import("./geotiff.js").TypedArrayArrayWithDimensions>} the RGB array as a Promise
   */

  /**
   * Reads raster data from the image as RGB.
   * Colorspaces other than RGB will be transformed to RGB, color maps expanded.
   * When no other method is applicable, the first sample is used to produce a
   * grayscale image.
   * When provided, only a subset of the raster is read for each sample.
   *
   * @param {ReadRGBOptions} [options] optional parameters
   * @returns {Promise<ReadRasterResult>} the RGB array as a Promise
   */
  async readRGB(options = {}) {
    const { window, pool = null, width, height,
      resampleMethod, enableAlpha = false, signal } = options;
    const interleave = ('interleave' in options && options.interleave) ?? false;
    const imageWindow = window || [0, 0, this.getWidth(), this.getHeight()];

    // check parameters
    if (imageWindow[0] > imageWindow[2] || imageWindow[1] > imageWindow[3]) {
      throw new Error('Invalid subsets');
    }

    const pi = this.fileDirectory.getValue('PhotometricInterpretation');
    // The JPEG decoder returns RGB, as registered JPEG 2000 decoders must (README).
    const ycbcrAsRgb = pi === photometricInterpretations.YCbCr
      && [7, 33003, 33005, 34712].includes(Number(this.fileDirectory.getValue('Compression')));

    if (pi === photometricInterpretations.RGB || ycbcrAsRgb) {
      let s = [0, 1, 2];
      if (pi === photometricInterpretations.RGB) {
        const extraSamples = this.fileDirectory.getValue('ExtraSamples');
        if (extraSamples && extraSamples[0] !== ExtraSamplesValues.Unspecified && enableAlpha) {
          s = [];
          const bitsPerSample = this.fileDirectory.getValue('BitsPerSample') || [];
          for (let i = 0; i < bitsPerSample.length; i += 1) {
            s.push(i);
          }
        }
      }
      return this.readRasters({
        window,
        interleave,
        samples: s,
        pool,
        width,
        height,
        resampleMethod,
        signal,
      });
    }

    let samples;
    switch (pi) {
      case photometricInterpretations.WhiteIsZero:
      case photometricInterpretations.BlackIsZero:
      case photometricInterpretations.Palette:
        samples = [0];
        break;
      case photometricInterpretations.CMYK:
        samples = [0, 1, 2, 3];
        break;
      case photometricInterpretations.YCbCr:
      case photometricInterpretations.CIELab:
        samples = [0, 1, 2];
        break;
      default:
        throw new Error('Invalid or unsupported photometric interpretation.');
    }

    const subOptions = {
      window: imageWindow,
      /** @type {true} */
      interleave: true,
      samples,
      pool,
      width,
      height,
      resampleMethod,
      signal,
    };
    const { fileDirectory } = this;
    const raster = await this.readRasters(subOptions);

    const max = 2 ** this.getBitsPerSample(0);
    let data;
    switch (pi) {
      case photometricInterpretations.WhiteIsZero:
        data = fromWhiteIsZero(raster, max);
        break;
      case photometricInterpretations.BlackIsZero:
        data = fromBlackIsZero(raster, max);
        break;
      case photometricInterpretations.Palette:
        data = fromPalette(raster, /** @type {Uint16Array} */ (await fileDirectory.loadValue('ColorMap')));
        break;
      case photometricInterpretations.CMYK:
        data = fromCMYK(raster);
        break;
      case photometricInterpretations.YCbCr:
        data = fromYCbCr(raster);
        break;
      case photometricInterpretations.CIELab:
        data = fromCIELab(raster);
        break;
      default:
        throw new Error('Unsupported photometric interpretation.');
    }

    // if non-interleaved data is requested, we must split the channels
    // into their respective arrays
    if (!interleave) {
      const red = new Uint8Array(data.length / 3);
      const green = new Uint8Array(data.length / 3);
      const blue = new Uint8Array(data.length / 3);
      for (let i = 0, j = 0; i < data.length; i += 3, ++j) {
        red[j] = data[i];
        green[j] = data[i + 1];
        blue[j] = data[i + 2];
      }
      data = [red, green, blue];
    }

    const dataWithDimensions = /** @type {import("./geotiff.js").ReadRasterResult} */ (data);

    dataWithDimensions.width = raster.width;
    dataWithDimensions.height = raster.height;
    return dataWithDimensions;
  }

  /**
   * Reads a window as pixels to show, not to measure. A whole, uncached tile of
   * opaque 8-bit JPEG is decoded in the pool's worker, which returns it as an
   * ImageBitmap (owned and closed by the caller), or as RGBA or RGB bytes. Anything
   * else is `readRGB` interleaved with alpha: infer its samples per pixel from
   * the length.
   *
   * @param {Object} options
   * @param {Array<number>} options.window
   * @param {import('./geotiff.js').Pool|null} [options.pool]
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<ImageBitmap|import('./geotiff.js').TypedArray>}
   */
  async readRGBForDisplay({ window, pool = null, signal }) {
    const [x0, y0, x1, y1] = window;
    const width = this.getTileWidth();
    const height = this.getTileHeight();
    const { fileDirectory } = this;
    const pi = fileDirectory.getValue('PhotometricInterpretation');
    const bits = fileDirectory.getValue('BitsPerSample') || [];
    // Only this package's own JPEG decoder, in its own worker, takes display jobs.
    const wholeJpegTile = pool?.postsCore && pool.workerWrappers && wasmModuleFor(7) && fileDirectory.getValue('Compression') === 7
      && this.isTiled && this.tiles === null && this.planarConfiguration === 1
      && (pi === photometricInterpretations.RGB || pi === photometricInterpretations.YCbCr)
      && bits.length === 3 && Array.from(bits).every((b) => b === 8)
      && this.getSampleFormat() === 1
      && x0 >= 0 && y0 >= 0 && x0 % width === 0 && y0 % height === 0
      && x1 - x0 === width && y1 - y0 === height
      && x1 <= this.getWidth() && y1 <= this.getHeight();
    const parameters = wholeJpegTile && await getDecoderParameters(7, fileDirectory);
    if (!pool || !parameters || parameters.predictor !== 1) {
      return this.readRGB({ window, pool, signal, interleave: true, enableAlpha: true });
    }
    // getTileOrStrip passes the result through untouched, but is typed for bytes.
    const worker = /** @type {DecoderWorker} */ (pool.bindParameters(7, parameters, true));
    const tile = await this.getTileOrStrip(x0 / width, y0 / height, 0, worker, signal);
    const data = /** @type {ArrayBuffer|ImageBitmap} */ (/** @type {unknown} */ (tile.data));
    if (!('byteLength' in data)) {
      return data;
    }
    const pixels = width * height;
    if (data.byteLength !== pixels * 4 && data.byteLength !== pixels * 3) {
      throw new RangeError(`JPEG tile of ${data.byteLength} bytes does not fill ${width}x${height} pixels`);
    }
    return new Uint8Array(data);
  }

  /**
   * Returns an array of tiepoints.
   * @returns {Promise<Array<{i: number, j: number, k: number, x: number, y: number, z: number}>>} the tiepoints
   */
  async getTiePoints() {
    if (!this.fileDirectory.hasTag('ModelTiepoint')) {
      return [];
    }
    const modelTiePoint = await this.fileDirectory.loadValue('ModelTiepoint');
    if (typeof modelTiePoint !== 'object') {
      throw new Error('Expected ModelTiepoint to be an array or typed array.');
    }

    const tiePoints = [];
    for (let i = 0; i < modelTiePoint.length; i += 6) {
      tiePoints.push({
        i: modelTiePoint[i],
        j: modelTiePoint[i + 1],
        k: modelTiePoint[i + 2],
        x: modelTiePoint[i + 3],
        y: modelTiePoint[i + 4],
        z: modelTiePoint[i + 5],
      });
    }
    return tiePoints;
  }

  /**
   * Returns the parsed GDAL metadata items.
   *
   * If sample is passed to null, dataset-level metadata will be returned.
   * Otherwise only metadata specific to the provided sample will be returned.
   *
   * @param {number|null} [sample=null] The sample index.
   * @returns {Promise<Record<string, unknown>|null>} The GDAL metadata items
   */
  async getGDALMetadata(sample = null) {
    /** @type {Record<string, unknown>} */
    const metadata = {};
    if (!this.fileDirectory.hasTag('GDAL_METADATA')) {
      return null;
    }
    const string = await this.fileDirectory.loadValue('GDAL_METADATA');

    /** @type {Array<{inner: unknown}>} */
    let items = findTagsByName(string, 'Item');

    if (sample === null) {
      items = items.filter((item) => getAttribute(item, 'sample') === undefined);
    } else {
      items = items.filter((item) => Number(getAttribute(item, 'sample')) === sample);
    }

    for (let i = 0; i < items.length; ++i) {
      const item = items[i];
      metadata[getAttribute(item, 'name')] = item.inner;
    }
    return metadata;
  }

  /**
   * Returns the GDAL nodata value
   * @returns {number|null}
   */
  getGDALNoData() {
    const string = this.fileDirectory.hasTag('GDAL_NODATA') && this.fileDirectory.getValue('GDAL_NODATA');
    if (!string) {
      return null;
    }
    // GDAL writes infinities as 'inf' and '-inf'.
    return Number(string.substring(0, string.length - 1).replace(/inf$/i, 'Infinity'));
  }

  /**
   * Returns the image origin as a XYZ-vector. When the image has no affine
   * transformation, then an exception is thrown.
   * @returns {Array<number>} The origin as a vector
   */
  getOrigin() {
    const tiePoints = this.fileDirectory.getValue('ModelTiepoint');
    const modelTransformation = this.fileDirectory.getValue('ModelTransformation');
    if (tiePoints && tiePoints.length === 6) {
      return [
        tiePoints[3],
        tiePoints[4],
        tiePoints[5],
      ];
    }
    if (modelTransformation) {
      return [
        modelTransformation[3],
        modelTransformation[7],
        modelTransformation[11],
      ];
    }
    throw new Error('The image does not have an affine transformation.');
  }

  /**
   * Returns the image resolution as a XYZ-vector. When the image has no affine
   * transformation, then an exception is thrown.
   * @param {GeoTIFFImage|null} [referenceImage=null] A reference image to calculate the resolution from
   *                                             in cases when the current image does not have the
   *                                             required tags on its own.
   * @returns {Array<number>} The resolution as a vector
   */
  getResolution(referenceImage = null) {
    const modelPixelScale = this.fileDirectory.getValue('ModelPixelScale');
    const modelTransformation = this.fileDirectory.getValue('ModelTransformation');

    if (modelPixelScale) {
      return [
        modelPixelScale[0],
        -modelPixelScale[1],
        modelPixelScale[2],
      ];
    }
    if (modelTransformation) {
      if (modelTransformation[1] === 0 && modelTransformation[4] === 0) {
        return [
          modelTransformation[0],
          -modelTransformation[5],
          modelTransformation[10],
        ];
      }
      return [
        Math.sqrt((modelTransformation[0] * modelTransformation[0])
          + (modelTransformation[4] * modelTransformation[4])),
        -Math.sqrt((modelTransformation[1] * modelTransformation[1])
          + (modelTransformation[5] * modelTransformation[5])),
        modelTransformation[10]];
    }

    if (referenceImage) {
      const [refResX, refResY, refResZ] = referenceImage.getResolution();
      return [
        refResX * referenceImage.getWidth() / this.getWidth(),
        refResY * referenceImage.getHeight() / this.getHeight(),
        refResZ * referenceImage.getWidth() / this.getWidth(),
      ];
    }

    throw new Error('The image does not have an affine transformation.');
  }

  /**
   * Returns whether or not the pixels of the image depict an area (or point).
   * @returns {Boolean} Whether the pixels are a point
   */
  pixelIsArea() {
    return this.getGeoKeys()?.GTRasterTypeGeoKey === 1;
  }

  /**
   * Returns the image bounding box as an array of 4 values: min-x, min-y,
   * max-x and max-y. When the image has no affine transformation, then an
   * exception is thrown.
   * @param {boolean} [tilegrid=false] If true return extent for a tilegrid
   *                                   without adjustment for ModelTransformation.
   * @returns {Array<number>} The bounding box
   */
  getBoundingBox(tilegrid = false) {
    const height = this.getHeight();
    const width = this.getWidth();

    const modelTransformation = this.fileDirectory.getValue('ModelTransformation');
    if (modelTransformation && !tilegrid) {
      const [a, b,, d, e, f,, h] = modelTransformation;

      const corners = [
        [0, 0],
        [0, height],
        [width, 0],
        [width, height],
      ];

      const projected = corners.map(([I, J]) => [
        d + (a * I) + (b * J),
        h + (e * I) + (f * J),
      ]);

      const xs = projected.map((pt) => pt[0]);
      const ys = projected.map((pt) => pt[1]);

      return [
        Math.min(...xs),
        Math.min(...ys),
        Math.max(...xs),
        Math.max(...ys),
      ];
    } else {
      const origin = this.getOrigin();
      const resolution = this.getResolution();

      const x1 = origin[0];
      const y1 = origin[1];

      const x2 = x1 + (resolution[0] * width);
      const y2 = y1 + (resolution[1] * height);

      return [
        Math.min(x1, x2),
        Math.min(y1, y2),
        Math.max(x1, x2),
        Math.max(y1, y2),
      ];
    }
  }
}

export default GeoTIFFImage;
