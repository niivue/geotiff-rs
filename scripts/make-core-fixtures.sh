#!/bin/bash
# Small checked-in core fixtures (test/core) from test/core-source.png (soft
# alpha), resized to 47x59: both prime, so tiles, strips, JPEG MCUs and 1-bit
# rows all end partially. rgb, gray, bw (1-bit; all three flattened on white), rgba
# (unassociated) and rgba_assoc (premultiplied, uncompressed only), with every codec
# NiiVue reads. JPEG references are GDAL (libtiff + libjpeg-turbo) decodes.
# Needs ImageMagick, libtiff tools, GDAL, OpenJPEG (opj_compress), and uv
# (Homebrew GDAL lacks LERC).
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=test/core
rm -rf "$OUT" && mkdir -p "$OUT/ref"
TMP=$(mktemp -d) && trap 'rm -rf "$TMP"' EXIT
magick test/core-source.png -resize '47x59!' "$TMP/src.png"
SRC=$TMP/src.png

magick "$SRC" -background white -alpha remove -alpha off -depth 8 -compress none "$OUT/rgb.tif"
magick "$SRC" -background white -alpha remove -alpha off -colorspace Gray -depth 8 -compress none "$OUT/gray.tif"
magick "$SRC" -background white -alpha remove -alpha off -colorspace Gray -threshold 50% -monochrome -depth 1 -compress none "$OUT/bw.tif"
magick "$SRC" -depth 8 -define tiff:alpha=unassociated -compress none "$OUT/rgba.tif"
magick "$SRC" -depth 8 -define tiff:alpha=associated -compress none "$OUT/rgba_assoc.tif"

# Codecs are byte streams: zip/lzw/packbits on the 8-bit layouts; predictor and
# tiling where layout matters; gray alone gets LZW + predictor.
for base in rgb gray bw rgba; do
  for c in zip lzw packbits; do
    tiffcp -c $c "$OUT/$base.tif" "$OUT/${base}_$c.tif"
  done
  if [ "$base" != bw ]; then
    tiffcp -c zip:2 "$OUT/$base.tif" "$OUT/${base}_zip_pred.tif"
    tiffcp -t -w 16 -l 16 -c zip:2 "$OUT/$base.tif" "$OUT/${base}_zip_pred_tiled.tif"
  fi
done
tiffcp -c lzw:2 "$OUT/gray.tif" "$OUT/gray_lzw_pred.tif"

# Sample types from gray, values stretched over each type's range.
gdal_translate -q -ot UInt16 -scale 0 255 0 65535 -co COMPRESS=NONE "$OUT/gray.tif" "$OUT/u16.tif"
gdal_translate -q -ot Int16 -scale 0 255 -32768 32767 -co COMPRESS=NONE "$OUT/gray.tif" "$OUT/i16.tif"
gdal_translate -q -ot UInt32 -scale 0 255 0 4294967295 -co COMPRESS=NONE "$OUT/gray.tif" "$OUT/u32.tif"
gdal_translate -q -ot Float32 -scale 0 255 -1 1 -co COMPRESS=NONE "$OUT/gray.tif" "$OUT/f32.tif"
gdal_translate -q -ot Float64 -scale 0 255 -1e3 1e3 -co COMPRESS=NONE "$OUT/gray.tif" "$OUT/f64.tif"
for base in u16 i16 u32 f32 f64; do
  case $base in f*) pred=3 ;; *) pred=2 ;; esac
  tiffcp -c zip:$pred "$OUT/$base.tif" "$OUT/${base}_zip_pred.tif"
  tiffcp -t -w 16 -l 16 -c zip:$pred "$OUT/$base.tif" "$OUT/${base}_zip_pred_tiled.tif"
done

# Big-endian (MM) predictor files: Rust path (zip) and JS path (zstd).
tiffcp -B -c zip:2 "$OUT/u16.tif" "$OUT/u16_be_zip_pred.tif"
tiffcp -B -c zip:3 "$OUT/f32.tif" "$OUT/f32_be_zip_pred.tif"
tiffcp -B -c zstd:2 "$OUT/u16.tif" "$OUT/u16_be_zstd_pred.tif"
tiffcp -B -c zstd:3 "$OUT/f32.tif" "$OUT/f32_be_zstd_pred.tif"

# Big-endian 512x512 in 16x16 tiles: 1024-entry offset arrays load deferred
# (upstream PR #536: deferred arrays read in file byte order).
magick -size 512x512 xc:red -depth 8 "$TMP/red.tif"
tiffcp -B -t -w 16 -l 16 -c zip "$TMP/red.tif" "$OUT/be_deferred_tiles.tif"

# JPEG: YCbCr (subsampled) and RGB, strips and 16x16 tiles (shared JPEGTables).
tiffcp -r 16 -c jpeg:90 "$OUT/rgb.tif" "$OUT/rgb_jpeg_ycbcr.tif"
tiffcp -r 16 -c jpeg:r:90 "$OUT/rgb.tif" "$OUT/rgb_jpeg_rgb.tif"
tiffcp -t -w 16 -l 16 -c jpeg:r:90 "$OUT/rgb.tif" "$OUT/rgb_jpeg_rgb_tiled.tif"
tiffcp -t -w 16 -l 16 -c jpeg:90 "$OUT/rgb.tif" "$OUT/rgb_jpeg_ycbcr_tiled.tif"
tiffcp -r 16 -c jpeg:90 "$OUT/gray.tif" "$OUT/gray_jpeg.tif"
# RGB + unassociated alpha as 4-component JPEG (decoded raw, no colour transform).
tiffcp -r 16 -c jpeg:r:90 "$OUT/rgba.tif" "$OUT/rgba_jpeg.tif"
# CMYK JPEG tiles: the core declines CMYK, so upstream's JS decoder runs.
magick "$OUT/rgb.tif" -colorspace CMYK -compress JPEG "$TMP/cmyk.tif"
tiffcp -t -w 16 -l 16 -c jpeg "$TMP/cmyk.tif" "$OUT/cmyk_jpeg_tiled.tif"
# One 64x64 tile larger than the image: the JPEG frame is padded past it.
tiffcp -t -w 64 -l 64 -c jpeg:r:90 "$OUT/rgb.tif" "$OUT/rgb_jpeg_bigtile.tif"
for f in "$OUT"/*jpeg*.tif; do
  gdal_translate -q -of GTiff -co COMPRESS=NONE -co INTERLEAVE=PIXEL "$f" "$OUT/ref/$(basename "$f")"
done

# Lossless JPEG 2000 codestream (OpenJPEG, reversible 5/3 + RCT); the core
# spec feeds it to registered stub decoders (no built-in JPEG 2000 codec).
magick "$OUT/rgb.tif" "$TMP/rgb.ppm" && opj_compress -i "$TMP/rgb.ppm" -o "$OUT/rgb.j2k" >/dev/null

# rgb.j2k as an Aperio-style JPEG 2000 TIFF (compression 33005, one strip):
# a minimal little-endian IFD; values longer than 4 bytes after it.
node -e "
const fs = require('fs');
const data = fs.readFileSync('$OUT/rgb.j2k');
const e = [[256,3,[47]],[257,3,[59]],[258,3,[8,8,8]],[259,3,[33005]],[262,3,[2]],[273,4,[0]],[277,3,[3]],[278,3,[59]],[279,4,[data.length]],[284,3,[1]]];
const ifd = 2 + 12 * e.length + 4, extra = 6, start = 8 + ifd + extra;
const b = Buffer.alloc(start + data.length);
b.write('II', 0); b.writeUInt16LE(42, 2); b.writeUInt32LE(8, 4); b.writeUInt16LE(e.length, 8);
let x = 8 + ifd;
e.forEach(([tag, type, v], i) => {
  const o = 10 + 12 * i; b.writeUInt16LE(tag, o); b.writeUInt16LE(type, o + 2); b.writeUInt32LE(v.length, o + 4);
  if (tag === 273) v = [start];
  if (v.length > 2) { b.writeUInt32LE(x, o + 8); v.forEach((n, k) => b.writeUInt16LE(n, x + 2 * k)); x += 2 * v.length; }
  else v.forEach((n, k) => (type === 3 ? b.writeUInt16LE(n, o + 8 + 2 * k) : b.writeUInt32LE(n, o + 8)));
});
data.copy(b, start);
fs.writeFileSync('$OUT/rgb_j2k.tif', b);
"

# 16-bit gray JPEG 2000 tiles, as 10x Genomics Xenium stores them (lossless here).
uv run --quiet --with tifffile --with imagecodecs python - "$OUT" <<'PY'
import sys
import tifffile
out = sys.argv[1]
# u16.tif holds v * 257, the same in either byte order; v * 251 is not.
for name, order in (('u16', '<'), ('u16_be', '>')):
    tifffile.imwrite(f'{out}/{name}_j2k_tiled.tif', tifffile.imread(f'{out}/u16.tif') // 257 * 251, byteorder=order,
                     tile=(32, 32), compression='jpeg2000', compressionargs={'reversible': True}, metadata=None, software=False)
PY

# 4:2:2 JPEG with restart intervals, and libjpeg-turbo's decode of it.
uv run --quiet --with pillow --with tifffile python - "$OUT" <<'PY'
import sys
import tifffile
from PIL import Image
out = sys.argv[1]
path = f'{out}/restart_422.jpg'
Image.fromarray(tifffile.imread(f'{out}/rgb.tif')).save(path, quality=90, subsampling=1, restart_marker_blocks=5)
open(f'{out}/ref/restart_422.rgb', 'wb').write(Image.open(path).tobytes())
PY

# Lossless LERC.
uv run --quiet --with rasterio python - "$OUT" <<'PY'
import sys
from rasterio.shutil import copy
out = sys.argv[1]
for base in ('rgb', 'gray'):
    copy(f'{out}/{base}.tif', f'{out}/{base}_lerc.tif', driver='GTiff', compress='LERC', max_z_error=0)
PY
rm -f "$OUT"/*.aux.xml "$OUT"/ref/*.aux.xml
du -sh "$OUT"
