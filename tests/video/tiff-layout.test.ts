/**
 * Frame layout of tifffile arrays without axes metadata: decided by the shape
 * and, where that does not say, by the first page. Python sleap-io has the same
 * rules and the same cases.
 */
import { describe, it, expect } from "../bun-test";
import { loadVideo } from "../../src/io/main";
import type { TiffVideoBackend } from "../../src/video/tiff-video";
import {
  detectRank3Format,
  detectRank4Format,
} from "../../src/video/tiff/series";
import { type PageSpec, fill, makeTiff } from "./tiff-writer";

const tiffFile = (pages: PageSpec[]) =>
  new File([makeTiff(pages).slice().buffer], "x.tif");

/** Value of element `i` of every array below. */
const value = (i: number) => (i * 7) % 251;

/**
 * The array of `shape` (elements `value(0)`, `value(1)`, ... in C order) as
 * tifffile writes it: `height` x `width` x `samples` pages, and its shape
 * without axes as the description.
 */
function arrayFile(
  shape: number[],
  [height, width, samples = 1]: number[],
): File {
  const elems = height * width * samples;
  const count = shape.reduce((a, b) => a * b, 1) / elems;
  const pages: PageSpec[] = fill(count, (k) => ({
    width,
    height,
    samples,
    dtype: "uint8" as const,
    photometric: samples === 3 || samples === 4 ? 2 : 1,
    extraSamples:
      samples === 4
        ? [2]
        : samples > 4
          ? fill(samples - 1, () => 0)
          : undefined,
    data: fill(elems, (i) => value(k * elems + i)),
  }));
  pages[0].description = JSON.stringify({ shape });
  return tiffFile(pages);
}

interface Case {
  name: string;
  shape: number[];
  page: number[];
  format: string;
  /** `[frames, height, width, channels]` of the video. */
  video: number[];
  /** Array element at frame `t`, row `y`, column `x`, channel `c`. */
  element: (t: number, y: number, x: number, c: number) => number;
}

const cases: Case[] = [
  {
    name: "non-square stack, one frame per page",
    shape: [5, 32, 48],
    page: [32, 48],
    format: "THW",
    video: [5, 32, 48, 1],
    element: (t, y, x) => (t * 32 + y) * 48 + x,
  },
  {
    name: "one non-square page with the frames as samples",
    shape: [32, 48, 5],
    page: [32, 48, 5],
    format: "HWT",
    video: [5, 32, 48, 1],
    element: (t, y, x) => (y * 48 + x) * 5 + t,
  },
  {
    name: "non-square, pages that are not frames",
    shape: [4, 6, 9],
    page: [24, 9],
    format: "THW",
    video: [4, 6, 9, 1],
    element: (t, y, x) => (t * 6 + y) * 9 + x,
  },
  {
    name: "square, time last",
    shape: [64, 64, 10],
    page: [64, 10],
    format: "HWT",
    video: [10, 64, 64, 1],
    element: (t, y, x) => (y * 64 + x) * 10 + t,
  },
  {
    name: "square, time first",
    shape: [10, 64, 64],
    page: [64, 64],
    format: "THW",
    video: [10, 64, 64, 1],
    element: (t, y, x) => (t * 64 + y) * 64 + x,
  },
  {
    name: "one RGB image",
    shape: [32, 48, 3],
    page: [32, 48, 3],
    format: "multi_page",
    video: [1, 32, 48, 3],
    element: (_t, y, x, c) => (y * 48 + x) * 3 + c,
  },
  ...[1, 3, 5].map((frames) => ({
    name: `${frames}-frame RGB stack`,
    shape: [frames, 6, 8, 3],
    page: [6, 8, 3],
    format: "THWC",
    video: [frames, 6, 8, 3],
    element: (t: number, y: number, x: number, c: number) =>
      ((t * 6 + y) * 8 + x) * 3 + c,
  })),
  {
    name: "channels first, time last",
    shape: [3, 6, 8, 7],
    page: [8, 7],
    format: "CHWT",
    video: [7, 6, 8, 3],
    element: (t, y, x, c) => ((c * 6 + y) * 8 + x) * 7 + t,
  },
];

describe("layout of an array without axes", () => {
  for (const { name, shape, page, format, video, element } of cases) {
    it(`(${shape.join(", ")}), ${name}: ${format}`, async () => {
      const v = await loadVideo(arrayFile(shape, page));
      expect((v.backend as TiffVideoBackend).format).toBe(format);
      expect(v.shape as number[]).toEqual(video);
      const [frames, h, w, c] = video;
      for (const t of new Set([0, frames - 1])) {
        const raw = (await v.getRawFrame(t))!;
        expect(Array.from(raw.data)).toEqual(
          fill(h * w * c, (i) => {
            const p = Math.floor(i / c);
            return value(element(t, Math.floor(p / w), p % w, i % c));
          }),
        );
      }
      v.close();
    });
  }

  it("a 3-frame RGBA stack is not three channels", async () => {
    const v = await loadVideo(arrayFile([3, 6, 8, 4], [6, 8, 4]));
    expect((v.backend as TiffVideoBackend).format).toBe("THWC");
    expect(v.shape as number[]).toEqual([3, 6, 8, 4]);
    for (const t of [0, 2]) {
      const rgba = fill(6 * 8 * 4, (i) => value(t * 6 * 8 * 4 + i));
      const raw = (await v.getRawFrame(t))!;
      expect([raw.height, raw.width, raw.channels]).toEqual([6, 8, 4]);
      expect(Array.from(raw.data)).toEqual(rgba);
      // Shown as opaque RGB.
      const img = (await v.getFrame(t)) as ImageData;
      expect(Array.from(img.data)).toEqual(
        rgba.map((x, i) => (i % 4 === 3 ? 255 : x)),
      );
    }
    v.close();
  });

  it("three pages of any number of samples are three frames", async () => {
    const v = await loadVideo(arrayFile([3, 6, 8, 5], [6, 8, 5]));
    expect((v.backend as TiffVideoBackend).format).toBe("THWC");
    // Five channels: the first is shown as gray.
    expect(v.shape as number[]).toEqual([3, 6, 8, 5]);
    const raw = (await v.getRawFrame(2))!;
    expect(raw.channels).toBe(5);
    expect(Array.from(raw.data)).toEqual(
      fill(6 * 8 * 5, (i) => value(2 * 6 * 8 * 5 + i)),
    );
    v.close();
  });

  it("a stack with as many frames as rows is HWT, unless told otherwise", async () => {
    const hwt = await loadVideo(arrayFile([6, 6, 8], [6, 8]));
    expect((hwt.backend as TiffVideoBackend).format).toBe("HWT");
    expect(hwt.shape as number[]).toEqual([8, 6, 6, 1]);
    hwt.close();
    const thw = await loadVideo(arrayFile([6, 6, 8], [6, 8]), {
      tiffFormat: "THW",
    });
    expect(thw.shape as number[]).toEqual([6, 6, 8, 1]);
    thw.close();
  });

  it("an explicit tiffFormat wins", async () => {
    const hwt = await loadVideo(arrayFile([5, 32, 48], [32, 48]), {
      tiffFormat: "HWT",
    });
    expect(hwt.shape as number[]).toEqual([48, 5, 32, 1]);
    hwt.close();
    const chwt = await loadVideo(arrayFile([3, 6, 8, 3], [6, 8, 3]), {
      tiffFormat: "CHWT",
    });
    expect(chwt.shape as number[]).toEqual([3, 6, 8, 3]);
    expect((chwt.backend as TiffVideoBackend).format).toBe("CHWT");
    chwt.close();
  });
});

describe("an array that tifffile saves as one page of planes", () => {
  interface PlanarOptions {
    axes?: string;
    compression?: number;
    described?: boolean;
  }
  /** (samples, 32, 48) as one planar page, elements in C order. */
  function planarPage(samples: number, opts: PlanarOptions): PageSpec {
    const [h, w] = [32, 48];
    return {
      width: w,
      height: h,
      samples,
      dtype: "uint8",
      planar: true,
      photometric: 2,
      extraSamples: samples === 4 ? [2] : undefined,
      compression: opts.compression ?? 1,
      data: fill(h * w * samples, (i) =>
        value((i % samples) * h * w + Math.floor(i / samples)),
      ),
      description:
        opts.described === false
          ? undefined
          : JSON.stringify({ shape: [samples, h, w], axes: opts.axes }),
    };
  }
  const planarFile = (samples: number, opts: PlanarOptions = {}) =>
    tiffFile([planarPage(samples, opts)]);

  for (const samples of [3, 4]) {
    for (const compression of [1, 8]) {
      it(`(${samples}, 32, 48): THW, each plane a gray frame (compression ${compression})`, async () => {
        const v = await loadVideo(planarFile(samples, { compression }));
        const be = v.backend as TiffVideoBackend;
        expect(be.format).toBe("THW");
        expect(v.shape as number[]).toEqual([samples, 32, 48, 1]);
        expect(be.series.shape).toEqual([samples, 32, 48]);
        for (let t = 0; t < samples; t++) {
          const raw = (await v.getRawFrame(t))!;
          const want = fill(32 * 48, (i) => value(t * 32 * 48 + i));
          expect([raw.height, raw.width, raw.channels]).toEqual([32, 48, 1]);
          expect(Array.from(raw.data)).toEqual(want);
          const img = (await v.getFrame(t)) as ImageData;
          expect(want.map((_, p) => img.data[p * 4 + 1])).toEqual(want);
        }
        expect(await v.getRawFrame(samples)).toBeNull();
        v.close();
      });
    }

    it(`(${samples}, 32, 48): HWT, when asked for, runs along the last axis`, async () => {
      const v = await loadVideo(planarFile(samples), { tiffFormat: "HWT" });
      expect(v.shape as number[]).toEqual([48, samples, 32, 1]);
      expect(Array.from((await v.getRawFrame(7))!.data)).toEqual(
        fill(samples * 32, (i) => value(i * 48 + 7)),
      );
      v.close();
    });
  }

  for (const [name, opts] of [
    ["axes that say color", { axes: "SYX" }],
    ["no description", { described: false }],
  ] as const) {
    it(`a THW layout (as stored in a .slp) wins over ${name}`, async () => {
      const v = await loadVideo(planarFile(3, opts), {
        tiffFormat: "THW",
        shape: [3, 32, 48, 1],
      });
      expect(v.shape as number[]).toEqual([3, 32, 48, 1]);
      for (let t = 0; t < 3; t++) {
        expect(Array.from((await v.getRawFrame(t))!.data)).toEqual(
          fill(32 * 48, (i) => value(t * 32 * 48 + i)),
        );
      }
      v.close();
      const image = await loadVideo(planarFile(3, opts));
      expect(image.shape as number[]).toEqual([1, 32, 48, 3]);
      image.close();
    });
  }

  it("axes say whether the planes are color (S) or frames", async () => {
    const color = await loadVideo(planarFile(3, { axes: "SYX" }));
    expect(color.shape as number[]).toEqual([1, 32, 48, 3]);
    const raw = (await color.getRawFrame(0))!;
    expect(Array.from(raw.data.slice(0, 3))).toEqual([
      value(0),
      value(32 * 48),
      value(2 * 32 * 48),
    ]);
    color.close();
    for (const axes of ["TYX", "ZYX", "CYX"]) {
      const v = await loadVideo(planarFile(3, { axes }));
      expect((v.backend as TiffVideoBackend).format).toBe("THW");
      expect(v.shape as number[]).toEqual([3, 32, 48, 1]);
      expect((await v.getRawFrame(2))!.data[5]).toBe(value(2 * 32 * 48 + 5));
      v.close();
    }
    // As when each is a page of its own.
    const pages = fill(3, (t) => ({
      width: 48,
      height: 32,
      dtype: "uint8" as const,
      data: fill(32 * 48, (i) => value(t * 32 * 48 + i)),
      description:
        t === 0
          ? JSON.stringify({ shape: [3, 32, 48], axes: "CYX" })
          : undefined,
    }));
    const v = await loadVideo(tiffFile(pages));
    expect((v.backend as TiffVideoBackend).format).toBe("THW");
    expect(v.shape as number[]).toEqual([3, 32, 48, 1]);
    v.close();
  });

  for (const samples of [2, 5]) {
    it(`axes SYX of ${samples} planes, which cannot be colors: frames (THW)`, async () => {
      const spec = { ...planarPage(samples, { axes: "SYX" }), photometric: 1 };
      const v = await loadVideo(tiffFile([spec]));
      expect((v.backend as TiffVideoBackend).format).toBe("THW");
      expect(v.shape as number[]).toEqual([samples, 32, 48, 1]);
      for (let t = 0; t < samples; t++) {
        expect(Array.from((await v.getRawFrame(t))!.data)).toEqual(
          fill(32 * 48, (i) => value(t * 32 * 48 + i)),
        );
      }
      v.close();
    });
  }

  it("a smaller page after it is not a frame, nor does it make it color", async () => {
    const planar = planarPage(3, {});
    const thumbnail: PageSpec = {
      width: 16,
      height: 16,
      dtype: "uint8",
      data: fill(256, () => 9),
      description: JSON.stringify({ shape: [16, 16] }),
    };
    const v = await loadVideo(tiffFile([planar, thumbnail]));
    expect((v.backend as TiffVideoBackend).format).toBe("THW");
    expect(v.shape as number[]).toEqual([3, 32, 48, 1]);
    for (let t = 0; t < 3; t++) {
      expect((await v.getRawFrame(t))!.data[7]).toBe(value(t * 32 * 48 + 7));
    }
    v.close();
    // Pages like the first are frames of their own.
    const two = await loadVideo(tiffFile([planar, planarPage(3, {})]));
    expect((two.backend as TiffVideoBackend).format).toBe("multi_page");
    expect(two.shape as number[]).toEqual([2, 32, 48, 3]);
    two.close();
  });
});

describe("more than one array in a file", () => {
  /** Pages of 6 x 8, frame `t` all `t`; arrays of `sizes` pages in turn. */
  const arrays = (sizes: number[], extra: Partial<PageSpec> = {}) =>
    sizes.flatMap((n, k) =>
      fill(n, (i): PageSpec => {
        const t = sizes.slice(0, k).reduce((a, b) => a + b, 0) + i;
        return {
          width: 8,
          height: 6,
          dtype: "uint8",
          data: fill(48, () => t),
          description:
            i === 0 ? JSON.stringify({ shape: [n, 6, 8] }) : undefined,
          ...extra,
        };
      }),
    );
  const unlike: PageSpec = {
    width: 4,
    height: 4,
    dtype: "uint8",
    data: fill(16, () => 99),
  };
  const open = (pages: PageSpec[], layout: "table" | "interleaved") =>
    loadVideo(new File([makeTiff(pages, { layout }).slice().buffer], "x.tif"));

  for (const layout of ["table", "interleaved"] as const) {
    for (const compression of [1, 8]) {
      const kind = `${layout}, compression ${compression}`;
      it(`a second stack like the first: every page is a frame (${kind})`, async () => {
        for (const sizes of [
          [5, 5],
          [5, 3],
          [2, 4, 1],
        ]) {
          const n = sizes.reduce((a, b) => a + b, 0);
          const v = await open(arrays(sizes, { compression }), layout);
          expect((v.backend as TiffVideoBackend).format).toBe("multi_page");
          expect(v.shape as number[]).toEqual([n, 6, 8, 1]);
          for (let t = 0; t < n; t++) {
            expect(Array.from((await v.getRawFrame(t))!.data)).toEqual(
              fill(48, () => t),
            );
          }
          expect(await v.getRawFrame(n)).toBeNull();
          v.close();
        }
      });

      it(`a page unlike the first stack ends it (${kind})`, async () => {
        const v = await open(
          [...arrays([5], { compression }), unlike, ...arrays([2])],
          layout,
        );
        expect(v.shape as number[]).toEqual([5, 6, 8, 1]);
        expect((await v.getRawFrame(4))!.max).toBe(4);
        expect(await v.getRawFrame(5)).toBeNull();
        v.close();
      });
    }
  }

  // sleap-io 0.9 counted the stacks in such a file, not their pages.
  for (const compression of [1, 8]) {
    it(`a saved multi_page count is a hint: the pages decide (compression ${compression})`, async () => {
      for (const sizes of [
        [5, 5],
        [5, 5, 5],
        fill(6, () => 2), // the saved count is past the first stack
      ]) {
        const n = sizes.reduce((a, b) => a + b, 0);
        for (const saved of [sizes.length, n, n + 3]) {
          const v = await loadVideo(tiffFile(arrays(sizes, { compression })), {
            tiffFormat: "multi_page",
            shape: [saved, 6, 8, 1],
          });
          expect(v.shape as number[]).toEqual([n, 6, 8, 1]);
          expect((await v.getRawFrame(n - 1))!.max).toBe(n - 1);
          expect(await v.getRawFrame(n)).toBeNull();
          v.close();
        }
      }
    });
  }

  it("a saved multi_page count never counts a page of another size", async () => {
    const [h, w] = [6, 8];
    const planar: PageSpec = {
      width: w,
      height: h,
      samples: 3,
      dtype: "uint8",
      planar: true,
      photometric: 2,
      data: fill(h * w * 3, value),
      description: JSON.stringify({ shape: [3, h, w] }),
    };
    const files: [PageSpec[], number[]][] = [
      [
        [planar, unlike],
        [1, h, w, 3],
      ],
      [
        [...arrays([5]), unlike],
        [5, h, w, 1],
      ],
      [
        [...arrays([5]), unlike, ...arrays([2])],
        [5, h, w, 1],
      ],
    ];
    for (const [pages, shape] of files) {
      const v = await loadVideo(tiffFile(pages), {
        tiffFormat: "multi_page",
        shape: [pages.length, h, w, shape[3]],
      });
      expect(v.shape as number[]).toEqual(shape);
      for (let t = 0; t < shape[0]; t++) {
        expect(await v.getRawFrame(t)).not.toBeNull();
      }
      v.close();
    }
  });

  it("a THW layout, when asked for, reads the first stack", async () => {
    const v = await loadVideo(tiffFile(arrays([5, 5])), { tiffFormat: "THW" });
    expect(v.shape as number[]).toEqual([5, 6, 8, 1]);
    v.close();
  });
});

describe("one page of several samples", () => {
  const [h, w] = [6, 8];
  /** Samples `s` of pixel `p` are `value(p * samples + s)`. */
  const page = (
    samples: number,
    photometric: number,
    extra: Partial<PageSpec> = {},
  ): PageSpec => ({
    width: w,
    height: h,
    samples,
    dtype: "uint8",
    photometric,
    extraSamples:
      samples > (photometric === 2 ? 3 : 1)
        ? fill(samples - (photometric === 2 ? 3 : 1), () => 0)
        : undefined,
    data: fill(h * w * samples, value),
    ...extra,
  });
  const BLACK = 1;
  const RGB = 2;

  const frames: [string, PageSpec, string][] = [
    ["4 samples", page(4, BLACK), "HWT"],
    ["5 samples", page(5, BLACK), "HWT"],
    ["5 samples called RGB", page(5, RGB), "HWT"],
    ["3 planes", page(3, BLACK, { planar: true }), "THW"],
    ["4 planes", page(4, BLACK, { planar: true }), "THW"],
    ["5 planes", page(5, BLACK, { planar: true }), "THW"],
    [
      "5 samples with axes YXS",
      page(5, BLACK, {
        description: JSON.stringify({ shape: [h, w, 5], axes: "YXS" }),
      }),
      "HWT",
    ],
    [
      "4 samples with axes YXS",
      page(4, BLACK, {
        description: JSON.stringify({ shape: [h, w, 4], axes: "YXS" }),
      }),
      "HWT",
    ],
  ];
  for (const [name, spec, format] of frames) {
    it(`${name}: each is a gray frame (${format})`, async () => {
      const n = spec.samples!;
      const v = await loadVideo(tiffFile([spec]));
      expect((v.backend as TiffVideoBackend).format).toBe(format);
      expect(v.shape as number[]).toEqual([n, h, w, 1]);
      for (let t = 0; t < n; t++) {
        const raw = (await v.getRawFrame(t))!;
        expect(raw.channels).toBe(1);
        expect(Array.from(raw.data)).toEqual(
          fill(h * w, (p) => value(p * n + t)),
        );
      }
      v.close();
    });
  }

  const images: [string, PageSpec][] = [
    ["RGB", page(3, RGB)],
    ["RGBA", page(4, RGB)],
    ["planar RGB", page(3, RGB, { planar: true })],
    ["planar RGBA", page(4, RGB, { planar: true })],
    [
      "RGB with axes YXS",
      page(3, RGB, {
        description: JSON.stringify({ shape: [h, w, 3], axes: "YXS" }),
      }),
    ],
    [
      "RGBA with axes YXS",
      page(4, RGB, {
        description: JSON.stringify({ shape: [h, w, 4], axes: "YXS" }),
      }),
    ],
  ];
  for (const [name, spec] of images) {
    it(`${name}: one color image of all its channels`, async () => {
      const n = spec.samples!;
      const v = await loadVideo(tiffFile([spec]));
      expect(v.shape as number[]).toEqual([1, h, w, n]);
      expect((v.backend as TiffVideoBackend).displayChannels).toBe(3);
      const raw = (await v.getRawFrame(0))!;
      expect(raw.channels).toBe(n);
      expect(Array.from(raw.data)).toEqual(spec.data as number[]);
      v.close();
    });
  }

  it("pages of 4 samples that are not color: shape counts all 4", async () => {
    const v = await loadVideo(tiffFile(fill(3, () => page(4, BLACK))));
    expect(v.shape as number[]).toEqual([3, h, w, 4]);
    expect((v.backend as TiffVideoBackend).displayChannels).toBe(1);
    expect((await v.getRawFrame(1))!.channels).toBe(4);
    v.close();
  });
});

describe("detectRank3Format / detectRank4Format with a page", () => {
  const page = (height: number, width: number, samplesPerPixel = 1) => ({
    height,
    width,
    samplesPerPixel,
  });
  it("the page decides only where the shape does not", () => {
    expect(detectRank3Format([5, 32, 48], page(32, 48))).toBe("THW");
    expect(detectRank3Format([32, 48, 5], page(32, 48, 5))).toBe("HWT");
    expect(detectRank3Format([32, 48, 5], page(7, 7))).toBe("THW");
    expect(detectRank3Format([32, 48, 5])).toBe("THW");
    expect(detectRank3Format([64, 64, 10], page(64, 10))).toBe("HWT");
    expect(detectRank3Format([10, 64, 64], page(10, 64))).toBe("THW");
    expect(detectRank3Format([32, 48, 3], page(48, 3))).toBe("single_frame");
    expect(detectRank4Format([3, 6, 8, 3], page(6, 8, 3))).toBe("THWC");
    expect(detectRank4Format([3, 6, 8, 1], page(6, 8, 1))).toBe("THWC");
    expect(detectRank4Format([3, 6, 8, 7], page(6, 8, 7))).toBe("THWC");
    expect(detectRank4Format([3, 6, 8, 7], page(8, 7))).toBe("CHWT");
    expect(detectRank4Format([3, 6, 8, 3], page(8, 3))).toBe("CHWT");
    expect(detectRank4Format([3, 6, 8, 3])).toBe("CHWT");
  });
});
