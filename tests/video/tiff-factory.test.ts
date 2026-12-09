/**
 * Factory / entry-point wiring for TIFF and in-memory image files:
 * `createVideoBackend` + `loadVideo` dispatch for paths, Files, RangeSources
 * and File[] image sequences (no global reader), TIFF decode in
 * `decodeEncoded`, `Video.getRawFrame` / `Video.dtype`, the crop/grayscale
 * wrappers' raw-frame forwarding, and the embed guard for wide pixel arrays.
 */
import { describe, it, expect } from "../bun-test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createVideoBackend, isImageSource } from "../../src/video/factory";
import { TiffVideoBackend } from "../../src/video/tiff-video";
import { ImageVideoBackend } from "../../src/video/image-video";
import { GrayscaleVideoBackend } from "../../src/video/grayscale-backend";
import { CropVideoBackend } from "../../src/video/crop-backend";
import {
  getImageBytesReader,
  setDefaultImageBytesReader,
  setImageBytesReader,
} from "../../src/video/image-source";
import { decodeEncoded, toReadableFrame } from "../../src/video/image-decode";
import { encodePngPixels } from "../../src/video/png-encode";
import { UnsupportedVideoFormatError } from "../../src/video/errors";
import { frameBytes } from "../../src/codecs/slp/embed-format";
import { loadVideo } from "../../src/io/main";
import { Video } from "../../src/model/video";
import type { VideoBackend } from "../../src/video/backend";
import { countingRangeSource, fill, makeTiff } from "./tiff-writer";

const gray16 = (n: number, w = 6, h = 4) =>
  makeTiff(
    fill(n, (t) => t).map((t) => ({
      width: w,
      height: h,
      dtype: "uint16" as const,
      data: fill(w * h, (i) => t * 1000 + i),
    })),
  );

const rgb8 = () =>
  makeTiff([
    {
      width: 4,
      height: 3,
      samples: 3,
      dtype: "uint8",
      data: fill(36, (i) => (i * 17) % 256),
    },
  ]);

const file = (bytes: Uint8Array, name: string) =>
  new File([bytes.slice().buffer], name);

/** Run `fn` with no image-bytes reader installed (as in a bare browser). */
async function withoutReaders<T>(fn: () => Promise<T>): Promise<T> {
  const before = getImageBytesReader();
  setImageBytesReader(null);
  setDefaultImageBytesReader(null);
  try {
    return await fn();
  } finally {
    setDefaultImageBytesReader(before);
  }
}

describe("createVideoBackend: TIFF dispatch", () => {
  it("routes a .tif path, File and RangeSource to TiffVideoBackend", async () => {
    const bytes = gray16(3);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiff-factory-"));
    const p = path.join(dir, "s.TIFF");
    fs.writeFileSync(p, bytes);
    try {
      const sources = [
        await createVideoBackend(p),
        await createVideoBackend(file(bytes, "s.tif")),
        await createVideoBackend(countingRangeSource(bytes), {
          filename: "s.tif",
        }),
        // No filename hint: sniffed from the magic bytes.
        await createVideoBackend(countingRangeSource(bytes)),
      ];
      for (const be of sources) {
        expect(be).toBeInstanceOf(TiffVideoBackend);
        expect(be.shape).toEqual([3, 4, 6, 1]);
        expect(be.dtype).toBe("uint16");
        expect((await be.getRawFrame!(2))!.data[5]).toBe(2005);
        be.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes tiffFormat (or a TIFF layout in `format`) through", async () => {
    const bytes = gray16(3);
    const a = (await createVideoBackend(file(bytes, "s.tif"), {
      tiffFormat: "THW",
    })) as TiffVideoBackend;
    expect(a.format).toBe("THW");
    const b = (await createVideoBackend(file(bytes, "s.tif"), {
      format: "multi_page",
    })) as TiffVideoBackend;
    expect(b.format).toBe("multi_page");
    a.close();
    b.close();
  });

  it("an unknown RangeSource is refused with UnsupportedVideoFormatError", async () => {
    await expect(
      createVideoBackend(countingRangeSource(new Uint8Array(64)), {
        filename: "clip.webm",
      }),
    ).rejects.toBeInstanceOf(UnsupportedVideoFormatError);
  });

  it("a single .tif is a video, not an image-sequence source", () => {
    expect(isImageSource("a/b.tif")).toBe(false);
    expect(isImageSource("a/b.png")).toBe(true);
    expect(isImageSource(["a.tif"])).toBe(true);
  });
});

describe("in-memory image files (no global reader)", () => {
  // A color PNG (r, g, b) = (v, v + 1, v + 2).
  const png = (v: number) =>
    encodePngPixels(
      Uint8Array.from(fill(4 * 3 * 3, (i) => v + (i % 3))),
      4,
      3,
      3,
    );

  it("a File[] of PNG + TIFF images is an image sequence", async () => {
    await withoutReaders(async () => {
      expect(getImageBytesReader()).toBeNull();
      const files = [
        file(png(10), "f0.png"),
        file(png(20), "f1.png"),
        file(rgb8(), "f2.tif"),
      ];
      const be = await createVideoBackend(files);
      expect(be).toBeInstanceOf(ImageVideoBackend);
      expect(be.filename).toEqual(["f0.png", "f1.png", "f2.tif"]);
      expect(be.shape).toEqual([3, 3, 4, 3]);
      const f1 = (await be.getFrame(1)) as ImageData;
      expect(f1.data[0]).toBe(20);
      const f2 = (await be.getFrame(2)) as ImageData;
      expect([f2.data[0], f2.data[1], f2.data[2]]).toEqual([0, 17, 34]);
      be.close();
    });
  });

  it("a single PNG File is read from its own bytes", async () => {
    await withoutReaders(async () => {
      const be = await createVideoBackend(file(png(77), "one.png"));
      expect(be).toBeInstanceOf(ImageVideoBackend);
      expect(((await be.getFrame(0)) as ImageData).data[0]).toBe(77);
      be.close();
    });
  });

  it("a 16-bit TIFF sequence gets one display range and raw frames", async () => {
    await withoutReaders(async () => {
      const mk = (base: number) =>
        makeTiff([
          {
            width: 2,
            height: 1,
            dtype: "uint16",
            data: [base, base + 100],
          },
        ]);
      const be = (await createVideoBackend([
        file(mk(1000), "a.tif"),
        file(mk(1050), "b.tif"),
      ])) as ImageVideoBackend;
      expect(be.dtype).toBe("uint16");
      expect(be.displayRange).toEqual([1000, 1100]); // frame 0's min/max
      const raw = (await be.getRawFrame(1))!;
      expect(Array.from(raw.data)).toEqual([1050, 1150]);
      const img = (await be.getFrame(1)) as ImageData;
      expect(img.data[0]).toBe(Math.round((50 * 255) / 100));
      expect(img.data[4]).toBe(255);
      be.close();
    });
  });
});

describe("loadVideo / Video", () => {
  it("loadVideo accepts a TIFF File, a RangeSource and a File[]", async () => {
    const bytes = gray16(2);
    const v1 = await loadVideo(file(bytes, "x.tif"));
    expect(v1.filename).toBe("x.tif");
    expect(v1.backend).toBeInstanceOf(TiffVideoBackend);
    const v2 = await loadVideo(countingRangeSource(bytes), {
      filename: "/data/y.tif",
      displayRange: [0, 2000],
    });
    expect(v2.filename).toBe("/data/y.tif");
    expect((v2.backend as TiffVideoBackend).displayRange).toEqual([0, 2000]);
    const v3 = await withoutReaders(() =>
      loadVideo([file(rgb8(), "a.tif"), file(rgb8(), "b.tif")]),
    );
    expect(v3.filename).toEqual(["a.tif", "b.tif"]);
    expect(v3.backend).toBeInstanceOf(ImageVideoBackend);
    for (const v of [v1, v2, v3]) v.close();
  });

  it("Video.dtype and Video.getRawFrame pass through", async () => {
    const v = await loadVideo(file(gray16(2), "x.tif"));
    expect(v.dtype).toBe("uint16");
    const raw = (await v.getRawFrame(1))!;
    expect(raw.dtype).toBe("uint16");
    expect(raw.min).toBe(1000);
    expect(raw.max).toBe(1023);
    v.close();
    expect(new Video({ filename: "x.tif" }).dtype).toBeNull();
  });

  it("Video.getRawFrame falls back to the 8-bit frame for other backends", async () => {
    const rgba = new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 255]);
    const backend: VideoBackend = {
      filename: "x.mp4",
      shape: [1, 1, 2, 3],
      getFrame: async () =>
        ({ data: rgba, width: 2, height: 1 }) as unknown as ImageData,
      close() {},
    };
    const v = new Video({ filename: "x.mp4", backend });
    expect(v.dtype).toBe("uint8");
    const raw = (await v.getRawFrame(0))!;
    expect(raw.channels).toBe(3);
    expect(Array.from(raw.data)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("wrappers forward dtype / getRawFrame", () => {
  it("grayscale keeps channel 0 of raw frames", async () => {
    const be = await createVideoBackend(file(rgb8(), "c.tif"), {
      grayscale: true,
    });
    expect(be).toBeInstanceOf(GrayscaleVideoBackend);
    expect(be.dtype).toBe("uint8");
    const raw = (await be.getRawFrame!(0))!;
    expect(raw.channels).toBe(1);
    expect(Array.from(raw.data)).toEqual(fill(12, (p) => (p * 3 * 17) % 256));
    be.close();
  });

  it("crop crops (and pads) raw frames in native units", async () => {
    const inner = await TiffVideoBackend.create(file(gray16(1), "g.tif"));
    const crop = CropVideoBackend.wrap({
      inner,
      crop: [4, 2, 8, 5],
      fill: 7,
    });
    expect(crop.dtype).toBe("uint16");
    const raw = (await crop.getRawFrame!(0))!;
    expect([raw.width, raw.height]).toEqual([4, 3]);
    expect(raw.data).toBeInstanceOf(Uint16Array);
    // rows 2..4, cols 4..7 of a 6x4 frame (value = y * 6 + x); cols 6, 7 and
    // row 4 fall outside -> fill 7.
    expect(Array.from(raw.data)).toEqual([
      16, 17, 7, 7, 22, 23, 7, 7, 7, 7, 7, 7,
    ]);
    crop.close();
  });

  it("wrappers of a backend without raw frames have no getRawFrame", () => {
    const plain: VideoBackend = {
      filename: "x.mp4",
      getFrame: async () => null,
      close() {},
    };
    expect(
      GrayscaleVideoBackend.wrap({ inner: plain, grayscale: true }).getRawFrame,
    ).toBeUndefined();
    expect(
      CropVideoBackend.wrap({ inner: plain, crop: [0, 0, 1, 1] }).getRawFrame,
    ).toBeUndefined();
  });
});

describe("decoding helpers and the embed guard", () => {
  it("decodeEncoded / toReadableFrame decode TIFF bytes", async () => {
    const img = await decodeEncoded(rgb8());
    expect([img.width, img.height]).toEqual([4, 3]);
    expect([img.data[4], img.data[5], img.data[6]]).toEqual([51, 68, 85]);
    const r = (await toReadableFrame(rgb8())) as ImageData;
    expect(r.width).toBe(4);
  });

  it("frameBytes refuses wider-than-8-bit pixel arrays", () => {
    expect(() => frameBytes(new Uint16Array(4))).toThrow(/8-bit/);
    expect(() => frameBytes(new Float32Array(4))).toThrow(/Float32Array/);
    expect(frameBytes(new Uint8Array([1, 2]))).toEqual(new Uint8Array([1, 2]));
  });
});
