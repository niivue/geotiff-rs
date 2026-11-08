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
};

describe('core fixtures: JPEG vs libjpeg-turbo, in the WASM core', () => {
  const warnings = [];
  before(() => setLogger({ warn: (...args) => warnings.push(args.join(' ')) }));
  after(() => setLogger());

  for (const [name, bound] of Object.entries(JPEG)) {
    it(name, async () => {
      const image = await open(name);
      const got = await image.readRGB({ interleave: true });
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
