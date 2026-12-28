// Capped and EOF-clipped 206 replies through fromCustomClient.
import { expect } from 'chai';
import { rejects } from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { BaseClient, BaseResponse, fromArrayBuffer, fromCustomClient, fromFile } from '../dist-module/geotiff.js';

const file = readFileSync('test/core/gray_zip_pred_tiled.tif'); // 2680 B: last 512 B block is short
const bytes = file.buffer.slice(file.byteOffset, file.byteOffset + file.length);

class Response extends BaseResponse {
  constructor(status, data, headers) {
    super();
    Object.assign(this, { code: status, data, headers });
  }

  get status() { return this.code; }

  getHeader(name) { return this.headers[name]; }

  async getData() { return this.data; }
}

// Serves at most `cap` bytes per reply, or up to the next multiple of `cap` when
// `aligned`. `expose` toggles Content-Range visibility; a hidden one models
// cross-origin, where a 416 without CORS headers makes fetch throw.
class CappedClient extends BaseClient {
  constructor(cap, expose, aligned = false, content = bytes) {
    super('mem');
    Object.assign(this, { cap, expose, aligned, content, ranges: [] });
  }

  async request({ headers, signal }) {
    if (signal?.aborted) throw signal.reason; // as fetch does
    this.ranges.push(headers.Range);
    const [start, last] = headers.Range.slice(6).split('-').map(Number);
    if (start === this.abortAt) {
      this.abortAt = undefined;
      this.controller.abort(new TypeError('read superseded'));
      throw signal.reason; // as fetch rejects: with the abort reason
    }
    if (start === this.dropAt && this.drops-- > 0) {
      throw new TypeError('Failed to fetch'); // a dropped connection, mid-file
    }
    if (start >= this.content.byteLength) {
      if (!this.expose) throw new TypeError('Failed to fetch');
      return new Response(416, new ArrayBuffer(0), { 'content-range': `bytes */${this.content.byteLength}` });
    }
    const capEnd = this.aligned ? (Math.floor(start / this.cap) + 1) * this.cap : start + this.cap;
    const end = Math.min(this.content.byteLength, last + 1, capEnd);
    const range = { 'content-range': `bytes ${start}-${end - 1}/${this.content.byteLength}` };
    return new Response(206, this.content.slice(start, end), this.expose ? range : {});
  }
}

const read = async (tiff) => (await tiff.getImage()).readRasters({ interleave: true });
const past = (client) => client.ranges.filter((r) => Number(r.slice(6).split('-')[0]) >= bytes.byteLength);

describe('RemoteSource: short 206 replies', () => {
  let want;
  before(async () => { want = await read(await fromArrayBuffer(bytes)); });

  for (const expose of [true, false]) {
    for (const aligned of [false, true]) {
      it(`resumes ${aligned ? 'block-aligned' : 'fixed'} caps, Content-Range ${expose ? 'visible' : 'hidden'}`, async () => {
        const client = new CappedClient(100, expose, aligned);
        // Hidden + aligned: the first confirmation (at 100) hits a transient drop and is retried.
        if (aligned && !expose) Object.assign(client, { dropAt: 100, drops: 1 });
        const tiff = await fromCustomClient(client, { blockSize: 512 });
        expect(await read(tiff)).to.deep.equal(want);
        if (!aligned) {
          // Size unknown (hidden): re-read the last byte, never starting past EOF mid-file.
          expect(client.ranges[1]).to.equal(expose ? 'bytes=100-1023' : 'bytes=99-1023');
        }
        tiff.source.blockCache.clear();
        const [tail] = await tiff.source.fetch([{ offset: 2600, length: 80 }]);
        expect(new Uint8Array(tail)).to.deep.equal(new Uint8Array(bytes, 2600, 80));
        // A visible total is kept and clips requests; a hidden EOF is confirmed twice past the end per read.
        expect(past(client)).to.have.length(expose ? 0 : 4);
        if (expose) expect(client.ranges.at(-1)).to.match(/-2679$/);
        if (expose) {
          // Past a known size an exact read zero-fills, as upstream (a truncated file).
          const [over] = await tiff.source.fetch([{ offset: 2600, length: 200, exact: true }]);
          expect(new Uint8Array(over, 80).every((v) => v === 0)).to.equal(true);
        }
      });
    }
  }

  // The first IFD spans bytes 2330–2575. A short block can omit its count or its entries.
  for (const dropAt of [2300, 2400]) {
    it(`recovers an interrupted IFD read at byte ${dropAt}`, async () => {
      const client = new CappedClient(100, false, true);
      Object.assign(client, { dropAt, drops: 2 });
      const tiff = await fromCustomClient(client, { blockSize: 512 });
      expect(await read(tiff)).to.deep.equal(want);
    });
  }

  it('retries a page after a failed request, for it and later pages', async () => {
    const looped = bytes.slice(0);
    new DataView(looped).setUint32(2572, 2330, true); // next IFD = itself, so page 1 exists
    for (const name of ['TypeError', 'AbortError']) {
      const client = new CappedClient(4096, true, false, looped);
      const tiff = await fromCustomClient(client, { blockSize: 512 });
      const request = client.request.bind(client);
      client.request = async () => { throw Object.assign(new Error('dropped'), { name }); };
      const batch = () => Promise.all(Array.from({ length: 16 }, (_, i) => tiff.getImage(i)));
      await rejects(batch());
      client.request = request;
      await batch(); // at once: no page may still hold the failure
      const [a, b] = await Promise.all([tiff.getImage(1), tiff.getImage(1)]);
      expect(a.fileDirectory).to.equal(b.fileDirectory);
      await rejects(tiff.getImage(-1), /index -1/);
    }
  });

  it('requires an exposed 416 to report an unsatisfied range', async () => {
    const client = new CappedClient(100, false, true);
    const request = client.request.bind(client);
    client.request = (opts) => (opts.headers.Range.startsWith('bytes=100-')
      ? new Response(416, new ArrayBuffer(0), { 'content-range': 'bytes 0-99/100' })
      : request(opts));
    await rejects(fromCustomClient(client, { blockSize: undefined }), /Inconsistent file size/);
  });

  it('an abort with a TypeError reason is not EOF, and spares a read sharing its blocks', async () => {
    const client = new CappedClient(100, false, true);
    const tiff = await fromCustomClient(client, { blockSize: 512 });
    const image = await tiff.getImage();
    client.controller = new AbortController();
    client.abortAt = 1100; // a confirmation inside the first tile read
    const aborted = rejects(image.readRasters({ interleave: true, signal: client.controller.signal }));
    expect(await image.readRasters({ interleave: true })).to.deep.equal(want);
    await aborted;
  });

  it('tiles that lose one block to an abort share its retry', async () => {
    const client = new CappedClient(4096, true);
    const image = await (await fromCustomClient(client, { blockSize: 1024 })).getImage();
    const request = client.request.bind(client);
    client.request = async (opts) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return request(opts);
    };
    client.ranges = [];
    const controller = new AbortController();
    const aborted = rejects(image.readRasters({ signal: controller.signal }));
    const kept = image.readRasters({ interleave: true });
    setTimeout(() => controller.abort(), 2);
    expect(await kept).to.deep.equal(want);
    await aborted;
    expect(client.ranges).to.deep.equal([...new Set(client.ranges)]);
  });

  it('two drops on a confirmation fail the tile read, and a later read recovers', async () => {
    const client = new CappedClient(100, false, true);
    const image = await (await fromCustomClient(client, { blockSize: 512 })).getImage();
    Object.assign(client, { dropAt: 1100, drops: 2 }); // inside the first tile: a presumed EOF
    await rejects(image.readRasters({ interleave: true }), /Incomplete read/);
    expect(await image.readRasters({ interleave: true })).to.deep.equal(want);
  });

  it('a full-file continuation is sliced to the request when unblocked', async () => {
    const client = new CappedClient(1, false);
    const plain = client.request.bind(client);
    client.request = async (opts) => (client.ranges.length ? new Response(200, bytes, {}) : plain(opts));
    const tiff = await fromCustomClient(client, { blockSize: undefined, allowFullFile: true });
    client.ranges = []; // a 1-byte 206 at 2600, then the whole file as a 200
    const [got] = await tiff.source.fetch([{ offset: 2600, length: 2 }]);
    expect(new Uint8Array(got)).to.deep.equal(new Uint8Array(bytes, 2600, 2));
    const [head] = await tiff.source.fetch([{ offset: 0, length: 2 }]); // whole file: still sliced
    expect(head.byteLength).to.equal(2);
  });

  it('reads a 1-byte final block, then over-reads it, with Content-Range hidden', async () => {
    // 2680 = 3 * 893 + 1: the last block holds one byte.
    const tiff = await fromCustomClient(new CappedClient(Infinity, false), { blockSize: 893 });
    const [last] = await tiff.source.fetch([{ offset: 2679, length: 1 }]);
    expect(new Uint8Array(last)).to.deep.equal(new Uint8Array(bytes, 2679, 1));
    // A later over-read (an IFD near EOF) stops at the short cached block, not a request past EOF.
    const [over] = await tiff.source.fetch([{ offset: 2679, length: 1000 }]);
    expect(new Uint8Array(over, 0, 1)).to.deep.equal(new Uint8Array(bytes, 2679, 1));
  });
});

/** 16 x 16 8-bit tiles side by side, uncompressed, filled with 37, 54...; `extra` entries replace or add tags. */
function tiled(tiles, tableAt, size, extra = []) {
  const buffer = new ArrayBuffer(size);
  const view = new DataView(buffer);
  view.setUint32(0, 0x002a4949, true);
  view.setUint32(4, 8, true);
  const tags = new Map([
    [256, [3, 1, 16 * tiles]], [257, [3, 1, 16]], [258, [3, 1, 8]], [259, [3, 1, 1]], [262, [3, 1, 1]], [277, [3, 1, 1]],
    [322, [3, 1, 16]], [323, [3, 1, 16]], [324, [4, tiles, 200]], [325, [4, tiles, tableAt]], ...extra,
  ]);
  view.setUint16(8, tags.size, true);
  [...tags].sort(([p], [q]) => p - q).forEach(([tag, [type, count, value]], i) => {
    view.setUint16(10 + (i * 12), tag, true);
    view.setUint16(12 + (i * 12), type, true);
    view.setUint32(14 + (i * 12), count, true);
    view.setUint32(18 + (i * 12), value, true);
  });
  for (let i = 0; i < tiles && tiles > 1; i++) {
    view.setUint32(200 + (i * 4), 256 + (i * 256), true);
    view.setUint32(tableAt + (i * 4), 256, true);
    new Uint8Array(buffer, 256 + (i * 256), 256).fill(37 + (i * 17));
  }
  return buffer;
}

describe('damaged tables', () => {
  const dir = mkdtempSync(join(tmpdir(), 'geotiff-'));
  after(() => rmSync(dir, { recursive: true }));
  const sources = {
    'HTTP, size visible': (content) => fromCustomClient(new CappedClient(1e6, true, false, content)),
    'HTTP, size hidden': (content) => fromCustomClient(new CappedClient(1e6, false, false, content)),
    'a Node file': (content) => {
      writeFileSync(join(dir, 'a.tif'), new Uint8Array(content));
      return fromFile(join(dir, 'a.tif'));
    },
  };
  for (const [name, open] of Object.entries(sources)) {
    it(`refuses missing bytes before allocating them: ${name}`, async () => {
      const subIfds = await (await open(tiled(1, 256, 512, [[330, [4, 1 << 24, 512]]]))).getImage();
      const tile = await (await open(tiled(1, 256, 512, [[324, [4, 1, 256]], [325, [4, 1, 1 << 26]]]))).getImage();
      // 256 sample depths for a pixel of one sample.
      const depths = tiled(1, 256, 1024, [[258, [3, 256, 512]], [324, [4, 1, 256]], [325, [4, 1, 1 << 16]]]);
      new Uint16Array(depths, 512, 256).fill(8);
      const mismatch = await (await open(depths)).getImage();
      const before = process.memoryUsage().arrayBuffers;
      await rejects(subIfds.fileDirectory.loadValue('SubIFDs'));
      await rejects(tile.readRasters());
      await rejects(mismatch.readRasters({ samples: [0] }));
      expect(process.memoryUsage().arrayBuffers - before).to.be.below(1 << 21);
    });
  }

  it('ignores sample depths beyond SamplesPerPixel', async () => {
    const content = tiled(1, 256, 768, [[258, [3, 2, 0x00080008]], [324, [4, 1, 512]], [325, [4, 1, 256]]]);
    new Uint8Array(content, 512).forEach((_, i, pixels) => { pixels[i] = i; });
    const image = await (await fromArrayBuffer(content)).getImage();
    const [crop] = await image.readRasters({ window: [0, 0, 4, 1] });
    expect([...crop]).to.deep.equal([0, 1, 2, 3]);
    expect([...image.fileDirectory.getValue('BitsPerSample')]).to.deep.equal([8]); // what the decoders are given
  });

  it('fails on an IFD cut off inside its entries, its last one a byte count', async () => {
    const pixels = tiled(1, 256, 264 + 130, []);
    const view = new DataView(pixels);
    new Uint8Array(pixels).copyWithin(264, 8, 134); // 10 entries, the IFD now ends the file
    new Uint8Array(pixels, 8, 256).fill(37);
    view.setUint32(4, 264, true);
    view.setUint32(264 + 2 + (8 * 12) + 8, 8, true); // TileOffsets
    const first = async (content) => (await (await sources['HTTP, size visible'](content)).getImage()).readRasters();
    expect((await first(pixels.slice(0, 390)))[0][0]).to.equal(37); // only the next IFD offset is missing
    await rejects(first(pixels.slice(0, 382)), /Incomplete read/);
  });

  // Read with the IFD, or by index: a cut byte count must not become 0, which means an empty tile.
  for (const tableAt of [900, 4096]) {
    it(`fails on a tile whose byte count is cut off at ${tableAt}`, async () => {
      const whole = tiled(2, tableAt, tableAt + 8);
      const second = async (content) => (await (await sources['HTTP, size visible'](content)).getImage())
        .readRasters({ window: [16, 0, 17, 1] });
      expect((await second(whole))[0][0]).to.equal(54);
      await rejects(second(whole.slice(0, -4)), /Incomplete read/);
    });
  }
});
