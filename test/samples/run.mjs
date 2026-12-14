// Read public images (JPEG 2000 through dcm2niix) and compare them with
// tifffile's result (expected.json, written by reference.py): every page and
// level of a downloaded file, the busiest tile of a streamed one. Lossless
// levels must match exactly, lossy ones within `tolerance`: 1, or 4 for JPEG
// with subsampled chroma, which zune-jpeg upsamples unlike libjpeg-turbo.
//   bun test/samples/run.mjs            files under 100 MB, downloaded once
//   bun test/samples/run.mjs --all      large files too
//   bun test/samples/run.mjs NAME...    only these
//   --fetch-only                        download and verify, read nothing
// Bun, because dcm2niix's decoder needs browser-style workers.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { createFrameDecoder } from '@niivue/dcm2niix';
import { addDecoder, BaseDecoder, fromFile, fromUrl } from '../../dist-module/geotiff.js';

process.chdir(fileURLToPath(new URL('../..', import.meta.url)));
const CACHE = 'fixtures/samples';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readJson = (name) => JSON.parse(readFileSync(`test/samples/${name}`, 'utf8'));

async function locate({ name, file, url, zipped, sha256: want }) {
  if (file) return file;
  const path = `${CACHE}/${name}.tif`;
  if (existsSync(path) && (!want || sha256(readFileSync(path)) === want)) return path;
  // One zip member needs only its own byte range, not the whole archive.
  const headers = zipped ? { range: `bytes=${zipped.offset}-${zipped.offset + zipped.length - 1}` } : {};
  const response = await fetch(url, { headers });
  if (response.status !== (zipped ? 206 : 200)) throw new Error(`HTTP ${response.status} from ${url}`);
  const body = new Uint8Array(await response.arrayBuffer());
  const tiff = zipped ? inflateRawSync(body) : body;
  if (sha256(tiff) !== want) throw new Error(`checksum mismatch for ${url}`);
  mkdirSync(CACHE, { recursive: true });
  writeFileSync(`${path}.part`, tiff);
  renameSync(`${path}.part`, path);
  return path;
}

async function imageAt(tiff, page, level) {
  const main = await tiff.getImage(page);
  if (level === 0) return main;
  const offsets = await main.fileDirectory.loadValue('SubIFDs');
  const ifd = await tiff.parser.parseFileDirectoryAt(Number(offsets[level - 1]));
  return new main.constructor(ifd, main.littleEndian, false, main.source);
}

async function check(tiff, { page, level, width, height, window, type, sha256: want, points }, tolerance = 1) {
  const image = await imageAt(tiff, page, level);
  const at = `page ${page} level ${level}`;
  if (image.getWidth() !== width || image.getHeight() !== height) {
    throw new Error(`${at}: ${image.getWidth()}x${image.getHeight()}, expected ${width}x${height}`);
  }
  const hash = createHash('sha256');
  const rows = image.getTileHeight();
  const [left, top, right, bottom] = window ?? [0, 0, width, height];
  const rowSamples = (right - left) * image.getSamplesPerPixel();
  for (let y = top; y < bottom; y += rows) {
    const end = Math.min(bottom, y + rows);
    const got = await image.readRasters({ window: [left, y, right, end], interleave: true });
    if (got.constructor.name !== type) throw new Error(`${at}: ${got.constructor.name}, expected ${type}`);
    if (want) hash.update(new Uint8Array(got.buffer, got.byteOffset, got.byteLength));
    for (const [index, value] of points ?? []) {
      const i = index - ((y - top) * rowSamples);
      if (i >= 0 && i < got.length && Math.abs(got[i] - value) > tolerance) {
        throw new Error(`${at}: sample ${index} is ${got[i]}, expected ${value}`);
      }
    }
  }
  if (want && hash.digest('hex') !== want) throw new Error(`${at}: samples differ from tifffile`);
}

const args = process.argv.slice(2);
const names = args.filter((a) => !a.startsWith('--'));
const samples = readJson('samples.json').filter(({ name, tier }) => (
  names.length ? names.includes(name) : tier !== 'large' || args.includes('--all')));
if (names.length > samples.length) throw new Error(`unknown sample in: ${names.join(' ')}`);

const frames = createFrameDecoder({ workers: 4 });
addDecoder([33003, 33005, 34712], async () => class extends BaseDecoder {
  async decodeBlock(buffer) {
    const { samples } = await frames.decode(new Uint8Array(buffer), { output: 'samples' });
    if (samples.BYTES_PER_ELEMENT === 2 && !this.parameters.littleEndian) {
      for (let i = 0; i < samples.length; i++) samples[i] = (samples[i] << 8) | (samples[i] >> 8);
    }
    return samples.buffer;
  }
}, undefined, false);

const expected = args.includes('--fetch-only') ? null : readJson('expected.json');
let failed = 0;
for (const sample of samples) {
  try {
    const path = sample.stream ? null : await locate(sample);
    if (expected) {
      const tiff = await (path ? fromFile(path) : fromUrl(sample.url));
      for (const image of expected[sample.name]) await check(tiff, image, sample.tolerance);
      await tiff.close();
    }
    console.log(`ok   ${sample.name}: ${expected ? `${expected[sample.name].length} images, ` : ''}${sample.covers}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${sample.name}: ${error.message}`);
  }
}
await frames.terminate();
process.exit(failed ? 1 : 0);
