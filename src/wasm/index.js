import base64 from './core.wasm.js';

/**
 * @typedef {Object} CoreExports
 * @property {WebAssembly.Memory} memory
 * @property {(len: number) => number} alloc
 * @property {(ptr: number, len: number) => void} dealloc
 * @property {() => number} result_ptr
 * @property {(ptr: number, len: number, ...args: number[]) => number} decode_jpeg
 * @property {(ptr: number, len: number, ...args: number[]) => number} decode_tile
 */

/** @type {Promise<CoreExports>|undefined} */
let core;
/** @type {Promise<WebAssembly.Module>|undefined} */
let compiled;
/** @type {((module: WebAssembly.Module) => void)|undefined} */
let receiveModule;
if (!base64) {
  // Pool workers are built without the bytes: the pool posts the compiled module.
  compiled = new Promise((resolve) => { receiveModule = resolve; });
}

/** The compiled core, compiled once per realm (or received from the pool). */
export function getCoreModule() {
  // Async compile: browsers refuse synchronous compiles of large modules on the main thread.
  if (!compiled) {
    const text = atob(base64);
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      bytes[i] = text.charCodeAt(i);
    }
    compiled = WebAssembly.compile(bytes);
  }
  return compiled;
}

/** @param {WebAssembly.Module} module compiled core posted by the pool */
export function setCoreModule(module) {
  receiveModule?.(module);
}

/** @returns {Promise<CoreExports>} */
export function getCore() {
  if (!core) {
    core = getCoreModule().then((module) => WebAssembly.instantiate(module)).then((instance) => /** @type {CoreExports} */ (/** @type {unknown} */ (instance.exports)));
  }
  return core;
}

export const ErrorCode = { Malformed: 1, Unsupported: 2 };

/**
 * Copies input into WASM memory, runs a decoder export and copies the result out,
 * so returned data survives later decodes and memory growth.
 * @param {CoreExports} wasm
 * @param {'decode_jpeg'|'decode_tile'} fn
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
    core = undefined;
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
