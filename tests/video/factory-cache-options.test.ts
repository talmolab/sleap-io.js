/**
 * The frame-cache options and shared budget reach the backends that
 * createVideoBackend, loadVideo and loadSlp build (#311). The mp4box path is
 * tested in mp4box-backend.test.ts, with its WebCodecs fakes.
 */
import { describe, it, expect } from "../bun-test";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { loadSlp, loadVideo } from "../../src/io/main.js";
import { createVideoBackend } from "../../src/video/factory.js";
import { FrameCacheBudget } from "../../src/video/frame-cache-budget.js";
import { ImageVideoBackend } from "../../src/video/image-video.js";
import { TiffVideoBackend } from "../../src/video/tiff-video.js";
import { fill, makeTiff } from "./tiff-writer";

const dataRoot = fileURLToPath(new URL("../data", import.meta.url));
const realJpg = new Uint8Array(
  fs.readFileSync(path.join(dataRoot, "videos", "imgs", "img.00.jpg")),
);
const jpgFiles = () =>
  [0, 1, 2].map((i) => new File([realJpg.slice()], `img${i}.jpg`));
const tiffFile = () =>
  new File(
    [
      makeTiff(
        fill(3, (k) => ({
          width: 4,
          height: 3,
          dtype: "uint16" as const,
          data: fill(12, (i) => k * 100 + i),
        })),
      ).slice().buffer,
    ],
    "x.tif",
  );

type ImageInternals = {
  bytesCache: { budget: number };
  decodedCache: { budget: number };
  prefetchAhead: number;
  prefetchBehind: number;
};
type TiffInternals = { rawCache: { budget: number }; prefetchAhead: number };

describe("createVideoBackend cache options", () => {
  it("image sequences get the tier sizes, read-ahead and budget", async () => {
    const cacheBudget = new FrameCacheBudget(1 << 30);
    const be = await createVideoBackend(jpgFiles(), {
      shape: [3, 8, 8, 3],
      bytesCacheBytes: 1000,
      decodedCacheBytes: 2000,
      prefetchAhead: 4,
      prefetchBehind: 1,
      cacheBudget,
    });
    expect(be).toBeInstanceOf(ImageVideoBackend);
    const t = be as unknown as ImageInternals;
    expect(t.bytesCache.budget).toBe(1000);
    expect(t.decodedCache.budget).toBe(2000);
    expect(t.prefetchAhead).toBe(4);
    expect(t.prefetchBehind).toBe(1);
    expect(cacheBudget.memberCount).toBe(1);
    await be.getFrame(0);
    expect(cacheBudget.totalBytes).toBeGreaterThan(0);
    be.close();
    expect(cacheBudget.totalBytes).toBe(0);
  });

  it("TIFF gets cacheBytes, prefetchAhead and the budget", async () => {
    const cacheBudget = new FrameCacheBudget(1 << 30);
    const be = await createVideoBackend(tiffFile(), {
      cacheBytes: 4096,
      prefetchAhead: 0,
      cacheBudget,
    });
    expect(be).toBeInstanceOf(TiffVideoBackend);
    const t = be as unknown as TiffInternals;
    expect(t.rawCache.budget).toBe(4096);
    expect(t.prefetchAhead).toBe(0);
    await be.getFrame(1);
    expect(cacheBudget.totalBytes).toBeGreaterThan(0);
    be.close();
  });

  it("without the options, every backend keeps its defaults", async () => {
    const img = (await createVideoBackend(jpgFiles(), {
      shape: [3, 8, 8, 3],
    })) as unknown as ImageInternals;
    expect(img.bytesCache.budget).toBe(128 * 1024 * 1024);
    expect(img.decodedCache.budget).toBe(64 * 1024 * 1024);
    expect(img.prefetchAhead).toBe(8);
    expect(img.prefetchBehind).toBe(2);
    const tiff = (await createVideoBackend(
      tiffFile(),
    )) as unknown as TiffInternals;
    expect(tiff.rawCache.budget).toBe(256 * 1024 * 1024);
    expect(tiff.prefetchAhead).toBe(1);
  });

  it("rejects a bad size before opening anything", async () => {
    await expect(
      createVideoBackend(tiffFile(), { cacheBytes: -5 }),
    ).rejects.toThrow(RangeError);
  });

  it("a grayscale wrapper keeps the inner backend in the budget", async () => {
    const cacheBudget = new FrameCacheBudget(1 << 30);
    const be = await createVideoBackend(tiffFile(), {
      grayscale: true,
      cacheBudget,
    });
    await be.getFrame(0);
    expect(cacheBudget.totalBytes).toBeGreaterThan(0);
    be.clearCache?.();
    expect(cacheBudget.totalBytes).toBe(0);
    be.close();
  });
});

describe("loadVideo and loadSlp forward the cache options", () => {
  it("loadVideo", async () => {
    const cacheBudget = new FrameCacheBudget(1 << 30);
    const video = await loadVideo(tiffFile(), {
      cacheBytes: 8192,
      cacheBudget,
    });
    expect((video.backend as unknown as TiffInternals).rawCache.budget).toBe(
      8192,
    );
    expect(cacheBudget.memberCount).toBe(1);
    video.close();
  });

  for (const lazy of [false, true]) {
    it(`loadSlp (${lazy ? "lazy" : "eager"} reader)`, async () => {
      const cacheBudget = new FrameCacheBudget(1 << 30);
      const labels = await loadSlp(path.join(dataRoot, "slp", "imgvideo.slp"), {
        openVideos: true,
        lazy,
        videoCache: { decodedCacheBytes: 3000, prefetchAhead: 0, cacheBudget },
      });
      const backend = labels.videos[0].backend;
      expect(backend).toBeInstanceOf(ImageVideoBackend);
      const t = backend as unknown as ImageInternals;
      expect(t.decodedCache.budget).toBe(3000);
      expect(t.prefetchAhead).toBe(0);
      expect(cacheBudget.memberCount).toBe(1);
      await labels.videos[0].getFrame(0);
      expect(cacheBudget.totalBytes).toBeGreaterThan(0);
      labels.videos[0].close();
      expect(cacheBudget.totalBytes).toBe(0);
    });
  }
});
