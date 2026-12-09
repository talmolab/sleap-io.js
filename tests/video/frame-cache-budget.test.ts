/**
 * FrameCacheBudget: one memory budget shared by several backends' frame
 * caches, evicting the least recently used video first (#311). Unit tests
 * with fake members, then image-sequence and TIFF backends sharing a budget.
 * The mp4box and worker mp4 backends are tested in their own files.
 */
import { describe, it, expect } from "../bun-test";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import {
  FrameCacheBudget,
  type FrameCacheShare,
  bitmapBytes,
} from "../../src/video/frame-cache-budget.js";
import { ImageVideoBackend } from "../../src/video/image-video.js";
import { TiffVideoBackend } from "../../src/video/tiff-video.js";
import { countingRangeSource, fill, makeTiff } from "./tiff-writer";

/** A member holding `entries` of `size` bytes each, evicting oldest first. */
function fakeMember(budget: FrameCacheBudget, size: number) {
  const entries: number[] = [];
  const evicted: number[] = [];
  let share!: FrameCacheShare;
  const member = {
    entries,
    evicted,
    add(n: number) {
      for (let i = 0; i < n; i++) {
        entries.push(entries.length + evicted.length);
        share.add(size);
      }
    },
    get share() {
      return share;
    },
  };
  share = budget.join({
    evictForBudget(bytes) {
      let freed = 0;
      while (freed < bytes && entries.length > 0) {
        evicted.push(entries.shift() as number);
        share.remove(size);
        freed += size;
      }
      return freed;
    },
  });
  return member;
}

/** The budget's private state, to drive the garbage-collected path. */
interface BudgetInternals {
  states: Set<{
    ref: { deref(): unknown };
    bytes: number;
    lastUsed: number;
  }>;
  registry: unknown;
  forget(state: unknown): void;
}

function internals(budget: FrameCacheBudget): BudgetInternals {
  return budget as unknown as BudgetInternals;
}

/** Member states in join order. */
function statesOf(budget: FrameCacheBudget) {
  return [...internals(budget).states];
}

describe("FrameCacheBudget", () => {
  it("counts what members hold", () => {
    const budget = new FrameCacheBudget(1000);
    const a = fakeMember(budget, 10);
    const b = fakeMember(budget, 20);
    a.add(3);
    b.add(2);
    expect(budget.totalBytes).toBe(70);
    expect(a.share.bytes).toBe(30);
    expect(budget.memberCount).toBe(2);
    a.share.remove(10);
    expect(budget.totalBytes).toBe(60);
  });

  it("evicts the least recently used other member first, never the one adding", () => {
    const budget = new FrameCacheBudget(100);
    const a = fakeMember(budget, 10);
    const b = fakeMember(budget, 10);
    const c = fakeMember(budget, 10);
    a.share.touch();
    a.add(4);
    b.share.touch();
    b.add(4);
    c.share.touch();
    c.add(2); // total 100: fits
    expect(a.evicted).toEqual([]);

    c.add(3); // 130: a (least recent) gives up 30
    expect(budget.totalBytes).toBe(100);
    expect(a.evicted).toEqual([0, 1, 2]);
    expect(b.evicted).toEqual([]);

    a.share.touch(); // now b is the least recent
    c.add(2);
    expect(b.evicted).toEqual([0, 1]);
    expect(a.entries).toEqual([3]);

    // The adding member is never evicted, even when it alone is over.
    c.add(10);
    expect(c.evicted).toEqual([]);
    expect(a.entries).toEqual([]);
    expect(b.entries).toEqual([]);
    expect(budget.totalBytes).toBe(170);
  });

  it("setMaxBytes evicts at once, least recently used first", () => {
    const budget = new FrameCacheBudget(1000);
    const a = fakeMember(budget, 10);
    const b = fakeMember(budget, 10);
    b.share.touch();
    b.add(5);
    a.share.touch();
    a.add(5);
    budget.setMaxBytes(60);
    expect(budget.maxBytes).toBe(60);
    expect(b.evicted).toEqual([0, 1, 2, 3]);
    expect(a.evicted).toEqual([]);
    expect(budget.totalBytes).toBe(60);
  });

  it("a member that leaves gives its bytes back and is ignored after", () => {
    const budget = new FrameCacheBudget(1000);
    const a = fakeMember(budget, 10);
    a.add(3);
    a.share.leave();
    expect(budget.totalBytes).toBe(0);
    expect(budget.memberCount).toBe(0);
    a.share.add(50);
    a.share.remove(50);
    a.share.touch();
    expect(budget.totalBytes).toBe(0);
    expect(a.share.bytes).toBe(0);
  });

  it("holds its members weakly", () => {
    const budget = new FrameCacheBudget(1000);
    fakeMember(budget, 10);
    const [state] = statesOf(budget);
    expect(state.ref).toBeInstanceOf(WeakRef);
    expect(internals(budget).registry).toBeInstanceOf(FinalizationRegistry);
  });

  it("forgets a collected member before its finalizer runs", () => {
    const budget = new FrameCacheBudget(60);
    const a = fakeMember(budget, 10);
    const b = fakeMember(budget, 10);
    a.add(3);
    b.add(2);
    expect(budget.totalBytes).toBe(50);
    // a's backend was dropped and collected: its weak reference is empty.
    statesOf(budget)[0].ref = { deref: () => undefined };
    expect(budget.memberCount).toBe(1);
    expect(budget.totalBytes).toBe(20);
    // Not asked to evict any more, while b still is.
    const c = fakeMember(budget, 10);
    c.share.touch();
    c.add(5);
    expect(a.evicted).toEqual([]);
    expect(b.evicted).toEqual([0]);
    expect(budget.totalBytes).toBe(60);
  });

  it("the finalizer gives a collected member's bytes back, once", () => {
    const budget = new FrameCacheBudget(1000);
    const a = fakeMember(budget, 10);
    const b = fakeMember(budget, 10);
    a.add(3);
    b.add(2);
    const [stateA, stateB] = statesOf(budget);
    internals(budget).forget(stateA); // what the finalization registry calls
    expect(budget.memberCount).toBe(1);
    expect(budget.totalBytes).toBe(20);
    internals(budget).forget(stateA);
    expect(budget.totalBytes).toBe(20);
    // A member that left first is not given back twice when collected.
    b.share.leave();
    internals(budget).forget(stateB);
    expect(budget.totalBytes).toBe(0);
    expect(budget.memberCount).toBe(0);
  });

  it("rejects a negative or non-finite budget", () => {
    expect(() => new FrameCacheBudget(-1)).toThrow(RangeError);
    expect(() => new FrameCacheBudget(Number.NaN)).toThrow(RangeError);
    const budget = new FrameCacheBudget(0);
    expect(() => budget.setMaxBytes(Number.POSITIVE_INFINITY)).toThrow(
      RangeError,
    );
  });

  it("bitmapBytes is 4 bytes per pixel, with a fallback size", () => {
    expect(bitmapBytes({ width: 10, height: 5 } as ImageBitmap)).toBe(200);
    expect(bitmapBytes({ width: 0, height: 0 } as ImageBitmap, 3, 2)).toBe(24);
  });
});

const realJpg = new Uint8Array(
  fs.readFileSync(
    fileURLToPath(new URL("../data/videos/imgs/img.00.jpg", import.meta.url)),
  ),
);
const names = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${prefix}${i}.jpg`);

function imageVideo(prefix: string, budget: FrameCacheBudget) {
  return ImageVideoBackend.create({
    filename: names(prefix, 10),
    shape: [10, 8, 8, 3],
    reader: async () => realJpg,
    prefetchAhead: 0,
    prefetchBehind: 0,
    cacheBudget: budget,
  });
}

type Tiers = {
  bytesCache: { totalBytes: number; size: number };
  decodedCache: { totalBytes: number; size: number };
};
const heldBy = (be: ImageVideoBackend) => {
  const t = be as unknown as Tiers;
  return t.bytesCache.totalBytes + t.decodedCache.totalBytes;
};

describe("ImageVideoBackends sharing a FrameCacheBudget", () => {
  it("counts both tiers and evicts the video not being read", async () => {
    const budget = new FrameCacheBudget(Number.MAX_SAFE_INTEGER);
    const a = await imageVideo("a", budget);
    const b = await imageVideo("b", budget);
    for (let i = 0; i < 3; i++) await a.getFrame(i);
    const perFrame = heldBy(a) / 3;
    for (let i = 0; i < 3; i++) await b.getFrame(i);
    expect(budget.totalBytes).toBe(heldBy(a) + heldBy(b));

    // Room for 4 frames: reading b evicts a, decoded frames first.
    budget.setMaxBytes(perFrame * 4);
    expect(heldBy(b)).toBe(perFrame * 3);
    expect(budget.totalBytes).toBeLessThanOrEqual(perFrame * 4);
    expect((a as unknown as Tiers).decodedCache.size).toBe(0);

    // Reading a again makes b the least recently used.
    await a.getFrame(5);
    expect(budget.totalBytes).toBeLessThanOrEqual(perFrame * 4);
    expect(heldBy(a)).toBeGreaterThan(0);
    expect(budget.totalBytes).toBe(heldBy(a) + heldBy(b));

    // Frames read after eviction are still right.
    const frame = (await b.getFrame(0)) as ImageData;
    expect(frame.width).toBeGreaterThan(0);
  });

  it("close() gives the bytes back", async () => {
    const budget = new FrameCacheBudget(Number.MAX_SAFE_INTEGER);
    const a = await imageVideo("a", budget);
    await a.getFrame(1);
    expect(budget.totalBytes).toBeGreaterThan(0);
    a.close();
    expect(budget.totalBytes).toBe(0);
    expect(budget.memberCount).toBe(0);
  });
});

describe("TiffVideoBackend in a FrameCacheBudget", () => {
  it("is evicted when another video reads, and reads correctly after", async () => {
    const stack = makeTiff(
      fill(6, (k) => ({
        width: 4,
        height: 3,
        dtype: "uint16" as const,
        data: fill(12, (i) => k * 100 + i),
      })),
    );
    const budget = new FrameCacheBudget(Number.MAX_SAFE_INTEGER);
    const tiff = await TiffVideoBackend.create(countingRangeSource(stack), {
      filename: "x.tif",
      prefetchAhead: 0,
      cacheBudget: budget,
    });
    for (let i = 0; i < 4; i++) await tiff.getFrame(i);
    const tiffBytes = budget.totalBytes;
    expect(tiffBytes).toBeGreaterThan(0);

    const img = await imageVideo("a", budget);
    budget.setMaxBytes(tiffBytes); // full
    // One image frame is larger than the whole budget: the TIFF (least
    // recent) gives up everything, the video being read keeps its frame.
    await img.getFrame(3);
    const tiers = tiff as unknown as {
      rawCache: { size: number };
      rgbaCache: { size: number };
    };
    expect(tiers.rawCache.size).toBe(0);
    expect(tiers.rgbaCache.size).toBe(0);
    expect(budget.totalBytes).toBe(heldBy(img));
    const raw = (await tiff.getRawFrame(2))!;
    expect(Array.from(raw.data)).toEqual(fill(12, (i) => 200 + i));
    tiff.close();
    img.close();
    expect(budget.totalBytes).toBe(0);
  });
});
