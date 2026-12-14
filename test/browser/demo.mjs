// Drives the built demo-ext-tile (base /a/b/demo/) in three browsers: SVS by
// URL (Range, Pool) and by local file. Usage: node m7-demo.mjs <demo dist> <svs> [more svs...]
import { createRequire } from 'module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const http = require('http');
const serveStatic = require('serve-static');
const finalhandler = require('finalhandler');
const { chromium, firefox, webkit } = require('playwright');
const { basename, dirname } = require('path');
const [dist, ...slides] = process.argv.slice(2);
const BASE = '/a/b/demo/';
const serveDist = serveStatic(dist);
const serveData = Object.fromEntries(slides.map((s) => [basename(s), serveStatic(dirname(s))]));
const server = http.createServer((req, res) => {
  const done = finalhandler(req, res);
  if (req.url.startsWith(BASE)) { req.url = req.url.slice(BASE.length - 1); return serveDist(req, res, done); }
  if (req.url.startsWith('/data/')) { const name = decodeURIComponent(req.url.slice(6)); req.url = '/' + encodeURIComponent(name); return serveData[name](req, res, done); }
  res.statusCode = 404; res.end();
}).listen(0, '127.0.0.1');
await new Promise((ok) => server.once('listening', ok));
const origin = `http://127.0.0.1:${server.address().port}`;
let failed = false;
for (const [name, type] of [['chromium', chromium], ['firefox', firefox], ['webkit', webkit]]) {
  const browser = await type.launch();
  for (const slide of slides) {
    for (const mode of ['url', 'file']) {
      const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
      const problems = [];
      let workers = 0;
      page.on('pageerror', (e) => problems.push(`pageerror ${e.message}`));
      page.on('requestfailed', (r) => problems.push(`requestfailed ${r.url()}`));
      page.on('response', (r) => { if (r.status() >= 400) problems.push(`${r.status()} ${r.url()}`); });
      page.on('worker', () => workers++);
      const url = mode === 'url' ? `${origin}${BASE}index.html?url=${encodeURIComponent(`/data/${basename(slide)}`)}` : `${origin}${BASE}index.html?url=`;
      await page.goto(url);
      if (mode === 'file') await page.setInputFiles((await page.$('#files')) ? '#files' : '#file', slide);
      const readText = () => page.evaluate(() => ({
        hud: document.getElementById('hud')?.textContent || '',
        st: document.getElementById('status')?.textContent || '',
      }));
      let text = '';
      try {
        await page.waitForFunction(() => {
          const hud = document.getElementById('hud')?.textContent || '';
          const st = document.getElementById('status')?.textContent || '';
          return (/\d+ levels/.test(hud) && /[1-9]\d*\/\d+ done/.test(hud))
            || /\d+ levels, [1-9]\d* tiles/.test(st);
        }, null, { timeout: 60000 });
        await page.waitForTimeout(1500); // let visible tiles finish
        const { hud, st } = await readText();
        text = hud ? hud.replace(/\s+/g, ' ').trim() : st;
      } catch {
        const { hud, st } = await readText();
        text = `TIMEOUT: ${st} | ${hud}`;
      }
      const ok = !text.startsWith('TIMEOUT') && (/\bfailures 0\b/.test(text) || / 0 failed/.test(text)) && problems.length === 0;
      failed ||= !ok;
      console.log(`${name} ${mode} ${basename(slide)}: ${ok ? 'ok' : 'FAIL'} | ${text} | workers ${workers}${problems.length ? ` | ${problems.slice(0, 3).join('; ')}` : ''}`);
      await page.close();
    }
  }
  await browser.close();
}
server.close();
process.exit(failed ? 1 : 0);
