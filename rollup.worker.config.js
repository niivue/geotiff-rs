import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import { terser } from 'rollup-plugin-terser';

// Upstream's worker build minus Babel (ES2022 targets need no transpiling):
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

export default function create() {
  const source = ${JSON.stringify(code)};
  // Node's web-worker needs a data: URL; Bun rejects one this long
  // (NameTooLong), so Bun and browsers get a Blob URL.
  return new Worker(typeof Buffer !== 'undefined' && typeof Bun === 'undefined'
    ? 'data:application/javascript;base64,' + Buffer.from(source, 'binary').toString('base64')
    : URL.createObjectURL(new Blob([source], { type: 'application/javascript' })));
}`;
      },
    },
  ],
};
