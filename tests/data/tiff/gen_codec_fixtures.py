"""Generate the small TIFF fixtures used by tests/video/tiff-fixtures.test.ts.

Run from the repository root:

    uv run --with tifffile --with imagecodecs --with numpy \
        python tests/data/tiff/gen_codec_fixtures.py

Every array is a closed-form function of its indices, so the JS tests rebuild
the expected values independently (see `expected*` in the test file). Files
written: codec_*.tif, imagej_*.tif, ome_*.tif.
"""

from pathlib import Path

import numpy as np
import tifffile

OUT = Path(__file__).parent


def grid(*shape):
    return np.indices(shape)


def lzw_u16_pred2():
    t, y, x = grid(5, 32, 48)
    a = ((t * 1000 + y * 48 + x * 7) % 65536).astype(np.uint16)
    tifffile.imwrite(
        OUT / "codec_lzw_u16_pred2.tif", a, compression="lzw", predictor=True
    )


def lzw_u8_rgb_strips():
    t, y, x, c = grid(2, 33, 21, 3)
    a = ((t * 50 + y * 3 + x * 5 + c * 80) % 256).astype(np.uint8)
    tifffile.imwrite(
        OUT / "codec_lzw_u8_rgb.tif",
        a,
        photometric="rgb",
        compression="lzw",
        rowsperstrip=8,
    )


def deflate_f32_pred3_tiled():
    t, y, x = grid(5, 40, 56)
    a = ((t * 100 + y - x) / 8).astype(np.float32)
    tifffile.imwrite(
        OUT / "codec_zlib_f32_pred3_tiled.tif",
        a,
        compression="zlib",
        predictor=3,
        tile=(16, 16),
    )


def packbits_u8_rgb():
    t, y, x, c = grid(2, 20, 30, 3)
    a = ((t * 50 + y * 3 + x * 5 + c * 80) % 256).astype(np.uint8)
    a[:, :5] = 7  # long runs
    tifffile.imwrite(
        OUT / "codec_packbits_u8_rgb.tif",
        a,
        photometric="rgb",
        compression="packbits",
    )


def planar_u16_be():
    t, s, y, x = grid(2, 3, 24, 16)
    a = (t * 10000 + s * 1000 + y * 16 + x).astype(np.uint16)
    tifffile.imwrite(
        OUT / "codec_planar_u16_be.tif",
        a,
        byteorder=">",
        photometric="rgb",
        planarconfig="separate",
    )


def bigtiff_i16_zlib():
    t, y, x = grid(5, 16, 20)
    a = ((t - 1) * 1000 + y * 20 - x * 3 - 150).astype(np.int16)
    tifffile.imwrite(
        OUT / "codec_bigtiff_i16_zlib.tif",
        a,
        bigtiff=True,
        compression="zlib",
        predictor=True,
    )


def palette_u8():
    y, x = grid(12, 16)
    idx = ((y * 16 + x) % 256).astype(np.uint8)
    i = np.arange(256)
    cmap = np.stack([i * 257, (255 - i) * 257, (i * 7 % 256) * 257]).astype(
        np.uint16
    )
    tifffile.imwrite(
        OUT / "codec_palette_u8.tif", idx, photometric="palette", colormap=cmap
    )


def jpeg_rgb():
    y, x, c = grid(16, 16, 3)
    a = ((y * 8 + x * 4 + c * 60) % 256).astype(np.uint8)
    tifffile.imwrite(
        OUT / "codec_jpeg_rgb.tif", a, photometric="rgb", compression="jpeg"
    )


def imagej_hyperstack():
    t, z, c, y, x = grid(2, 3, 2, 8, 10)
    a = (t * 1000 + z * 100 + c * 10 + y * 10 + x).astype(np.uint16)
    tifffile.imwrite(
        OUT / "imagej_tzcyx_u16.tif",
        a,
        imagej=True,
        metadata={"axes": "TZCYX", "finterval": 0.05},
    )


def ome_tcyx():
    t, c, y, x = grid(3, 2, 8, 12)
    a = (t * 100 + c * 50 + y * 12 + x).astype(np.uint16)
    tifffile.imwrite(
        OUT / "ome_tcyx_u16.tif",
        a,
        ome=True,
        metadata={"axes": "TCYX", "TimeIncrement": 0.1, "TimeIncrementUnit": "s"},
    )


if __name__ == "__main__":
    lzw_u16_pred2()
    lzw_u8_rgb_strips()
    deflate_f32_pred3_tiled()
    packbits_u8_rgb()
    planar_u16_be()
    bigtiff_i16_zlib()
    palette_u8()
    jpeg_rgb()
    imagej_hyperstack()
    ome_tcyx()
    for p in sorted(OUT.glob("*.tif")):
        if p.name.startswith(("codec_", "imagej_", "ome_")):
            with tifffile.TiffFile(p) as tif:
                s = tif.series[0]
                print(p.name, p.stat().st_size, s.shape, s.axes, s.dtype)
