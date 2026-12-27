import { parseByteRanges, parseContentRange, parseContentType } from './httputils.js';
import { BaseSource } from './basesource.js';
import { BlockedSource } from './blockedsource.js';

import { FetchClient } from './client/fetch.js';
import { XHRClient } from './client/xhr.js';
import { HttpClient } from './client/http.js';

/**
 * @typedef {Object} RemoteSourceOptions
 * @property {Record<string, string>} [headers={}] Additional headers to add to each request
 * @property {number} [maxRanges=0] Maximum number of ranges to request in a single HTTP request. 0 means no multi-range requests.
 * @property {boolean} [allowFullFile=false] Whether to allow full file responses when requesting ranges
 * @property {boolean} [forceXHR=false] When the Fetch API would be used, force using XMLHttpRequest instead.
 */

/**
 * @typedef {Object} BlockedSourceOptions
 * @property {number} [blockSize] Block size for a BlockedSource. When not set, no blocking will be applied.
 * @property {number} [cacheSize=100] The number of blocks to cache.
 * @property {number} [maxGap=0] Maximum byte gap between blocks to merge into one range request.
 */

class RemoteSource extends BaseSource {
  /**
   * @param {import("../geotiff.js").BaseClient} client
   * @param {RemoteSourceOptions} options
   */
  constructor(client, { headers, maxRanges = 0, allowFullFile } = {}) {
    super();
    this.client = client;
    this.headers = headers;
    this.maxRanges = maxRanges;
    this.allowFullFile = allowFullFile;
    /** @type {number|null} */
    this._fileSize = null;
  }

  /**
   * @param {import('./basesource.js').Slice[]} slices
   * @param {AbortSignal} [signal]
   * @returns {Promise<ArrayBufferLike[]>}
   */
  async fetch(slices, signal) {
    // if we allow multi-ranges, split the incoming request into that many sub-requests
    // and join them afterwards
    if (this.maxRanges >= slices.length) {
      return this.fetchSlices(slices, signal).then((results) => results.map((r) => r.data));
    } else if (this.maxRanges > 0 && slices.length > 1) {
      // TODO: split into multiple multi-range requests

      // const subSlicesRequests = [];
      // for (let i = 0; i < slices.length; i += this.maxRanges) {
      //   subSlicesRequests.push(
      //     this.fetchSlices(slices.slice(i, i + this.maxRanges), signal),
      //   );
      // }
      // return (await Promise.all(subSlicesRequests)).flat();
    }

    // otherwise make a single request for each slice
    return Promise.all(
      slices.map(async (slice) => {
        const { data, offset } = await this.fetchSlice(slice, signal);
        // A full-file (200) reply starts at 0 and runs to EOF, not to the slice end.
        const start = slice.offset - offset;
        const out = start === 0 && data.byteLength <= slice.length ? data : data.slice(start, start + slice.length);
        if (slice.exact && out.byteLength < Math.min(slice.length, (this._fileSize ?? Infinity) - slice.offset)) {
          throw new Error(`Incomplete read: bytes ${slice.offset}-${slice.offset + slice.length - 1}`);
        }
        return out;
      }),
    );
  }

  /**
   * @param {Array<import('./basesource.js').Slice>} slices
   * @param {AbortSignal} [signal]
   * @returns {Promise<Array<import('./basesource.js').SliceWithData>>}
   */
  async fetchSlices(slices, signal) {
    const response = await this.client.request({
      headers: {
        ...this.headers,
        Range: `bytes=${slices
          .map(({ offset, length }) => `${offset}-${offset + length - 1}`)
          .join(',')
        }`,
      },
      signal,
    });

    if (!response.ok) {
      throw new Error('Error fetching data.');
    } else if (response.status === 206) {
      const { type, params } = parseContentType(response.getHeader('content-type'));
      if (type === 'multipart/byteranges') {
        const byteRanges = parseByteRanges(await response.getData(), params.boundary);
        this._fileSize = byteRanges[0].fileSize || null;
        return byteRanges;
      }

      const data = await response.getData();

      const { start, end, total } = parseContentRange(response.getHeader('content-range'));
      this._fileSize = total || null;
      /** @type {import('./basesource.js').SliceWithData[]} */
      const first = [{
        data,
        offset: start,
        length: end + 1 - start,
      }];

      if (slices.length > 1) {
        // we requested more than one slice, but got only the first
        // unfortunately, some HTTP Servers don't support multi-ranges
        // and return only the first

        // get the rest of the slices and fetch them iteratively
        const others = await Promise.all(slices.slice(1).map((slice) => this.fetchSlice(slice, signal)));
        return first.concat(others);
      }
      return first;
    } else {
      if (!this.allowFullFile) {
        throw new Error('Server responded with full file');
      }
      const data = await response.getData();
      this._fileSize = data.byteLength;
      return [{
        data,
        offset: 0,
        length: data.byteLength,
      }];
    }
  }

  /**
   * @param {import('./basesource.js').Slice} slice
   * @param {AbortSignal} [signal]
   * @returns {Promise<import('./basesource.js').SliceWithData>}
   */
  async fetchSlice(slice, signal) {
    const { offset, length } = slice;
    // Resume short 206 replies (capped servers). While the size is unknown, a
    // follow-up re-reads the last byte, so a mid-file one never starts past EOF
    // (a cross-origin 416 often lacks CORS headers, and fetch then throws). A
    // reply of only that byte is EOF or a cap ending at the cursor: a request
    // at the cursor decides. A 416 there sets the size; two TypeErrors (the
    // hidden 416, indistinguishable from a network failure, so retried once)
    // end this slice unless a known size rules EOF out.
    let end = offset + length;
    /** @type {Uint8Array[]} */
    const parts = [];
    let cursor = offset;
    let lastByte = -1;
    let probing = false;
    let probeErrors = 0;
    for (;;) {
      // A concurrent read may learn the size: re-clip each pass.
      end = Math.min(end, this._fileSize ?? end);
      if (cursor >= end) {
        break;
      }
      const from = !probing && parts.length > 0 && this._fileSize === null ? cursor - 1 : cursor;
      const overlap = from < cursor;
      let response;
      try {
        response = await this.client.request({
          headers: {
            ...this.headers,
            Range: `bytes=${from}-${end - 1}`,
          },
          signal,
        });
      } catch (error) {
        // An abort may carry any reason, even a TypeError: never EOF.
        if (!probing || !(error instanceof TypeError) || signal?.aborted || (this._fileSize ?? cursor) !== cursor) {
          throw error;
        }
        if (++probeErrors === 2) {
          break;
        }
        continue;
      }
      if (probing && response.status === 416) {
        const header = response.getHeader('content-range');
        const { start, total } = parseContentRange(header);
        if ((this._fileSize ?? cursor) !== cursor || (header != null && (!Number.isNaN(start) || total !== cursor))) {
          throw new Error('Inconsistent file size.');
        }
        this._fileSize = cursor;
        break;
      }
      probing = false;
      probeErrors = 0;

      // check the response was okay and if the server actually understands range requests
      if (!response.ok) {
        throw new Error('Error fetching data.');
      } else if (response.status !== 206) {
        if (!this.allowFullFile) {
          throw new Error('Server responded with full file');
        }
        const data = await response.getData();
        this._fileSize = data.byteLength;
        return {
          data,
          offset: 0,
          length: data.byteLength,
        };
      }

      const header = response.getHeader('content-range');
      const { start, end: last, total } = parseContentRange(header);
      const data = new Uint8Array(await response.getData());
      const n = data.length;
      // A hidden Content-Range (CORS) is assumed to start where requested.
      const spanOk = header
        ? start === from && last + 1 - start === n && last < end && !(last >= total)
        : from + n <= end;
      if (n === 0 || !spanOk || (overlap && data[0] !== lastByte)) {
        throw new Error('Invalid range response.');
      }
      if (total >= 0) {
        if (this._fileSize !== null && this._fileSize !== total) {
          throw new Error('Inconsistent file size.');
        }
        this._fileSize = total;
      } else if (overlap && n === 1) {
        probing = true;
        continue;
      }
      parts.push(overlap ? data.subarray(1) : data);
      lastByte = data[n - 1];
      cursor = from + n;
    }

    if (parts.length === 1) {
      return { data: parts[0].buffer, offset, length };
    }
    const joined = new Uint8Array(cursor - offset);
    for (let i = 0, at = 0; i < parts.length; at += parts[i].length, ++i) {
      joined.set(parts[i], at);
    }
    return { data: joined.buffer, offset, length };
  }

  get fileSize() {
    return this._fileSize;
  }
}

/**
 * @param {BaseSource} source
 * @param {BlockedSourceOptions} blockedSourceOptions
 * @returns {BaseSource}
 */
function maybeWrapInBlockedSource(source, { blockSize, cacheSize, maxGap }) {
  if (blockSize === undefined) {
    return source;
  }
  return new BlockedSource(source, { blockSize, cacheSize, maxGap });
}

/**
 * @param {string} url
 * @param {RemoteSourceOptions & BlockedSourceOptions & { credentials?: RequestCredentials}} [param1]
 * @returns {BaseSource}
 */
export function makeFetchSource(url, { headers = {}, credentials, maxRanges = 0, allowFullFile = false, ...blockOptions } = {}) {
  const client = new FetchClient(url, credentials);
  const source = new RemoteSource(client, { headers, maxRanges, allowFullFile });
  return maybeWrapInBlockedSource(source, blockOptions);
}

/**
 * @param {string} url
 * @param {RemoteSourceOptions & BlockedSourceOptions} [param1]
 * @returns {BaseSource}
 */
export function makeXHRSource(url, { headers = {}, maxRanges = 0, allowFullFile = false, ...blockOptions } = {}) {
  const client = new XHRClient(url);
  const source = new RemoteSource(client, { headers, maxRanges, allowFullFile });
  return maybeWrapInBlockedSource(source, blockOptions);
}

/**
 * @param {string} url
 * @param {RemoteSourceOptions & BlockedSourceOptions} [param1]
 * @returns {BaseSource}
 */
export function makeHttpSource(url, { headers = {}, maxRanges = 0, allowFullFile = false, ...blockOptions } = {}) {
  const client = new HttpClient(url);
  const source = new RemoteSource(client, { headers, maxRanges, allowFullFile });
  return maybeWrapInBlockedSource(source, blockOptions);
}

/**
 * @param {import("../geotiff.js").BaseClient} client
 * @param {RemoteSourceOptions & BlockedSourceOptions} [param1]
 * @returns {BaseSource}
 */
export function makeCustomSource(client, { headers = {}, maxRanges = 0, allowFullFile = false, ...blockOptions } = {}) {
  const source = new RemoteSource(client, { headers, maxRanges, allowFullFile });
  return maybeWrapInBlockedSource(source, blockOptions);
}

/**
 *
 * @param {string} url
 * @param {RemoteSourceOptions & BlockedSourceOptions} options
 */
export function makeRemoteSource(url, { forceXHR = false, ...clientOptions } = {}) {
  if (typeof fetch === 'function' && !forceXHR) {
    return makeFetchSource(url, clientOptions);
  }
  if (typeof XMLHttpRequest !== 'undefined') {
    return makeXHRSource(url, clientOptions);
  }
  return makeHttpSource(url, clientOptions);
}
