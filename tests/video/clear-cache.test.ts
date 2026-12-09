/**
 * `clearCache()` on the backends that cache decoded frames as `ImageData`
 * (image sequences, TIFF), the wrappers that forward it, and the retry helper
 * the `ImageBitmap` backends share (#311). The mp4box, worker mp4, MediaBunny
 * and AVI backends are tested in their own files, with their fakes.
 */
import { describe, it, expect, vi } from "../bun-test";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import type { VideoBackend } from "../../src/video/backend.js";
import { CropVideoBackend } from "../../src/video/crop-backend.js";
import {
  MAX_REDECODES_AFTER_CLEAR,
  readAcrossClears,
} from "../../src/video/frame-cache.js";
import { GrayscaleVideoBackend } from "../../src/video/grayscale-backend.js";
import { ImageVideoBackend } from "../../src/video/image-video.js";
import { TiffVideoBackend } from "../../src/video/tiff-video.js";
import { countingRangeSource, fill, makeTiff } from "./tiff-writer";

const realJpg = new Uint8Array(
  fs.readFileSync(
    fileURLToPath(new URL("../data/videos/imgs/img.00.jpg", import.meta.url)),
  ),
);

function countingReader() {
  const reads: string[] = [];
  const reader = async (p: string): Promise<Uint8Array> => {
    reads.push(p);
    return realJpg;
  };
  return { reader, reads };
}

const names = (n: number) => Array.from({ length: n }, (_, i) => `img${i}.jpg`);

/** A `t`-frame 3x4 uint16 stack whose pixel i of frame k is k*100 + i. */
function tiffStack(t: number): Uint8Array {
  return makeTiff(
    fill(t, (k) => ({
      width: 4,
      height: 3,
      dtype: "uint16" as const,
      data: fill(12, (i) => k * 100 + i),
    })),
  );
}

describe("readAcrossClears", () => {
  it("returns the frame unchanged when no clear happened", async () => {
    let calls = 0;
    const frame = await readAcrossClears(
      async () => {
        calls += 1;
        return "f";
      },
      () => 0,
      () => false,
      () => true,
    );
    expect(frame).toBe("f");
    expect(calls).toBe(1);
  });

  it("reads again when a clear dropped the frame, and stops when it survives", async () => {
    let epoch = 0;
    let calls = 0;
    const frame = await readAcrossClears(
      async () => {
        calls += 1;
        if (calls === 1) epoch += 1; // a clear while the first read ran
        return `f${calls}`;
      },
      () => epoch,
      (f) => f === "f2",
      () => true,
    );
    expect(frame).toBe("f2");
    expect(calls).toBe(2);
  });

  it("keeps a frame that is still cached after a clear", async () => {
    let epoch = 0;
    const frame = await readAcrossClears(
      async () => {
        epoch += 1;
        return "f";
      },
      () => epoch,
      () => true,
      () => true,
    );
    expect(frame).toBe("f");
  });

  it("gives up with null after a bounded number of reads, or when told to", async () => {
    let epoch = 0;
    let calls = 0;
    const read = async () => {
      calls += 1;
      epoch += 1;
      return "f";
    };
    expect(
      await readAcrossClears(
        read,
        () => epoch,
        () => false,
        () => true,
      ),
    ).toBeNull();
    expect(calls).toBe(MAX_REDECODES_AFTER_CLEAR + 1);

    calls = 0;
    expect(
      await readAcrossClears(
        read,
        () => epoch,
        () => false,
        () => false,
      ),
    ).toBeNull();
    expect(calls).toBe(1);
  });
});

describe("ImageVideoBackend.clearCache", () => {
  it("drops both tiers; the next read goes back to the reader", async () => {
    const { reader, reads } = countingReader();
    const be = await ImageVideoBackend.create({
      filename: names(5),
      shape: [5, 8, 8, 3],
      reader,
      prefetchAhead: 0,
      prefetchBehind: 0,
    });
    const before = (await be.getFrame(2)) as ImageData;
    const internal = be as unknown as {
      bytesCache: { size: number };
      decodedCache: { size: number };
    };
    expect(internal.bytesCache.size).toBe(1);
    expect(internal.decodedCache.size).toBe(1);

    be.clearCache();
    expect(internal.bytesCache.size).toBe(0);
    expect(internal.decodedCache.size).toBe(0);
    // A frame returned before the clear is still usable.
    expect(before.data.length).toBe(before.width * before.height * 4);

    const after = (await be.getFrame(2)) as ImageData;
    expect(reads.filter((p) => p === "img2.jpg")).toHaveLength(2);
    expect(Array.from(after.data)).toEqual(Array.from(before.data));
  });

  it("stops read-ahead that has not started yet", async () => {
    const { reader, reads } = countingReader();
    const be = await ImageVideoBackend.create({
      filename: names(30),
      shape: [30, 8, 8, 3],
      reader,
      prefetchConcurrency: 1,
      prefetchAhead: 20,
      prefetchBehind: 0,
    });
    // getFrame starts read-ahead (one read at a time) synchronously.
    const frame = be.getFrame(0);
    be.clearCache();
    await frame;
    await be.lastPrefetch;
    // Frame 0 and the one read-ahead read already started; without the
    // clear, read-ahead would go on to read 20 frames.
    expect(reads).toEqual(["img1.jpg", "img0.jpg"]);
  });
});

describe("TiffVideoBackend.clearCache", () => {
  it("drops decoded frames, keeps the source open and reads again", async () => {
    const src = countingRangeSource(tiffStack(4));
    const be = await TiffVideoBackend.create(src, {
      filename: "x.tif",
      prefetchAhead: 0,
    });
    const first = (await be.getRawFrame(1))!;
    const shown = (await be.getFrame(1)) as ImageData;
    const internal = be as unknown as {
      rawCache: { size: number };
      rgbaCache: { size: number };
    };
    expect(internal.rawCache.size).toBeGreaterThan(0);
    expect(internal.rgbaCache.size).toBe(1);

    be.clearCache();
    expect(internal.rawCache.size).toBe(0);
    expect(internal.rgbaCache.size).toBe(0);
    expect(shown.data.length).toBe(4 * 3 * 4);

    const reads = src.reads;
    const again = (await be.getRawFrame(1))!;
    expect(src.reads).toBeGreaterThan(reads);
    expect(Array.from(again.data)).toEqual(Array.from(first.data));
    expect(Array.from(((await be.getFrame(1)) as ImageData).data)).toEqual(
      Array.from(shown.data),
    );
    be.close();
  });

  it("a read in flight during a clear still resolves to its frame", async () => {
    const be = await TiffVideoBackend.create(
      countingRangeSource(tiffStack(4)),
      { filename: "x.tif", prefetchAhead: 0 },
    );
    const pending = be.getRawFrame(2);
    be.clearCache();
    const raw = (await pending)!;
    expect(Array.from(raw.data)).toEqual(fill(12, (i) => 200 + i));
    be.close();
  });

  it("drops the whole-stack array of an HWT stack", async () => {
    // One 3x4 page with 5 samples per pixel and its shape as the description:
    // the frames are the samples (HWT), read through the whole-stack array.
    const pages = [
      {
        width: 4,
        height: 3,
        samples: 5,
        dtype: "uint8" as const,
        photometric: 1,
        extraSamples: fill(4, () => 0),
        data: fill(60, (i) => i % 251),
        description: JSON.stringify({ shape: [3, 4, 5] }),
      },
    ];
    const be = await TiffVideoBackend.create(
      new File([makeTiff(pages).slice().buffer], "x.tif"),
      { prefetchAhead: 0 },
    );
    expect(be.format).toBe("HWT");
    const before = (await be.getRawFrame(3))!;
    expect((be as unknown as { fullArray: unknown }).fullArray).not.toBeNull();
    be.clearCache();
    expect((be as unknown as { fullArray: unknown }).fullArray).toBeNull();
    const after = (await be.getRawFrame(3))!;
    expect(Array.from(after.data)).toEqual(Array.from(before.data));
    be.close();
  });
});

describe("wrappers forward clearCache", () => {
  function fakeInner(): VideoBackend & { clearCache: () => void } {
    return {
      filename: "x.mp4",
      shape: [10, 8, 8, 3],
      getFrame: async () => null,
      clearCache: vi.fn(),
      close: () => {},
    };
  }

  it("GrayscaleVideoBackend", () => {
    const inner = fakeInner();
    GrayscaleVideoBackend.wrap({ inner, grayscale: true }).clearCache();
    expect(inner.clearCache).toHaveBeenCalledTimes(1);
  });

  it("CropVideoBackend, also under a grayscale wrapper", () => {
    const inner = fakeInner();
    const crop = CropVideoBackend.wrap({ inner, crop: [0, 0, 4, 4] });
    crop.clearCache();
    GrayscaleVideoBackend.wrap({ inner: crop, grayscale: true }).clearCache();
    expect(inner.clearCache).toHaveBeenCalledTimes(2);
  });

  it("is a no-op when the inner backend has no cache", () => {
    const inner: VideoBackend = {
      filename: "x.seq",
      getFrame: async () => null,
      close: () => {},
    };
    expect(() =>
      GrayscaleVideoBackend.wrap({ inner, grayscale: true }).clearCache(),
    ).not.toThrow();
  });
});
