// Core codec checks on the small checked-in fixtures in test/core
// (scripts/make-core-fixtures.sh). test/data (upstream's ~380 MB set) stays
// for upstream's suite and benchmarks.
import { expect } from 'chai';
import { readFileSync } from 'fs';
import { fromArrayBuffer, setLogger } from '../dist-module/geotiff.js';

const [W, H] = [47, 59]; // primes: every tile, strip, MCU and 1-bit row ends partially

const open = async (name) => {
  const b = readFileSync(`test/core/${name}.tif`);
  return (await fromArrayBuffer(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))).getImage(0);
};
const raster = async (name) => (await open(name)).readRasters({ interleave: true });

function maxDiff(a, b) {
  expect(a.length).to.equal(b.length);
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

const LOSSLESS = {
  rgb: ['zip', 'lzw', 'packbits', 'zip_pred', 'zip_pred_tiled', 'lerc'],
  gray: ['zip', 'lzw', 'packbits', 'zip_pred', 'lzw_pred', 'zip_pred_tiled', 'lerc'],
  bw: ['zip', 'lzw', 'packbits'],
  rgba: ['zip', 'lzw', 'packbits', 'zip_pred', 'zip_pred_tiled'],
};
// Sample types: predictor 2 for integers, floating-point predictor 3 for floats.
for (const base of ['u16', 'i16', 'u32', 'f32', 'f64']) {
  LOSSLESS[base] = ['zip_pred', 'zip_pred_tiled'];
}
const TYPES = { u16: Uint16Array, i16: Int16Array, u32: Uint32Array, f32: Float32Array, f64: Float64Array };
// Big-endian files with predictors 2 and 3, through the Rust (zip) and JS (zstd) paths.
LOSSLESS.u16.push('be_zip_pred', 'be_zstd_pred');
LOSSLESS.f32.push('be_zip_pred', 'be_zstd_pred');

describe('core fixtures: lossless codecs match uncompressed', () => {
  for (const [base, codecs] of Object.entries(LOSSLESS)) {
    for (const codec of codecs) {
      it(`${base}_${codec}`, async () => {
        const want = await raster(base);
        const got = await raster(`${base}_${codec}`);
        expect(got.constructor).to.equal(TYPES[base] ?? want.constructor);
        expect([got.width, got.height]).to.deep.equal([W, H]);
        expect(maxDiff(got, want)).to.equal(0);
      });
    }
  }
});

// Regression bounds vs libjpeg-turbo: 1, or 4 for 2x2-subsampled YCbCr, where
// zune-jpeg's chroma upsampling rounds differently. Acceptance policy (owner,
// 2026-11-08): no further from libjpeg-turbo than upstream (bench/jpeg-corpus.mjs).
const JPEG = {
  rgb_jpeg_rgb: 1, rgb_jpeg_rgb_tiled: 1, rgb_jpeg_bigtile: 1, rgb_jpeg_ycbcr: 4, rgb_jpeg_ycbcr_tiled: 4, gray_jpeg: 1,
  rgba_jpeg: 1,
};

describe('core fixtures: JPEG vs libjpeg-turbo, in the WASM core', () => {
  const warnings = [];
  before(() => setLogger({ warn: (...args) => warnings.push(args.join(' ')) }));
  after(() => setLogger());

  for (const [name, bound] of Object.entries(JPEG)) {
    it(name, async () => {
      const image = await open(name);
      const got = await image.readRGB({ interleave: true, enableAlpha: true });
      const ref = await raster(`ref/${name}`);
      const want = ref.length === got.length ? ref : Uint8Array.from(got, (_, i) => ref[Math.floor(i / 3)]);
      expect(maxDiff(got, want)).to.be.at.most(bound);
      expect(warnings).to.deep.equal([]);
    });
  }
});

describe('core fixtures: readRGB', () => {
  it('expands 1-bit gray to RGB', async () => {
    const rgb = await (await open('bw_packbits')).readRGB({ interleave: true });
    expect(rgb.length).to.equal(W * H * 3);
    expect(new Set(rgb)).to.deep.equal(new Set([0, 255]));
  });

  it('keeps alpha with enableAlpha', async () => {
    for (const name of ['rgba_zip', 'rgba_assoc']) {
      const rgba = await (await open(name)).readRGB({ interleave: true, enableAlpha: true });
      expect(rgba.length).to.equal(W * H * 4);
      const alpha = rgba.filter((_, i) => i % 4 === 3);
      expect(Math.min(...alpha)).to.equal(0);
      expect(Math.max(...alpha)).to.equal(255);
    }
  });
});

describe('core fixtures: lossless codecs reject bombs and garbage', () => {
  const params = { tileWidth: 4, tileHeight: 4, predictor: 1, bitsPerSample: [8], planarConfiguration: 1 };
  const decode = async (compression, bytes, extra = {}) => {
    const { getDecoder } = await import('../dist-module/compression/index.js');
    return (await getDecoder(compression, { ...params, ...extra })).decode(bytes.slice().buffer);
  };

  it('caps a deflate bomb at the tile size', async () => {
    const { deflateSync } = await import('zlib');
    const bomb = new Uint8Array(deflateSync(new Uint8Array(10_000_000)));
    expect((await decode(8, bomb)).byteLength).to.equal(16);
  });

  it('caps PackBits runs at the tile size', async () => {
    expect((await decode(32773, new Uint8Array([0x81, 7, 0x81, 7, 0x81, 7]))).byteLength).to.equal(16);
  });

  it('throws on garbage and keeps decoding afterwards', async () => {
    for (const compression of [5, 8]) {
      let error;
      try {
        await decode(compression, new Uint8Array([0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]));
      } catch (e) {
        error = e;
      }
      expect(error, `compression ${compression}`).to.be.an('error');
    }
    const lzw = readFileSync('test/core/gray_lzw.tif');
    expect(await raster('gray_lzw')).to.have.lengthOf(W * H);
    expect(lzw.length).to.be.above(0);
  });

  it('keeps upstream errors for unsupported predictor layouts', async () => {
    let error;
    try {
      await decode(8, new Uint8Array([0x78, 0x9C, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]), { predictor: 2, bitsPerSample: [8, 16] });
    } catch (e) {
      error = e;
    }
    expect(error?.message).to.match(/same size/);
  });
});

// Minimal TIFF, one uncompressed strip or tile, for layouts the
// fixture tools cannot write. Values longer than 4 bytes go after the IFD.
function makeTiff({ width, height, bits, formats, data, tile, byteCount, compression = 1, photometric, strips, littleEndian = true, omit }) {
  const spp = bits.length;
  const payload = strips ? Buffer.concat(strips) : data;
  const stripCounts = strips ? strips.map((s) => s.length) : [byteCount ?? data.length];
  const entries = [
    [256, 3, [width]], [257, 3, [height]], [258, 3, bits], [259, 3, [compression]], [262, 3, [photometric ?? (spp >= 3 ? 2 : 1)]],
    [277, 3, [spp]], [284, 3, [strips ? 2 : 1]], [339, 3, formats],
    ...(tile ? [[322, 3, [tile]], [323, 3, [tile]], [324, 4, [0]], [325, 4, [byteCount ?? data.length]]]
      : [[273, 4, stripCounts.map(() => 0)], [278, 3, [height]], [279, 4, stripCounts]]),
  ].filter(([tag]) => tag !== omit).sort((a, b) => a[0] - b[0]);
  const ifdSize = 2 + (12 * entries.length) + 4;
  const extra = entries.filter(([, type, v]) => v.length * (type === 3 ? 2 : 4) > 4);
  const extraSize = extra.reduce((n, [, type, v]) => n + (v.length * (type === 3 ? 2 : 4)), 0);
  const dataStart = 8 + ifdSize + extraSize;
  const buf = new ArrayBuffer(dataStart + payload.length);
  const dv = new DataView(buf);
  dv.setUint16(0, littleEndian ? 0x4949 : 0x4D4D);
  dv.setUint16(2, 42, littleEndian);
  dv.setUint32(4, 8, littleEndian);
  dv.setUint16(8, entries.length, littleEndian);
  let extraAt = 8 + ifdSize;
  entries.forEach(([tag, type, v], i) => {
    let values = v;
    if (tag === 273 || tag === 324) {
      let off = dataStart;
      values = stripCounts.map((n) => { const cur = off; off += n; return cur; });
    }
    const o = 10 + (i * 12);
    const size = type === 3 ? 2 : 4;
    dv.setUint16(o, tag, littleEndian);
    dv.setUint16(o + 2, type, littleEndian);
    dv.setUint32(o + 4, values.length, littleEndian);
    let at = o + 8;
    if (values.length * size > 4) {
      dv.setUint32(at, extraAt, littleEndian);
      at = extraAt;
      extraAt += values.length * size;
    }
    values.forEach((x, k) => (size === 2 ? dv.setUint16(at + (k * 2), x, littleEndian) : dv.setUint32(at + (k * 4), x, littleEndian)));
  });
  new Uint8Array(buf, dataStart).set(payload);
  return fromArrayBuffer(buf);
}

describe('core: packed samples', () => {
  it('unpacks 12-bit RGB alike in both byte orders', async () => {
    for (const littleEndian of [true, false]) {
      const image = await (await makeTiff({ width: 2, height: 1, bits: [12, 12, 12], formats: [1, 1, 1], data: [0x3E, 0x8F, 0xFF, 0x00, 0x10, 0x02, 0x00, 0x30, 0x04], littleEndian })).getImage(0);
      expect(Array.from(await image.readRasters({ interleave: true }))).to.deep.equal([1000, 4095, 1, 2, 3, 4]);
    }
  });

  it('reads 20-, 24- and 30-bit integers as GDAL writes them', async () => {
    // Strips of `gdal_create -outsize 4 1 -ot UInt32 -burn 66051 -co NBITS= -co ENDIANNESS=` (GDAL 3.13.3).
    for (const [bits, hex, bigEndianHex = hex] of [
      [20, '10203102031020310203'],
      [24, '010203010203010203010203', '030201030201030201030201'],
      [30, '0004080c00102030004080c0010203'],
    ]) {
      for (const littleEndian of [true, false]) {
        const data = Buffer.from(littleEndian ? hex : bigEndianHex, 'hex');
        const image = await (await makeTiff({ width: 4, height: 1, bits: [bits], formats: [1], data, littleEndian })).getImage(0);
        expect(Array.from(await image.readRasters({ interleave: true }))).to.deep.equal([66051, 66051, 66051, 66051]);
      }
    }
  });

  it('fills empty tiles with nodata in the file byte order', async () => {
    for (const littleEndian of [true, false]) {
      for (const [bits, format, noData, want = noData] of [
        [8, 1, 1.75, 2], [16, 2, -1.5, -2],
        [16, 1, 1000], [16, 1, -9999, 0], [20, 1, 1000], [24, 1, 1000], [16, 3, -9], [32, 3, NaN],
      ]) {
        const image = await (await makeTiff({ width: 3, height: 1, bits: [bits], formats: [format], data: [], littleEndian })).getImage(0);
        image.fileDirectory.actualizedFields.set(42113, `${noData}\0`);
        expect(Array.from(await image.readRasters({ interleave: true }))).to.deep.equal([want, want, want]);
      }
    }
    const image24 = await (await makeTiff({ width: 2, height: 1, bits: [24], formats: [1], data: [] })).getImage(0);
    image24.fileDirectory.actualizedFields.set(42113, '16777216\0');
    let err;
    try {
      await image24.readRasters({ interleave: true });
    } catch (e) {
      err = e;
    }
    expect(err).to.be.instanceOf(RangeError);
  });

  it('reads a file without BitsPerSample as bilevel', async () => {
    const image = await (await makeTiff({ width: 4, height: 1, bits: [1], formats: [1], data: [0xA0], omit: 258 })).getImage(0);
    expect(Array.from(await image.readRasters({ interleave: true }))).to.deep.equal([1, 0, 1, 0]);
  });
});

describe('core: fast copy keeps upstream semantics', () => {
  it('rejects a decoded tile shorter than the window, as upstream', async () => {
    // 16x16 RGB tile whose TileByteCounts is 3: one pixel of data.
    const image = await (await makeTiff({ width: 16, height: 16, bits: [8, 8, 8], formats: [1, 1, 1], data: [255, 100, 50], tile: 16 })).getImage(0);
    let error;
    try {
      await image.readRGB({ interleave: true });
    } catch (e) {
      error = e;
    }
    expect(error).to.be.an('error');
  });

  it('converts a stored integer into a float output, not its bits', async () => {
    // Two 32-bit samples: uint 42 and float 1.5. Interleaved output is Float32.
    const data = new Uint8Array(8);
    new DataView(data.buffer).setUint32(0, 42, true);
    new DataView(data.buffer).setFloat32(4, 1.5, true);
    const image = await (await makeTiff({ width: 1, height: 1, bits: [32, 32], formats: [1, 3], data })).getImage(0);
    expect(Array.from(await image.readRasters({ samples: [0], interleave: true }))).to.deep.equal([42]);
    expect(Array.from(await image.readRasters({ interleave: true }))).to.deep.equal([42, 1.5]);
  });

  it('rejects a deflate stream whose Adler-32 does not match', async () => {
    const { deflateSync } = await import('zlib');
    const { getDecoder } = await import('../dist-module/compression/index.js');
    const stream = new Uint8Array(deflateSync(new Uint8Array(16).fill(7), { level: 0 }));
    stream[7] = 99;
    const decoder = await getDecoder(8, { tileWidth: 4, tileHeight: 4, predictor: 1, bitsPerSample: [8], planarConfiguration: 1 });
    let error;
    try {
      await decoder.decode(stream.buffer);
    } catch (e) {
      error = e;
    }
    expect(error).to.be.an('error');
  });
});

describe('core: Pool workers (compiled WASM module posted by the pool)', () => {
  let Pool;
  let pool;
  before(async () => {
    ({ Pool } = await import('../dist-module/geotiff.js'));
    pool = new Pool(2);
  });
  after(() => pool?.destroy());

  it('decodes Rust codecs and JPEG in workers exactly as on the main thread', async () => {
    for (const name of ['rgb_zip_pred_tiled', 'gray_lzw_pred', 'bw_packbits', 'f32_be_zip_pred', 'rgb_jpeg_rgb_tiled', 'rgba_jpeg']) {
      const image = await open(name);
      const plain = await image.readRasters({ interleave: true });
      const pooled = await image.readRasters({ interleave: true, pool });
      expect(maxDiff(pooled, plain), name).to.equal(0);
    }
  });

  it('rejects a corrupt tile and keeps working', async () => {
    const b = readFileSync('test/core/gray_zip.tif');
    const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
    const image = await (await fromArrayBuffer(ab)).getImage(0);
    const offset = Number((await image.fileDirectory.loadValue('StripOffsets'))[0]);
    new Uint8Array(ab)[offset + 10] ^= 0xFF; // breaks the stream or its Adler-32
    let error;
    try {
      await image.readRasters({ pool });
    } catch (e) {
      error = e;
    }
    expect(error).to.be.an('error');
    expect(await (await open('gray_zip')).readRasters({ pool, interleave: true })).to.have.lengthOf(W * H);
  });

  it('honours an aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    let error;
    try {
      await (await open('rgb_zip')).readRasters({ pool, signal: controller.signal });
    } catch (e) {
      error = e;
    }
    expect(error?.name).to.equal('AbortError');
  });

  it('decodes on the main thread after destroy()', async () => {
    const spare = new Pool(1);
    await spare.destroy();
    const got = await (await open('rgb_lzw')).readRasters({ pool: spare, interleave: true });
    expect(maxDiff(got, await raster('rgb'))).to.equal(0);
  });
});

// No built-in JPEG 2000 codec: reads fail clearly until the host registers one.
const JPEG2000 = [33003, 33005, 34712];
const rgbJ2k = () => readFileSync('test/core/rgb.j2k');

// A checked-in file re-labelled with another compression (classic little-endian TIFF).
async function openAs(name, compression) {
  const b = readFileSync(`test/core/${name}.tif`);
  const dv = new DataView(b.buffer, b.byteOffset, b.length);
  const ifd = dv.getUint32(4, true);
  for (let i = 0, n = dv.getUint16(ifd, true); i < n; i++) {
    const o = ifd + 2 + (i * 12);
    if (dv.getUint16(o, true) === 259) dv.setUint16(o + 8, compression, true);
  }
  return (await fromArrayBuffer(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))).getImage(0);
}

describe('core: JPEG 2000 without a registered decoder', () => {
  for (const compression of JPEG2000) {
    it(`compression ${compression} rejects with how to register one`, async () => {
      const image = await (await makeTiff({ width: W, height: H, bits: [8, 8, 8], formats: [1, 1, 1], data: rgbJ2k(), compression })).getImage(0);
      let error;
      try {
        await image.readRasters({ interleave: true });
      } catch (e) {
        error = e;
      }
      expect(error?.message).to.equal(`JPEG 2000 (TIFF compression ${compression}) has no built-in decoder; `
        + `register one with addDecoder(${compression}, importFn, decoderParameterFn, false)`);
    });
  }

  it('a many-tile read rejects with and without a Pool, leaving no unhandled rejection', async () => {
    const { Pool } = await import('../dist-module/geotiff.js');
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const pool = new Pool(2);
    const image = await openAs('rgb_jpeg_rgb_tiled', 33003); // 3 x 4 tiles
    const outcomes = await Promise.all([undefined, pool].map((p) => image.readRGB({ pool: p }).then(() => 'resolved', (e) => e.message)));
    await pool.destroy();
    await new Promise((ok) => setTimeout(ok, 50));
    process.off('unhandledRejection', onUnhandled);
    expect(outcomes.every((m) => /compression 33003\) has no built-in decoder/.test(m))).to.equal(true);
    expect(unhandled).to.deep.equal([]);
  });
  it('pooled read rejects before fetching tile payloads', async () => {
    const { GeoTIFF, Pool } = await import('../dist-module/geotiff.js');
    const { BaseSource } = await import('../dist-module/source/basesource.js');
    const b = readFileSync('test/core/u16_j2k_tiled.tif');
    const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
    let tileFetches = 0;
    let counting = false;
    class CountingSource extends BaseSource {
      async fetchSlice({ offset, length }) {
        if (counting) tileFetches++;
        return { offset, data: ab.slice(offset, offset + length) };
      }
    }
    const image = await (await GeoTIFF.fromSource(new CountingSource())).getImage(0);
    counting = true;
    const pool = new Pool(0);
    let error;
    try {
      await image.readRasters({ pool });
    } catch (e) {
      error = e;
    }
    expect(error?.message).to.match(/compression 34712\) has no built-in decoder/);
    expect(tileFetches).to.equal(0);
  });
});

// Registered last: there is no removeDecoder.
describe('core: JPEG 2000 with a registered decoder', () => {
  // The contract: the tile's codestream in, the full tile out as interleaved
  // RGB (or gray); geotiff applies no colour conversion afterwards.
  let calls = 0;
  before(async () => {
    const { addDecoder, BaseDecoder } = await import('../dist-module/geotiff.js');
    const rgb = await raster('rgb');
    const gray = await raster('gray');
    class StubDecoder extends BaseDecoder {
      decodeBlock(buffer) {
        const bytes = new Uint8Array(buffer);
        expect([bytes[0], bytes[1], bytes[2], bytes[3]]).to.deep.equal([0xFF, 0x4F, 0xFF, 0x51]); // SOC, SIZ
        calls++;
        if (this.parameters.bitsPerSample[0] === 16) {
          const out = new Uint16Array(this.parameters.tileWidth * this.parameters.tileHeight * 3);
          for (let i = 0; i < out.length; i += 3) { out[i] = 1025; out[i + 1] = 514; out[i + 2] = 259; }
          return out.buffer;
        }
        return Uint8Array.from(this.parameters.bitsPerSample.length === 3 ? rgb : gray).buffer;
      }
    }
    addDecoder(JPEG2000, async () => StubDecoder, undefined, false);
  });

  for (const compression of JPEG2000) {
    for (const [photometric, label] of [[2, 'RGB'], [6, 'YCbCr']]) {
      it(`${compression}, Photometric ${label}: readRasters and readRGB return the decoder's RGB`, async () => {
        const image = await (await makeTiff({ width: W, height: H, bits: [8, 8, 8], formats: [1, 1, 1], data: rgbJ2k(), compression, photometric })).getImage(0);
        const want = await raster('rgb');
        expect(maxDiff(await image.readRasters({ interleave: true }), want)).to.equal(0);
        expect(maxDiff(await image.readRGB({ interleave: true }), want)).to.equal(0);
      });
    }
  }

  it('34712 gray', async () => {
    const image = await (await makeTiff({ width: W, height: H, bits: [8], formats: [1], data: rgbJ2k(), compression: 34712 })).getImage(0);
    expect(maxDiff(await image.readRasters({ interleave: true }), await raster('gray'))).to.equal(0);
  });

  it('decodes on the main thread with a Pool (preferWorker false)', async () => {
    const { Pool } = await import('../dist-module/geotiff.js');
    const pool = new Pool(2);
    const image = await (await makeTiff({ width: W, height: H, bits: [8, 8, 8], formats: [1, 1, 1], data: rgbJ2k(), compression: 33003 })).getImage(0);
    const before = calls;
    const pooled = await image.readRasters({ interleave: true, pool });
    await pool.destroy();
    expect(calls).to.equal(before + 1);
    expect(maxDiff(pooled, await raster('rgb'))).to.equal(0);
  });

  it('the checked-in Aperio-style 33005 file', async () => {
    expect(maxDiff(await raster('rgb_j2k'), await raster('rgb'))).to.equal(0);
  });

  it('preserves 16-bit precision in default planar readRGB for YCbCr 34712', async () => {
    const image = await (await makeTiff({ width: 4, height: 4, bits: [16, 16, 16], formats: [1, 1, 1], data: rgbJ2k(), compression: 34712, photometric: 6 })).getImage(0);
    const planar = await image.readRGB();
    const interleaved = await image.readRGB({ interleave: true });
    expect(planar.map((c) => [c.constructor.name, c[0]])).to.deep.equal([
      ['Uint16Array', 1025], ['Uint16Array', 514], ['Uint16Array', 259],
    ]);
    expect([interleaved.constructor.name, interleaved[0], interleaved[1], interleaved[2]]).to.deep.equal([
      'Uint16Array', 1025, 514, 259,
    ]);
  });
});

describe('core: whole-port audit regressions', () => {
  it('settles reads in flight when the pool is destroyed', async () => {
    const { Pool } = await import('../dist-module/geotiff.js');
    const pool = new Pool(2);
    const read = (await open('rgb_lzw')).readRasters({ pool, interleave: true }).then(() => 'resolved', () => 'rejected');
    await pool.destroy();
    const outcome = await Promise.race([read, new Promise((ok) => setTimeout(() => ok('pending'), 2000))]);
    expect(outcome).to.not.equal('pending');
  });

  it('posts no Rust module for codecs that do not use one (ZSTD)', async () => {
    const { Pool } = await import('../dist-module/geotiff.js');
    const pool = new Pool(1);
    await (await open('u16_be_zstd_pred')).readRasters({ pool });
    expect(Object.keys(pool.coreSent)).to.deep.equal([]);
    await (await open('rgb_lzw')).readRasters({ pool });
    expect(Object.keys(pool.coreSent)).to.deep.equal(['core']);
    await pool.destroy();
  });

  it('lets independent range groups complete and fail independently', async () => {
    const { BlockedSource } = await import('../dist-module/source/blockedsource.js');
    const { BaseSource } = await import('../dist-module/source/basesource.js');
    const gates = {};
    class Gated extends BaseSource {
      fetchSlice(slice) {
        return new Promise((resolve, reject) => { gates[slice.offset] = { resolve: () => resolve({ offset: slice.offset, data: new ArrayBuffer(slice.length) }), reject }; });
      }
    }
    const source = new BlockedSource(new Gated(), { blockSize: 4 });
    const a = source.fetch([{ offset: 0, length: 4 }]);
    const b = source.fetch([{ offset: 16, length: 4 }]).then(() => 'resolved', () => 'rejected');
    await new Promise((ok) => setTimeout(ok, 0));
    gates[16].reject(new Error('range 16 failed'));
    gates[0].resolve();
    expect((await a)[0].byteLength).to.equal(4);
    expect(await b).to.equal('rejected');
  });

  it('serves a cached decoded tile without reading its bytes again', async () => {
    const { GeoTIFF } = await import('../dist-module/geotiff.js');
    const { BaseSource } = await import('../dist-module/source/basesource.js');
    const b = readFileSync('test/core/rgb_lzw.tif');
    const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
    let blocked = null;
    class Source extends BaseSource {
      async fetchSlice({ offset, length }) {
        if (blocked && offset < blocked[1] && offset + length > blocked[0]) throw new Error('tile bytes unavailable');
        return { offset, data: ab.slice(offset, offset + length) };
      }
    }
    const image = await (await GeoTIFF.fromSource(new Source(), { cache: true })).getImage(0);
    const first = await image.readRasters({ interleave: true });
    const offsets = await image.fileDirectory.loadValue('StripOffsets');
    const counts = await image.fileDirectory.loadValue('StripByteCounts');
    blocked = [Number(offsets[0]), Number(offsets[offsets.length - 1]) + Number(counts[counts.length - 1])];
    expect(maxDiff(await image.readRasters({ interleave: true }), first)).to.equal(0);
  });

  it('rejects a JPEG frame narrower than its tile in a partial window', async () => {
    // rgb_jpeg_rgb_tiled with TileWidth patched 16 -> 32; its frames stay 16 px wide.
    const b = Buffer.from(readFileSync('test/core/rgb_jpeg_rgb_tiled.tif'));
    const entry = Buffer.from([0x42, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x10, 0x00]);
    const at = b.indexOf(entry);
    expect(at).to.be.above(0);
    b[at + 8] = 0x20;
    const image = await (await fromArrayBuffer(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))).getImage(0);
    let error;
    try {
      await image.readRGB({ window: [0, 4, 16, 5], interleave: true });
    } catch (e) {
      error = e;
    }
    expect(error?.message).to.match(/does not match the tile/);
  });
});

describe('core: release audit regressions', () => {
  it('reads deferred offset arrays of a big-endian file (upstream PR #536)', async () => {
    const image = await open('be_deferred_tiles');
    expect(Array.from(await image.readRasters({ window: [0, 0, 1, 1], interleave: true }))).to.deep.equal([255, 0, 0]);
    const all = await image.readRasters({ interleave: true });
    expect(all.length).to.equal(512 * 512 * 3);
    expect(all.every((v, i) => v === (i % 3 === 0 ? 255 : 0))).to.equal(true);
  });

  it('keeps independent cancellation for readers sharing a cached request', async () => {
    const { GeoTIFF } = await import('../dist-module/geotiff.js');
    const { BaseSource } = await import('../dist-module/source/basesource.js');
    const b = readFileSync('test/core/rgb_lzw.tif');
    const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
    class Slow extends BaseSource {
      async fetchSlice({ offset, length }, signal) {
        await new Promise((ok) => setTimeout(ok, 20));
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        return { offset, data: ab.slice(offset, offset + length) };
      }
    }
    const image = await (await GeoTIFF.fromSource(new Slow(), { cache: true })).getImage(0);
    const controller = new AbortController();
    const a = image.readRasters({ interleave: true, signal: controller.signal }).then(() => 'resolved', (e) => e.name);
    const bRead = image.readRasters({ interleave: true }).then((r) => r.length, (e) => e.name);
    controller.abort();
    expect(await a).to.equal('AbortError');
    expect(await bRead).to.equal(W * H * 3);
  });

  it('settles the job on a crashed worker and decodes later reads on the main thread', async () => {
    const { Pool } = await import('../dist-module/geotiff.js');
    const Worker = (await import('web-worker')).default;
    const crash = 'self.onmessage = () => setTimeout(() => { throw new Error("decoder crashed"); });';
    const pool = new Pool(1, () => new Worker(`data:application/javascript,${encodeURIComponent(crash)}`));
    const image = await open('rgb_lzw');
    const settle = (p) => Promise.race([p.then(() => 'resolved', () => 'rejected'), new Promise((ok) => setTimeout(() => ok('pending'), 2000))]);
    expect(await settle(image.readRasters({ pool }))).to.equal('rejected');
    expect(await settle(image.readRasters({ pool }))).to.equal('resolved');
    await pool.destroy();
  });

  it('decodes CMYK JPEG through the JS fallback and checks its frame layout', async () => {
    const plain = await (await open('cmyk_jpeg_tiled')).readRasters({ interleave: true });
    expect(plain.length).to.equal(W * H * 4);
    const b = Buffer.from(readFileSync('test/core/cmyk_jpeg_tiled.tif'));
    const entry = Buffer.from([0x42, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x10, 0x00]);
    const at = b.indexOf(entry);
    expect(at).to.be.above(0);
    b[at + 8] = 0x20; // TileWidth 16 -> 32; JPEG frames stay 16 px wide
    const image = await (await fromArrayBuffer(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))).getImage(0);
    let error;
    try {
      await image.readRasters({ window: [0, 4, 16, 5], interleave: true });
    } catch (e) {
      error = e;
    }
    expect(error?.message).to.match(/does not match the tile/);
  });

  it('honours AbortSignal, promotion evictions, and eviction cleanup on BlockedSource hits', async () => {
    const { BlockedSource } = await import('../dist-module/source/blockedsource.js');
    const { makeBufferSource } = await import('../dist-module/source/arraybuffer.js');
    const source = new BlockedSource(makeBufferSource(new Uint8Array([10, 11, 12]).buffer), { blockSize: 1, cacheSize: 2 });
    expect(Array.from(new Uint8Array((await source.fetch([{ offset: 0, length: 2 }]))[0]))).to.deep.equal([10, 11]);
    expect(Array.from(new Uint8Array((await source.fetch([{ offset: 2, length: 1 }]))[0]))).to.deep.equal([12]);
    // Both blocks 0 and 1 are in oldCache; promoting 0 evicts 1 mid-loop.
    expect(Array.from(new Uint8Array((await source.fetch([{ offset: 0, length: 2 }]))[0]))).to.deep.equal([10, 11]);
    expect(source.evictedBlocks.size).to.equal(0);
    expect(source.pinnedBlockCounts.size).to.equal(0);
    const ac = new AbortController();
    ac.abort();
    let name;
    try {
      await source.fetch([{ offset: 0, length: 1 }], ac.signal);
    } catch (e) {
      name = e.name;
    }
    expect(name).to.equal('AbortError');
  });

  it('does not retain unrelated evictions while another BlockedSource read is pending', async () => {
    const { BlockedSource } = await import('../dist-module/source/blockedsource.js');
    const { BaseSource } = await import('../dist-module/source/basesource.js');
    let releasePending;
    class GatedSource extends BaseSource {
      fetchSlice({ offset, length }) {
        if (offset === 0) {
          return new Promise((resolve) => {
            releasePending = () => resolve({ offset, data: new ArrayBuffer(length) });
          });
        }
        return Promise.resolve({ offset, data: new ArrayBuffer(length) });
      }
    }
    const source = new BlockedSource(new GatedSource(), { blockSize: 4, cacheSize: 2 });
    const pending = source.fetch([{ offset: 0, length: 4 }]);
    await new Promise((ok) => setTimeout(ok, 10));
    for (let i = 1; i <= 10; i++) {
      await source.fetch([{ offset: i * 16, length: 16 }]);
    }
    expect(source.evictedBlocks.size).to.equal(0);
    expect(source.pinnedBlockCounts.size).to.equal(1);
    releasePending();
    await pending;
    expect(source.pinnedBlockCounts.size).to.equal(0);
    expect(source.evictedBlocks.size).to.equal(0);
  });

  it('clears abortedBlockIds when the last reader releases its pin', async () => {
    const { BlockedSource } = await import('../dist-module/source/blockedsource.js');
    const { BaseSource } = await import('../dist-module/source/basesource.js');
    class AbortableSource extends BaseSource {
      fetchSlice(_slice, signal) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      }
    }
    const source = new BlockedSource(new AbortableSource(), { blockSize: 4, cacheSize: 2 });
    const ac = new AbortController();
    const pending = source.fetch([{ offset: 0, length: 16 }], ac.signal);
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await pending.catch(() => {});
    expect(source.pinnedBlockCounts.size).to.equal(0);
    expect(source.abortedBlockIds.size).to.equal(0);
  });

  it('keeps interleaved output type consistent across full and cropped planar mixed-format reads', async () => {
    const { deflateSync } = await import('zlib');
    const band0 = new Uint32Array([16777217, 16777217]);
    const band1 = new Float32Array([1.5, 2.5]);
    const image = await (await makeTiff({
      width: 2,
      height: 1,
      bits: [32, 32],
      formats: [1, 3],
      compression: 8,
      strips: [
        new Uint8Array(deflateSync(new Uint8Array(band0.buffer))),
        new Uint8Array(deflateSync(new Uint8Array(band1.buffer))),
      ],
    })).getImage(0);
    const full = await image.readRasters({ samples: [0], interleave: true });
    const cropped = await image.readRasters({ window: [0, 0, 1, 1], samples: [0], interleave: true });
    expect(full.constructor).to.equal(Float32Array);
    expect(cropped.constructor).to.equal(Float32Array);
    expect(full[0]).to.equal(cropped[0]);
  });
});

describe('core: perf/fast-decode audit regressions', () => {
  it('reads big-endian 12-bit packed TIFFs without double byte-swapping', async () => {
    const buf = new ArrayBuffer(256);
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    dv.setUint16(0, 0x4D4D, false); // MM (big-endian)
    dv.setUint16(2, 42, false);
    dv.setUint32(4, 8, false);
    const tags = [
      [256, 4, 1, 2],    // ImageWidth = 2
      [257, 4, 1, 1],    // ImageLength = 1
      [258, 3, 1, 12],   // BitsPerSample = 12
      [259, 3, 1, 1],    // Compression = 1
      [262, 3, 1, 1],    // PhotometricInterpretation = BlackIsZero
      [273, 4, 1, 200],  // StripOffsets = 200
      [277, 3, 1, 1],    // SamplesPerPixel = 1
      [278, 4, 1, 1],    // RowsPerStrip = 1
      [279, 4, 1, 3],    // StripByteCounts = 3
    ];
    dv.setUint16(8, tags.length, false);
    let pos = 10;
    for (const [tag, type, count, val] of tags) {
      dv.setUint16(pos, tag, false);
      dv.setUint16(pos + 2, type, false);
      dv.setUint32(pos + 4, count, false);
      if (type === 3) dv.setUint16(pos + 8, val, false);
      else dv.setUint32(pos + 8, val, false);
      pos += 12;
    }
    dv.setUint32(pos, 0, false);
    u8.set([0x12, 0x34, 0x56], 200);
    const image = await (await fromArrayBuffer(buf)).getImage(0);
    const [band] = await image.readRasters();
    expect(Array.from(band)).to.deep.equal([0x123, 0x456]);
  });

  it('DeferredArray unblocked page-read failure emits no unhandled rejections', async () => {
    const { ImageFileDirectoryParser } = await import('../dist-module/imagefiledirectory.js');
    const { BaseSource } = await import('../dist-module/source/basesource.js');
    const header = new ArrayBuffer(128);
    const dv = new DataView(header);
    dv.setUint16(0, 1, true);
    dv.setUint16(2, 273, true); // StripOffsets
    dv.setUint16(4, 4, true);   // LONG
    dv.setUint32(6, 100, true); // count = 100
    dv.setUint32(10, 1000, true);
    class FailingArraySource extends BaseSource {
      get fileSize() { return 10000; }
      async fetchSlice(slice) {
        if (slice.offset >= 1000) throw new Error('disk error');
        return { data: header.slice(slice.offset, slice.offset + slice.length), offset: slice.offset, length: slice.length };
      }
    }
    const ifd = await new ImageFileDirectoryParser(new FailingArraySource(), true, false).parseFileDirectoryAt(0);
    let unhandled = 0;
    const onUnhandled = () => { unhandled++; };
    process.on('unhandledRejection', onUnhandled);
    try {
      let failed = false;
      try {
        await ifd.loadValueIndexed('StripOffsets', 0);
      } catch {
        failed = true;
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(failed).to.equal(true);
      expect(unhandled).to.equal(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('Pool recovers cleanly when a first job fails before reaching the worker', async () => {
    const { Pool: DecoderPool, fromFile } = await import('../dist-module/geotiff.js');
    const pool = new DecoderPool(1);
    try {
      const image = await (await fromFile(new URL('./core/rgb_lzw.tif', import.meta.url).pathname)).getImage(0);
      const params = {
        tileWidth: image.getTileWidth(),
        tileHeight: image.getTileHeight(),
        predictor: 1,
        bitsPerSample: [8, 8, 8],
        planarConfiguration: 1,
        littleEndian: true,
      };
      const bound = pool.bindParameters(5, params);
      const detached = new ArrayBuffer(8);
      structuredClone(detached, { transfer: [detached] });
      let threw = false;
      try {
        await bound.decode(detached);
      } catch {
        threw = true;
      }
      expect(threw).to.equal(true);
      const offset = Number(await image.fileDirectory.loadValueIndexed('StripOffsets', 0));
      const length = Number(await image.fileDirectory.loadValueIndexed('StripByteCounts', 0));
      const [raw] = await image.source.fetch([{ offset, length }]);
      const decoded = await bound.decode(raw);
      expect(decoded.byteLength).to.equal(image.getTileWidth() * image.getTileHeight() * 3);
    } finally {
      await pool.destroy();
    }
  });
});
