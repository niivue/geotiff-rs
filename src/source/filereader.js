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
    const data = await this.file.slice(slice.offset, slice.offset + slice.length).arrayBuffer();
    if (signal?.aborted) {
      throw new AbortError('Request aborted');
    }
    return { data, offset: slice.offset, length: data.byteLength };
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
