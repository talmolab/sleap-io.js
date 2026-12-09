/**
 * TiffVideoBackend / TIFF reader on synthesized files (tests/video/tiff-writer.ts):
 * classic + BigTIFF, both byte orders, Deflate, PackBits, predictors 2 and 3,
 * strips + tiles, chunky + planar, every supported dtype, RGB(+alpha),
 * palette, MinIsWhite, ImageJ and OME descriptions, unsupported features,
 * raw frames vs. 8-bit frames with a stable display range, sources (Blob,
 * RangeSource, Node path), laziness, abort and prefetch.
 */
import { describe, it, expect } from "../bun-test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TiffVideoBackend } from "../../src/video/tiff-video";
import { TiffFile } from "../../src/video/tiff/tiff-file";
import { MemoryByteSource } from "../../src/video/byte-source";
import {
  UnsupportedTiffError,
  UnsupportedVideoFormatError,
  TiffFormatError,
} from "../../src/video/errors";
import {
  type Dtype,
  type PageSpec,
  countingRangeSource,
  fill,
  makeTiff,
} from "./tiff-writer";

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

function blobOf(bytes: Uint8Array, name = "x.tif"): File {
  return new File([bytes.slice().buffer], name);
}

async function open(
  bytes: Uint8Array,
  opts: Parameters<typeof TiffVideoBackend.create>[1] = {},
): Promise<TiffVideoBackend> {
  return TiffVideoBackend.create(blobOf(bytes), opts);
}

describe("TIFF reader: containers and codecs", () => {
  const f16 = (t: number, y: number, x: number) =>
    (t * 1000 + y * 37 + x * 11) % 65536;

  const cases: [string, PageSpec[], Parameters<typeof makeTiff>[1]][] = [
    ["classic LE uncompressed", stack(4, 9, 13, "uint16", f16), {}],
    [
      "classic BE uncompressed",
      stack(4, 9, 13, "uint16", f16),
      { littleEndian: false },
    ],
    ["BigTIFF LE", stack(4, 9, 13, "uint16", f16), { bigTiff: true }],
    [
      "BigTIFF BE deflate",
      stack(4, 9, 13, "uint16", f16, { compression: 8 }),
      { bigTiff: true, littleEndian: false },
    ],
    ["Deflate", stack(4, 9, 13, "uint16", f16, { compression: 8 }), {}],
    ["PackBits", stack(4, 9, 13, "uint16", f16, { compression: 32773 }), {}],
    [
      "Deflate + predictor 2 (BE)",
      stack(4, 9, 13, "uint16", f16, { compression: 8, predictor: 2 }),
      { littleEndian: false },
    ],
    [
      "PackBits + predictor 2",
      stack(4, 9, 13, "uint16", f16, { compression: 32773, predictor: 2 }),
      {},
    ],
    [
      "multi-strip",
      stack(4, 9, 13, "uint16", f16, { rowsPerStrip: 2, compression: 8 }),
      {},
    ],
    [
      "tiles + deflate + predictor 2",
      stack(4, 40, 37, "uint16", f16, {
        tile: [16, 16],
        compression: 8,
        predictor: 2,
      }),
      {},
    ],
    [
      "IFD table at end (tifffile layout)",
      stack(4, 9, 13, "uint16", f16),
      { layout: "table" },
    ],
  ];

  for (const [name, pages, opts] of cases) {
    it(`${name}: every page decodes exactly`, async () => {
      const be = await open(makeTiff(pages, opts), { format: "multi_page" });
      expect(be.shape).toEqual([4, pages[0].height, pages[0].width, 1]);
      expect(be.dtype).toBe("uint16");
      for (let t = 0; t < 4; t++) {
        const raw = (await be.getRawFrame(t))!;
        expect(raw.dtype).toBe("uint16");
        expect(raw.data).toBeInstanceOf(Uint16Array);
        expect(Array.from(raw.data)).toEqual(Array.from(pages[t].data));
      }
      be.close();
    });
  }

  const dtypeCases: [Dtype, (i: number) => number][] = [
    ["uint8", (i) => (i * 7) % 256],
    ["int8", (i) => ((i * 7) % 256) - 128],
    ["uint16", (i) => (i * 523) % 65536],
    ["int16", (i) => ((i * 523) % 65536) - 32768],
    ["uint32", (i) => (i * 2654435761) % 4294967296],
    ["int32", (i) => ((i * 2654435761) % 4294967296) - 2147483648],
    ["float32", (i) => Math.fround(i / 8 - 20)],
    ["float64", (i) => i / 3 - 20],
  ];
  for (const [dtype, f] of dtypeCases) {
    for (const be_ of [true, false]) {
      it(`${dtype} (${be_ ? "big" : "little"}-endian) round-trips native values`, async () => {
        const page: PageSpec = {
          width: 11,
          height: 7,
          dtype,
          data: fill(77, f),
          compression: 8,
        };
        const be = await open(makeTiff([page], { littleEndian: !be_ }));
        expect(be.dtype).toBe(dtype);
        const raw = (await be.getRawFrame(0))!;
        expect(Array.from(raw.data)).toEqual(page.data as number[]);
        const values = page.data as number[];
        expect(raw.min).toBe(Math.min(...values));
        expect(raw.max).toBe(Math.max(...values));
        be.close();
      });
    }
  }

  for (const dtype of ["float32", "float64"] as Dtype[]) {
    for (const tiled of [false, true]) {
      it(`predictor 3 (${dtype}, ${tiled ? "tiles" : "strips"}, both byte orders)`, async () => {
        for (const le of [true, false]) {
          const page: PageSpec = {
            width: 21,
            height: 18,
            dtype,
            data: fill(21 * 18, (i) => Math.fround((i % 97) / 4 - 7.5)),
            compression: 8,
            predictor: 3,
            ...(tiled ? { tile: [16, 16] as [number, number] } : {}),
          };
          const be = await open(makeTiff([page], { littleEndian: le }));
          const raw = (await be.getRawFrame(0))!;
          expect(Array.from(raw.data)).toEqual(page.data as number[]);
          be.close();
        }
      });
    }
  }

  it("predictor 3 with 3 samples per pixel", async () => {
    const page: PageSpec = {
      width: 5,
      height: 4,
      samples: 3,
      dtype: "float32",
      photometric: 1,
      extraSamples: [0, 0],
      data: fill(60, (i) => i * 0.5 - 3),
      compression: 8,
      predictor: 3,
    };
    const be = await open(makeTiff([page]));
    const raw = (await be.getRawFrame(0))!;
    expect(raw.channels).toBe(3);
    expect(Array.from(raw.data)).toEqual(page.data as number[]);
    be.close();
  });

  it("planar configuration (strips and tiles) interleaves samples", async () => {
    for (const tile of [undefined, [16, 16] as [number, number]]) {
      const page: PageSpec = {
        width: 19,
        height: 17,
        samples: 3,
        dtype: "uint16",
        planar: true,
        tile,
        compression: 8,
        predictor: 2,
        data: fill(19 * 17 * 3, (i) => (i % 3) * 10000 + Math.floor(i / 3)),
      };
      const be = await open(makeTiff([page], { littleEndian: false }));
      expect(be.shape).toEqual([1, 17, 19, 3]);
      const raw = (await be.getRawFrame(0))!;
      expect(raw.channels).toBe(3);
      expect(Array.from(raw.data)).toEqual(page.data as number[]);
      be.close();
    }
  });
});

describe("TIFF reader: photometric interpretations", () => {
  it("RGB uint8 maps to RGBA unchanged", async () => {
    const data = fill(6 * 4 * 3, (i) => (i * 13) % 256);
    const be = await open(
      makeTiff([{ width: 6, height: 4, samples: 3, dtype: "uint8", data }]),
    );
    expect(be.shape).toEqual([1, 4, 6, 3]);
    const img = (await be.getFrame(0)) as ImageData;
    for (let p = 0; p < 24; p++) {
      expect(img.data[p * 4]).toBe(data[p * 3]);
      expect(img.data[p * 4 + 1]).toBe(data[p * 3 + 1]);
      expect(img.data[p * 4 + 2]).toBe(data[p * 3 + 2]);
      expect(img.data[p * 4 + 3]).toBe(255);
    }
    be.close();
  });

  it("RGBA (extra sample) keeps 4 raw channels, shows RGB", async () => {
    const data = fill(5 * 3 * 4, (i) => (i * 29) % 256);
    const be = await open(
      makeTiff([
        {
          width: 5,
          height: 3,
          samples: 4,
          dtype: "uint8",
          extraSamples: [2],
          data,
        },
      ]),
    );
    expect(be.shape[3]).toBe(4);
    expect(be.displayChannels).toBe(3);
    const raw = (await be.getRawFrame(0))!;
    expect(raw.channels).toBe(4);
    expect(Array.from(raw.data)).toEqual(data);
    const img = (await be.getFrame(0)) as ImageData;
    expect([img.data[4], img.data[5], img.data[6], img.data[7]]).toEqual([
      data[4],
      data[5],
      data[6],
      255,
    ]);
    be.close();
  });

  it("palette (8-bit, 16-bit colormap) expands to RGB", async () => {
    const cmap = [
      ...fill(256, (i) => i * 257),
      ...fill(256, (i) => (255 - i) * 257),
      ...fill(256, (i) => ((i * 3) % 256) * 257),
    ];
    const idx = fill(16, (i) => i * 16);
    const be = await open(
      makeTiff([
        {
          width: 4,
          height: 4,
          dtype: "uint8",
          photometric: 3,
          colormap: cmap,
          data: idx,
        },
      ]),
    );
    expect(be.shape).toEqual([1, 4, 4, 3]);
    expect(be.dtype).toBe("uint8");
    const raw = (await be.getRawFrame(0))!;
    expect(raw.channels).toBe(3);
    for (let p = 0; p < 16; p++) {
      const i = idx[p];
      expect([
        raw.data[p * 3],
        raw.data[p * 3 + 1],
        raw.data[p * 3 + 2],
      ]).toEqual([i, 255 - i, (i * 3) % 256]);
    }
    be.close();
  });

  it("MinIsWhite: raw is stored values, display is inverted", async () => {
    const data = [0, 10, 200, 255];
    const be = await open(
      makeTiff([{ width: 4, height: 1, dtype: "uint8", photometric: 0, data }]),
    );
    const raw = (await be.getRawFrame(0))!;
    expect(Array.from(raw.data)).toEqual(data);
    const img = (await be.getFrame(0)) as ImageData;
    expect([img.data[0], img.data[4], img.data[8], img.data[12]]).toEqual([
      255, 245, 55, 0,
    ]);
    be.close();
  });
});

describe("TIFF reader: unsupported features fail loudly", () => {
  it("JPEG compression throws UnsupportedTiffError naming it", async () => {
    const bytes = makeTiff([
      {
        width: 4,
        height: 4,
        dtype: "uint8",
        data: fill(16, () => 0),
        compression: 7,
      },
    ]);
    const err = await open(bytes).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(UnsupportedTiffError);
    expect(err).toBeInstanceOf(UnsupportedVideoFormatError);
    expect(err.feature).toBe("compression");
    expect(err.value).toBe(7);
    expect(err.extension).toBe("tif");
    expect(err.message).toContain("JPEG (7)");
    expect(err.message).toContain("Re-save");
  });

  for (const code of [2, 3, 4, 6, 34712, 50000]) {
    it(`compression ${code} is rejected`, async () => {
      const bytes = makeTiff([
        {
          width: 4,
          height: 4,
          dtype: "uint8",
          data: fill(16, () => 0),
          compression: code,
        },
      ]);
      await expect(open(bytes)).rejects.toBeInstanceOf(UnsupportedTiffError);
    });
  }

  it("CMYK / YCbCr photometric is rejected", async () => {
    for (const photometric of [5, 6]) {
      const bytes = makeTiff([
        {
          width: 2,
          height: 2,
          samples: photometric === 5 ? 4 : 3,
          dtype: "uint8",
          photometric,
          data: fill(photometric === 5 ? 16 : 12, () => 1),
        },
      ]);
      const err = await open(bytes).then(
        () => null,
        (e) => e,
      );
      expect(err).toBeInstanceOf(UnsupportedTiffError);
      expect(err.feature).toBe("photometric");
    }
  });

  it("not a TIFF throws TiffFormatError", async () => {
    await expect(open(new Uint8Array(64))).rejects.toBeInstanceOf(
      TiffFormatError,
    );
  });
});

describe("TiffVideoBackend: raw frames and display range", () => {
  it("getRawFrame gives native values; getFrame uses ONE range for all frames", async () => {
    // Frame t spans [t * 1000, t * 1000 + 99]; the auto range is estimated
    // once from frames 0, 2 and 4 -> [0, 4099].
    const pages = stack(
      5,
      10,
      10,
      "uint16",
      (t, y, x) => t * 1000 + y * 10 + x,
    );
    const be = await open(makeTiff(pages));
    expect(be.displayRange).toBeNull(); // not estimated yet
    const raw1 = (await be.getRawFrame(1))!;
    expect(raw1.min).toBe(1000);
    expect(raw1.max).toBe(1099);
    const img1 = (await be.getFrame(1)) as ImageData;
    expect(be.displayRange).toEqual([0, 4099]);
    const expect8 = (v: number) => Math.round((v * 255) / 4099);
    expect(img1.data[0]).toBe(expect8(1000));
    expect(img1.data[99 * 4]).toBe(expect8(1099));
    // A later frame does not change the range (no flicker).
    const img3 = (await be.getFrame(3)) as ImageData;
    expect(be.displayRange).toEqual([0, 4099]);
    expect(img3.data[0]).toBe(expect8(3000));
    expect(img3.data[3]).toBe(255);
    be.close();
  });

  it("displayRange is settable, invalidates cached frames, and null resets", async () => {
    const pages = stack(
      3,
      2,
      2,
      "uint16",
      (t, y, x) => 100 + t * 10 + y * 2 + x,
    );
    const be = await open(makeTiff(pages), { displayRange: [100, 120] });
    expect(be.displayRange).toEqual([100, 120]);
    let img = (await be.getFrame(0)) as ImageData;
    expect(img.data[0]).toBe(0);
    be.displayRange = [0, 200];
    img = (await be.getFrame(0)) as ImageData;
    expect(img.data[0]).toBe(Math.round((100 * 255) / 200));
    be.displayRange = null;
    expect(await be.getDisplayRange()).toEqual([100, 123]);
    be.close();
  });

  it("uint8 defaults to the identity range; float NaN maps to 0", async () => {
    const u8 = await open(
      makeTiff([{ width: 2, height: 1, dtype: "uint8", data: [3, 250] }]),
    );
    expect(u8.displayRange).toEqual([0, 255]);
    const img = (await u8.getFrame(0)) as ImageData;
    expect([img.data[0], img.data[4]]).toEqual([3, 250]);
    u8.close();

    const f = await open(
      makeTiff([
        { width: 3, height: 1, dtype: "float32", data: [Number.NaN, -1, 1] },
      ]),
    );
    const raw = (await f.getRawFrame(0))!;
    expect(raw.min).toBe(-1);
    expect(raw.max).toBe(1);
    const fimg = (await f.getFrame(0)) as ImageData;
    expect([fimg.data[0], fimg.data[4], fimg.data[8]]).toEqual([0, 0, 255]);
    f.close();
  });

  it("out-of-range frames return null; abort returns null", async () => {
    const be = await open(makeTiff(stack(2, 2, 2, "uint8", () => 1)));
    expect(await be.getFrame(2)).toBeNull();
    expect(await be.getFrame(-1)).toBeNull();
    expect(await be.getRawFrame(5)).toBeNull();
    const ac = new AbortController();
    ac.abort();
    expect(await be.getFrame(0, { signal: ac.signal })).toBeNull();
    expect(await be.getRawFrame(0, { signal: ac.signal })).toBeNull();
    be.close();
  });

  it("prefetch decodes the next frame in the direction of travel", async () => {
    const be = await open(makeTiff(stack(4, 2, 2, "uint8", (t) => t)));
    await be.getFrame(1);
    await be.lastPrefetch;
    // Frame 2 is now served from the decode cache (no new read needed).
    const internal = be as unknown as { rawCache: { has(k: number): boolean } };
    expect(internal.rawCache.has(2)).toBe(true);
    be.close();
  });
});

describe("TiffVideoBackend: metadata-described series", () => {
  it("ImageJ stack with only the first IFD (images=N) reads every plane", async () => {
    const n = 6;
    const pages = stack(n, 5, 7, "uint16", (t, y, x) => t * 100 + y * 7 + x);
    pages[0].description = `ImageJ=1.54f\nimages=${n}\nslices=${n}\nloop=false\n`;
    const bytes = makeTiff(pages, { layout: "singleIfd" });
    const src = countingRangeSource(bytes);
    const be = await TiffVideoBackend.create(src, { filename: "ij.tif" });
    expect(be.series.kind).toBe("imagej");
    // slices>1 with a single channel/time: a Z stack, one plane per frame.
    expect(be.format).toBe("multi_page");
    expect(be.shape).toEqual([n, 5, 7, 1]);
    expect(be.series.sizeZ).toBe(n);
    for (let t = 0; t < n; t++) {
      const raw = (await be.getRawFrame(t))!;
      expect(Array.from(raw.data)).toEqual(pages[t].data as number[]);
    }
    be.close();
  });

  it("ImageJ time series (frames=N, finterval) is THW with fps", async () => {
    const n = 4;
    const pages = stack(n, 3, 5, "uint8", (t, y, x) => t * 10 + y + x);
    pages[0].description = `ImageJ=1.54f\nimages=${n}\nframes=${n}\nfinterval=0.04\n`;
    const be = await open(makeTiff(pages, { layout: "table" }));
    expect(be.format).toBe("THW");
    expect(be.fps).toBeCloseTo(25);
    expect(be.shape).toEqual([n, 3, 5, 1]);
    expect(Array.from((await be.getRawFrame(3))!.data)).toEqual(
      pages[3].data as number[],
    );
    be.close();
  });

  it("ImageJ hyperstack (T, Z, C) flattens planes and maps (t, z, c)", async () => {
    const [T, Z, C] = [2, 3, 2];
    const n = T * Z * C;
    const pages = stack(n, 2, 3, "uint16", (k) => k);
    pages[0].description =
      `ImageJ=1.54f\nimages=${n}\nchannels=${C}\nslices=${Z}\nframes=${T}\n` +
      "hyperstack=true\nmode=composite\n";
    const be = await open(makeTiff(pages));
    expect(be.format).toBe("multi_page");
    expect(be.shape[0]).toBe(n);
    expect(be.series).toMatchObject({
      kind: "imagej",
      sizeT: T,
      sizeZ: Z,
      sizeC: C,
      order: "TZC",
      shape: [T, Z, C, 2, 3],
      axes: "TZCYX",
    });
    const k = be.planeIndex(1, 2, 1);
    expect(k).toBe((1 * Z + 2) * C + 1);
    expect(be.planeCoords(k)).toEqual({ t: 1, z: 2, c: 1 });
    expect((await be.getRawFrame(k))!.data[0]).toBe(k);
    be.close();
  });

  it("OME-XML description gives T/C axes, order and fps", async () => {
    const [T, C] = [3, 2];
    const pages = stack(
      T * C,
      4,
      6,
      "uint16",
      (k, y, x) => k * 100 + y * 6 + x,
    );
    pages[0].description =
      '<?xml version="1.0" encoding="UTF-8"?><OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06">' +
      '<Image ID="Image:0"><Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint16" ' +
      `SizeX="6" SizeY="4" SizeC="${C}" SizeZ="1" SizeT="${T}" TimeIncrement="50" TimeIncrementUnit="ms">` +
      '<Channel ID="Channel:0:0" SamplesPerPixel="1"/><Channel ID="Channel:0:1" SamplesPerPixel="1"/>' +
      '<TiffData IFD="0" PlaneCount="6"/></Pixels></Image></OME>';
    const be = await open(makeTiff(pages));
    expect(be.series).toMatchObject({
      kind: "ome",
      sizeT: T,
      sizeC: C,
      sizeZ: 1,
      order: "TZC",
    });
    expect(be.fps).toBeCloseTo(20);
    expect(be.format).toBe("multi_page");
    const k = be.planeIndex(2, 0, 1);
    expect(k).toBe(5);
    expect((await be.getRawFrame(k))!.data[0]).toBe(500);
    be.close();
  });

  it("explicit format + shape skip detection of the page count", async () => {
    const pages = stack(5, 2, 2, "uint8", (t) => t);
    const src = countingRangeSource(makeTiff(pages));
    const be = await TiffVideoBackend.create(src, {
      filename: "x.tif",
      format: "multi_page",
      shape: [5, 2, 2, 1],
    });
    expect(be.shape).toEqual([5, 2, 2, 1]);
    expect((await be.getRawFrame(4))!.data[0]).toBe(4);
    be.close();
  });
});

describe("TiffVideoBackend: sources and laziness", () => {
  const pages = stack(3, 4, 5, "uint16", (t, y, x) => t * 50 + y * 5 + x, {
    compression: 8,
  });
  const bytes = makeTiff(pages);

  it("opens from a Blob, a RangeSource and a Node path identically", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiff-src-"));
    const file = path.join(dir, "stack.tif");
    fs.writeFileSync(file, bytes);
    try {
      const fromBlob = await TiffVideoBackend.create(blobOf(bytes, "a.tif"));
      const fromRange = await TiffVideoBackend.create(
        countingRangeSource(bytes),
        { filename: "b.tif" },
      );
      const fromPath = await TiffVideoBackend.create(file);
      expect(fromBlob.filename).toBe("a.tif");
      expect(fromRange.filename).toBe("b.tif");
      expect(fromPath.filename).toBe(file);
      for (const be of [fromBlob, fromRange, fromPath]) {
        expect(be.shape).toEqual([3, 4, 5, 1]);
        expect(Array.from((await be.getRawFrame(2))!.data)).toEqual(
          pages[2].data as number[],
        );
        be.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opens a URL with HTTP range requests (only the needed ranges)", async () => {
    const big = stack(200, 32, 32, "uint16", (t) => t);
    const file = makeTiff(big, { layout: "table" });
    let served = 0;
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        requests += 1;
        const m = req.headers.get("range")?.match(/bytes=(\d+)-(\d+)/);
        if (!m) {
          served += file.length;
          return new Response(file.slice());
        }
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), file.length - 1);
        served += end - start + 1;
        return new Response(file.slice(start, end + 1), {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/${file.length}`,
            "Content-Type": "image/tiff",
          },
        });
      },
    });
    try {
      const be = await TiffVideoBackend.create(
        `http://localhost:${server.port}/data/stack.tif`,
      );
      expect(be.filename).toBe(
        `http://localhost:${server.port}/data/stack.tif`,
      );
      expect(be.shape).toEqual([200, 32, 32, 1]);
      expect((await be.getRawFrame(150))!.data[0]).toBe(150);
      expect(served).toBeLessThan(file.length * 0.2);
      expect(requests).toBeLessThan(20);
      be.close();
    } finally {
      server.stop(true);
    }
  });

  it("a large stack is not read whole (IFD table at the end)", async () => {
    const n = 3000;
    const big = stack(n, 64, 64, "uint16", (t, y, x) => (t + y + x) % 65536);
    const file = makeTiff(big, { layout: "table" });
    const src = countingRangeSource(file);
    const be = await TiffVideoBackend.create(src, { filename: "big.tif" });
    expect(be.shape).toEqual([n, 64, 64, 1]);
    const raw = (await be.getRawFrame(1500))!;
    expect(raw.data[0]).toBe(1500);
    expect(src.bytesRead).toBeLessThan(file.length * 0.1);
    // The contiguous IFD table is read in a few large windows, not 3000 reads.
    expect(src.reads).toBeLessThan(40);
    be.close();
    // Building the 3000-page fixture is slow under coverage on Windows CI.
  }, 30_000);

  it("evenly spaced IFDs (one per page) are counted by prediction", async () => {
    const n = 2000;
    const big = stack(n, 64, 64, "uint16", (t) => t);
    const file = makeTiff(big, { layout: "interleaved" });
    const src = countingRangeSource(file);
    const be = await TiffVideoBackend.create(src, { filename: "big.tif" });
    expect(be.shape[0]).toBe(n);
    expect((await be.getRawFrame(n - 1))!.data[0]).toBe(n - 1);
    expect((await be.getRawFrame(777))!.data[0]).toBe(777);
    expect(src.reads).toBeLessThan(60);
    expect(src.bytesRead).toBeLessThan(file.length * 0.05);
    be.close();
  }, 30_000);

  it("a stride prediction that fails a check falls back to walking", async () => {
    // Pages 0-3 evenly spaced, the rest a different size: prediction must not
    // invent pages.
    const a = stack(4, 64, 64, "uint8", (t) => t);
    const b = stack(3, 10, 10, "uint8", (t) => 100 + t);
    const file = makeTiff([...a, ...b]);
    const tf = await TiffFile.open(new MemoryByteSource(file));
    expect(await tf.pageCount()).toBe(7);
    expect(await tf.uniformRunLength()).toBe(4);
    const p6 = (await tf.readPage(6))!;
    expect(p6.width).toBe(10);
    expect(p6.data[0]).toBe(102);
    tf.close();
  });

  it("pages with differing shapes after page 0 read as multi_page", async () => {
    const a = stack(2, 8, 8, "uint8", (t) => t);
    const b = stack(1, 4, 4, "uint8", () => 9);
    const be = await open(makeTiff([...a, ...b]));
    expect(be.format).toBe("multi_page");
    expect(be.series.multiSeries).toBe(true);
    // Frames are the leading run shaped like page 0; the 4x4 page is not one.
    expect(be.shape[0]).toBe(2);
    be.close();
  });

  it("close() releases the source", async () => {
    let closed = false;
    const src = {
      ...countingRangeSource(bytes),
      close: () => {
        closed = true;
      },
    };
    const be = await TiffVideoBackend.create(src, { filename: "x.tif" });
    be.close();
    expect(closed).toBe(true);
    expect(await be.getFrame(0)).toBeNull();
  });
});
