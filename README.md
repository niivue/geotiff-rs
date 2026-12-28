# @niivue/geotiff-rs

The [geotiff.js](https://github.com/geotiffjs/geotiff.js) v3.1.0 **read** API with Rust/WASM decoders (JPEG, LZW, Deflate, PackBits), for NiiVue's `@niivue/nv-ext-tile`.

Not a general drop-in for `geotiff`:

- **Read-only.** The writer (`writeArrayBuffer`) is inherited from upstream and still exported, but unsupported and untested here. Do not use it.
- **No built-in JPEG 2000.** Aperio 33003/33005 and TIFF 34712 tiles need a decoder registered by the host (see [JPEG 2000](#jpeg-2000)); upstream cannot read them at all.
- Scope is NiiVue's TIFF/SVS read path; see [Compatibility limits](#compatibility-limits).

```json
"dependencies": { "geotiff": "npm:@niivue/geotiff-rs@3.1.0-rc.4" }
```

## Differences from upstream

- JPEG (tag 7) decodes in Rust/WASM: a SIMD decoder for baseline gray, RGB and YCbCr 4:4:4/4:2:2/4:2:0, bit-exact with libjpeg-turbo, and [zune-jpeg](https://github.com/etemesi254/zune-image) for the rest. The WASM is gzipped then inlined as base64 in a lazily imported module (inflated with `DecompressionStream`), so there is no `import.meta.url` or asset lookup. One build serves Vite, standalone pages, Bun/Node and workers.
- Aperio SVS stores RGB JPEG tiles with component ids 0,1,2 and no JFIF/Adobe marker. Decoders treat these as YCbCr. The ids are relabelled to `'R','G','B'` before decoding.
- YCbCr JPEG decodes to RGB. `readRGB` skips its own YCbCr conversion for compression 7.
- Deviation: `readRasters` on YCbCr JPEG also returns RGB (as libtiff RGB mode does), not raw YCbCr.
- Colour models the core declines (CMYK, YCCK) fall back to upstream's JS decoder with a warning. Malformed, 12-bit or lossless JPEG, or frames larger than the TIFF tile/strip, throw.
- Addition: `image.readRGBForDisplay({ window, pool, signal })` returns pixels to show. A whole tile of opaque 8-bit JPEG (inside the image, file opened without `cache`) comes from the default Pool worker as an `ImageBitmap`, which the caller must `close()`, or as bytes (no `createImageBitmap` there, or a JPEG only zune-jpeg decodes). Anything else is interleaved `readRGB` with alpha. For bytes, `length / pixels` gives the samples per pixel.
- Gray `readRGB` scales `0..2^bits-1` onto `0..255`. Upstream scaled by `256/2^bits`, so 1-bit white became 128 and WhiteIsZero white wrapped to black (`src/rgb.ts`; 8-bit BlackIsZero unchanged).
- Re-exports `RemoteSourceOptions` / `BlockedSourceOptions` (geotiff 3.0.x had them; 3.1.0 dropped them).
- Predictors honour big-endian files: predictor 2 via upstream PR #543 (applied), predictor 3 rebuilds words in file byte order (upstream bug).
- Damaged or hostile files: an IFD (one image's tag list) with more than 256 entries, or cut off inside them, throws. Tag values past 64 KB per IFD are deferred, so `getValue` throws for them and `loadValue` reads them. Values that run past the end of the file, and tiles that do while claiming more bytes than their pixels take, throw `Incomplete read` when read, before memory for them is reserved; they were filled with zeros over HTTP and in Node files.
- `BitsPerSample` entries beyond `SamplesPerPixel` (Zeiss LSM writes some) are dropped when parsed. They shifted cropped reads and enlarged decoder buffers.
- Packed unsigned integers (up to 31 bits) match GDAL in both byte orders, with one or several samples per pixel. Upstream swapped the bytes of big-endian files, misplaced all but the first sample and misread most depths over 16 bits.
- Unsigned 24-bit integers follow GDAL's byte order: high byte first in a little-endian file, low byte first in a big-endian one (tifffile reads the latter high byte first). Predictors and signed 24-bit are refused.
- Empty tiles take the nodata value, `nan` and `inf` included, clamped to the sample type as GDAL does, or zero without one. In unsigned 24-bit files a nodata value that rounds to more than 16777215 throws a `RangeError`. Upstream byte-swapped it in big-endian files, read those two as 0 and failed on float16.
- A tag value whose read failed can be loaded again; upstream then returned `undefined`. A failed load of the WASM core is retried too.
- Aborting a read, for whatever reason, no longer fails another that shares its blocks or a cached tile. Blocks it dropped are requested again once, however many tiles need them.
- A one-sample image without `BitsPerSample` is read as bilevel, the TIFF 6 default. Upstream opened it, then failed to read it.
- A failed page (IFD) request is not cached: the next `getImage` retries it and keeps the pages already read. Upstream kept failing for that page and later ones.
- Deflate verifies Adler-32 on complete streams (as pako); one longer than the tile is cut there and kept unverified, and a truncated one throws, even if only its checksum is cut.
- Remote single-range reads resume capped 206 replies. While the file size is unknown, each follow-up overlaps the last byte. If only that byte comes back, the reader checks the next offset. A 416 confirms EOF. Cross-origin servers can hide that status behind a `TypeError`, so the reader retries once. If both checks fail, speculative reads return the bytes received. Tile, strip and directory reads with a declared length reject missing bytes within the known file bounds and can refetch a partial block. The block cache retains its existing zero-padding past a known EOF.
- Custom HTTP clients should return the 416 response and report network failures with `TypeError`, as fetch and XHR do. Unblocked reads slice an allowed whole-file reply to the requested range. The Node HTTP adapter returns the exact body length and handles cancellation during the body read.
- JPEG 2000 compressions (33003, 33005, 34712) are registered with a decoder that throws until the host registers its own: `JPEG 2000 (TIFF compression 33003) has no built-in decoder; register one with addDecoder(33003, importFn, decoderParameterFn, false)`. Upstream throws `Unknown compression method identifier`.

## Compatibility limits

A NiiVue drop-in, not a general one. Supported: the TIFF/SVS read path used by
`@niivue/nv-ext-tile` (pyramids, tiles, windows, `readRGB`/`readRasters`, Pool,
abort, custom clients, BigTIFF). Not supported, as in upstream unless noted:

- Old-style JPEG (6).
- JPEG 2000 without a host-registered decoder (below).
- 12-bit and lossless JPEG throw (upstream's JS decoder handled 12-bit).
- NDPI pyramids are single-JPEG strips, not tiles; nv-ext-tile rejects them.
- The writer (`writeArrayBuffer`): still exported, untested and unsupported.
- Pool works in browsers, Node and Bun (upstream hangs in Bun).
- Missing tiles (TileByteCounts 0, e.g. Philips sparse slides) read as the nodata value, else zeros (black); OpenSlide shows them transparent.
- Vendor tile placement (Ventana BIF joints, Trestle overlaps, Leica SCN offsets, NDPI virtual tiles) is consumer logic; raw tiles decode.

## Codecs

| Tag | Codec | Implementation |
|---|---|---|
| 1 | Raw | no decode; predictor in upstream JS |
| 5 | LZW | Rust, predictor fused |
| 7 | JPEG | Rust (SIMD baseline, else zune-jpeg); upstream JS fallback for CMYK/YCCK; 12-bit/lossless throw |
| 8, 32946 | Deflate | Rust (fdeflate), predictor fused |
| 32773 | PackBits | Rust, predictor fused |
| 33003, 33005, 34712 | JPEG 2000 (Aperio YCbCr / RGB, TIFF) | none built in: host registers one (below) |
| 34887 | LERC | upstream JS |
| 50000 | ZSTD | upstream JS |
| 50001 | WebP | upstream JS (browser native) |

Rust codecs cap output at the tile's byte size (decompression bombs allocate one tile). Predictors 2 and 3 run in the same WASM call; unsupported predictor layouts throw upstream's errors. Photometric conversions are upstream JS. Window assembly (`_readRaster`) copies whole-byte or unpacked single-type samples (chunky and planar; 16- and 32-bit ones in either byte order) through typed-array views instead of a `DataView` call per sample. `getTileOrStrip` loads offsets and byte counts in parallel, and `BlockedSource` coalesces requests without a timer.

## JPEG 2000

No JPEG 2000 codec ships. Register one with geotiff's `addDecoder` before reading:

```js
import { addDecoder, BaseDecoder } from 'geotiff'; // npm:@niivue/geotiff-rs

class Jpeg2000Decoder extends BaseDecoder {
  async decodeBlock(buffer) {
    // buffer: the tile's JPEG 2000 codestream or JP2 file (ArrayBuffer), as stored in the TIFF.
    // return: ArrayBuffer of interleaved samples at the TIFF's BitsPerSample (8 or 16),
    // tileWidth x tileHeight x SamplesPerPixel (RGB 3, gray 1) for the full tile;
    // geotiff crops edge tiles. 16-bit gray must not be reduced to 8 bits.
  }
}
addDecoder([33003, 33005, 34712], async () => Jpeg2000Decoder, undefined, false);
```

`decodeBlock` returns **final RGB** (or gray). geotiff-rs applies no colour conversion afterwards: Aperio files tag these tiles `Photometric = RGB`, and `readRGB` also skips `fromYCbCr` for these compressions if a file says YCbCr. `readRasters` and `readRGB` copy the result, so a decoder may keep its buffer. The decoder owns all colour work:

- **33003** (Aperio YCbCr): 3 components, Cb and Cr at half width (dx 2, dy 1), no MCT. The decoder upsamples chroma and converts YCbCr to RGB (BT.601 full range, OpenSlide's tables; OpenSlide repeats each chroma sample).
- **33005** (Aperio RGB): 3 full-size components with MCT; the decoder's inverse MCT yields RGB.
- **34712**: plain JPEG 2000, 1 or 3 components. 10x Genomics Xenium images are 16-bit gray (8-bit in some companion images), a raw codestream or a JP2 file per tile.
- **Byte order**: a codestream has none, but geotiff reads 16-bit results in the TIFF's. When `this.parameters.littleEndian` is false, swap the two bytes of each sample before returning.

dcm2niix's `createFrameDecoder().decode(bytes, { output: 'samples' })` already returns this shape for both Aperio codes (it detects the subsampled chroma). Registered as above, a 300×300 level-0 `readRGB` window vs OpenSlide `slidetool`: `JP2K-33003-1.svs` max 1 (RMS 0.01), `CMU-1-JP2K-33005.svs` exact.

Pass `preferWorker = false`: registrations do not reach the default Pool workers, so the decoder runs on the calling thread (use its own workers if needed).

## Read benchmark

`npm run bench:read`: whole-image `readRasters` (interleaved), median of 7, ms.

| file (codec) | Node upstream | Node port | Bun upstream | Bun port |
|---|---|---|---|---|
| stripped.tiff (none, 15×u16) | 31.9 | 1.8 | 7.4 | 1.7 |
| float32.tiff (none) | 35.8 | 1.9 | 20.1 | 1.3 |
| interleave.tiff (none, planar) | 30.5 | 5.3 | 7.0 | 3.6 |
| packbits.tiff | 52.4 | 2.5 | 46.9 | 2.6 |
| lzw.tiff | 157.2 | 13.5 | 151.6 | 13.6 |
| lzw_predictor.tiff | 151.8 | 13.0 | 141.2 | 13.7 |
| tiledplanarlzw.tiff (LZW, planar) | 154.6 | 23.3 | 121.9 | 20.7 |
| deflate.tiff | 85.7 | 16.8 | 58.1 | 15.3 |
| deflate_predictor_tiled.tiff | 81.6 | 17.3 | 59.2 | 16.7 |
| float32zstd.tiff (zstd, JS) | 50.5 | 15.8 | 52.4 | 16.1 |
| CMU-1-Small-Region.svs (JPEG) | 409.4 | 18.0 | 250.2 | 15.9 |

Through `BlockedSource`, 108 cached single-tile `readRGB` calls on `CMU-1-Small-Region.svs` take 13.8 ms against upstream's 479 ms, and cold whole-image Range fetches drop from 18 to 1.

## JPEG benchmark

Isolated per-tile decode of 130 tiles from `CMU-1-Small-Region.svs` (240×240), in ms per tile, median of 5–7 runs. These are decoder calls only, not end-to-end `readRGB`.

| Runtime | upstream jpeg.js | port (Rust) |
|---|---|---|
| Node 26.13 | 1.57 | 0.12 |
| Bun 1.4.0 | 1.28 | 0.11 |
| Chromium 156 main / worker | 1.79 / 1.73 | 0.11 / 0.11 |
| Firefox 157 main / worker | 1.98 / 1.95 | 0.12 / 0.13 |
| WebKit 27.2 main / worker | 1.10 / 1.10 | 0.10 / 0.10 |

End to end, `readRGB` of the full 2220×2967 level: Node 395 → 17.3 ms (22.8×), Bun 197 → 16.1 ms (12.2×).

Browsers, whole-image `readRasters` (ms, upstream → port), Chromium / Firefox / WebKit: SVS 407 → 17 / 306 → 21 / 255 → 17; LZW 141 → 13 / 132 → 19 / 122 → 14; Deflate 84 → 17 / 63 → 25 / 31 → 15. `DecompressionStream` was slower than the Rust Deflate in all three, even with every block in flight.

Native browser decode (`createImageBitmap`, WebCodecs) was slower in every engine, and WebKit decoded it with wrong colours, so it was removed. The harness remains in `bench/browser`.

Against OpenSlide on its test slides (`bench/openslide-compare.mjs`), the port's JPEG is identical on every slide both place alike: Aperio, Argos, Generic, Huron, Philips, Trestle CMU-3 (upstream is up to 49 levels off on Huron, 37 on Philips).

Accuracy against libjpeg-turbo (via GDAL): identical on baseline JPEG, where upstream's nearest-neighbour chroma reaches 11–59 LSB on 2×2-subsampled YCbCr. Tiles that fall back to zune-jpeg (e.g. progressive) can differ by a few LSB. Acceptance rule: within 1 LSB of libjpeg-turbo, or no further from it than upstream in max and RMS (`npm run test:jpeg`).

Size (`npm run check:size`, gzip): inlined `core` 82 KB (raw `.wasm` 82 KB). All standalone `/tiff` chunks 201 KB vs 141 KB with upstream; Pool worker 64 KB (upstream 91 KB); npm tarball 254 KB (upstream 974 KB).

## Setup

- Node, [Bun](https://bun.sh), Rust with `rustup target add wasm32-unknown-unknown`
- `wasm-opt` (`brew install binaryen`)
- GDAL (`gdal_translate`) for test fixtures and JPEG references
- [`uv`](https://docs.astral.sh/uv/) for LERC fixtures. Homebrew GDAL lacks LERC, so these use rasterio's wheel.
- Playwright browsers: `npx playwright install chromium firefox webkit`
- Pinned upstream for comparisons: clone geotiff.js at `v3.1.0` into `.upstream`, then `npm ci && npm run build` there.

Core fixtures (`test/core`, ~65 files incl. JPEG references, ~0.5 MB, checked in): 47×59 (prime, so tiles, strips, MCUs and 1-bit rows end partially) Tux. zip/lzw/packbits on rgb, gray, 1-bit and rgba; predictor 2 and tiled on the 8-bit layouts; u16, i16, u32, f32, f64 with predictor (2, or 3 for floats) and tiled; premultiplied rgba; LERC for rgb and gray; big-endian predictor and deferred-array files; CMYK JPEG (JS fallback); JPEG (YCbCr and RGB, strips, 16×16 tiles, one tile larger than the image, 4:2:2 with restart markers) with libjpeg-turbo references; a lossless JPEG 2000 codestream and a 33005 TIFF (fed to stub decoders); a 16-bit gray 34712 TIFF in both byte orders (decoded by dcm2niix). Regenerate with `scripts/make-core-fixtures.sh` (ImageMagick, libtiff, GDAL, OpenJPEG `opj_compress`, uv).

Large fixtures for `test:full` and benchmarks (gitignored, ~380 MB):

```sh
(cd test/data && ./setup_data.sh)   # upstream fixtures
scripts/make-lerc-fixtures.sh       # LERC fixtures (needs stripped.tiff)
curl -L -o fixtures/CMU-1-Small-Region.svs \
  https://media.githubusercontent.com/media/niivue/niivue-demo-images-lfs/main/streaming/svs/CMU-1-Small-Region.svs
scripts/make-refs.sh                # libjpeg-turbo references -> fixtures/ref
(cd test/data && shasum -a 256 -c ../../bench/fixtures.sha256)
```

## Public samples

`npm run test:samples` downloads public images once (about 80 MB, to `fixtures/samples`, gitignored), verifies their SHA-256, and compares every page and pyramid level with tifffile's result: lossless levels exactly, lossy ones within 1 at 64 points. It also streams one tile from each of nine whole-slide images by HTTP Range, within 1, or 4 where JPEG chroma is subsampled. It needs no Python. CI runs it weekly and on demand (`samples.yml`), not per commit, so that an outage elsewhere does not fail a change. `bun test/samples/run.mjs --all` adds a 220 MB image.

They cover JPEG 2000: 10x Genomics [Xenium](https://www.10xgenomics.com/support/software/xenium-onboard-analysis/latest/resources/xenium-example-data) images of three software versions (16-bit gray, focal stacks, JP2 and raw codestream tiles) and an 8-bit one written by tifffile. The streamed slides are [OpenSlide test data](https://openslide.cs.cmu.edu/download/openslide-testdata/) (Aperio JPEG and JPEG 2000, generic TIFF, Huron, Philips, Leica, Ventana, Argos), from NiiVue's Hugging Face mirror at a pinned commit. dcm2niix (a development dependency) is the registered decoder.

To add one, describe it in `test/samples/samples.json` (a file inside a zip needs only its byte range; `"stream": true` reads one tile of a large slide), then regenerate `expected.json` as `test/samples/reference.py` explains.

## Commands

| Command | Does |
|---|---|
| `npm run build` | Rust → wasm-opt → gzip+base64 inlined modules (`scripts/build-wasm.sh`), then tsc and worker rollup |
| `npm test` | build, `cargo test`, core Mocha suite on checked-in fixtures only (8 Rust + 186 Mocha), then 16-bit JPEG 2000 TIFFs (little- and big-endian) through dcm2niix in Bun |
| `npm run test:samples` | public images that show edge cases, against tifffile (below) |
| `npm run test:full` | all upstream specs plus the SVS JPEG spec; needs the large fixtures (311) |
| `npm run test:package` | packed tarball against mono's `tiff.ts` tests (`scripts/consumer-test.sh`, tests plus `tsc` typecheck; `@niivue/niivue` from npm at mono's version), standalone checker and standalone decode in three browsers from a nested path (`scripts/standalone-test.sh`); `MONO` defaults to `~/src/mono` |
| `npm run test:mono` | isolated mono worktree on the packed tarball: nv-ext-tile tests/typecheck/build, demo-ext-tile in 3 browsers (URL, file, Pool, nested base), WASM fetched only after a TIFF opens |
| `npm run test:browser` | `readRasters` (JPEG, Deflate, LZW, PackBits, predictors) in Chromium/Firefox/WebKit, with and without Pool, must equal Node byte for byte; `readRGBForDisplay` bitmaps must equal `readRGB` |
| `npm run test:jpeg` | JPEG corpus vs libjpeg-turbo references and upstream |
| `npm run bench:jpeg` | per-tile JPEG decode, Node/Bun and browsers |
| `npm run bench:read` | whole-image `readRasters`, port vs upstream |
| `npm run bench` | read + JPEG benchmarks, Node/Bun and browsers |
| `node bench/openslide-compare.mjs <slides>` | level-0 centre tile vs OpenSlide (`slidetool`) for port and upstream |
| `npm run bench:openslide` | per-IFD inventory of real slides (`/Volumes/TB5/openslide` by default) |
| `npm run check:size` | WASM, worker, tarball and standalone sizes vs upstream |

## Upstream sync

`src/` and `test/` mirror upstream paths, so upstream diffs apply directly:

```sh
git -C .upstream diff vA..vB -- src test > sync.patch
git apply -3 sync.patch
```

Review the patch before applying it. Port decoder changes to `rust/`, rerun every check, then update `UPSTREAM`.

## Versioning

`major.minor` mirrors the upstream geotiff.js release ported (3.1). The patch number is ours: each port fix or upstream patch sync takes the next one. Prereleases: `3.1.0-rc.N` on the `next` tag. `UPSTREAM` records the upstream tag and commit.

## License

MIT (`LICENSE`), including the upstream geotiff.js notice (© 2015 EOX IT Services GmbH). Bundled Rust crates (zune-jpeg, fdeflate, simd-adler32) are MIT-compatible; notices in `LICENSE`.
