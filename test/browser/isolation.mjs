// Format isolation: the built demo fetches the chunk holding the WASM core only
// after a TIFF is opened. Usage: node isolation.mjs <demo dist> <svs>
import { createRequire } from 'module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const http = require('http'); const serveStatic = require('serve-static'); const finalhandler = require('finalhandler');
const { chromium } = require('playwright');
const [dist, svs] = process.argv.slice(2);
// Start of the inlined core's base64 (unique to this package's WASM).
const CORE = require('fs').readFileSync(new URL('../../src/wasm/core.wasm.js', import.meta.url), 'utf8').match(/\("([A-Za-z0-9+/]{40})/)[1];
let failed = false;
const serve = serveStatic(dist); const data = serveStatic(require('path').dirname(svs));
const server = http.createServer((req, res) => { if (req.url.startsWith('/data/')) { req.url = req.url.slice(5); return data(req, res, finalhandler(req, res)); } serve(req, res, finalhandler(req, res)); }).listen(0, '127.0.0.1');
await new Promise((ok) => server.once('listening', ok));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
for (const [label, query] of [['idle page (no TIFF)', '?url='], ['TIFF opened', `?url=/data/${require('path').basename(svs)}`]]) {
  const page = await browser.newPage();
  const wasmChunks = [];
  page.on('response', async (r) => { if (r.url().endsWith('.js')) { const body = await r.text().catch(() => ''); if (body.includes(CORE)) wasmChunks.push(r.url().split('/').pop()); } });
  await page.goto(`${origin}/index.html${query}`);
  await page.waitForTimeout(4000);
  const ok = query === '?url=' ? wasmChunks.length === 0 : wasmChunks.length === 1;
  failed ||= !ok;
  console.log(`${label}: core chunk fetched: ${wasmChunks.join(', ') || 'none'} ${ok ? 'ok' : 'FAIL'}`);
  await page.close();
}
await browser.close(); server.close();
process.exit(failed ? 1 : 0);
