#!/bin/bash
# Homebrew GDAL lacks LERC; rasterio's wheel GDAL has it. Recreates the LERC
# fixtures of test/data/setup_data.sh (run that first: needs stripped.tiff).
set -euo pipefail
cd "$(dirname "$0")/../test/data"
uv run --quiet --with rasterio python - <<'PY'
from rasterio.shutil import copy
import rasterio
for name, comp, extra in [('lerc.tiff', 'LERC', {}), ('lerc_interleave.tiff', 'LERC', {'interleave': 'band'}),
                          ('lerc_deflate.tiff', 'LERC_DEFLATE', {}), ('lerc_zstd.tiff', 'LERC_ZSTD', {})]:
    copy('stripped.tiff', name, driver='GTiff', compress=comp, max_z_error=1000, **extra)
with rasterio.open('stripped.tiff') as s:
    profile, data = s.profile, s.read().astype('float32')
profile.update(dtype='float32')
with rasterio.open('float32_tmp.tif', 'w', **profile) as d:
    d.write(data)
for name, comp, extra in [('float32lerc.tiff', 'LERC', {}), ('float32lerc_interleave.tiff', 'LERC', {'interleave': 'band'}),
                          ('float32lerc_deflate.tiff', 'LERC_DEFLATE', {}), ('float32lerc_zstd.tiff', 'LERC_ZSTD', {})]:
    copy('float32_tmp.tif', name, driver='GTiff', compress=comp, max_z_error=1000, **extra)
import os
os.remove('float32_tmp.tif')
PY
