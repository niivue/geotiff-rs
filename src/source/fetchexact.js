/**
 * Fetches a range whose length a damaged or hostile file may have made up: fails, before anything of that size is
 * allocated, unless the file holds all of it. (A plain read past a known end of file is padded with zeros.)
 * @param {import('./basesource.js').BaseSource} source
 * @param {number} offset
 * @param {number} length
 * @param {AbortSignal} [signal]
 * @returns {Promise<ArrayBufferLike>}
 */
export async function fetchExact(source, offset, length, signal) {
  /** @param {number} from */
  const read = async (from) => {
    // Checked again after the read, which may be the one to learn the size.
    const isPastEnd = () => offset + length > (source.fileSize ?? Infinity);
    const wanted = offset + length - from;
    const [data] = isPastEnd() ? [] : await source.fetch([{ offset: from, length: wanted, exact: true }], signal);
    if (!data || data.byteLength < wanted || isPastEnd()) {
      throw new Error(`Incomplete read: bytes ${offset}-${offset + length - 1}`);
    }
    return data;
  };
  if (length > 65536 && (source.fileSize ?? null) === null) {
    await read(offset + length - 1);
  }
  return read(offset);
}
