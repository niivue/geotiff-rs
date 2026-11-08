import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import { terser } from 'rollup-plugin-terser';

// Upstream's worker build minus Babel (ES2020+ targets need no transpiling):
// bundles tsc's output (src has .ts modules) and serializes the decoder worker so it loads without import.meta.url.
export default {
  input: 'dist-module/worker/decoder.js',
  output: {
    file: 'dist-module/worker/create.js',
    format: 'module',
    inlineDynamicImports: true,
  },
  plugins: [
    {
      // The pool posts the compiled core to its workers; keep the bytes out of the worker.
      name: 'stub wasm bytes',
      load: (id) => (/\/wasm\/(core|j2k)\.wasm\.js$/.test(id) ? "export default '';" : null),
    },
    resolve({ browser: true }),
    commonjs(),
    terser(),
    {
      name: 'serialize worker and export create function',
      renderChunk(code) {
        return `\
import Worker from 'web-worker';

const source = ${JSON.stringify(code)};
let blobUrl;

export default function create() {
  // Node's web-worker needs a data: URL; Bun rejects one this long
  // (NameTooLong), so Bun and browsers get a Blob URL, one per page: per-worker
  // URLs were never revoked (~250 KB each).
  if (typeof Buffer !== 'undefined' && typeof Bun === 'undefined') {
    return new Worker('data:application/javascript;base64,' + Buffer.from(source, 'binary').toString('base64'));
  }
  blobUrl ??= URL.createObjectURL(new Blob([source], { type: 'application/javascript' }));
  return new Worker(blobUrl);
}`;
      },
    },
  ],
};
