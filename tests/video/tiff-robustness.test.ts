/**
 * TiffVideoBackend / TIFF reader robustness: concurrent reads during the lazy
 * IFD walk, abort signals on shared reads, saved HWT/CHWT shapes, hostile
 * byte counts and dimensions, close() during a read, display range changes
 * while a frame is mapped, trailing pages of another size, and the legacy
 * `.seq` byte source setter.
 */
import { describe, it, expect, vi } from "../bun-test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TiffVideoBackend } from "../../src/video/tiff-video";
import { ImageVideoBackend } from "../../src/video/image-video";
import { TiffFile } from "../../src/video/tiff/tiff-file";
import { type ByteSource, MemoryByteSource } from "../../src/video/byte-source";
import { NodeFileByteSource } from "../../src/video/byte-source-node";
import { setSeqFileByteSourceFactory } from "../../src/video/seq-video";
import { TiffFormatError } from "../../src/video/errors";
import { type Dtype, type PageSpec, fill, makeTiff } from "./tiff-writer";

/** A stack of `t` gray pages with value f(t, y, x). */
function stack(
  t: number,
  h: number,
  w: number,
  dtype: Dtype,
  f: (t: number, y: number, x: number) => number,
  extra: Partial<PageSpec> = {},
): PageSpec[] {
  return fill(t, (k) => k).map((k) => ({
    width: w,
    height: h,
    dtype,
    data: fill(h * w, (i) => f(k, Math.floor(i / w), i % w)),
    ...extra,
  }));
}

/** A RangeSource whose reads resolve on a later macrotask (interleaving). */
function slowRangeSource(
  bytes: Uint8Array,
  onRead?: (offset: number, length: number) => void,
) {
  return {
    size: bytes.length,
    readRange: async (offset: number, length: number) => {
      onRead?.(offset, length);
      await new Promise((r) => setTimeout(r, 1));
      return bytes.slice(offset, offset + length);
    },
  };
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tiff-robust-"));
}

/**
 * A one-page classic little-endian TIFF from raw entries
 * `[tag, type, count, value]` (`value` -1 = offset of `data`).
 */
function rawTiff(
  entries: [number, number, number, number][],
  data: Uint8Array,
): Uint8Array {
  const n = entries.length;
  const ifd = 8;
  const dataOff = ifd + 2 + n * 12 + 4;
  const buf = new Uint8Array(dataOff + data.length);
  const dv = new DataView(buf.buffer);
  buf.set([0x49, 0x49, 42, 0]);
  dv.setUint32(4, ifd, true);
  dv.setUint16(ifd, n, true);
  [...entries]
    .sort((a, b) => a[0] - b[0])
    .forEach(([tag, type, count, value], i) => {
      const p = ifd + 2 + i * 12;
      dv.setUint16(p, tag, true);
      dv.setUint16(p + 2, type, true);
      dv.setUint32(p + 4, count, true);
      const v = value === -1 ? dataOff : value;
      if (type === 3 && count === 1) dv.setUint16(p + 8, v, true);
      else dv.setUint32(p + 8, v, true);
    });
  buf.set(data, dataOff);
  return buf;
}

/** An 8x8 uint8 page (values 0..63) with the given extra/override entries. */
function tinyPage(
  overrides: [number, number, number, number][] = [],
): Uint8Array {
  const base: [number, number, number, number][] = [
    [256, 3, 1, 8],
    [257, 3, 1, 8],
    [258, 3, 1, 8],
    [259, 3, 1, 1],
    [262, 3, 1, 1],
    [273, 4, 1, -1],
    [277, 3, 1, 1],
    [278, 3, 1, 8],
    [279, 4, 1, 64],
  ];
  const tags = new Map(base.map((e) => [e[0], e]));
  for (const e of overrides) tags.set(e[0], e);
  return rawTiff([...tags.values()], Uint8Array.from(fill(64, (i) => i)));
}

/** A ByteSource that records every requested range WITHOUT clamping it. */
function recordingSource(bytes: Uint8Array): ByteSource & {
  maxEnd: number;
} {
  const src = {
    maxEnd: 0,
    size: async () => bytes.length,
    read: async (offset: number, length: number) => {
      src.maxEnd = Math.max(src.maxEnd, offset + length);
      return bytes.slice(offset, Math.min(bytes.length, offset + length));
    },
    close: () => undefined,
  };
  return src;
}

describe("concurrent reads during the lazy IFD walk", () => {
  // Deflate pages with an IFD table (dense IFDs: walked lazily, not
  // predicted or computed), so the chain is not fully walked at open.
  const pages = stack(100, 16, 16, "uint16", (t) => t, { compression: 8 });
  const bytes = makeTiff(pages, { layout: "table" });

  it("overlapping page lookups do not report a false cyclic IFD chain", async () => {
    for (const opts of [
      {},
      {
        format: "multi_page" as const,
        shape: [100, 16, 16, 1] as [number, number, number, number],
      },
    ]) {
      const be = await TiffVideoBackend.create(slowRangeSource(bytes), {
        filename: "x.tif",
        prefetchAhead: 0,
        ...opts,
      });
      const frames = await Promise.all([
        be.getRawFrame(50),
        be.getRawFrame(70),
        be.getRawFrame(90),
        be.getRawFrame(99),
      ]);
      expect(frames.map((f) => f!.data[0])).toEqual([50, 70, 90, 99]);
      be.close();
    }
  });

  it("concurrent pageCount / page lookups agree", async () => {
    const tf = await TiffFile.open(new MemoryByteSource(bytes));
    const [n, p40, p80, has99, n2] = await Promise.all([
      tf.pageCount(),
      tf.page(40),
      tf.page(80),
      tf.hasPage(99),
      tf.pageCount(),
    ]);
    expect(n).toBe(100);
    expect(n2).toBe(100);
    expect(p40!.index).toBe(40);
    expect(p80!.index).toBe(80);
    expect(has99).toBe(true);
    expect(await tf.hasPage(100)).toBe(false);
    tf.close();
  });

  it("a genuinely cyclic IFD chain is still detected", async () => {
    const file = makeTiff(stack(3, 4, 4, "uint8", (t) => t));
    // Point the last IFD's `next` back at the first IFD.
    const dv = new DataView(file.buffer);
    const first = dv.getUint32(4, true);
    let off = first;
    for (;;) {
      const n = dv.getUint16(off, true);
      const nextPos = off + 2 + n * 12;
      const next = dv.getUint32(nextPos, true);
      if (next === 0) {
        dv.setUint32(nextPos, first, true);
        break;
      }
      off = next;
    }
    const tf = await TiffFile.open(new MemoryByteSource(file));
    await expect(tf.pageCount()).rejects.toThrow(/cyclic/);
    tf.close();
  });
});

describe("abort signals on shared frame reads", () => {
  const pages = stack(8, 8, 8, "uint16", (t, y, x) => 1000 + t * 100 + y + x);
  const bytes = makeTiff(pages);

  it("an aborted caller does not abort another caller of the same frame", async () => {
    const be = await TiffVideoBackend.create(slowRangeSource(bytes), {
      filename: "x.tif",
    });
    const ac = new AbortController();
    const a = be.getFrame(5, { signal: ac.signal, prefetch: false });
    const b = be.getFrame(5, { prefetch: false });
    const rc = new AbortController();
    const c = be.getRawFrame(6, { signal: rc.signal });
    const d = be.getRawFrame(6);
    ac.abort();
    rc.abort();
    expect(await a).toBeNull();
    expect(await b).not.toBeNull();
    expect(await c).toBeNull();
    expect((await d)!.data[0]).toBe(1600);
    be.close();
  });

  it("an aborted read joined by the auto display range does not poison it", async () => {
    const be = await TiffVideoBackend.create(slowRangeSource(bytes), {
      filename: "x.tif",
    });
    const ac = new AbortController();
    const a = be.getFrame(0, { signal: ac.signal });
    const r = be.getDisplayRange();
    ac.abort();
    expect(await a).toBeNull();
    // Frames 0, 3 and 7 are sampled: min 1000, max 1700 + 14.
    expect(await r).toEqual([1000, 1714]);
    expect(be.displayRange).toEqual([1000, 1714]);
    const img = (await be.getFrame(0))!;
    expect(img.data[0]).toBe(0); // 1000 is the bottom of the range, not white
    be.close();
  });

  it("an auto range from zero finite samples is not cached", async () => {
    const nan = stack(3, 2, 2, "float32", () => Number.NaN);
    const be = await TiffVideoBackend.create(
      new File([makeTiff(nan).slice().buffer], "nan.tif"),
    );
    expect(await be.getDisplayRange()).toEqual([0, 1]);
    expect(be.displayRange).toBeNull(); // recomputed next time
    expect(await be.getFrame(0)).not.toBeNull();
    be.close();
  });
});

describe("saved HWT / CHWT shapes reopen with the right page count", () => {
  // 10 pages of 48 x 64, no metadata: Python reads the (10, 48, 64) array as
  // HWT (height 10, width 48, 64 frames) and saves shape (64, 10, 48, 1).
  const P = 10;
  const H = 48;
  const W = 64;
  const value = (p: number, y: number, x: number) => (p * 7 + y * 3 + x) % 251;
  const pages = stack(P, H, W, "uint8", value);

  it("HWT with a saved shape keeps Python's shape and frame slicing", async () => {
    const dir = tmpDir();
    const file = path.join(dir, "nonsquare.tif");
    fs.writeFileSync(file, makeTiff(pages));
    try {
      const be = await TiffVideoBackend.create(file, {
        format: "HWT",
        shape: [W, P, H, 1],
      });
      expect(be.shape).toEqual([W, P, H, 1]);
      for (const t of [0, 3, 63]) {
        const raw = (await be.getRawFrame(t))!;
        expect([raw.height, raw.width]).toEqual([P, H]);
        // Python: frame t = array[:, :, t] of the (pages, H, W) array.
        const want = fill(P * H, (i) => value(Math.floor(i / H), i % H, t));
        expect(Array.from(raw.data)).toEqual(want);
      }
      be.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CHWT with a saved shape keeps the shape and frame slicing", async () => {
    // 3 pages of 4 x 5 with 4 samples: the (3, 4, 5, 4) array read as CHWT
    // is C=3, H=4, W=5 and 4 frames; Python saves shape (4, 4, 5, 3).
    const v = (c: number, y: number, x: number, t: number) =>
      c * 60 + y * 10 + x * 2 + t;
    const rgba: PageSpec[] = fill(3, (c) => ({
      width: 5,
      height: 4,
      samples: 4,
      dtype: "uint8" as const,
      data: fill(4 * 5 * 4, (i) =>
        v(c, Math.floor(i / 20), Math.floor(i / 4) % 5, i % 4),
      ),
    }));
    const be = await TiffVideoBackend.create(
      new File([makeTiff(rgba).slice().buffer], "chwt.tif"),
      { format: "CHWT", shape: [4, 4, 5, 3] },
    );
    expect(be.shape).toEqual([4, 4, 5, 3]);
    for (const t of [0, 3]) {
      const raw = (await be.getRawFrame(t))!;
      // Python: frame t = array[..., t] moved to (H, W, C).
      const want = fill(4 * 5 * 3, (i) =>
        v(i % 3, Math.floor(i / 15), Math.floor(i / 3) % 5, t),
      );
      expect(Array.from(raw.data)).toEqual(want);
    }
    be.close();
  });
});

describe("hostile byte counts and dimensions", () => {
  it("NodeFileByteSource clamps reads to the end of the file", async () => {
    const dir = tmpDir();
    const file = path.join(dir, "small.bin");
    fs.writeFileSync(file, Uint8Array.from(fill(100, (i) => i)));
    const allocs: number[] = [];
    const spy = vi.spyOn(Buffer, "alloc");
    spy.mockImplementation(((size: number, ...rest: any[]) => {
      allocs.push(size);
      return (Buffer.allocUnsafe as any)(size, ...rest).fill(0);
    }) as any);
    const src = new NodeFileByteSource(file);
    try {
      const out = await src.read(90, 1_600_000_000);
      expect(Array.from(out)).toEqual(fill(10, (i) => 90 + i));
      expect((await src.read(200, 10)).length).toBe(0);
      expect(Math.max(0, ...allocs)).toBeLessThanOrEqual(100);
    } finally {
      spy.mockRestore();
      src.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a huge StripByteCounts is clamped to the file (no huge reads)", async () => {
    const bytes = tinyPage([[279, 4, 1, 1_610_612_720]]);
    const src = recordingSource(bytes);
    const be = await TiffVideoBackend.create(src, { filename: "h.tif" });
    const raw = (await be.getRawFrame(0))!;
    expect(Array.from(raw.data)).toEqual(fill(64, (i) => i));
    expect(src.maxEnd).toBeLessThanOrEqual(bytes.length);
    be.close();
  });

  it("a tag whose values run past the end throws without a huge read", async () => {
    // StripOffsets with 400 million out-of-line values.
    const bytes = tinyPage([[273, 4, 400_000_000, 100]]);
    const src = recordingSource(bytes);
    await expect(
      TiffVideoBackend.create(src, { filename: "h.tif" }),
    ).rejects.toThrow(TiffFormatError);
    expect(src.maxEnd).toBeLessThanOrEqual(bytes.length);
  });

  it("an uncompressed page larger than the file throws TiffFormatError", async () => {
    const bytes = tinyPage([
      [256, 4, 1, 100_000],
      [257, 4, 1, 100_000],
      [278, 4, 1, 100_000],
    ]);
    await expect(
      TiffVideoBackend.create(recordingSource(bytes), { filename: "h.tif" }),
    ).rejects.toThrow(TiffFormatError);
  });

  it("absurd dimensions of a compressed page throw TiffFormatError", async () => {
    const bytes = tinyPage([
      [256, 4, 1, 1_000_000],
      [257, 4, 1, 1_000_000],
      [259, 3, 1, 8],
      [278, 4, 1, 1_000_000],
    ]);
    await expect(
      TiffVideoBackend.create(recordingSource(bytes), { filename: "h.tif" }),
    ).rejects.toThrow(TiffFormatError);
  });

  it("a large compressed page in a small file still decodes", async () => {
    const big: PageSpec = {
      width: 1024,
      height: 1024,
      dtype: "uint8",
      data: new Uint8Array(1024 * 1024).fill(7),
      compression: 8,
    };
    const bytes = makeTiff([big]);
    expect(bytes.length).toBeLessThan(1024 * 1024);
    const be = await TiffVideoBackend.create(recordingSource(bytes), {
      filename: "big.tif",
    });
    const raw = (await be.getRawFrame(0))!;
    expect(raw.width).toBe(1024);
    expect(raw.data[1024 * 1024 - 1]).toBe(7);
    be.close();
  });
});

describe("close() during an in-flight read", () => {
  const pages = stack(10, 32, 32, "uint16", (t) => t, { compression: 8 });
  const bytes = makeTiff(pages);

  it("a Node path read in flight resolves null and does not reopen the file", async () => {
    const dir = tmpDir();
    const file = path.join(dir, "stack.tif");
    fs.writeFileSync(file, bytes);
    try {
      const be = await TiffVideoBackend.create(file, { prefetchAhead: 0 });
      const src = (be as any).file.source as NodeFileByteSource;
      const q = be.getRawFrame(7);
      const g = be.getFrame(8);
      be.close();
      expect(await q).toBeNull();
      expect(await g).toBeNull();
      expect((src as any).fd).toBeNull();
      expect(await be.getRawFrame(7)).toBeNull();
      // The file is not held open (Windows would refuse to delete it).
      fs.rmSync(file);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an in-flight read of a Blob resolves null and caches nothing", async () => {
    const be = await TiffVideoBackend.create(slowRangeSource(bytes), {
      filename: "x.tif",
      prefetchAhead: 0,
    });
    const q = be.getRawFrame(4);
    be.close();
    expect(await q).toBeNull();
    expect((be as any).rawCache.size).toBe(0);
  });

  it("NodeFileByteSource reads after close fail instead of reopening", async () => {
    const dir = tmpDir();
    const file = path.join(dir, "x.bin");
    fs.writeFileSync(file, new Uint8Array(16));
    const src = new NodeFileByteSource(file);
    try {
      expect((await src.read(0, 4)).length).toBe(4);
      src.close();
      await expect(src.read(0, 4)).rejects.toThrow(/closed/);
      expect((src as any).fd).toBeNull();
    } finally {
      src.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("displayRange changes while a frame is mapped", () => {
  const pages = stack(5, 4, 4, "uint16", (t, y, x) => 1000 + t * 500 + y + x);
  const bytes = makeTiff(pages);

  it("TiffVideoBackend: the frame is not cached with the old range", async () => {
    const tf = await TiffFile.open(new MemoryByteSource(bytes));
    const page4 = (await tf.page(4))!.offsets[0];
    tf.close();
    let be: TiffVideoBackend | null = null;
    let fired = false;
    const src = slowRangeSource(bytes, (offset) => {
      // Frame 4 is read by the auto range estimate of the first getFrame.
      if (be && offset === page4 && !fired) {
        fired = true;
        be.displayRange = [0, 1e9];
      }
    });
    be = await TiffVideoBackend.create(src, {
      filename: "x.tif",
      prefetchAhead: 0,
    });
    const first = (await be.getFrame(2))!;
    expect(fired).toBe(true);
    const again = (await be.getFrame(2))!;
    for (const img of [first, again]) {
      expect(Array.from(img.data.filter((_, i) => i % 4 === 0))).toEqual(
        fill(16, () => 0),
      );
    }
    be.close();
  });

  it("ImageVideoBackend: the frame is not cached with the old range", async () => {
    const tiffs = pages.map((p) => makeTiff([p]));
    let be: ImageVideoBackend | null = null;
    const files = tiffs.map((t, i) => {
      const blob = new Blob([t.slice().buffer]);
      if (i !== 0) return blob;
      // Frame 0 is read by the auto range of the first deep getFrame.
      return {
        arrayBuffer: async () => {
          if (be) be.displayRange = [0, 1e9];
          return t.slice().buffer;
        },
      } as unknown as Blob;
    });
    be = await ImageVideoBackend.create({
      files,
      filename: files.map((_, i) => `f${i}.tif`),
      shape: [5, 4, 4, 1],
      prefetchAhead: 0,
      prefetchBehind: 0,
    });
    const first = (await be.getFrame(2))!;
    const again = (await be.getFrame(2))!;
    for (const img of [first, again]) {
      expect(Array.from(img.data.filter((_, i) => i % 4 === 0))).toEqual(
        fill(16, () => 0),
      );
    }
    be.close();
  });
});

describe("pages of another size after the frames", () => {
  it("a trailing thumbnail page is not a frame", async () => {
    const pages = [
      ...stack(50, 64, 64, "uint8", (t) => t),
      ...stack(1, 32, 32, "uint8", () => 200),
    ];
    const be = await TiffVideoBackend.create(
      new File([makeTiff(pages).slice().buffer], "thumb.tif"),
    );
    expect(be.format).toBe("multi_page");
    expect(be.shape).toEqual([50, 64, 64, 1]);
    expect(await be.getFrame(50)).toBeNull();
    expect((await be.getRawFrame(49))!.data[0]).toBe(49);
    be.close();
  });

  it("a trailing page of another dtype is not a frame", async () => {
    const pages = [
      ...stack(5, 8, 8, "uint8", (t) => t),
      ...stack(1, 8, 8, "uint16", () => 999),
    ];
    const be = await TiffVideoBackend.create(
      new File([makeTiff(pages).slice().buffer], "mixed.tif"),
    );
    expect(be.shape[0]).toBe(5);
    be.close();
  });

  it("a trusted saved shape past the mismatch throws a clear error on read", async () => {
    const pages = [
      ...stack(4, 16, 16, "uint8", (t) => t),
      ...stack(1, 8, 8, "uint8", () => 200),
    ];
    const be = await TiffVideoBackend.create(
      new File([makeTiff(pages).slice().buffer], "thumb.tif"),
      { format: "multi_page", shape: [5, 16, 16, 1] },
    );
    expect(be.shape[0]).toBe(5);
    expect((await be.getRawFrame(3))!.data[0]).toBe(3);
    await expect(be.getRawFrame(4)).rejects.toThrow(TiffFormatError);
    be.close();
  });
});

describe("legacy .seq byte source setter", () => {
  it("setSeqFileByteSourceFactory(null) does not break TIFF path opens", async () => {
    const dir = tmpDir();
    const file = path.join(dir, "x.tif");
    fs.writeFileSync(file, makeTiff(stack(2, 4, 4, "uint8", (t) => t)));
    try {
      setSeqFileByteSourceFactory(null);
      const be = await TiffVideoBackend.create(file);
      expect((await be.getRawFrame(1))!.data[0]).toBe(1);
      be.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
