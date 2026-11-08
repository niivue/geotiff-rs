#!/bin/bash
# libjpeg-turbo reference decodes (via GDAL) for bench/jpeg-corpus.mjs.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p fixtures/ref
for f in jpeg.tiff jpeg_ycbcr.tiff ycbcr.tif; do
  gdal_translate -q -of GTiff -co COMPRESS=NONE -co INTERLEAVE=PIXEL "test/data/$f" "fixtures/ref/$f.raw.tif"
done
for i in 1 2 3 4; do
  gdal_translate -q -of GTiff -co COMPRESS=NONE -co INTERLEAVE=PIXEL "GTIFF_DIR:$i:fixtures/CMU-1-Small-Region.svs" "fixtures/ref/svs$((i-1)).raw.tif"
done
gdal_translate -q -of GTiff -co COMPRESS=NONE -co INTERLEAVE=PIXEL test/data/RGBA.tiff fixtures/ref/RGBA.raw.tif
