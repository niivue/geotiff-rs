import { AbortError } from '../utils.js';
import { BaseSource } from './basesource.js';

class FileReaderSource extends BaseSource {
  /**
   * @param {Blob} file
   */
  constructor(file) {
    super();
    this.file = file;
  }

  get fileSize() {
    return this.file.size;
  }

  /**
   * @param {import('./basesource.js').Slice} slice
   * @param {AbortSignal} [signal]
   * @returns {Promise<import('./basesource.js').SliceWithData>}
   */
  async fetchSlice(slice, signal) {
    if (signal?.aborted) {
      throw new AbortError('Request aborted');
    }
    const blob = this.file.slice(slice.offset, slice.offset + slice.length);
    if (typeof blob.arrayBuffer === 'function') {
      const data = await blob.arrayBuffer();
      if (signal?.aborted) {
        throw new AbortError('Request aborted');
      }
      return {
        data,
        offset: slice.offset,
        length: data.byteLength,
      };
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      const onAbort = () => reader.abort();
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      reader.onload = () => {
        cleanup();
        const data = /** @type {ArrayBuffer} */ (reader.result);
        resolve({ data, offset: slice.offset, length: data.byteLength });
      };
      reader.onerror = (err) => { cleanup(); reject(err); };
      reader.onabort = (err) => { cleanup(); reject(err); };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      reader.readAsArrayBuffer(blob);
    });
  }
}

/**
 * Create a new source from a given file/blob.
 * @param {Blob} file The file or blob to read from.
 * @returns {FileReaderSource} The constructed source
 */
export function makeFileReaderSource(file) {
  return new FileReaderSource(file);
}
