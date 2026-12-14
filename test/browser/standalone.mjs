// Standalone runtime check: the standalone /tiff build (scripts/standalone-test.sh,
// WORK=dir) served under a nested path, streaming the SVS by HTTP Range through
// TiffSlideSource.fromUrl in Chromium, Firefox and WebKit. Tile 0 of every
// level must equal Node's readRGB of the same window (RGB -> RGBA).
// Usage: node test/browser/standalone.mjs <dir containing dist/standalone>
import finalhandler from 'finalhandler';
import { readFileSync } from 'fs';
import http from 'http';
import { join, resolve } from 'path';
import { chromium, firefox, webkit } from 'playwright';
import serveStatic from 'serve-static';
import { fromArrayBuffer } from '../../dist-module/geotiff.js';

const root = resolve(import.meta.dirname, '../..');
const workDir = resolve(process.argv[2]);
const standalone = join(workDir, 'dist/standalone');
const niivueDist = join(workDir, 'node_modules/@niivue/niivue/dist');
const svs = 'fixtures/CMU-1-Small-Region.svs';
const BASE = '/a/b/tiff/'; // nested deployment path

const serveBuild = serveStatic(standalone);
const serveNiivue = serveStatic(niivueDist);
const serveRoot = serveStatic(root); // serve-static answers Range with 206
const server = http.createServer((req, res) => {
  if (req.url === '/') {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><script type="importmap">{"imports":{"@niivue/niivue":"/niivue/standalone/niivue.js"}}</script>');
    return;
  }
  if (req.url.startsWith('/niivue/')) {
    req.url = req.url.slice('/niivue'.length);
    serveNiivue(req, res, finalhandler(req, res));
  } else if (req.url.startsWith(BASE)) {
    req.url = req.url.slice(BASE.length - 1);
    serveBuild(req, res, finalhandler(req, res));
  } else {
    serveRoot(req, res, finalhandler(req, res));
  }
}).listen(0, '127.0.0.1');
await new Promise((ok) => server.once('listening', ok));
const origin = `http://127.0.0.1:${server.address().port}`;

// Node reference: readRGB of tile 0's window on each pyramid level, as RGBA.
const b = readFileSync(join(root, svs));
const tiff = await fromArrayBuffer(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));

let failed = false;
for (const [name, type] of [['chromium', chromium], ['firefox', firefox], ['webkit', webkit]]) {
  const browser = await type.launch();
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error(name, e));
  await page.goto(`${origin}/`);
  const got = await page.evaluate(async ([base, url]) => {
    const { TiffSlideSource } = await import(base + 'tiff.js');
    const source = await TiffSlideSource.fromUrl(url);
    const events = [];
    source.bind({ addWireBytes() {}, rangeHit() {}, pushRangeEvent: (e) => events.push(e), updateRangeEvent() {} });
    const tiles = [];
    for (const level of source.manifest.levels) {
      tiles.push({ level: level.index, width: level.width, tile: level.tiles[0],
        bytes: Array.from(await source.fetchTileBytes(level, level.tiles[0], `t${level.index}`)) });
    }
    source.dispose();
    return { tiles, events: events.length };
  }, [BASE, `${origin}/${svs}`]);
  let ok = got.tiles.length > 0;
  for (const t of got.tiles) {
    let image;
    for (let i = 0; i < await tiff.getImageCount(); i++) {
      const candidate = await tiff.getImage(i);
      if (candidate.isTiled && candidate.getWidth() === t.width) image = candidate;
    }
    const rgb = await image.readRGB({ window: [0, 0, t.tile.width, t.tile.height], interleave: true });
    const same = t.bytes.length === (rgb.length / 3) * 4
      && t.bytes.every((v, i) => v === ((i & 3) === 3 ? 255 : rgb[(i >> 2) * 3 + (i & 3)]));
    ok &&= same;
  }
  console.log(`${name} ${browser.version()} standalone ${BASE}: ${got.tiles.length} level(s), ${ok ? 'ok' : 'MISMATCH'}`);
  failed ||= !ok;
  await browser.close();
}
server.close();
process.exit(failed ? 1 : 0);
