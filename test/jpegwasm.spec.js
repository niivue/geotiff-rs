import { expect } from 'chai';
import { readFileSync } from 'fs';
import { fromArrayBuffer, Pool } from '../dist-module/geotiff.js';
import { getDecoder, getDecoderParameters } from '../dist-module/compression/index.js';
import { spliceJpeg } from '../dist-module/compression/jpegwasm.js';
import { callDecoder, ErrorCode, getCore } from '../dist-module/wasm/index.js';

// RGB JPEG in 16x16 tiles with shared JPEGTables (test/core, checked in).
async function firstTile() {
  const b = readFileSync('test/core/rgb_jpeg_rgb_tiled.tif');
  const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
  const image = await (await fromArrayBuffer(ab)).getImage(0);
  const dir = image.fileDirectory;
  const offset = Number((await dir.loadValue('TileOffsets'))[0]);
  const count = Number((await dir.loadValue('TileByteCounts'))[0]);
  const tables = await dir.loadValue('JPEGTables');
  const tile = new Uint8Array(ab, offset, count);
  return { dir, tile, jpeg: spliceJpeg(tables, tile, true) };
}

const withAlpha = (rgb) => Uint8Array.from({ length: (rgb.length / 3) * 4 }, (_, i) => (i % 4 === 3 ? 255 : rgb[(i >> 2) * 3 + (i % 4)]));

describe('JPEG (Rust core)', () => {
  it('loads the core again after a failed load', async () => {
    const fresh = await import('../dist-module/wasm/index.js?fresh'); // nothing compiled yet
    const { compile } = WebAssembly;
    WebAssembly.compile = async () => { throw new Error('dropped'); };
    try {
      expect(await fresh.getCore().catch((e) => e.message)).to.equal('dropped');
    } finally {
      WebAssembly.compile = compile;
    }
    expect(await fresh.getCore()).to.have.property('decode_tile');
  });

  it('relabels Aperio-style component ids 0,1,2 as R,G,B in SOF and SOS', () => {
    // SOI, SOF0 (16x16, 3 components ids 0,1,2), SOS header referencing them.
    const tile = new Uint8Array([
      0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03,
      0x00, 0x11, 0x00, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00,
      0xFF, 0xDA, 0x00, 0x0C, 0x03, 0x00, 0x00, 0x01, 0x00, 0x02, 0x00, 0x00, 0x3F, 0x00,
    ]);
    const before = tile.slice();
    const out = spliceJpeg(undefined, tile, true);
    expect(tile).to.deep.equal(before); // source untouched
    expect([out[12], out[15], out[18]]).to.deep.equal([0x52, 0x47, 0x42]);
    expect([out[26], out[28], out[30]]).to.deep.equal([0x52, 0x47, 0x42]);
  });

  it('decodes a tile in the core and keeps the result across later decodes', async () => {
    const { jpeg } = await firstTile();
    const core = await getCore();
    const result = callDecoder(core, 'decode_jpeg', jpeg, 16, 16);
    expect(result).to.include({ width: 16, height: 16, components: 3 });
    const copy = result.data.slice();
    for (let i = 0; i < 20; i++) callDecoder(core, 'decode_jpeg', jpeg, 16, 16);
    expect(result.data).to.deep.equal(copy);
  });

  it('matches libjpeg-turbo on 4:2:2 with restart intervals, as in NDPI', async () => {
    const jpeg = new Uint8Array(readFileSync('test/core/restart_422.jpg'));
    const core = await getCore();
    const { data } = callDecoder(core, 'decode_jpeg', jpeg, 47, 59);
    expect(Buffer.from(data).equals(readFileSync('test/core/ref/restart_422.rgb'))).to.equal(true);
    const rgba = callDecoder(core, 'decode_jpeg', jpeg, 47, 59, 0, 1);
    expect(rgba.components).to.equal(3);
    expect(rgba.data).to.deep.equal(withAlpha(data));
  });

  it('refuses an RGBA frame shorter than its tile, whose length could pass for RGB', async () => {
    const { dir, tile } = await firstTile();
    const decoder = await getDecoder(7, { ...await getDecoderParameters(7, dir), tileHeight: 21 });
    const error = await decoder.decodeBlock(tile.slice().buffer, true).catch((e) => e);
    expect(error).to.be.an('error').with.property('message').that.matches(/16 rows/);
  });

  it('reads tiles for display beside raster reads, and crops through readRGB', async () => {
    const b = readFileSync('test/core/rgb_jpeg_ycbcr_tiled.tif');
    const image = await (await fromArrayBuffer(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))).getImage(0);
    const pool = new Pool(1);
    try {
      const window = [16, 16, 32, 32];
      const crop = [32, 48, 47, 59];
      const [shown, rgb, cropped, wantCrop] = await Promise.all([
        image.readRGBForDisplay({ window, pool }),
        image.readRGB({ window, pool, interleave: true }),
        image.readRGBForDisplay({ window: crop, pool }),
        image.readRGB({ window: crop, interleave: true }),
      ]);
      expect(shown).to.deep.equal(withAlpha(rgb)); // Node has no ImageBitmap
      expect(Array.from(cropped)).to.deep.equal(Array.from(wantCrop));
    } finally {
      await pool.destroy();
    }
  });

  it('rejects truncated, garbage and oversized streams without breaking the core', async () => {
    const { jpeg } = await firstTile();
    const core = await getCore();
    for (const bad of [jpeg.subarray(0, 300), jpeg.subarray(0, jpeg.length >> 1), new Uint8Array(64).fill(0xFF), new Uint8Array(0)]) {
      const result = callDecoder(core, 'decode_jpeg', bad, 16, 16);
      // A truncated scan may decode with zero fill; it must never trap.
      expect(typeof result === 'number' || result.data.length === result.width * result.height * result.components).to.equal(true);
    }
    expect(callDecoder(core, 'decode_jpeg', jpeg, 8, 16)).to.equal(1); // frame wider than the tile
    expect(callDecoder(core, 'decode_jpeg', jpeg, 16, 16).width).to.equal(16);
  });

  it('rejects a DC Huffman symbol with a zero run', async () => {
    const jpeg = new Uint8Array(readFileSync('test/core/restart_422.jpg'));
    jpeg[200] = 0x43;
    expect(callDecoder(await getCore(), 'decode_jpeg', jpeg, 47, 59)).to.equal(ErrorCode.Malformed);
  });

  it('shows nothing of the previous tile in a damaged one', async () => {
    const jpeg = readFileSync('test/core/restart_422.jpg');
    // A DRI and EOI inside the entropy data: zune-jpeg leaves the remaining rows unwritten.
    const cut = jpeg.length - 900;
    const damaged = new Uint8Array(Buffer.concat([jpeg.subarray(0, cut), Buffer.from([0xFF, 0xDD, 0, 4, 0, 0, 0xFF, 0xD9])]));
    const core = await getCore();
    callDecoder(core, 'decode_jpeg', new Uint8Array(jpeg), 47, 59);
    const { data } = callDecoder(core, 'decode_jpeg', damaged, 47, 59);
    expect(new Set(data.subarray(-47 * 3))).to.deep.equal(new Set([0]));
  });

  it('throws on a frame larger than its tile instead of falling back', async () => {
    const { dir, tile } = await firstTile();
    const decoder = await getDecoder(7, { ...(await getDecoderParameters(7, dir)), tileWidth: 8, tileHeight: 8 });
    let error;
    try {
      await decoder.decode(tile.slice().buffer);
    } catch (e) {
      error = e;
    }
    expect(error).to.be.an('error');
  });

  it('decodes through the registered decoder', async () => {
    const { dir, tile } = await firstTile();
    const decoder = await getDecoder(7, await getDecoderParameters(7, dir));
    expect((await decoder.decode(tile.slice().buffer)).byteLength).to.equal(16 * 16 * 3);
  });
});
