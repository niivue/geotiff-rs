"""Write expected.json: what tifffile (OpenJPEG) reads from each sample.

  bun test/samples/run.mjs --all --fetch-only
  uv run --no-project --with tifffile --with imagecodecs --with fsspec --with aiohttp --with requests python test/samples/reference.py

Lossless levels get a SHA-256 of their little-endian samples. Lossy ones get 64
non-zero samples as [index, value]: decoders may round them differently. Of a
streamed slide only the largest tile by bytes is read, at full resolution.
"""
import hashlib
import json
import os

import fsspec
import numpy as np
import tifffile

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.join(here, '..', '..')


def is_lossless(page):
    page.parent.filehandle.seek(page.dataoffsets[0])
    tile = page.parent.filehandle.read(min(4096, page.databytecounts[0]))
    cod = tile.index(b'\xff\x52')  # COD marker; its transform byte is 1 for 5/3
    return tile[cod + 13] == 1


def points(a):
    flat = a.ravel()
    lit = np.flatnonzero(flat)
    index = lit[np.linspace(0, len(lit) - 1, 64).astype(int)]
    return [[int(i), int(flat[i])] for i in index]


def describe_tile(url):
    with fsspec.open(url, block_size=1 << 18).open() as f, tifffile.TiffFile(f, is_ome=False) as tif:
        p, page = max(((p, page) for p, page in enumerate(tif.pages) if page.is_tiled),
                      key=lambda q: q[1].imagewidth)
        across = -(-page.imagewidth // page.tilewidth)
        whole = [i for i in range(len(page.databytecounts))  # edge tiles are padded
                 if (i % across + 1) * page.tilewidth <= page.imagewidth
                 and (i // across + 1) * page.tilelength <= page.imagelength]
        k = max(whole, key=lambda i: page.databytecounts[i])
        f.seek(page.dataoffsets[k])
        data = f.read(page.databytecounts[k])  # before page.decode, which moves f
        a = page.decode(data, k, jpegtables=page.jpegtables)[0]
        x, y = k % across * page.tilewidth, k // across * page.tilelength
        return dict(page=p, level=0, width=page.imagewidth, height=page.imagelength,
                    window=[x, y, x + page.tilewidth, y + page.tilelength], type='Uint8Array', points=points(a))


def describe(page, p, l):
    a = page.asarray()
    a = a.astype(a.dtype.newbyteorder('<'))
    entry = dict(page=p, level=l, width=page.imagewidth, height=page.imagelength,
                 type={'uint8': 'Uint8Array', 'uint16': 'Uint16Array'}[a.dtype.name])
    if is_lossless(page):
        entry['sha256'] = hashlib.sha256(a.tobytes()).hexdigest()
    else:
        entry['points'] = points(a)
    return entry


expected = {}
with open(f'{here}/samples.json') as f:
    samples = json.load(f)
for s in samples:
    if s.get('stream'):
        expected[s['name']] = [describe_tile(s['url'])]
        continue
    # is_ome False: one file of a linked set is read on its own.
    with tifffile.TiffFile(f"{root}/{s.get('file', 'fixtures/samples/' + s['name'] + '.tif')}", is_ome=False) as tif:
        pages = [page.aspage() for page in tif.pages]
        expected[s['name']] = [describe(level, p, l) for p, page in enumerate(pages)
                               for l, level in enumerate([page, *(page.pages or [])])]
with open(f'{here}/expected.json', 'w') as f:
    f.write('{\n' + ',\n'.join(
        f'"{name}": [\n' + ',\n'.join(json.dumps(i, separators=(',', ':')) for i in images) + '\n]'
        for name, images in expected.items()) + '\n}\n')
