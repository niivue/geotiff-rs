# CLAUDE.md

## Goal

`@niivue/geotiff-rs`: geotiff.js v3.1.0 read API with a Rust/WASM decode core, a drop-in for `geotiff` in `mono/packages/nv-ext-tile` with zero consumer source changes. Read-only (writer unsupported); no built-in JPEG 2000. Priority: speed > compatibility > size. Measure first. A null result is valid.

## Status

`plan-rust.md` is the source of truth: milestones §6, owner decisions §8, execution record §9 (append commands and results). Audit history: `audit_response.md`.

- Done: M0–M8. JPEG (`baseline.rs`, else zune-jpeg), LZW, Deflate (fdeflate), PackBits in Rust, predictors fused, output capped at tile size; typed-array `_readRaster` fast path. readRasters 5–23× vs upstream (Node, Rust codecs); browsers 15–24× on SVS.
- One WASM module, `core` (82 KB gz), gzip+base64-inlined (inflated with DecompressionStream), loaded by `src/wasm/index.js`; Pool posts it on first need.
- JPEG 2000 (33003/33005/34712): no codec (owner decision 2026-11-09; hayro-jpeg2000 module removed, restorable from dbde6c8). Built-in entries throw a register-a-decoder error; hosts `addDecoder(..., false)` a decoder returning final interleaved RGB (README "JPEG 2000"). dcm2niix `output: 'samples'` fits: 33003 within 1 of OpenSlide.
- M4 closed: 27 TIFF-based OpenSlide slides, 245 IFDs, all vendors decode, 0 JS fallbacks (`npm run bench:openslide`; reference `bench/openslide-compare.mjs` with OpenSlide `slidetool`). Larger samples not downloaded were skipped. The same 27 are on `/Volumes/Freaks/OpenSlide` (from the Hugging Face mirror, SHA-256 checked); pass the folder to both scripts. Centre tiles equal OpenSlide's except Trestle CMU-1/2 (overlaps, placement). New folders on `/Volumes/TB5/openslide` need the Finder no-preview settings.
- Size (gz, standalone): all `/tiff` chunks 201 KB vs upstream 141 KB (inlined core 82 KB); worker 64 KB (upstream 91). Next port ideas: `plan-rust.md` §9 "Residual optimizations" and the whole-port audit record.
- M9 publish: `3.1.0-rc.0` on npm since 2026-11-10; owner publishes (`npm publish --access public --tag next`).
- rc.2 (capped Range replies, `~/src/mono/scratch/plan-geotiff.md`): merged (PR #2), published 2026-12-15 (`latest` and `next`); results in `plan-rust.md` §9 and `audit_response.md`. NiiVue change (required with rc.2): niivue/mono PR #987 (branch `chore/geotiff-rs-rc2`, stacked on #985; retarget to main after #985 merges; worktree `~/src/mono-geotiff-cap`) (copy in gitignored `scratch/`). `test:mono`/`test:package` fail 2 on mono without it; `MONO=~/src/mono-geotiff-cap` passes. Next: bump the nv-ext-tile and demo-ext-tile pins + `bun.lock` together; offer upstream, record in `UPSTREAM`.
- rc.3 (bounds on damaged or hostile files): published 2026-12-22 (`latest` and `next`), pinned in mono; results in `audit_response.md`.
- rc.4 (packed and 24-bit samples, empty tiles, retries after failures; PR #4, with the speed pass below): merged, not yet published; results in `audit_response.md`. `readRGBForDisplay` (branch `feat/display-tiles`) is to ship in it. Next: merge that, publish, then bump the mono pins + `bun.lock` in the PR of mono's `feat/tile-display-bitmap`, which needs it.
- Speed pass (PR #5, landed on main as #6): results in `~/src/mono/scratch/plan-geotiff-fast.md` and `audit_response.md`. Audit fixes pushed 2026-12-28 from `~/dcm/geotiff-rs` (branch `pr5-on-main`, same tree as PR #5's head). Deferred: one `copySamples` helper, if `bench:read` is flat. RGBA was built as `readRGBForDisplay`; NiiVue uploading bytes without an `ImageBitmap` was not (`~/src/mono/scratch/plan-rgba.md`).
- Logs: upstream opportunities `~/src/geotiff.js/plan-optimize.md`; NiiVue consumer follow-ups (transparent missing tiles, vendor tile placement) in `~/src/mono/scratch/plan-tile.md` § "Deferred: TIFF via @niivue/geotiff".

## Hard rules

- Never edit the `~/src/mono` working tree (other branch, uncommitted work). Use `scripts/consumer-test.sh`, `scripts/standalone-test.sh`, `scripts/mono-acceptance.sh` (temp dirs / isolated worktree).
- Never publish, push, or open PRs without explicit approval.
- Keep upstream files in `src/` and `test/` diff-minimal so `git diff vA..vB -- src test` applies. New code in new files (`src/compression/{jpegwasm,wasmcodec}.js`, `src/wasm/`, `rust/`).
- Raw C ABI (`alloc`/`dealloc`/`result_ptr`/`decode_*`), not wasm-bindgen.
- WASM stays inlined (gzip+base64, generated `src/wasm/*.wasm.js`); mono's standalone checker rejects `import.meta.url`.
- Rebuild with `npm run build` (`scripts/build-wasm.sh`). Don't hand-run cargo for the WASM.
- Errors are small codes from Rust; JS formats messages.

## Checks

- `npm test`: `cargo test` (8) + core Mocha (186) + 16-bit JPEG 2000 in both byte orders in Bun, checked-in `test/core` only.
- `npm run test:samples`: public Xenium (downloads ~80 MB once) and OpenSlide (streamed) images vs tifffile (`test/samples`; weekly in CI).
- `npm run test:full` (311; large gitignored fixtures), `test:package`, `test:browser`, `test:mono`, `test:jpeg`.
- `npm run bench`, `bench:read`, `bench:jpeg`, `bench:openslide`, `node bench/openslide-compare.mjs <slides>`, `check:size`.
- Codec regressions go in `test/core` via `scripts/make-core-fixtures.sh` (47×59 prime), not `test/data`.

## Key findings

- Aperio JPEG is RGB with component ids 0,1,2 and no JFIF/Adobe marker; `spliceJpeg` relabels ids to 'R','G','B'. APP14 injection fails (zune maps Adobe transform 0 to CMYK).
- `rust/src/baseline.rs` (SIMD, wasm32 only) decodes baseline JPEG bit-exact with libjpeg-turbo, ~1.9× zune-jpeg; it returns `None` for anything unusual or damaged and zune-jpeg decodes (scalar; h2v2 ≤4 LSB on real tiles). Acceptance: within 1 LSB of libjpeg-turbo, or no worse than upstream in max and RMS.
- JPEG frame height capped by ImageLength for strips only; tiled frames pad to full tile. Frame size bounded by tile/strip dims at SOF.
- `readRGBForDisplay` (whole opaque JPEG tiles → worker `ImageBitmap`): NiiVue zoom to sharp up to 45% sooner (level in WebKit WebGL2 at 512 px) than `readRGB` + main-thread bitmap; `~/src/mono/scratch/plan-rgba.md`.
- YCbCr JPEG returns RGB from both `readRGB` and `readRasters`.
- Tried and dropped: hand-written libdeflate-style inflate (~10% over fdeflate, 430 lines; kept in main checkout's `scratch/inflate-libdeflate-style.rs`), caching decoder parameters in Pool workers (no gain, desynced) or decoders per image (~5 µs per tile), LZW branchless updates (slower: serializes the loop).
- Native browser decode and DecompressionStream were slower in all engines (WebKit wrong colours); removed. Harness in `bench/browser`.
- Bun Pool: worker wrapper uses a Blob URL (`rollup.worker.config.js`).

## Deliberate upstream divergences (upstream PR candidates)

- `geotiffimage.js` `_readRaster` typed-array fast path (byte-swaps 16/32-bit), uncopied single-tile reads for core codecs only (raw data may be the source's own buffer, and a registered decoder may keep its own), 12-bit unpacking; YCbCr skip for compression 7.
- `compression/index.js`: strip `tileHeight` = min(RowsPerStrip, ImageLength); LZW/Deflate/PackBits → `wasmcodec.js` (upstream `lzw.js`/`deflate.js`/`packbits.js` deleted: port syncs to `rust/src/codecs.rs`); JPEG entry; JPEG 2000 entries that throw until a host registers a decoder.
- PR #543 applied (predictor 2 big-endian); predictor 3 rebuilds words in file byte order. Rust follows both. Predictor 3 on 24-bit is refused.
- `source/remote.js` `fetchSlice` resumes short 206 replies (README "Differences"): 1-byte overlap while size unknown, a 1-byte reply confirmed at the cursor (416 sets size, checked vs `*/N`; TypeError = CORS-less 416, retried once, then ends the slice unsized unless a known size rules EOF out). `Slice.exact` (tile/strip, deferred arrays, NiiVue NDPI spans): an exact read past a presumed (not known) EOF throws `Incomplete read`; a later exact read refetches the short blocks. `blockedsource.js`: speculative reads return only the contiguous prefix at a presumed EOF; per-block promises handled (fast failures were unhandled rejections, fatal in Node); requests coalesce per task (`MessageChannel`, no `setTimeout` clamp; per microtask made up to 1.9× the requests under a load queue such as NVSlide's). Unblocked `fetch()` slices a full-file reply to the request. Aborts (any reason) are never EOF. `httputils.js`: `bytes A-B/*`, unit case-insensitive. `client/http.js`: exact-length bodies, AbortError mid-body, abort listener released. `client/xhr.js`: network failure → TypeError, abort listener released.
- `imagefiledirectory.js`: an IFD over 256 entries, or cut off inside its entries, is refused; out-of-line values past 64 KB per IFD are deferred (`getValue` throws, `loadValue` works); `DeferredArray` holds only the entries read (4 KiB pages from unblocked sources of known size); eager tags load together; tag values past the end of the file throw `Incomplete read` before allocation (`source/fetchexact.js`: over 64 KB with an unknown file size, the last byte is read first; also tiles larger than their pixels); BitsPerSample is trimmed to SamplesPerPixel when parsed, so every reader and decoder counts alike. `source/file.js` knows its size and returns only the bytes read; `source/filereader.js` knows its size and uses `Blob.arrayBuffer()`. Largest of 624 sample files: 26 entries, 778 bytes.
- `geotiffimage.js`: unpacked samples are read little-endian whatever the file; `getSampleByteSize` is the unpacked size (4 for 17-31 bits, but 3 for 24). `getUint24` follows GDAL's files, not the TIFF byte order. Empty blocks repeat one nodata pixel encoded as the file would. A one-sample image without BitsPerSample gets `[1]`.
- Failures are not cached: `requestIFD` queues every page from the nearest cached slot at once (awaiting each let batches walk the chain quadratically), looking for the end every 1024; a failed page drops itself and the pages chained to it in one step, so an immediate retry works, but not slots a host seeded (a loop: recursion overflows the stack on long files), `loadValue` keeps a tag's loader until it succeeds, `wasm/index.js` and `pool.js` drop a failed core load, `blockedsource.js` retries blocks lost to another read's abort, joining a retry under way; a cached tile's shared promise rejects with `AbortError` whatever the abort reason, so its other readers retry.
- `rgb.ts` gray scaling `255/(2^bits-1)`; `geotiff.js` re-exports `RemoteSourceOptions`/`BlockedSourceOptions`.

## Environment

- Playwright pinned 1.64.1 (cached Chromium 156, Firefox 157, WebKit 27.2).
- Homebrew GDAL lacks LERC: `scripts/make-lerc-fixtures.sh` (uv + rasterio).
- `.upstream/` (gitignored): geotiff.js v3.1.0 = `8594d1b`, built; benches import its `dist-module`.
- Fixtures: `test/data/setup_data.sh`, `fixtures/CMU-1-Small-Region.svs`, `scripts/make-refs.sh`; checksums `bench/fixtures.sha256`.
