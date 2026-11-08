/**
 * @typedef {Object} CoreExports
 * @property {WebAssembly.Memory} memory
 * @property {(len: number) => number} alloc
 * @property {(ptr: number, len: number) => void} dealloc
 * @property {() => number} result_ptr
 * @property {(ptr: number, len: number, ...args: number[]) => number} decode_jpeg
 * @property {(ptr: number, len: number, ...args: number[]) => number} decode_tile
 * @property {(ptr: number, len: number, ...args: number[]) => number} decode_j2k
 */

/** @typedef {'core'|'j2k'} ModuleName */

// Each module's base64 is its own lazy chunk: `j2k` (JPEG 2000) loads only
// when a JPEG 2000 tile is decoded. Pool workers are built with empty strings
// and receive compiled modules from the pool (setCoreModule).
const SOURCES = {
  core: () => import('./core.wasm.js'),
  j2k: () => import('./j2k.wasm.js'),
};

/** @type {Partial<Record<ModuleName, Promise<WebAssembly.Module>>>} */
const compiled = {};
/** @type {Partial<Record<ModuleName, Promise<CoreExports>>>} */
let instances = {};

/**
 * The compiled module, compiled once per realm (or received from the pool).
 * @param {ModuleName} [name]
 */
export function getCoreModule(name = 'core') {
  compiled[name] ??= SOURCES[name]().then(({ default: base64 }) => {
    if (!base64) {
      throw new Error(name === 'j2k'
        ? 'JPEG 2000 decoder not built (GEOTIFF_J2K=0); register one with addDecoder'
        : 'WASM core missing');
    }
    const text = atob(base64);
    const gzipped = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      gzipped[i] = text.charCodeAt(i);
    }
    // The module is gzipped before base64 (scripts/build-wasm.sh).
    const stream = new Blob([gzipped]).stream().pipeThrough(new DecompressionStream('gzip'));
    // Async compile: browsers refuse synchronous compiles of large modules on the main thread.
    return new Response(stream).arrayBuffer().then((bytes) => WebAssembly.compile(bytes));
  });
  return /** @type {Promise<WebAssembly.Module>} */ (compiled[name]);
}

/**
 * Called in pool workers, before any job that needs the module.
 * @param {ModuleName} name
 * @param {WebAssembly.Module} module
 */
export function setCoreModule(name, module) {
  compiled[name] = Promise.resolve(module);
}

/**
 * @param {ModuleName} [name]
 * @returns {Promise<CoreExports>}
 */
export function getCore(name = 'core') {
  instances[name] ??= getCoreModule(name)
    .then((module) => WebAssembly.instantiate(module))
    .then((instance) => /** @type {CoreExports} */ (/** @type {unknown} */ (instance.exports)));
  return /** @type {Promise<CoreExports>} */ (instances[name]);
}

export const ErrorCode = { Malformed: 1, Unsupported: 2 };

/**
 * Throws unless a decoded frame fills the tile's width with the TIFF's samples
 * (one per plane when planar). A short last strip is fine: the raster copy
 * checks lengths.
 * @param {string} codec for the message
 * @param {{ width: number, components: number }} frame
 * @param {import('../compression/basedecoder.js').BaseDecoderParameters} parameters
 */
export function checkFrame(codec, frame, { tileWidth, bitsPerSample, planarConfiguration }) {
  const samples = planarConfiguration === 2 || typeof bitsPerSample === 'number' ? 1 : bitsPerSample.length;
  if (frame.width !== tileWidth || frame.components !== samples) {
    throw new Error(`${codec} frame ${frame.width} px x ${frame.components} samples does not match the tile (${tileWidth} px x ${samples})`);
  }
}

/**
 * Copies input into WASM memory, runs a decoder export and copies the result out,
 * so returned data survives later decodes and memory growth.
 * @param {CoreExports} wasm
 * @param {'decode_jpeg'|'decode_tile'|'decode_j2k'} fn
 * @param {Uint8Array} input
 * @param {...number} args extra decoder arguments (e.g. size limits)
 * @returns {{ data: Uint8Array, width: number, height: number, components: number } | number}
 *   the decoded samples, or an ErrorCode
 */
export function callDecoder(wasm, fn, input, ...args) {
  const inPtr = wasm.alloc(input.length);
  if (!inPtr) {
    throw new Error('WASM core out of memory');
  }
  new Uint8Array(wasm.memory.buffer, inPtr, input.length).set(input);
  let code;
  try {
    code = wasm[fn](inPtr, input.length, ...args);
  } catch (error) {
    // A trap (e.g. allocation beyond wasm32 limits) leaves the heap unknown: drop the instance.
    instances = {};
    throw new Error(`WASM core trapped: ${/** @type {Error} */ (error).message}`);
  }
  wasm.dealloc(inPtr, input.length);
  if (code) {
    return code;
  }
  const [ptr, len, width, height, components] = new Uint32Array(wasm.memory.buffer, wasm.result_ptr(), 5);
  const data = new Uint8Array(wasm.memory.buffer, ptr, len).slice();
  wasm.dealloc(ptr, len);
  return { data, width, height, components };
}
