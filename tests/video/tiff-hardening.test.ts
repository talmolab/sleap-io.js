/**
 * Malformed and hostile TIFFs, and how their frames are handed out: bounded
 * decompression, size limits checked from the header, truncated files, palette
 * images without a ColorMap, frame counts claimed by metadata, raw-frame
 * ownership, and the automatic display range when frames cannot be read.
 */
import { describe, it, expect } from "../bun-test";
import { deflate } from "pako";
import { TiffVideoBackend } from "../../src/video/tiff-video";
import { ImageVideoBackend } from "../../src/video/image-video";
import { MemoryByteSource } from "../../src/video/byte-source";
import { decodeDeflate } from "../../src/video/tiff/codecs";
import { MAX_PAGE_BYTES, TiffFile } from "../../src/video/tiff/tiff-file";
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
  return fill(t, (k) => ({
    width: w,
    height: h,
    dtype,
    data: fill(h * w, (i) => f(k, Math.floor(i / w), i % w)),
    ...extra,
  }));
}

const open = (
  bytes: Uint8Array,
  opts: Parameters<typeof TiffVideoBackend.create>[1] = {},
) =>
  TiffVideoBackend.create(new File([bytes.slice().buffer], "x.tif"), {
    prefetchAhead: 0,
    ...opts,
  });

/** The little-endian classic IFD entry of `tag` in the first IFD. */
function entryAt(bytes: Uint8Array, tag: number): number {
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const ifd = dv.getUint32(4, true);
  const n = dv.getUint16(ifd, true);
  for (let i = 0; i < n; i++) {
    const p = ifd + 2 + i * 12;
    if (dv.getUint16(p, true) === tag) return p;
  }
  throw new Error(`no tag ${tag}`);
}

/** Overwrite the (inline, 32-bit) value of `tag` in the first IFD. */
function setTag(bytes: Uint8Array, tag: number, value: number): Uint8Array {
  const out = bytes.slice();
  const p = entryAt(out, tag);
  const dv = new DataView(out.buffer);
  dv.setUint16(p + 2, 4, true); // LONG
  dv.setUint32(p + 4, 1, true);
  dv.setUint32(p + 8, value, true);
  return out;
}

describe("bounded decompression", () => {
  it("Deflate data that expands past its strip is refused", async () => {
    const bomb = deflate(new Uint8Array(8 << 20)); // 8 MB in a few KB
    expect(() => decodeDeflate(bomb, 64)).toThrow(TiffFormatError);
    expect(() => decodeDeflate(bomb, 64)).toThrow(/expands past/);
    // The same through the reader: a page that says it is 8 x 8.
    const page = makeTiff([
      {
        width: 2048,
        height: 2048,
        dtype: "uint8",
        compression: 8,
        data: new Uint8Array(2048 * 2048),
      },
    ]);
    let small = page;
    for (const tag of [256, 257, 278]) small = setTag(small, tag, 8);
    const be = await open(small);
    await expect(be.getRawFrame(0)).rejects.toThrow(/expands past/);
    be.close();
  });

  it("stops inflating at the limit instead of after the whole stream", () => {
    const bomb = deflate(new Uint8Array(8 << 20));
    // Corrupt the END of the stream: a decoder that stops early never sees it.
    bomb.fill(0xff, bomb.length - 64);
    expect(() => decodeDeflate(bomb, 64)).toThrow(/expands past/);
  });

  it("valid streams still decode: exact, multi-chunk, raw, short, padded", () => {
    const big = Uint8Array.from(fill(3_000_000, (i) => (i * 7) % 251));
    expect(decodeDeflate(deflate(big), big.length)).toEqual(big);
    const small = Uint8Array.from([1, 2, 3, 4]);
    expect(decodeDeflate(deflate(small, { raw: true }), 4)).toEqual(small);
    expect(Array.from(decodeDeflate(deflate(small), 6))).toEqual([
      1, 2, 3, 4, 0, 0,
    ]);
    // A short last strip some writers pad to a full one.
    expect(Array.from(decodeDeflate(deflate(small), 2, 4))).toEqual([1, 2]);
  });

  it("a cut-off Deflate stream is a TiffFormatError", () => {
    const data = deflate(Uint8Array.from(fill(5000, (i) => (i * i) % 253)));
    expect(() => decodeDeflate(data.slice(0, 200), 5000)).toThrow(
      TiffFormatError,
    );
  });
});

describe("size limits checked from the header", () => {
  const tiny = makeTiff(stack(1, 8, 8, "uint8", () => 1, { compression: 8 }));
  const sized = (w: number, h: number) =>
    setTag(setTag(setTag(tiny, 256, w), 257, h), 278, h);

  it("a page over MAX_PAGE_BYTES is refused at open", async () => {
    const side = Math.ceil(Math.sqrt(MAX_PAGE_BYTES / 4)) + 1;
    await expect(open(sized(side, side))).rejects.toThrow(/limit/);
  });

  it("a strip too small for the pixels it claims is refused unread", async () => {
    const be = await open(sized(4000, 4000));
    const err = await be.getRawFrame(0).catch((e) => e);
    expect(err).toBeInstanceOf(TiffFormatError);
    expect(err.message).toMatch(/too few/);
    be.close();
  });

  /** `n` tiny Deflate pages whose tags claim `h` x `w`, with `description`. */
  const claiming = (
    n: number,
    h: number,
    w: number,
    description?: string,
    dtype: Dtype = "uint8",
  ) => {
    const pages = stack(n, 8, 8, dtype, () => 1, { compression: 8 });
    if (description) pages[0].description = description;
    const file = makeTiff(pages);
    const dv = new DataView(file.buffer, file.byteOffset);
    for (let ifd = dv.getUint32(4, true); ifd; ) {
      const entries = dv.getUint16(ifd, true);
      for (let i = 0; i < entries; i++) {
        const p = ifd + 2 + i * 12;
        const tag = dv.getUint16(p, true);
        if (tag === 256) dv.setUint32(p + 8, w, true);
        if (tag === 257 || tag === 278) dv.setUint32(p + 8, h, true);
      }
      ifd = dv.getUint32(ifd + 2 + entries * 12, true);
    }
    return file;
  };

  it("an HWT array too large to decode whole is refused when asked for", async () => {
    // 2.3 GB as one array.
    const file = claiming(9, 16000, 16000);
    await expect(open(file, { format: "HWT" })).rejects.toThrow(/whole array/);
    const thw = await open(file); // one page per frame needs no whole array
    expect(thw.shape).toEqual([9, 16000, 16000, 1]);
    thw.close();
  });

  it("an array detected as HWT but too large is read one page per frame", async () => {
    const shaped = (n: number, h: number, w: number) =>
      claiming(n, h, w, JSON.stringify({ shape: [n, h, w] }), "float64");
    const small = await open(shaped(100, 100, 270)); // square: HWT
    expect([small.format, ...small.shape]).toEqual(["HWT", 270, 100, 100, 1]);
    small.close();
    const large = shaped(100, 100, 27000); // 2.16 GB as one array
    const be = await open(large);
    expect([be.format, ...be.shape]).toEqual(["THW", 100, 100, 27000, 1]);
    expect(be.planeCoords(8)).toEqual({ t: 8, z: 0, c: 0 });
    be.close();
    await expect(open(large, { format: "HWT" })).rejects.toThrow(/whole array/);
  });

  it("an array detected as CHWT but too large is read one page per frame", async () => {
    const file = claiming(
      9,
      16000,
      15000,
      JSON.stringify({ shape: [3, 3, 16000, 15000] }),
    );
    const be = await open(file);
    expect([be.format, ...be.shape]).toEqual(["THW", 9, 16000, 15000, 1]);
    be.close();
    await expect(open(file, { format: "CHWT" })).rejects.toThrow(/whole array/);
  });
});

describe("bogus strip tags", () => {
  for (const compression of [1, 8, 32773]) {
    it(`a small page does not read the rest of the file (compression ${compression})`, async () => {
      const page = makeTiff(
        stack(1, 2, 2, "uint8", (_t, y, x) => 10 + y * 2 + x, { compression }),
      );
      // A count that spans 4 MB of other data in the file.
      const bytes = new Uint8Array(4 << 20);
      bytes.set(page);
      const file = setTag(bytes, 279, 3 << 20);
      let longest = 0;
      const be = await TiffVideoBackend.create(
        {
          size: file.length,
          readRange: async (offset: number, length: number) => {
            longest = Math.max(longest, length);
            return file.slice(offset, offset + length);
          },
        },
        { filename: "x.tif", prefetchAhead: 0 },
      );
      const data = (await be.getRawFrame(0).catch(() => null))?.data;
      if (compression === 1) {
        expect(Array.from(data!)).toEqual([10, 11, 12, 13]);
      }
      expect(longest).toBeLessThan(100_000);
      be.close();
    });
  }

  for (const value of [Number.NaN, 2.5]) {
    it(`RowsPerStrip ${value} is a TiffFormatError`, async () => {
      const bytes = makeTiff(stack(1, 8, 8, "uint8", () => 1)).slice();
      const p = entryAt(bytes, 278);
      const dv = new DataView(bytes.buffer);
      dv.setUint16(p + 2, 11, true); // FLOAT
      dv.setFloat32(p + 8, value, true);
      await expect(open(bytes)).rejects.toThrow(TiffFormatError);
    });
  }
});

describe("getRawFrame ownership", () => {
  it("each call returns its own copy; changing it changes nothing else", async () => {
    const be = await open(
      makeTiff(stack(3, 2, 2, "uint16", (t, y, x) => 100 * (t + 1) + y + x)),
    );
    const [a, shared] = await Promise.all([
      be.getRawFrame(0),
      be.getRawFrame(0),
    ]);
    const want = [100, 101, 101, 102];
    a!.data.fill(9999);
    expect(Array.from(shared!.data)).toEqual(want);
    expect(Array.from((await be.getRawFrame(0))!.data)).toEqual(want);
    // The displayed frame and the automatic range come from the file's pixels.
    expect(await be.getDisplayRange()).toEqual([100, 302]);
    expect(((await be.getFrame(0)) as ImageData).data[0]).toBe(0);
    // A frame the caller holds is not changed by reading another.
    const held = (await be.getRawFrame(1))!;
    await be.getRawFrame(2);
    expect(Array.from(held.data)).toEqual([200, 201, 201, 202]);
    be.close();
  });
});

describe("automatic display range with unreadable frames", () => {
  const u16 = (lo: number, hi: number) =>
    makeTiff([{ width: 2, height: 1, dtype: "uint16", data: [lo, hi] }]);
  const sequence = (frames: Uint8Array[]) =>
    ImageVideoBackend.create({
      files: frames.map((b) => new Blob([b.slice().buffer])),
      filename: frames.map((_, i) => `f${i}.tif`),
      shape: [frames.length, 1, 2, 1],
      prefetchAhead: 0,
      prefetchBehind: 0,
    });
  const gray = async (be: ImageVideoBackend | TiffVideoBackend, i: number) => {
    const img = (await be.getFrame(i)) as ImageData;
    return [img.data[0], img.data[4]];
  };

  const bad: [string, Uint8Array][] = [
    ["empty", new Uint8Array(0)],
    ["corrupt", u16(1, 2).slice(0, 20)],
    ["blank", u16(7, 7)],
    ["8-bit", makeTiff(stack(1, 1, 2, "uint8", (_t, _y, x) => x * 9))],
  ];
  for (const [name, frame] of bad) {
    it(`image sequence: ${name} first frame`, async () => {
      const be = await sequence([frame, u16(1000, 1100), u16(1050, 1100)]);
      expect(await gray(be, 2)).toEqual([128, 255]);
      expect(be.displayRange).toEqual([1000, 1100]);
      be.close();
    });
  }

  it("image sequence: only blank frames still get a range", async () => {
    const be = await sequence([u16(7, 7), u16(7, 7)]);
    expect(await gray(be, 1)).toEqual([0, 0]);
    expect(be.displayRange).toEqual([7, 8]);
    be.close();
  });

  it("image sequence: the search is bounded and falls back to the frame", async () => {
    const be = await sequence([
      ...fill(40, () => new Uint8Array(0)),
      u16(10, 30),
    ]);
    expect(await gray(be, 40)).toEqual([0, 255]);
    expect(be.displayRange).toEqual([10, 30]);
    be.close();
  });

  it("TIFF stack: frames that cannot be read are skipped", async () => {
    const pages = stack(4, 2, 2, "uint16", (t, _y, x) => t * 100 + x, {
      compression: 8,
    });
    const bytes = makeTiff(pages);
    // Corrupt the data of pages 0, 1 and 3: all three sampled frames.
    const tf = await TiffFile.open(new MemoryByteSource(bytes));
    for (const k of [0, 1, 3]) {
      const { offsets, byteCounts } = (await tf.page(k))!;
      bytes.fill(0xff, offsets[0], offsets[0] + byteCounts[0]);
    }
    const be = await open(bytes);
    await expect(be.getFrame(0)).rejects.toThrow(TiffFormatError);
    expect(await gray(be, 2)).toEqual([0, 255]);
    expect(be.displayRange).toEqual([200, 201]);
    be.close();
  });
});

describe("palette images without a usable ColorMap", () => {
  for (const [name, colormap] of [
    ["no ColorMap", undefined],
    ["a short ColorMap", fill(30, (i) => i)],
  ] as const) {
    it(`${name} is a TiffFormatError, not a black image`, async () => {
      const bytes = makeTiff(
        stack(1, 2, 2, "uint8", (_t, y, x) => y + x, {
          photometric: 3,
          colormap: colormap as number[] | undefined,
        }),
      );
      const err = await open(bytes).catch((e) => e);
      expect(err).toBeInstanceOf(TiffFormatError);
      expect(err.message).toMatch(/ColorMap/);
    });
  }
});

describe("MinIsWhite and palette frames cut out of the series array", () => {
  // Two pages of 4 x 6; as an array of shape (4, 2, 6) ("slab": frame t is
  // two rows of a page) or (2, 4, 6) read as HWT ("gather": frame t is one
  // column of every page).
  const value = (p: number, y: number, x: number) => p * 100 + y * 10 + x;
  const file = (shape: number[], extra: Partial<PageSpec>) => {
    const pages = stack(2, 4, 6, "uint8", value, extra);
    pages[0].description = JSON.stringify({ shape });
    return makeTiff(pages);
  };
  const cmap = [
    ...fill(256, (i) => i * 257),
    ...fill(256, (i) => (255 - i) * 257),
    ...fill(256, (i) => ((i * 3) % 256) * 257),
  ];
  const cases = [
    {
      kind: "slab",
      format: "THW" as const,
      shape: [4, 2, 6],
      dims: [4, 2, 6],
      frame: 3, // rows 2-3 of page 1
      want: fill(12, (i) => value(1, 2 + Math.floor(i / 6), i % 6)),
    },
    {
      kind: "gather",
      format: "HWT" as const,
      shape: [2, 4, 6],
      dims: [6, 2, 4],
      frame: 5, // column 5 of every page
      want: fill(8, (i) => value(Math.floor(i / 4), i % 4, 5)),
    },
  ];
  for (const { kind, format, shape, dims, frame, want } of cases) {
    it(`${kind}: MinIsWhite is shown inverted, raw values as stored`, async () => {
      const be = await open(file(shape, { photometric: 0 }), { format });
      expect(be.shape).toEqual([...dims, 1] as typeof be.shape);
      expect(Array.from((await be.getRawFrame(frame))!.data)).toEqual(want);
      const img = (await be.getFrame(frame)) as ImageData;
      expect(want.map((_, p) => img.data[p * 4])).toEqual(
        want.map((v) => 255 - v),
      );
      be.close();
    });

    it(`${kind}: palette indices become RGB`, async () => {
      const be = await open(file(shape, { photometric: 3, colormap: cmap }), {
        format,
      });
      expect(be.shape).toEqual([...dims, 3] as typeof be.shape);
      expect(be.rawChannels).toBe(3);
      const raw = (await be.getRawFrame(frame))!;
      const rgb = want.flatMap((v) => [v, 255 - v, (v * 3) % 256]);
      expect([raw.dtype, raw.channels]).toEqual(["uint8", 3]);
      expect(Array.from(raw.data)).toEqual(rgb);
      const img = (await be.getFrame(frame)) as ImageData;
      expect(Array.from(img.data.filter((_, i) => i % 4 < 3))).toEqual(rgb);
      be.close();
    });
  }
});

describe("truncated files", () => {
  for (const compression of [1, 8]) {
    it(`pixels past the end are an error, other frames still read (compression ${compression})`, async () => {
      const pages = stack(3, 8, 8, "uint8", (t, y, x) => t * 64 + y * 8 + x, {
        compression,
      });
      const bytes = makeTiff(pages);
      const tf = await TiffFile.open(new MemoryByteSource(bytes));
      const last = (await tf.page(2))!;
      const p = last.offsets[0];
      // Move the last page's pixels to the end of the file, then cut them.
      const moved = new Uint8Array(bytes.length + last.byteCounts[0]);
      moved.set(bytes);
      moved.set(bytes.slice(p, p + last.byteCounts[0]), bytes.length);
      const dv = new DataView(moved.buffer);
      let ifd = dv.getUint32(4, true);
      for (let k = 0; k < 2; k++) {
        ifd = dv.getUint32(ifd + 2 + dv.getUint16(ifd, true) * 12, true);
      }
      for (let i = 0; i < dv.getUint16(ifd, true); i++) {
        const e = ifd + 2 + i * 12;
        if (dv.getUint16(e, true) === 273) {
          dv.setUint32(e + 8, bytes.length, true);
        }
      }
      const whole = await open(moved);
      expect(Array.from((await whole.getRawFrame(2))!.data)).toEqual(
        pages[2].data as number[],
      );
      whole.close();
      for (const cut of [0, 5]) {
        const be = await open(moved.slice(0, bytes.length + cut));
        expect(be.shape[0]).toBe(3);
        expect((await be.getRawFrame(1))!.data[63]).toBe(127);
        const err = await be.getRawFrame(2).catch((e) => e);
        expect(err).toBeInstanceOf(TiffFormatError);
        expect(err.message).toMatch(/truncated/);
        be.close();
      }
    });
  }

  it("a strip stored without data (count 0) is zeros", async () => {
    const bytes = makeTiff(stack(1, 8, 8, "uint8", () => 5));
    const be = await open(setTag(setTag(bytes, 273, 0), 279, 0));
    expect((await be.getRawFrame(0))!.max).toBe(0);
    be.close();
  });
});

describe("frame counts claimed by metadata", () => {
  const ij = (n: number, rest = `frames=${n}`) =>
    `ImageJ=1.54f\nimages=${n}\n${rest}\n`;
  const ome = (sizes: string, ifd = 0) =>
    `<?xml version="1.0"?><OME xmlns="x"><Image><Pixels DimensionOrder="XYCZT" ` +
    `SizeX="6" SizeY="4" ${sizes}><TiffData IFD="${ifd}"/></Pixels></Image></OME>`;
  const file = (
    n: number,
    description: string,
    compression: number,
    layout: "interleaved" | "table" | "singleIfd",
  ) => {
    const pages = stack(n, 4, 6, "uint8", (t, y, x) => t * 30 + y * 6 + x, {
      compression,
    });
    pages[0].description = description;
    return makeTiff(pages, { layout });
  };

  const claims: [string, string][] = [
    ["ImageJ", ij(1000)],
    ["ImageJ hyperstack", ij(1000, "channels=2\nslices=5\nframes=100")],
    ["OME", ome('SizeC="2" SizeZ="1" SizeT="500"')],
    ["tifffile shape", JSON.stringify({ shape: [1000, 4, 6] })],
  ];
  for (const [name, description] of claims) {
    for (const [compression, layout] of [
      [1, "interleaved"],
      [1, "table"],
      [8, "table"],
    ] as const) {
      it(`${name}: 1000 claimed, 5 in the file (compression ${compression}, ${layout})`, async () => {
        const be = await open(file(5, description, compression, layout));
        expect(be.shape).toEqual([5, 4, 6, 1]);
        const { sizeT, sizeZ, sizeC } = be.series;
        expect([sizeT, sizeZ, sizeC]).toEqual([5, 1, 1]);
        expect((await be.getRawFrame(4))!.data[0]).toBe(120);
        expect(await be.getRawFrame(5)).toBeNull();
        be.close();
      });
    }
  }

  it("bytes after a contiguous stack are not counted as pages", async () => {
    // 5 listed pages and room for more: only the listed ones are frames.
    const bytes = file(5, ij(8), 1, "table");
    const padded = new Uint8Array(bytes.length + 24 * 10);
    padded.set(bytes);
    const be = await open(padded);
    expect(be.shape[0]).toBe(5);
    be.close();
  });

  it("a cut-off ImageJ stack with one IFD has the frames that are left", async () => {
    // Data is contiguous from the first strip; the IFD is moved ahead of it.
    const data = Uint8Array.from(fill(24 * 5, (i) => i));
    const head = new Uint8Array(400);
    const src = makeTiff(
      stack(1, 4, 6, "uint8", () => 0, { description: ij(1000) }),
    );
    head.set(src); // page 0's own data and IFD, then the stack
    const bytes = new Uint8Array(400 + data.length + 10); // + part of a 6th
    bytes.set(head);
    bytes.set(data, 400);
    const be = await open(setTag(bytes, 273, 400));
    expect(be.shape).toEqual([5, 4, 6, 1]);
    expect((await be.getRawFrame(4))!.data[0]).toBe(96);
    be.close();
  });

  it("a series starting past the last page is a clear error", async () => {
    const bytes = file(3, ome('SizeC="1" SizeZ="1" SizeT="3"', 50), 8, "table");
    await expect(open(bytes)).rejects.toThrow(TiffFormatError);
  });

  it("correct counts are kept, without walking a contiguous stack's IFDs", async () => {
    const n = 400;
    const bytes = file(n, ij(n), 1, "table");
    let read = 0;
    const be = await TiffVideoBackend.create(
      {
        size: bytes.length,
        readRange: async (offset: number, length: number) => {
          read += length;
          return bytes.slice(offset, offset + length);
        },
      },
      { filename: "x.tif" },
    );
    expect(be.shape[0]).toBe(n);
    expect(read).toBeLessThan(40_000); // the IFD table alone is larger
    expect(Array.from((await be.getRawFrame(n - 1))!.data)).toEqual(
      fill(24, (i) => ((n - 1) * 30 + i) % 256),
    );
    be.close();
  });

  /** A stack whose IFDs are far apart and unevenly spaced: one read each. */
  const spread = (n: number, description: string) => {
    let seed = 1;
    const pages = fill(n, (t) => ({
      width: 80,
      height: 80,
      dtype: "uint8" as const,
      compression: 8,
      // Noise, but for a run of zeros that gets longer with t.
      data: fill(6400, (i) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return i < t * 5 ? 0 : seed >> 16;
      }).map((v) => v & 0xff),
    }));
    return makeTiff([{ ...pages[0], description }, ...pages.slice(1)]);
  };
  const counted = async (
    bytes: Uint8Array,
    opts: Parameters<typeof TiffVideoBackend.create>[1] = {},
  ) => {
    const src = {
      size: bytes.length,
      reads: 0,
      readRange: async (offset: number, length: number) => {
        src.reads++;
        return bytes.slice(offset, offset + length);
      },
    };
    const be = await TiffVideoBackend.create(src, {
      filename: "x.tif",
      prefetchAhead: 0,
      ...opts,
    });
    return { be, src };
  };
  const sources: [string, (n: number) => string][] = [
    ["ImageJ", (n) => ij(n)],
    [
      "OME",
      (n) =>
        ome(`SizeC="2" SizeZ="1" SizeT="${n / 2}"`).replace(
          'SizeX="6" SizeY="4"',
          'SizeX="80" SizeY="80"',
        ),
    ],
    ["tifffile shape", (n) => JSON.stringify({ shape: [n, 80, 80] })],
  ];
  for (const [name, describeStack] of sources) {
    it(`${name}: a compressed stack opens without a read per page`, async () => {
      const bytes = spread(100, describeStack(100));
      const { be, src } = await counted(bytes);
      expect(be.shape).toEqual([100, 80, 80, 1]);
      expect(await be.getFrame(0)).not.toBeNull();
      expect(src.reads).toBeLessThan(30);
      be.close();
    });

    it(`${name}: a count not checked at open is corrected by a read past the end`, async () => {
      const { be, src } = await counted(spread(60, describeStack(1000)));
      expect(be.shape[0]).toBe(1000); // not worth 60 reads to find out
      expect(src.reads).toBeLessThan(30);
      expect(await be.getFrame(59)).not.toBeNull();
      expect(await be.getFrame(500)).toBeNull();
      expect(be.shape).toEqual([60, 80, 80, 1]);
      expect(be.numFrames).toBe(60);
      const { sizeT, sizeZ, sizeC, pageCount } = be.series;
      expect([sizeT, sizeZ, sizeC, pageCount]).toEqual([60, 1, 1, 60]);
      expect(await be.getFrame(59)).not.toBeNull();
      be.close();
    });
  }

  it("only reads made to count pages use up what counting them may take", async () => {
    const bytes = spread(30, "");
    const source = new MemoryByteSource(bytes);
    let reads = 0;
    const read = source.read.bind(source);
    source.read = (offset, length) => {
      reads++;
      return read(offset, length);
    };
    // Looking up a page walks to it, which is not counting.
    const far = await TiffFile.open(source);
    await far.page(20);
    expect(reads).toBeGreaterThan(16);
    expect(await far.pageCountWithin(16)).toBe(30);
    // Once the reads are used up, asking again makes no more.
    const tf = await TiffFile.open(source);
    expect(await tf.pageCountWithin(8)).toBeNull();
    const spent = reads;
    expect(await tf.pageCountWithin(8)).toBeNull();
    expect(reads).toBe(spent);
    expect(await tf.pageCount()).toBe(30);
  });

  it("frames that need every page (HWT) are counted exactly at open", async () => {
    const bytes = spread(60, JSON.stringify({ shape: [1000, 80, 80] }));
    const { be } = await counted(bytes, { format: "HWT" });
    expect(be.shape).toEqual([80, 60, 80, 1]);
    be.close();
  });
});
