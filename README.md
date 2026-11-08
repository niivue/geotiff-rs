# @niivue/geotiff

[geotiff.js](https://github.com/geotiffjs/geotiff.js) v3.1.0 with a Rust/WASM decode core, for NiiVue.

A drop-in for `geotiff` in NiiVue's `nv-ext-tile` only, not a general drop-in. Scope is NiiVue's TIFF/SVS read path. Not yet published.

```json
"dependencies": { "geotiff": "npm:@niivue/geotiff@^3.1.0" }
```

## Differences from upstream

- JPEG (tag 7) decodes in Rust/WASM via [zune-jpeg](https://github.com/etemesi254/zune-image). The WASM is inlined as base64 in a lazily imported module, so there is no `import.meta.url` or asset lookup. One build serves Vite, standalone pages, Bun/Node and workers.
- Aperio SVS stores RGB JPEG tiles with component ids 0,1,2 and no JFIF/Adobe marker. Decoders treat these as YCbCr. The ids are relabelled to `'R','G','B'` before decoding.
- YCbCr JPEG decodes to RGB. `readRGB` skips its own YCbCr conversion for compression 7.
- Deviation: `readRasters` on YCbCr JPEG also returns RGB (as libtiff RGB mode does), not raw YCbCr.
- Colour models the core declines (CMYK, YCCK) fall back to upstream's JS decoder with a warning. Malformed, 12-bit or lossless JPEG, or frames larger than the TIFF tile/strip, throw.
- Gray `readRGB` scales `0..2^bits-1` onto `0..255`. Upstream scaled by `256/2^bits`, so 1-bit white became 128 and WhiteIsZero white wrapped to black (`src/rgb.ts`; 8-bit BlackIsZero unchanged).
- Re-exports `RemoteSourceOptions` / `BlockedSourceOptions` (geotiff 3.0.x had them; 3.1.0 dropped them).
- The writer is still present but is unsupported and out of scope.

## Codecs

| Tag | Codec | Implementation |
|---|---|---|
| 1 | Raw | upstream JS |
| 5 | LZW | upstream JS |
| 7 | JPEG | Rust (zune-jpeg); upstream JS fallback for CMYK/YCCK; 12-bit/lossless throw |
| 8, 32946 | Deflate | upstream JS |
| 32773 | PackBits | upstream JS |
| 34887 | LERC | upstream JS |
| 50000 | ZSTD | upstream JS |
| 50001 | WebP | upstream JS (browser native) |

Predictors and other photometric conversions are upstream JS.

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

Native browser decode (`createImageBitmap`, WebCodecs) was slower in every engine, and WebKit decoded it with wrong colours, so it was removed. The harness remains in `bench/browser`.

Accuracy against libjpeg-turbo (via GDAL): ≤1 LSB on RGB and SVS tiles. On 2×2-subsampled YCbCr ≤4 LSB (zune-jpeg's chroma upsampler rounds differently), where upstream's nearest-neighbour chroma reaches 11–59 LSB. Acceptance rule: within 1 LSB of libjpeg-turbo, or no further from it than upstream in max and RMS (`npm run test:jpeg`).

Size: `core.wasm` is 168.6 KB raw / 61.6 KB gzip.

## Setup

- Node, [Bun](https://bun.sh), Rust with `rustup target add wasm32-unknown-unknown`
- `wasm-opt` (`brew install binaryen`)
- GDAL (`gdal_translate`) for test fixtures and JPEG references
- [`uv`](https://docs.astral.sh/uv/) for LERC fixtures. Homebrew GDAL lacks LERC, so these use rasterio's wheel.
- Playwright browsers: `npx playwright install chromium firefox webkit`
- Pinned upstream for comparisons: clone geotiff.js at `v3.1.0` into `.upstream`, then `npm ci && npm run build` there.

Core fixtures (`test/core`, 432 KB, checked in): 47×59 (prime, so tiles, strips, MCUs and 1-bit rows end partially) Tux. zip/lzw/packbits on rgb, gray, 1-bit and rgba; predictor 2 and tiled on the 8-bit layouts; u16, i16, u32, f32, f64 with predictor (2, or 3 for floats) and tiled; premultiplied rgba; LERC for rgb and gray; JPEG (YCbCr and RGB, strips, 16×16 tiles, one tile larger than the image) with libjpeg-turbo references. Regenerate with `scripts/make-core-fixtures.sh` (ImageMagick, libtiff, GDAL, uv).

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
| `npm run build` | Rust → wasm-opt → inlined base64 module (`scripts/build-wasm.sh`), then tsc and worker rollup |
| `npm test` | build, `cargo test`, core Mocha suite on checked-in fixtures only (~0.1 s) |
| `npm run test:full` | all upstream specs plus the SVS JPEG spec; needs the large fixtures |
| `npm run test:package` | packed tarball against mono's `tiff.ts` tests (`scripts/consumer-test.sh`, tests plus `tsc` typecheck), standalone checker and standalone decode in three browsers from a nested path (`scripts/standalone-test.sh`); `MONO` defaults to `~/src/mono` |
| `npm run test:browser` | `readRGB` in Chromium/Firefox/WebKit, with and without Pool, must equal Node byte for byte |
| `npm run test:jpeg` | JPEG corpus vs libjpeg-turbo references and upstream |
| `npm run bench:jpeg` | per-tile JPEG decode, Node/Bun and browsers |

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

MIT (`LICENSE`), including the upstream geotiff.js notice (© 2015 EOX IT Services GmbH). zune-jpeg is MIT/Apache-2.0/Zlib.
