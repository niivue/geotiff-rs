# CLAUDE.md

## Goal

Build `@niivue/geotiff`: geotiff.js v3.1.0 with a Rust/WASM decode core, as a drop-in for `geotiff` in `mono/packages/nv-ext-tile` with zero consumer source changes. Priority: speed > compatibility > size. Measure first. A null result is valid.

## Plan and status

`plan-rust.md` is the source of truth: milestones in §6, owner decisions in §8, execution record in §9. Update §9 with commands and results as you go. `audit_temp.md` is an external review.

- M0–M2 done: JPEG in Rust (2.2–3.3× end-to-end readRGB, 5–9× per-tile decode). Four audit rounds closed (`audit_response.md`). `test:package` covers the packed consumer (tests + typecheck), the standalone checker and standalone decode in three browsers from a nested path.
- M3 done: typed-array fast path in `_readRaster` (was 69% of SVS readRGB); LZW (weezl), Deflate (miniz_oxide), PackBits in Rust with predictor fused, output capped at tile size (`rust/src/codecs.rs`, `src/compression/wasmcodec.js`). readRasters 4–14× vs upstream (README table, `npm run bench:read`). Rejected: zlib-rs (−1 ms, +13.5 KB gz), DecompressionStream (slower per block, uncapped; faster only with all blocks in flight — recheck in browsers at M6), ruzstd (zstddec is already WASM).
- M5 done (Pool posts compiled Module; worker 250 KB). M6 done (`npm run bench`, `check:size`; browsers 5–14x on WSI; DecompressionStream slower in all engines). M4 `[~]`: rerun `npm run bench:openslide` once `/Volumes/TB5/openslide` finishes downloading (Philips/Ventana/Trestle/Leica pending).
- M7 done: `npm run test:mono` (`scripts/mono-acceptance.sh`) — isolated mono worktree, all `geotiff` dependents on the packed tarball (one hoisted copy), nv-ext-tile 76/76 + typecheck + build, demo under `/a/b/demo/` in 3 browsers by URL and file (18/18), core chunk fetched only once a TIFF opens. Pool compiles/posts the core lazily (first pooled decode).
- M8 done: notices, README limits, tarball reviewed, clean consumers (Node; Bun incl. Pool). Bun Pool fix: worker wrapper uses a Blob URL in Bun (`rollup.worker.config.js`).
- JPEG 2000 (Aperio 33003/33005, 34712): hayro-jpeg2000 in a second WASM module `j2k` (Cargo feature; `scripts/build-wasm.sh`; `GEOTIFF_J2K=0` omits it so a host can `addDecoder`, e.g. dcm2niix's OpenJPEG). Loader `src/wasm/index.js` handles both modules; Pool posts each compiled module on first need. OpenSlide (`slidetool`, Homebrew 4.0) is the reference for the TB5 slides: `bench/openslide-compare.mjs`.
- Next: finish M4 (rerun inventory when the download completes; unzip remaining zips; apply `nopreview.applescript`-style Finder settings to new folders). Consumer-side follow-ups (nv-ext-tile): transparent missing tiles, vendor tile placement (see `~/src/geotiff.js/plan-optimize.md`). M9 publish only with explicit owner approval.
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

- `src/geotiffimage.js` `_readRaster`: typed-array fast path (guarded; other layouts keep upstream's loop).
- `src/compression/index.js` default decoder params: strip `tileHeight` = min(RowsPerStrip, ImageLength); LZW/Deflate/PackBits registered to `wasmcodec.js` (upstream `lzw.js`/`deflate.js`/`packbits.js` deleted: a sync touching them must be ported to `rust/src/codecs.rs`).
- Upstream PR #543 applied verbatim (`basedecoder.js`, `predictor.js`, `geotiffimage.js`, `test/predictor-byte-order.spec.js`): predictor 2 on big-endian files. Extended: predictor 3 rebuilds words in file byte order (upstream bug, not in #543). Rust predictor follows both.
- Upstream opportunities log: `~/src/geotiff.js/plan-optimize.md` (local).

- `src/rgb.ts` gray scaling: `255/(2^bits-1)` (upstream: 1-bit white → 128, WhiteIsZero 0 → 256 wraps).
- `src/geotiff.js` re-exports `RemoteSourceOptions`/`BlockedSourceOptions`.
- JPEG registry entry in `src/compression/index.js` (decoder, photometric, strip height bounded by ImageLength); YCbCr skip in `geotiffimage.js`.

## Deferred (from 2026-11-08 audit)

- M5: post the main thread's compiled `WebAssembly.Module` to workers and stub `core.wasm.js` out of the worker bundle (−225 KB raw / −90 KB gz; touches `pool.js`/`worker/decoder.js`).
- Writer kept until M8 (tree-shaken; reader tests build fixtures with it).
- zune-jpeg patch candidates (optional): h2v2 upsampler rounding (≤4 LSB); 12-bit → Unsupported mapping.

## Open owner decisions

- OpenSlide test suite (on the owner's external drive): explore after the basics.
