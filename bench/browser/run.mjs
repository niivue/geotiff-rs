// Bundles bench.js and runs it in Chromium, Firefox and WebKit (main thread
// and worker). Usage: node bench/browser/run.mjs [file] [imageIndex]
import { execFileSync } from 'child_process';
import finalhandler from 'finalhandler';
import http from 'http';
import serveStatic from 'serve-static';
import { resolve } from 'path';
import { chromium, firefox, webkit } from 'playwright';

const root = resolve(import.meta.dirname, '../..');
const READ_FILES = ['test/data/stripped.tiff', 'test/data/packbits.tiff', 'test/data/lzw.tiff', 'test/data/deflate.tiff',
  'test/data/deflate_predictor_tiled.tiff', 'test/data/float32zstd.tiff', 'fixtures/CMU-1-Small-Region.svs'];
const [file = 'fixtures/CMU-1-Small-Region.svs', index = '0'] = process.argv.slice(2);
execFileSync('bun', ['build', 'bench/browser/bench.js', '--outfile', 'target/bench/bench.js', '--target', 'browser'], { cwd: root, stdio: 'inherit' });
const serve = serveStatic(root);
const server = http.createServer((req, res) => {
  if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<script type="module" src="/target/bench/bench.js"></script>'); return; }
  serve(req, res, finalhandler(req, res));
}).listen(0, '127.0.0.1');
await new Promise((ok) => server.once('listening', ok));
const base = `http://127.0.0.1:${server.address().port}`;
for (const [name, type] of [['chromium', chromium], ['firefox', firefox], ['webkit', webkit]]) {
  const browser = await type.launch();
  const page = await browser.newPage();
  await page.goto(base);
  await page.waitForFunction(() => window.runBench);
  const main = await page.evaluate(([f, i]) => window.runBench(`/${f}`, i), [file, +index]);
  const worker = await page.evaluate(([f, i]) => new Promise((ok) => {
    const w = new Worker('/target/bench/bench.js', { type: 'module' });
    w.onmessage = (e) => ok(e.data);
    w.postMessage([`/${f}`, i]);
  }), [file, +index]);
  console.log(name, browser.version(), JSON.stringify({ main, worker }));
  const reads = await page.evaluate((urls) => window.runRead(urls), READ_FILES.map((f) => `/${f}`));
  for (const [url, r] of Object.entries(reads)) {
    console.log(`  ${name} ${url}: ${JSON.stringify(r)}${r.port ? ` ${(r.upstream / r.port).toFixed(1)}x` : ''}`);
  }
  await browser.close();
}
server.close();
