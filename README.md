# @niivue/geotiff

[geotiff.js](https://github.com/geotiffjs/geotiff.js) v3.1.0 with a Rust/WASM decode core, for NiiVue.

A drop-in for `geotiff` in NiiVue's `nv-ext-tile` only, not a general drop-in. Scope is NiiVue's TIFF/SVS read path. Not yet published (3.1.0 pending owner approval).

```json
"dependencies": { "geotiff": "npm:@niivue/geotiff@^3.1.0" }
```

## Differences from upstream

- JPEG (tag 7) decodes in Rust/WASM via [zune-jpeg](https://github.com/etemesi254/zune-image). The WASM is gzipped then inlined as base64 in a lazily imported module (inflated with `DecompressionStream`), so there is no `import.meta.url` or asset lookup. One build serves Vite, standalone pages, Bun/Node and workers.
- Aperio SVS stores RGB JPEG tiles with component ids 0,1,2 and no JFIF/Adobe marker. Decoders treat these as YCbCr. The ids are relabelled to `'R','G','B'` before decoding.
- YCbCr JPEG decodes to RGB. `readRGB` skips its own YCbCr conversion for compression 7.
- Deviation: `readRasters` on YCbCr JPEG also returns RGB (as libtiff RGB mode does), not raw YCbCr.
- Colour models the core declines (CMYK, YCCK) fall back to upstream's JS decoder with a warning. Malformed, 12-bit or lossless JPEG, or frames larger than the TIFF tile/strip, throw.
- Gray `readRGB` scales `0..2^bits-1` onto `0..255`. Upstream scaled by `256/2^bits`, so 1-bit white became 128 and WhiteIsZero white wrapped to black (`src/rgb.ts`; 8-bit BlackIsZero unchanged).
- Re-exports `RemoteSourceOptions` / `BlockedSourceOptions` (geotiff 3.0.x had them; 3.1.0 dropped them).
- Predictors honour big-endian files: predictor 2 via upstream PR #543 (applied), predictor 3 rebuilds words in file byte order (upstream bug).
- Deflate verifies Adler-32 on complete streams (as pako); a stream cut off at the tile-size cap is kept unverified.
- The writer is still present but is unsupported and out of scope.

## Compatibility limits

A NiiVue drop-in, not a general one. Supported: the TIFF/SVS read path used by
`@niivue/nv-ext-tile` (pyramids, tiles, windows, `readRGB`/`readRasters`, Pool,
abort, custom clients, BigTIFF). Not supported, as in upstream unless noted:

- Old-style JPEG (6). (Aperio JPEG 2000 33003/33005 is supported, unlike upstream.)
- 12-bit and lossless JPEG throw (upstream's JS decoder handled 12-bit).
- NDPI pyramids are single-JPEG strips, not tiles; nv-ext-tile rejects them.
- The writer (`writeArrayBuffer`) still ships, untested and unsupported.
- Pool works in browsers, Node and Bun (upstream hangs in Bun).
- Missing tiles (TileByteCounts 0, e.g. Philips sparse slides) read as zeros (black); OpenSlide shows them transparent.
- Vendor tile placement (Ventana BIF joints, Trestle overlaps, Leica SCN offsets, NDPI virtual tiles) is consumer logic; raw tiles decode.

## Codecs

| Tag | Codec | Implementation |
|---|---|---|
| 1 | Raw | no decode; predictor in upstream JS |
| 5 | LZW | Rust (weezl), predictor fused |
| 7 | JPEG | Rust (zune-jpeg); upstream JS fallback for CMYK/YCCK; 12-bit/lossless throw |
| 8, 32946 | Deflate | Rust (miniz_oxide), predictor fused |
| 32773 | PackBits | Rust, predictor fused |
| 33003, 33005, 34712 | JPEG 2000 (Aperio YCbCr / RGB, TIFF) | Rust (hayro-jpeg2000), separate WASM module loaded on the first JPEG 2000 tile; omit with `GEOTIFF_J2K=0` and register your own via `addDecoder(…, preferWorker = false)` (registrations do not reach the default Pool workers) |
| 34887 | LERC | upstream JS |
| 50000 | ZSTD | upstream JS |
| 50001 | WebP | upstream JS (browser native) |

Rust codecs cap output at the tile's byte size (decompression bombs allocate one tile). Predictors 2 and 3 run in the same WASM call; unsupported predictor layouts throw upstream's errors. Photometric conversions are upstream JS. Window assembly (`_readRaster`) copies byte-aligned, single-type, little-endian samples through typed-array views (one `set()` per row for whole pixels) instead of a `DataView` call per sample.

## Read benchmark

`npm run bench:read`: whole-image `readRasters` (interleaved), median of 7, ms.

| file (codec) | Node upstream | Node port | Bun upstream | Bun port |
|---|---|---|---|---|
| stripped.tiff (none, 15×u16) | 30.6 | 2.7 | 6.8 | 2.3 |
| float32.tiff (none) | 34.9 | 2.4 | 19.9 | 2.0 |
| packbits.tiff | 48.6 | 3.7 | 47.2 | 3.6 |
| lzw.tiff | 142.6 | 26.3 | 136.5 | 24.1 |
| lzw_predictor.tiff | 142.2 | 26.8 | 128.6 | 24.4 |
| deflate.tiff | 77.8 | 18.7 | 56.7 | 18.7 |
| deflate_predictor_tiled.tiff | 76.5 | 19.2 | 58.5 | 20.0 |
| float32zstd.tiff (zstd, JS) | 47.6 | 15.2 | 51.5 | 14.6 |
| CMU-1-Small-Region.svs (JPEG) | 384.3 | 30.2 | 230.5 | 29.9 |

## JPEG benchmark

Isolated per-tile decode of 130 tiles from `CMU-1-Small-Region.svs` (240×240), in ms per tile, median of 5–7 runs. These are decoder calls only, not end-to-end `readRGB`.

| Runtime | upstream jpeg.js | port (Rust) |
|---|---|---|
| Node 26.13 | 1.47 | 0.22 |
| Bun 1.3.13 | 1.08 | 0.21 |
| Chromium 156 main / worker | 1.79 / 1.73 | 0.20 / 0.21 |
| Firefox 157 main / worker | 1.98 / 1.95 | 0.23 / 0.23 |
| WebKit 27.2 main / worker | 1.10 / 1.10 | 0.21 / 0.20 |

End to end, `readRGB` of the full 2220×2967 level: Node 370 → 181 ms (2.0×), Bun 173 → 62 ms (2.8×). The remaining time is mostly upstream's JS window assembly.

Browsers, whole-image `readRasters` (ms, upstream → port), Chromium / Firefox / WebKit: SVS 397 → 29 / 302 → 35 / 240 → 30; LZW 132 → 26 / 129 → 42 / 112 → 28; Deflate 77 → 19 / 61 → 33 / 28 → 20. `DecompressionStream` was slower than the Rust Deflate in all three, even with every block in flight.

Native browser decode (`createImageBitmap`, WebCodecs) was slower in every engine, and WebKit decoded it with wrong colours, so it was removed. The harness remains in `bench/browser`.

Against OpenSlide on its test slides (`bench/openslide-compare.mjs`), the port's JPEG is closer than upstream on every format (e.g. Huron 4 vs 49, Philips 4 vs 37); Aperio JPEG 2000 33005 is within 1, 33003 within 12 (chroma upsampling; RMS 0.64).

Accuracy against libjpeg-turbo (via GDAL): ≤1 LSB on RGB and SVS tiles. On 2×2-subsampled YCbCr ≤4 LSB (zune-jpeg's chroma upsampler rounds differently), where upstream's nearest-neighbour chroma reaches 11–59 LSB. Acceptance rule: within 1 LSB of libjpeg-turbo, or no further from it than upstream in max and RMS (`npm run test:jpeg`).

Size (`npm run check:size`, gzip): inlined `core` 74 KB (raw `.wasm` 73 KB), `j2k` 79 KB (fetched only for JPEG 2000 tiles). A page opening a JPEG slide fetches about 105 KB vs 33 KB with upstream; all standalone `/tiff` chunks 244 KB vs 118 KB; Pool worker 64 KB (upstream 91 KB); npm tarball 312 KB (upstream 974 KB).

## Setup

- Node, [Bun](https://bun.sh), Rust with `rustup target add wasm32-unknown-unknown`
- `wasm-opt` (`brew install binaryen`)
- GDAL (`gdal_translate`) for test fixtures and JPEG references
- [`uv`](https://docs.astral.sh/uv/) for LERC fixtures. Homebrew GDAL lacks LERC, so these use rasterio's wheel.
- Playwright browsers: `npx playwright install chromium firefox webkit`
- Pinned upstream for comparisons: clone geotiff.js at `v3.1.0` into `.upstream`, then `npm ci && npm run build` there.

Core fixtures (`test/core`, ~65 files incl. JPEG references, ~0.5 MB, checked in): 47×59 (prime, so tiles, strips, MCUs and 1-bit rows end partially) Tux. zip/lzw/packbits on rgb, gray, 1-bit and rgba; predictor 2 and tiled on the 8-bit layouts; u16, i16, u32, f32, f64 with predictor (2, or 3 for floats) and tiled; premultiplied rgba; LERC for rgb and gray; big-endian predictor and deferred-array files; CMYK JPEG (JS fallback); JPEG (YCbCr and RGB, strips, 16×16 tiles, one tile larger than the image) with libjpeg-turbo references; lossless JPEG 2000 codestreams and a 33005 TIFF. Regenerate with `scripts/make-core-fixtures.sh` (ImageMagick, libtiff, GDAL, OpenJPEG `opj_compress`, uv).

Large fixtures for `test:full` and benchmarks (gitignored, ~380 MB):

```sh
(cd test/data && ./setup_data.sh)   # upstream fixtures
scripts/make-lerc-fixtures.sh       # LERC fixtures (needs stripped.tiff)
curl -L -o fixtures/CMU-1-Small-Region.svs \
  https://media.githubusercontent.com/media/niivue/niivue-demo-images-lfs/main/streaming/svs/CMU-1-Small-Region.svs
scripts/make-refs.sh                # libjpeg-turbo references -> fixtures/ref
(cd test/data && shasum -a 256 -c ../../bench/fixtures.sha256)
```

## Commands

| Command | Does |
|---|---|
| `npm run build` | Rust → wasm-opt → gzip+base64 inlined modules (`scripts/build-wasm.sh`), then tsc and worker rollup |
| `npm test` | build, `cargo test --all-features` (both WASM modules), core Mocha suite on checked-in fixtures only (9 Rust + 125 Mocha) |
| `npm run test:full` | all upstream specs plus the SVS JPEG spec; needs the large fixtures (249) |
| `npm run test:package` | packed tarball against mono's `tiff.ts` tests (`scripts/consumer-test.sh`, tests plus `tsc` typecheck), standalone checker and standalone decode in three browsers from a nested path (`scripts/standalone-test.sh`); `MONO` defaults to `~/src/mono` |
| `npm run test:mono` | isolated mono worktree on the packed tarball: nv-ext-tile tests/typecheck/build, demo-ext-tile in 3 browsers (URL, file, Pool, nested base), WASM fetched only after a TIFF opens |
| `npm run test:browser` | `readRasters` (JPEG, JPEG 2000, Deflate, LZW, PackBits, predictors) in Chromium/Firefox/WebKit, with and without Pool, must equal Node byte for byte |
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

`major.minor` mirrors upstream. The patch number is ours: each port fix or upstream patch sync takes the next one. `UPSTREAM` records the upstream tag and commit.

## License

MIT (`LICENSE`), including the upstream geotiff.js notice (© 2015 EOX IT Services GmbH). Bundled Rust crates (zune-jpeg, weezl, miniz_oxide, hayro-jpeg2000) are MIT-compatible; notices in `LICENSE`.
