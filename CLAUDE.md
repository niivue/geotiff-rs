# CLAUDE.md

## Goal

Build `@niivue/geotiff`: geotiff.js v3.1.0 with a Rust/WASM decode core, as a drop-in for `geotiff` in `mono/packages/nv-ext-tile` with zero consumer source changes. Priority: speed > compatibility > size. Measure first. A null result is valid.

## Plan and status

`plan-rust.md` is the source of truth: milestones in §6, owner decisions in §8, execution record in §9. Update §9 with commands and results as you go. `audit_temp.md` is an external review.

- M0–M2 done: JPEG in Rust (2.2–3.3× end-to-end readRGB, 5–9× per-tile decode). Four audit rounds closed (`audit_response.md`). `test:package` covers the packed consumer (tests + typecheck), the standalone checker and standalone decode in three browsers from a nested path.
- After JPEG, most `readRGB` time is upstream's JS window assembly (`_readRaster` in `geotiffimage.js`): measure it in M3.
- Next: M3 simple codecs (Raw/LZW/PackBits/Deflate, predictors). Measure first, and keep JS where Rust doesn't win.
- Then M4 remaining codecs, M5 pool (post the compiled Module to workers), M6 bench/size, M7 packed drop-in in an isolated mono worktree, M8 release prep.
- M9 publish needs explicit owner approval of a specific artifact and version.

## Hard rules

- Never edit the `~/src/mono` working tree. It is on another branch with uncommitted work. Use `scripts/consumer-test.sh` and `scripts/standalone-test.sh`, which copy into temp dirs, or an isolated worktree.
- Never publish, push, or open PRs without explicit approval.
- Keep upstream files in `src/` and `test/` diff-minimal so `git diff vA..vB -- src test` patches apply. New code goes in new files (`src/compression/jpegwasm.js`, `src/wasm/`, `rust/`).
- Use the raw C ABI (`alloc`/`dealloc`/`result_ptr`/`decode_*`), not wasm-bindgen.
- Keep the WASM inlined as base64 (`src/wasm/core.wasm.js`, generated). mono's standalone checker rejects `import.meta.url`.
- Rebuild with `npm run build`, which runs `scripts/build-wasm.sh`. Don't hand-run cargo for the WASM.
- Errors are small codes from Rust. JS formats the messages.

## Key findings

- Aperio JPEG is RGB with component ids 0,1,2 and no JFIF/Adobe marker, so decoders assume YCbCr. `spliceJpeg` relabels the ids to 'R','G','B'.
- APP14 injection doesn't work: zune-jpeg maps Adobe transform 0 to CMYK.
- zune-jpeg has no wasm SIMD path. It runs scalar, yet is still 5–9× faster than upstream jpeg.js per tile.
- Native browser decode (`createImageBitmap`/WebCodecs) measured slower in all engines, and WebKit gave wrong colours, so it was removed (owner confirmed 2026-11-08). The harness remains in `bench/browser`.
- zune's h2v2 upsampler rounds after the vertical pass, giving ≤4 LSB on 2×2 YCbCr vs libjpeg-turbo (upstream: 11–59). JPEG acceptance (owner): within 1 LSB of libjpeg-turbo, or no worse than upstream in max and RMS. Don't mimic upstream's nearest-neighbour chroma.
- JPEG frame-height cap by ImageLength applies to strips only; tiled frames are padded to the full tile even past the image (`rgb_jpeg_bigtile`).
- The JPEG frame size is bounded by the TIFF tile/strip dims, checked at SOF before allocating.
- YCbCr JPEG returns RGB. `readRGB` skips `fromYCbCr` for compression 7, and `readRasters` returns RGB there too.
- The worker bundle inlines the WASM again (475 KB vs 246 KB upstream). This is an M5 item.

## Environment

- Playwright is pinned to 1.64.1 because its browsers are cached (Chromium 156, Firefox 157, WebKit 27.2).
- Homebrew GDAL lacks LERC, so LERC fixtures come from `scripts/make-lerc-fixtures.sh` (uv + rasterio).
- `.upstream/` (gitignored) is the geotiff.js clone at v3.1.0 = `8594d1b`, built. Benches and the corpus import its `dist-module`.
- Fixtures: `test/data/setup_data.sh`, `fixtures/CMU-1-Small-Region.svs`, `scripts/make-refs.sh`. Checksums are in `bench/fixtures.sha256`.
- Checks: `npm test` (core, checked-in `test/core` only), `npm run test:full` (upstream suite + SVS; large gitignored fixtures), `test:package`, `test:browser`, `test:jpeg`, `bench:jpeg`. Add codec regressions to `test/core` via `scripts/make-core-fixtures.sh` (source `test/core-source.png` with alpha, resized to prime 47×59), not to `test/data`.

## Deliberate upstream divergences (candidates for upstream PRs)

- `src/rgb.ts` gray scaling: `255/(2^bits-1)` (upstream: 1-bit white → 128, WhiteIsZero 0 → 256 wraps).
- `src/geotiff.js` re-exports `RemoteSourceOptions`/`BlockedSourceOptions`.
- JPEG registry entry in `src/compression/index.js` (decoder, photometric, strip height bounded by ImageLength); YCbCr skip in `geotiffimage.js`.

## Deferred (from 2026-11-08 audit)

- M5: post the main thread's compiled `WebAssembly.Module` to workers and stub `core.wasm.js` out of the worker bundle (−225 KB raw / −90 KB gz; touches `pool.js`/`worker/decoder.js`).
- Writer kept until M8 (tree-shaken; reader tests build fixtures with it).
- zune-jpeg patch candidates (optional): h2v2 upsampler rounding (≤4 LSB); 12-bit → Unsupported mapping.

## Open owner decisions

- OpenSlide test suite (on the owner's external drive): explore after the basics.
