/**
 * TiffVideoBackend on the TIFF fixtures in tests/data/tiff/.
 *
 * - single_page / multipage / stacked_as_channels / frame_00x mirror Python
 *   sleap-io's tests (tests/io/test_video_reading.py: test_tiff_single_page,
 *   test_tiff_multipage, test_tiff_stacked_channels, test_tiff_image_sequence,
 *   test_tiff_format_detection, the rank-3/4 heuristics).
 * - codec_*.tif, imagej_*.tif, ome_*.tif were written by Python tifffile with
 *   tests/data/tiff/gen_codec_fixtures.py:
 *
 *       uv run --with tifffile --with imagecodecs --with numpy \
 *           python tests/data/tiff/gen_codec_fixtures.py
 *
 *   Each array is a closed-form function of its indices; the expected values
 *   below are recomputed independently from the same formulas.
 */
import { describe, it, expect } from "../bun-test";
import * as path from "node:path";
import { TiffVideoBackend } from "../../src/video/tiff-video";
import {
  detectRank3Format,
  detectRank4Format,
} from "../../src/video/tiff/series";
import { UnsupportedTiffError } from "../../src/video/errors";
import { createVideoBackend } from "../../src/video/factory";
import { ImageVideoBackend } from "../../src/video/image-video";

const DIR = path.resolve(import.meta.dirname, "../data/tiff");
const fx = (name: string) => path.join(DIR, name);

describe("Python TiffVideo parity: fixtures", () => {
  it("single_page.tif: one 128x128 grayscale frame", async () => {
    const be = await TiffVideoBackend.create(fx("single_page.tif"));
    expect(be.shape).toEqual([1, 128, 128, 1]);
    expect(be.format).toBe("multi_page");
    expect(be.dtype).toBe("uint8");
    const raw = (await be.getRawFrame(0))!;
    expect([raw.height, raw.width, raw.channels]).toEqual([128, 128, 1]);
    expect(await be.getFrame(1)).toBeNull(); // Python: IndexError
    be.close();
  });

  it("multipage.tif: 8 frames, multi_page", async () => {
    const be = await TiffVideoBackend.create(fx("multipage.tif"));
    expect(be.format).toBe("multi_page");
    expect(be.series.multiSeries).toBe(true);
    expect(be.shape).toEqual([8, 128, 128, 1]);
    for (const i of [0, 3, 7]) {
      const img = (await be.getFrame(i)) as ImageData;
      expect([img.width, img.height]).toEqual([128, 128]);
    }
    expect(await be.getFrame(8)).toBeNull();
    be.close();
  });

  it("stacked_as_channels.tif: shaped (128, 128, 8) is HWT with 8 frames", async () => {
    const be = await TiffVideoBackend.create(fx("stacked_as_channels.tif"));
    expect(be.series.kind).toBe("shaped");
    expect(be.series.shape).toEqual([128, 128, 8]);
    expect(be.format).toBe("HWT");
    expect(be.shape).toEqual([8, 128, 128, 1]);
    expect(await be.getFrame(8)).toBeNull();
    be.close();
  });

  it("the stack, the HWT array and the per-frame files hold the same pixels", async () => {
    const mp = await TiffVideoBackend.create(fx("multipage.tif"));
    const st = await TiffVideoBackend.create(fx("stacked_as_channels.tif"));
    for (let t = 0; t < 8; t++) {
      const one = await TiffVideoBackend.create(fx(`frame_00${t}.tif`));
      const a = (await mp.getRawFrame(t))!.data;
      const b = (await st.getRawFrame(t))!.data;
      const c = (await one.getRawFrame(0))!.data;
      expect(Array.from(b)).toEqual(Array.from(a));
      expect(Array.from(c)).toEqual(Array.from(a));
      // 8-bit data: the displayed frame is the stored values.
      const img = (await mp.getFrame(t)) as ImageData;
      for (let p = 0; p < a.length; p += 997)
        expect(img.data[p * 4]).toBe(a[p]);
      one.close();
    }
    mp.close();
    st.close();
  });

  it("frame_00x.tif sequence: an image sequence of 8 frames (TIFF decode)", async () => {
    const files = Array.from({ length: 8 }, (_, i) => fx(`frame_00${i}.tif`));
    const be = await createVideoBackend(files);
    expect(be).toBeInstanceOf(ImageVideoBackend);
    expect(be.shape).toEqual([8, 128, 128, 1]);
    const mp = await TiffVideoBackend.create(fx("multipage.tif"));
    for (const i of [0, 4, 7]) {
      const img = (await be.getFrame(i)) as ImageData;
      const ref = (await mp.getRawFrame(i))!.data;
      expect(img.width).toBe(128);
      for (let p = 0; p < ref.length; p += 1013) {
        expect(img.data[p * 4]).toBe(ref[p]);
      }
      const raw = (await be.getRawFrame!(i))!;
      expect(Array.from(raw.data)).toEqual(Array.from(ref));
    }
    expect(be.dtype).toBe("uint8");
    be.close();
    mp.close();
  });

  it("rank-3 / rank-4 heuristics match Python _detect_rank*_format", () => {
    expect(detectRank3Format([480, 640, 3])).toBe("single_frame");
    expect(detectRank3Format([10, 128, 128])).toBe("THW");
    expect(detectRank3Format([128, 128, 10])).toBe("HWT");
    expect(detectRank3Format([480, 640, 10])).toBe("HWT");
    expect(detectRank4Format([3, 480, 640, 10])).toBe("CHWT");
    expect(detectRank4Format([10, 480, 640, 3])).toBe("THWC");
    expect(detectRank4Format([10, 480, 640, 10])).toBe("THWC");
  });
});

describe("tifffile-written fixtures (gen_codec_fixtures.py)", () => {
  async function frames(name: string, format?: "THW" | "THWC" | "multi_page") {
    const be = await TiffVideoBackend.create(
      fx(name),
      format ? { format } : {},
    );
    const out = [];
    for (let t = 0; t < be.numFrames; t++) out.push((await be.getRawFrame(t))!);
    return { be, out };
  }

  it("LZW + predictor 2, uint16 (5, 32, 48): Python heuristics say HWT", async () => {
    const auto = await TiffVideoBackend.create(fx("codec_lzw_u16_pred2.tif"));
    // Python: rank 3, d1 != d2 and d2 != d3 -> "HWT" (frames along the last axis).
    expect(auto.format).toBe("HWT");
    expect(auto.shape).toEqual([48, 5, 32, 1]);
    // HWT frame 7 = img[:, :, 7]
    const f7 = (await auto.getRawFrame(7))!;
    expect(f7.data[0]).toBe(7 * 7);
    // row 1, column 3 of frame 7 = img[1, 3, 7] (t=1, y=3, x=7)
    expect(f7.data[1 * 32 + 3]).toBe((1 * 1000 + 3 * 48 + 7 * 7) % 65536);
    auto.close();

    const { be, out } = await frames("codec_lzw_u16_pred2.tif", "THW");
    expect(be.shape).toEqual([5, 32, 48, 1]);
    out.forEach((raw, t) => {
      expect(raw.dtype).toBe("uint16");
      for (let y = 0; y < 32; y++) {
        for (let x = 0; x < 48; x++) {
          expect(raw.data[y * 48 + x]).toBe(
            (t * 1000 + y * 48 + x * 7) % 65536,
          );
        }
      }
    });
    be.close();
  });

  it("LZW RGB uint8 with 8-row strips (THWC)", async () => {
    const { be, out } = await frames("codec_lzw_u8_rgb.tif");
    expect(be.format).toBe("THWC");
    expect(be.shape).toEqual([2, 33, 21, 3]);
    out.forEach((raw, t) => {
      for (let i = 0; i < raw.data.length; i++) {
        const c = i % 3;
        const x = Math.floor(i / 3) % 21;
        const y = Math.floor(i / 63);
        expect(raw.data[i]).toBe((t * 50 + y * 3 + x * 5 + c * 80) % 256);
      }
    });
    be.close();
  });

  it("Deflate + predictor 3 float32 in 16x16 tiles", async () => {
    const { be, out } = await frames("codec_zlib_f32_pred3_tiled.tif", "THW");
    expect(be.dtype).toBe("float32");
    out.forEach((raw, t) => {
      for (let y = 0; y < 40; y++) {
        for (let x = 0; x < 56; x++) {
          expect(raw.data[y * 56 + x]).toBe((t * 100 + y - x) / 8);
        }
      }
    });
    be.close();
  });

  it("PackBits RGB with long runs", async () => {
    const { be, out } = await frames("codec_packbits_u8_rgb.tif");
    expect(be.shape).toEqual([2, 20, 30, 3]);
    out.forEach((raw, t) => {
      for (let i = 0; i < raw.data.length; i++) {
        const c = i % 3;
        const x = Math.floor(i / 3) % 30;
        const y = Math.floor(i / 90);
        const want = y < 5 ? 7 : (t * 50 + y * 3 + x * 5 + c * 80) % 256;
        expect(raw.data[i]).toBe(want);
      }
    });
    be.close();
  });

  it("big-endian planar RGB uint16", async () => {
    const { be, out } = await frames("codec_planar_u16_be.tif");
    expect(be.format).toBe("THWC");
    expect(be.shape).toEqual([2, 24, 16, 3]);
    out.forEach((raw, t) => {
      expect(raw.channels).toBe(3);
      for (let y = 0; y < 24; y++) {
        for (let x = 0; x < 16; x++) {
          for (let s = 0; s < 3; s++) {
            expect(raw.data[(y * 16 + x) * 3 + s]).toBe(
              t * 10000 + s * 1000 + y * 16 + x,
            );
          }
        }
      }
    });
    be.close();
  });

  it("BigTIFF int16, Deflate + predictor 2", async () => {
    const { be, out } = await frames("codec_bigtiff_i16_zlib.tif", "THW");
    expect(be.dtype).toBe("int16");
    out.forEach((raw, t) => {
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 20; x++) {
          expect(raw.data[y * 20 + x]).toBe(
            (t - 1) * 1000 + y * 20 - x * 3 - 150,
          );
        }
      }
    });
    be.close();
  });

  it("palette with a 16-bit colormap", async () => {
    const { be, out } = await frames("codec_palette_u8.tif");
    expect(be.shape).toEqual([1, 12, 16, 3]);
    const raw = out[0];
    for (let p = 0; p < 12 * 16; p++) {
      const i = p % 256;
      expect([
        raw.data[p * 3],
        raw.data[p * 3 + 1],
        raw.data[p * 3 + 2],
      ]).toEqual([i, 255 - i, (i * 7) % 256]);
    }
    be.close();
  });

  it("JPEG-compressed TIFF is refused with UnsupportedTiffError", async () => {
    const err = await TiffVideoBackend.create(fx("codec_jpeg_rgb.tif")).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(UnsupportedTiffError);
    expect(err.value).toBe(7);
  });

  it("ImageJ hyperstack (T=2, Z=3, C=2) with finterval", async () => {
    const be = await TiffVideoBackend.create(fx("imagej_tzcyx_u16.tif"));
    expect(be.format).toBe("multi_page");
    expect(be.shape).toEqual([12, 8, 10, 1]);
    expect(be.fps).toBeCloseTo(20);
    expect(be.series).toMatchObject({
      sizeT: 2,
      sizeZ: 3,
      sizeC: 2,
      order: "TZC",
    });
    for (const [t, z, c] of [
      [0, 0, 0],
      [1, 2, 1],
      [0, 1, 1],
    ]) {
      const raw = (await be.getRawFrame(be.planeIndex(t, z, c)))!;
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 10; x++) {
          expect(raw.data[y * 10 + x]).toBe(
            t * 1000 + z * 100 + c * 10 + y * 10 + x,
          );
        }
      }
    }
    be.close();
  });

  it("OME-TIFF (T=3, C=2) with TimeIncrement", async () => {
    const be = await TiffVideoBackend.create(fx("ome_tcyx_u16.tif"));
    expect(be.series.kind).toBe("ome");
    expect(be.series).toMatchObject({ sizeT: 3, sizeC: 2, sizeZ: 1 });
    expect(be.fps).toBeCloseTo(10);
    expect(be.shape).toEqual([6, 8, 12, 1]);
    const raw = (await be.getRawFrame(be.planeIndex(2, 0, 1)))!;
    expect(raw.data[0]).toBe(2 * 100 + 50);
    expect(raw.data[12 * 3 + 4]).toBe(2 * 100 + 50 + 3 * 12 + 4);
    be.close();
  });
});
