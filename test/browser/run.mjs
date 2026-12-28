// Browser check: readRasters windows of JPEG (SVS), Deflate, LZW and
// PackBits files with predictors 2 and 3, main thread and Pool workers, in Chromium,
// Firefox and WebKit, must equal the Node result byte for byte.
import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import finalhandler from 'finalhandler';
import http from 'http';
import serveStatic from 'serve-static';
import { join, resolve } from 'path';
import { chromium, firefox, webkit } from 'playwright';
import { fromArrayBuffer } from '../../dist-module/geotiff.js';

const root = resolve(import.meta.dirname, '../..');
const svs = 'fixtures/CMU-1-Small-Region.svs';
execFileSync('bun', ['build', 'test/browser/page.js', '--outfile', 'target/browser/page.js', '--target', 'browser'], { cwd: root, stdio: 'inherit' });

// The SVS is downloaded (README); without it the check runs on checked-in files only.
const CASES = [
  ...(existsSync(join(root, svs)) ? [[svs, [240, 240, 480, 480]]] : []),
  ['test/core/rgb_zip_pred_tiled.tif', [5, 7, 41, 53]],
  ['test/core/gray_lzw_pred.tif', [0, 0, 47, 59]],
  ['test/core/bw_packbits.tif', [3, 3, 40, 50]],
  ['test/core/f32_zip_pred_tiled.tif', [0, 0, 47, 59]],
];
const want = {};
for (const [path, window_] of CASES) {
  const b = readFileSync(join(root, path));
  const image = await (await fromArrayBuffer(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))).getImage(0);
  want[`/${path}`] = Array.from(await image.readRasters({ window: window_, interleave: true }));
}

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
  await page.waitForFunction(() => window.readFiles);
  const got = await page.evaluate((cases) => window.readFiles(cases), CASES.map(([p, w]) => [`/${p}`, w]));
  for (const mode of ['plain', 'pooled']) {
    const bad = Object.keys(want).filter((url) => {
      const g = got[url][mode];
      return g.length !== want[url].length || g.some((v, i) => !Object.is(v, want[url][i]));
    });
    console.log(`${name} ${browser.version()} ${mode}: ${bad.length ? `MISMATCH ${bad}` : `ok (${CASES.length} files)`}`);
    failed ||= bad.length > 0;
  }
  const shown = await page.evaluate((cases) => window.showTiles(cases), [
    ...(existsSync(join(root, svs)) ? [[`/${svs}`, [240, 240, 480, 480]]] : []),
    ['/test/core/rgb_jpeg_rgb_tiled.tif', [16, 16, 32, 32]],
    ['/test/core/rgb_jpeg_ycbcr_tiled.tif', [16, 16, 32, 32]],
  ]);
  console.log(`${name} display: ${shown.length ? `MISMATCH ${shown}` : 'ok'}`);
  failed ||= shown.length > 0;
  await browser.close();
}
server.close();
process.exit(failed ? 1 : 0);
