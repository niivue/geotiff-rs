// Browser check: readRGB of an SVS JPEG tile, main thread and Pool workers, in
// Chromium, Firefox and WebKit, must equal the Node result byte for byte.
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import finalhandler from 'finalhandler';
import http from 'http';
import serveStatic from 'serve-static';
import { join, resolve } from 'path';
import { chromium, firefox, webkit } from 'playwright';
import { fromArrayBuffer } from '../../dist-module/geotiff.js';

const root = resolve(import.meta.dirname, '../..');
const svs = 'fixtures/CMU-1-Small-Region.svs';
execFileSync('bun', ['build', 'test/browser/page.js', '--outfile', 'target/browser/page.js', '--target', 'browser'], { cwd: root, stdio: 'inherit' });

const b = readFileSync(join(root, svs));
const image = await (await fromArrayBuffer(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))).getImage(0);
const want = await image.readRGB({ window: [240, 240, 480, 480], interleave: true, enableAlpha: true });

const serve = serveStatic(root);
const server = http.createServer((req, res) => {
  if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<script type="module" src="/target/browser/page.js"></script>'); return; }
  serve(req, res, finalhandler(req, res));
}).listen(0, '127.0.0.1');
await new Promise((ok) => server.once('listening', ok));
let failed = false;
for (const [name, type] of [['chromium', chromium], ['firefox', firefox], ['webkit', webkit]]) {
  const browser = await type.launch();
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error(name, e));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => window.readTile);
  const got = await page.evaluate((url) => window.readTile(url), `/${svs}`);
  for (const mode of ['plain', 'pooled']) {
    const ok = got[mode].length === want.length && got[mode].every((v, i) => v === want[i]);
    console.log(`${name} ${browser.version()} ${mode}: ${ok ? 'ok' : 'MISMATCH'}`);
    failed ||= !ok;
  }
  await browser.close();
}
server.close();
process.exit(failed ? 1 : 0);
