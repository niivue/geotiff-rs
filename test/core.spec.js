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

// Minimal little-endian TIFF, one uncompressed strip or tile, for layouts the
// fixture tools cannot write. Values longer than 4 bytes go after the IFD.
function makeTiff({ width, height, bits, formats, data, tile, byteCount, compression = 1 }) {
  const spp = bits.length;
  const entries = [
    [256, 3, [width]], [257, 3, [height]], [258, 3, bits], [259, 3, [compression]], [262, 3, [spp >= 3 ? 2 : 1]],
    [277, 3, [spp]], [284, 3, [1]], [339, 3, formats],
    ...(tile ? [[322, 3, [tile]], [323, 3, [tile]], [324, 4, [0]], [325, 4, [byteCount ?? data.length]]]
      : [[273, 4, [0]], [278, 3, [height]], [279, 4, [byteCount ?? data.length]]]),
  ].sort((a, b) => a[0] - b[0]);
  const ifdSize = 2 + (12 * entries.length) + 4;
  const extra = entries.filter(([, type, v]) => v.length * (type === 3 ? 2 : 4) > 4);
  const extraSize = extra.reduce((n, [, type, v]) => n + (v.length * (type === 3 ? 2 : 4)), 0);
  const dataStart = 8 + ifdSize + extraSize;
  const buf = new ArrayBuffer(dataStart + data.length);
  const dv = new DataView(buf);
  dv.setUint16(0, 0x4949, true);
  dv.setUint16(2, 42, true);
  dv.setUint32(4, 8, true);
  dv.setUint16(8, entries.length, true);
  let extraAt = 8 + ifdSize;
  entries.forEach(([tag, type, v], i) => {
    const values = tag === 273 || tag === 324 ? [dataStart] : v;
    const o = 10 + (i * 12);
    const size = type === 3 ? 2 : 4;
    dv.setUint16(o, tag, true);
    dv.setUint16(o + 2, type, true);
    dv.setUint32(o + 4, values.length, true);
    let at = o + 8;
    if (values.length * size > 4) {
      dv.setUint32(at, extraAt, true);
      at = extraAt;
      extraAt += values.length * size;
    }
    values.forEach((x, k) => (size === 2 ? dv.setUint16(at + (k * 2), x, true) : dv.setUint32(at + (k * 4), x, true)));
  });
  new Uint8Array(buf, dataStart).set(data);
  return fromArrayBuffer(buf);
}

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

describe('core: JPEG 2000 tiles (separate WASM module)', () => {
  // Lossless OpenJPEG codestreams of the core image: decode must be exact.
  for (const [name, compression, bits, base] of [
    ['rgb.j2k', 33005, [8, 8, 8], 'rgb'], ['rgb.j2k', 34712, [8, 8, 8], 'rgb'], ['gray.j2k', 34712, [8], 'gray'],
  ]) {
    it(`${name} as compression ${compression}`, async () => {
      const data = readFileSync(`test/core/${name}`);
      const image = await (await makeTiff({ width: W, height: H, bits, formats: bits.map(() => 1), data, compression })).getImage(0);
      expect(maxDiff(await image.readRasters({ interleave: true }), await raster(base))).to.equal(0);
    });
  }

  it('rejects a codestream whose samples do not match the TIFF', async () => {
    const data = readFileSync('test/core/gray.j2k');
    const image = await (await makeTiff({ width: W, height: H, bits: [8, 8, 8], formats: [1, 1, 1], data, compression: 34712 })).getImage(0);
    let error;
    try {
      await image.readRasters({ interleave: true });
    } catch (e) {
      error = e;
    }
    expect(error?.message).to.match(/does not match the tile/);
  });

  it('rejects a codestream larger than its strip', async () => {
    const data = readFileSync('test/core/rgb.j2k');
    const tiff = await makeTiff({ width: W, height: H, bits: [8, 8, 8], formats: [1, 1, 1], data, compression: 33005 });
    const image = await tiff.getImage(0);
    let error;
    try {
      await image.readRasters({ window: [0, 0, 8, 8], interleave: true, width: 8, height: 8 }); // same frame, same tile: fine
      const { getDecoder } = await import('../dist-module/compression/index.js');
      await (await getDecoder(33005, { tileWidth: 16, tileHeight: 16, predictor: 1, bitsPerSample: [8, 8, 8], planarConfiguration: 1 }))
        .decode(new Uint8Array(data).buffer);
    } catch (e) {
      error = e;
    }
    expect(error?.message).to.match(/larger than 16x16/);
  });
});

describe('core: JPEG 2000 in Pool workers (j2k module posted on first use)', () => {
  it('matches the main thread', async () => {
    const { Pool } = await import('../dist-module/geotiff.js');
    const pool = new Pool(2);
    const data = readFileSync('test/core/rgb.j2k');
    const image = await (await makeTiff({ width: W, height: H, bits: [8, 8, 8], formats: [1, 1, 1], data, compression: 33005 })).getImage(0);
    const pooled = await image.readRasters({ interleave: true, pool });
    await pool.destroy();
    expect(maxDiff(pooled, await raster('rgb'))).to.equal(0);
  });
});
