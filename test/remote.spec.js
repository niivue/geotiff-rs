// Capped and EOF-clipped 206 replies through fromCustomClient.
import { expect } from 'chai';
import { rejects } from 'node:assert/strict';
import { readFileSync } from 'fs';
import { BaseClient, BaseResponse, fromArrayBuffer, fromCustomClient } from '../dist-module/geotiff.js';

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
  constructor(cap, expose, aligned = false) {
    super('mem');
    Object.assign(this, { cap, expose, aligned, ranges: [] });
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
    if (start >= bytes.byteLength) {
      if (!this.expose) throw new TypeError('Failed to fetch');
      return new Response(416, new ArrayBuffer(0), { 'content-range': `bytes */${bytes.byteLength}` });
    }
    const capEnd = this.aligned ? (Math.floor(start / this.cap) + 1) * this.cap : start + this.cap;
    const end = Math.min(bytes.byteLength, last + 1, capEnd);
    const range = { 'content-range': `bytes ${start}-${end - 1}/${bytes.byteLength}` };
    return new Response(206, bytes.slice(start, end), this.expose ? range : {});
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

  it('requires an exposed 416 to report an unsatisfied range', async () => {
    const client = new CappedClient(100, false, true);
    const request = client.request.bind(client);
    client.request = (opts) => (opts.headers.Range.startsWith('bytes=100-')
      ? new Response(416, new ArrayBuffer(0), { 'content-range': 'bytes 0-99/100' })
      : request(opts));
    await rejects(fromCustomClient(client, { blockSize: undefined }), /Inconsistent file size/);
  });

  it('an abort with a TypeError reason during a confirmation is not EOF', async () => {
    const client = new CappedClient(100, false, true);
    const tiff = await fromCustomClient(client, { blockSize: 512 });
    const image = await tiff.getImage();
    client.controller = new AbortController();
    client.abortAt = 1100; // a confirmation inside the first tile read
    await rejects(image.readRasters({ interleave: true, signal: client.controller.signal }));
    // Its own live signal: upstream retries blocks dropped by another read's abort only then.
    const fresh = new AbortController().signal;
    expect(await image.readRasters({ interleave: true, signal: fresh })).to.deep.equal(want);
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
