/**
 * `setCacheOptions()` on the image-sequence and TIFF backends, its validation
 * and the wrappers that forward it (#311). The mp4box, worker mp4, MediaBunny
 * and AVI backends are tested in their own files, with their fakes.
 */
import { describe, it, expect, vi } from "../bun-test";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import type { VideoBackend } from "../../src/video/backend.js";
import { CropVideoBackend } from "../../src/video/crop-backend.js";
import { checkCacheOptions } from "../../src/video/frame-cache.js";
import { GrayscaleVideoBackend } from "../../src/video/grayscale-backend.js";
import { ImageVideoBackend } from "../../src/video/image-video.js";
import { TiffVideoBackend } from "../../src/video/tiff-video.js";
import { countingRangeSource, fill, makeTiff } from "./tiff-writer";

const realJpg = new Uint8Array(
  fs.readFileSync(
    fileURLToPath(new URL("../data/videos/imgs/img.00.jpg", import.meta.url)),
  ),
);
const names = (n: number) => Array.from({ length: n }, (_, i) => `img${i}.jpg`);

/** A `t`-frame 3x4 uint16 stack (24 bytes per frame in native units). */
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

describe("checkCacheOptions", () => {
  it("accepts finite sizes of at least 0 and absent ones", () => {
    expect(() =>
      checkCacheOptions({
        cacheSize: 0,
        cacheBytes: 1.5,
        lookahead: undefined,
      }),
    ).not.toThrow();
  });

  it("throws a RangeError naming a bad option", () => {
    expect(() => checkCacheOptions({ cacheBytes: -1 })).toThrow(/cacheBytes/);
    expect(() =>
      checkCacheOptions({ prefetchAhead: Number.POSITIVE_INFINITY }),
    ).toThrow(RangeError);
    expect(() =>
      checkCacheOptions({ decodedCacheBytes: "5" as unknown as number }),
    ).toThrow(RangeError);
  });
});

describe("ImageVideoBackend.setCacheOptions", () => {
  it("shrinks both tiers at once and changes read-ahead", async () => {
    const reads: string[] = [];
    const be = await ImageVideoBackend.create({
      filename: names(20),
      shape: [20, 8, 8, 3],
      reader: async (p) => {
        reads.push(p);
        return realJpg;
      },
      prefetchAhead: 0,
      prefetchBehind: 0,
    });
    for (let i = 0; i < 4; i++) await be.getFrame(i);
    const internal = be as unknown as {
      bytesCache: { size: number; totalBytes: number; budget: number };
      decodedCache: { size: number; totalBytes: number; budget: number };
      prefetchAhead: number;
      prefetchBehind: number;
    };
    expect(internal.bytesCache.size).toBe(4);
    expect(internal.decodedCache.size).toBe(4);

    be.setCacheOptions({
      bytesCacheBytes: realJpg.byteLength * 2,
      decodedCacheBytes: 0,
      prefetchAhead: 3,
      prefetchBehind: 1,
      cacheSize: 1, // not an image-sequence option: ignored
    });
    expect(internal.bytesCache.size).toBe(2);
    expect(internal.decodedCache.size).toBe(0);
    expect(internal.prefetchAhead).toBe(3);
    expect(internal.prefetchBehind).toBe(1);

    // The most recently used bytes (frame 3) were kept: no new read.
    await be.getFrame(3);
    expect(reads.filter((p) => p === "img3.jpg")).toHaveLength(1);
    // Read-ahead now reads 3 frames ahead of 10 and 1 behind.
    await be.getFrame(10);
    await be.lastPrefetch;
    expect(reads.slice(-5).sort()).toEqual(
      ["img10.jpg", "img11.jpg", "img12.jpg", "img13.jpg", "img9.jpg"].sort(),
    );
  });

  it("rejects a bad size and changes nothing", async () => {
    const be = await ImageVideoBackend.create({
      filename: names(2),
      shape: [2, 8, 8, 3],
      reader: async () => realJpg,
    });
    expect(() =>
      be.setCacheOptions({ bytesCacheBytes: 10, decodedCacheBytes: -1 }),
    ).toThrow(RangeError);
    expect(
      (be as unknown as { bytesCache: { budget: number } }).bytesCache.budget,
    ).toBe(128 * 1024 * 1024);
  });
});

describe("TiffVideoBackend.setCacheOptions", () => {
  it("shrinks the decoded-frame cache at once", async () => {
    const be = await TiffVideoBackend.create(
      countingRangeSource(tiffStack(6)),
      {
        filename: "x.tif",
        prefetchAhead: 0,
      },
    );
    for (let i = 0; i < 6; i++) await be.getRawFrame(i);
    const internal = be as unknown as {
      rawCache: { size: number; budget: number; keys(): Iterable<number> };
      rgbaCache: { budget: number };
      prefetchAhead: number;
    };
    expect(internal.rawCache.size).toBe(6);

    be.setCacheOptions({ cacheBytes: 2 * 24, prefetchAhead: 2 });
    expect([...internal.rawCache.keys()]).toEqual([4, 5]);
    expect(internal.rgbaCache.budget).toBe(2 * 24);
    expect(internal.prefetchAhead).toBe(2);

    // Frames read after the change are still correct.
    const raw = (await be.getRawFrame(1))!;
    expect(Array.from(raw.data)).toEqual(fill(12, (i) => 100 + i));
    be.close();
  });

  it("keeps a whole-stack array that fits the larger budget", async () => {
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
    await be.getRawFrame(0);
    // The whole-stack array may use up to max(cacheBytes, 512 MB).
    be.setCacheOptions({ cacheBytes: 0 });
    expect((be as unknown as { fullArray: unknown }).fullArray).not.toBeNull();
    be.close();
  });
});

describe("wrappers forward setCacheOptions", () => {
  it("GrayscaleVideoBackend over a CropVideoBackend", () => {
    const setCacheOptions = vi.fn();
    const inner: VideoBackend = {
      filename: "x.mp4",
      shape: [10, 8, 8, 3],
      getFrame: async () => null,
      setCacheOptions,
      close: () => {},
    };
    const view = GrayscaleVideoBackend.wrap({
      inner: CropVideoBackend.wrap({ inner, crop: [0, 0, 4, 4] }),
      grayscale: true,
    });
    view.setCacheOptions({ cacheSize: 7 });
    expect(setCacheOptions).toHaveBeenCalledWith({ cacheSize: 7 });
  });
});
