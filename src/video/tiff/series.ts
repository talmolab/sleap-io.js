// src/video/tiff/series.ts
//
// How the pages of a TIFF form frames: series detection from metadata (OME-XML,
// ImageJ, tifffile shaped JSON) or the page structure, and the frame layout
// (`format`) with the same names and fallback heuristics as Python sleap-io's
// `TiffVideo` (`multi_page`, `HWT`, `THW`, `THWC`, `CHWT`), which a `.slp` file
// stores.

import {
  MAX_ARRAY_BYTES,
  MAX_PAGE_BYTES,
  type TiffFile,
  type TiffPage,
  decodedSampleBytes,
  pageDataBytes,
} from "./tiff-file.js";
import {
  parseImageJDescription,
  parseOmeDescription,
  parseShapedDescription,
} from "./metadata.js";

/**
 * Frame layout of a TIFF video (Python `TiffVideo.format`):
 *
 * - `multi_page`: each page is a frame (also used for single-page files and
 *   for flattened ImageJ/OME hyperstacks, one plane per frame);
 * - `THW` / `THWC`: one array whose first axis is time;
 * - `HWT` / `CHWT`: one array whose LAST axis is time (every frame touches
 *   every page, so the whole array is decoded once and cached).
 */
export type TiffLayout = "multi_page" | "HWT" | "THW" | "THWC" | "CHWT";

/** All {@link TiffLayout} values. */
export const TIFF_LAYOUTS: readonly TiffLayout[] = [
  "multi_page",
  "HWT",
  "THW",
  "THWC",
  "CHWT",
];

/** Whether `value` is a {@link TiffLayout}. */
export function isTiffLayout(value: unknown): value is TiffLayout {
  return TIFF_LAYOUTS.includes(value as TiffLayout);
}

/**
 * The first image series of a TIFF and its plane axes. For a hyperstack
 * (ImageJ/OME with Z slices and/or several non-RGB channels) frames are the
 * planes in file order; `sizeT`/`sizeZ`/`sizeC`/`order` say which (t, z, c)
 * each frame is, so a viewer can offer separate sliders.
 */
export interface TiffSeriesInfo {
  /** Where the description came from. */
  kind: "shaped" | "imagej" | "ome" | "generic";
  /** Array shape of the series (tifffile convention; ImageJ/OME squeezed). */
  shape: number[];
  /** One letter per `shape` axis (`T`,`Z`,`C`,`Y`,`X`,`S`; `Q` unknown). */
  axes: string;
  /** First page of the series. */
  pageStart: number;
  /** Pages in the series. */
  pageCount: number;
  /** More pages follow the first series (Python's "multi-page" test). */
  multiSeries: boolean;
  /** Time points. */
  sizeT: number;
  /** Z slices. */
  sizeZ: number;
  /** Non-RGB channels stored as separate planes. */
  sizeC: number;
  /**
   * Order of the planes in the file, slowest axis first (e.g. `"TZC"` for
   * ImageJ: channel varies fastest, then slice, then time).
   */
  order: string;
  /** Samples per pixel of each page (3 for RGB). */
  samples: number;
  /**
   * The first axis of `shape` is the samples of the only page, stored one
   * plane after another, which are not color channels.
   */
  planesFirst?: boolean;
  /** Frame rate from metadata (ImageJ `fps`/`finterval`, OME TimeIncrement). */
  fps?: number;
}

function prod(values: number[]): number {
  return values.reduce((a, b) => a * b, 1);
}

/**
 * Whether a page's samples are the colors of its pixels (RGB, with or without
 * alpha), not frames or channels stored as samples.
 */
function hasColorSamples(page: TiffPage): boolean {
  const S = page.samplesPerPixel;
  return page.photometric === 2 && (S === 3 || S === 4);
}

/** What layout detection asks of the first page of a series. */
export type LayoutPage = Pick<TiffPage, "height" | "width" | "samplesPerPixel">;

/**
 * Layout of a rank-3 array without axes, as Python sleap-io decides it: by its
 * shape, and where that does not say, by which of its axes the first `page`
 * holds. Without a page (or one that fits neither way), time comes first.
 *
 * Equal first axes are taken for a square frame with time last before the page
 * is looked at, so a stack with as many frames as rows is too: 480 frames of
 * 480 x 640 are `HWT`, 640 frames of 480 x 480. The two cannot be told apart.
 */
export function detectRank3Format(
  shape: number[],
  page?: LayoutPage,
): "single_frame" | "HWT" | "THW" {
  const [d1, d2, d3] = shape;
  if (d3 === 1 || d3 === 3) return "single_frame";
  if (d1 === d2) return "HWT";
  if (d2 === d3) return "THW";
  // Each page is a frame...
  if (d2 === page?.height && d3 === page.width) return "THW";
  // ... or the only page holds the frames as samples.
  if (d1 === page?.height && d2 === page.width) return "HWT";
  return "THW";
}

/**
 * Layout of a rank-4 array without axes, as Python sleap-io decides it: 1 or 3
 * come first as channels (`CHWT`), unless each `page` holds the other three
 * axes (as rows, columns and samples), so that they count frames instead.
 */
export function detectRank4Format(
  shape: number[],
  page?: LayoutPage,
): "CHWT" | "THWC" {
  const [d1, d2, d3, d4] = shape;
  if (d1 !== 1 && d1 !== 3) return "THWC";
  const pageIsFrame =
    d2 === page?.height && d3 === page.width && d4 === page.samplesPerPixel;
  return pageIsFrame ? "THWC" : "CHWT";
}

/** Options for {@link detectSeries}. */
export interface DetectSeriesOptions {
  /**
   * Page count to trust for a file without metadata (e.g. from a saved
   * `.slp` shape), so the IFD chain is not walked to count pages.
   */
  knownPageCount?: number;
  /** Frame layout that will be used, when it is not to be detected. */
  format?: TiffLayout;
}

/**
 * Detect the first image series of `file`. Metadata wins (OME-XML, then
 * ImageJ, then tifffile shaped JSON), checked against the pages the file has
 * where that takes few reads: an OME/ImageJ series short of pages is read as a
 * plain stack of those it has, and a shaped array short of pages is ignored. A
 * file without metadata is one series of the leading pages that share page 0's
 * dimensions.
 *
 * Side effect: for contiguous uncompressed series (ImageJ stacks, tifffile
 * series) the file switches to computed page offsets, so later page reads do
 * not walk the IFD chain.
 */
export async function detectSeries(
  file: TiffFile,
  options: DetectSeriesOptions = {},
): Promise<TiffSeriesInfo> {
  const p0 = (await file.page(0, true))!;
  const S = p0.samplesPerPixel;
  const H = p0.height;
  const W = p0.width;
  const tail = S > 1 ? [H, W, S] : [H, W];
  const tailAxes = S > 1 ? "YXS" : "YX";
  const pageElems = H * W * S;
  const desc = p0.description;
  const available = (
    start: number,
    want: number,
    format = options.format,
  ): Promise<number> =>
    availablePages(
      file,
      p0,
      start,
      want,
      options.knownPageCount,
      // Every frame of these reads every page, so count them all.
      format === "HWT" || format === "CHWT",
    );
  /** A layout was given that reads the file as one array of three axes. */
  const rank3Given = options.format === "THW" || options.format === "HWT";
  /** Axes of `n` pages that do not fill the ones the metadata describes. */
  const plainStack = (n: number) => ({
    shape: n > 1 ? [n, ...tail] : tail,
    axes: (n > 1 ? "T" : "") + tailAxes,
    sizeT: n,
    sizeZ: 1,
    sizeC: 1,
    order: "TZC",
  });

  const ome = parseOmeDescription(desc);
  if (ome && ome.sizeX === W && ome.sizeY === H) {
    const rgb = S > 1 && ome.samplesPerPixel === S;
    const sizeC = rgb ? Math.max(1, Math.floor(ome.sizeC / S)) : ome.sizeC;
    const sizes: Record<string, number> = {
      Z: ome.sizeZ,
      C: sizeC,
      T: ome.sizeT,
    };
    // DimensionOrder lists the fastest axis first after XY.
    const order = ome.dimensionOrder.slice(2).split("").reverse().join("");
    const lead = order.split("").filter((a) => sizes[a] > 1);
    const planes = sizes.Z * sizes.C * sizes.T;
    const pages = await available(ome.firstIfd, planes);
    return {
      kind: "ome",
      shape: [...lead.map((a) => sizes[a]), ...tail],
      axes: lead.join("") + tailAxes,
      pageStart: ome.firstIfd,
      pageCount: pages,
      multiSeries: ome.imageCount > 1,
      sizeT: sizes.T,
      sizeZ: sizes.Z,
      sizeC: sizes.C,
      order,
      samples: S,
      fps: ome.fps,
      ...(pages < planes ? plainStack(pages) : {}),
    };
  }

  const ij = parseImageJDescription(desc);
  if (ij) {
    let { frames, slices, channels } = ij;
    const images = ij.images ?? frames * slices * channels;
    if (frames * slices * channels !== images) {
      frames = images;
      slices = 1;
      channels = 1;
    }
    const pages = await available(0, images);
    const dims: [string, number][] = (
      [
        ["T", frames],
        ["Z", slices],
        ["C", channels],
      ] as [string, number][]
    ).filter(([, n]) => n > 1);
    return {
      kind: "imagej",
      shape: [...dims.map(([, n]) => n), ...tail],
      axes: dims.map(([a]) => a).join("") + tailAxes,
      pageStart: 0,
      pageCount: pages,
      multiSeries: false,
      sizeT: frames,
      sizeZ: slices,
      sizeC: channels,
      order: "TZC",
      samples: S,
      fps: ij.fps,
      ...(pages < images ? plainStack(pages) : {}),
    };
  }

  const shaped = parseShapedDescription(desc);
  if (shaped) {
    const total = prod(shaped.shape);
    const count = total / pageElems;
    if (Number.isSafeInteger(count) && count >= 1) {
      let shape = [...shaped.shape];
      let axes =
        shaped.axes && shaped.axes.length === shaped.shape.length
          ? shaped.axes.toUpperCase()
          : "Q".repeat(shaped.shape.length);
      // Pages decode to interleaved (H, W, S); tifffile lists planar pages as
      // (S, H, W). One such page is how it saves an array of 3 or 4 planes, so
      // unless the axes call them samples, as many as there are colors (and no
      // layout was given that counts them), they stay an axis of their own (as
      // in Python) and the page is read plane by plane. Otherwise, move the
      // samples axis last so the shape matches the pixels.
      const r = shape.length;
      const planar =
        p0.planarConfig === 2 &&
        S > 1 &&
        r >= 3 &&
        shape[r - 3] === S &&
        shape[r - 2] === H &&
        shape[r - 1] === W;
      const colors = /^S/.test(axes) && (S === 3 || S === 4);
      const planesFirst = planar && r === 3 && (rank3Given || !colors);
      if (planar && !planesFirst) {
        shape = [...shape.slice(0, r - 3), H, W, S];
        axes = `${axes.slice(0, r - 3)}${axes.slice(r - 2)}${axes[r - 3]}`;
      }
      // A series followed by more pages like its own (e.g. a second stack in the
      // file): one frame per page. (A page unlike them, e.g. a thumbnail, is no
      // frame.)
      const multiSeries =
        (!options.format || options.format === "multi_page") &&
        (await continuesPast(file, p0, count, options));
      const series: TiffSeriesInfo = {
        kind: "shaped",
        shape,
        axes,
        pageStart: 0,
        pageCount: count,
        multiSeries,
        ...axisSizes(axes, shape),
        samples: S,
        planesFirst,
      };
      if (multiSeries) return series;
      const format = options.format ?? detectLayout(series, p0);
      // An array larger than the file's pages is not what the file holds.
      if ((await available(0, count, format)) === count) return series;
    }
  }

  // No usable metadata, and the only page holds an array of planes (see above):
  // a layout says so (as stored in a `.slp` file), or they are not color.
  if (
    p0.planarConfig === 2 &&
    S > 1 &&
    (rank3Given || (!options.format && !hasColorSamples(p0))) &&
    !(await file.hasPage(1))
  ) {
    return {
      kind: "generic",
      shape: [S, H, W],
      axes: "IYX",
      pageStart: 0,
      pageCount: 1,
      multiSeries: false,
      sizeT: S,
      sizeZ: 1,
      sizeC: 1,
      order: "TZC",
      samples: S,
      planesFirst: true,
    };
  }

  // No usable metadata: the leading run of pages shaped like page 0.
  const run =
    options.knownPageCount !== undefined
      ? options.knownPageCount
      : await file.uniformRunLength();
  const multiSeries =
    options.knownPageCount !== undefined
      ? false
      : run < (await file.pageCount());
  return {
    kind: "generic",
    shape: run > 1 ? [run, ...tail] : tail,
    axes: (run > 1 ? "I" : "") + tailAxes,
    pageStart: 0,
    pageCount: run,
    multiSeries,
    sizeT: run,
    sizeZ: 1,
    sizeC: 1,
    order: "TZC",
    samples: S,
  };
}

/**
 * Whether pages like page 0 follow the `count` pages of the first series.
 * Found without a read per page where possible; a file that would need them is
 * taken to end with the series, unless its pages are asked for as `multi_page`.
 */
async function continuesPast(
  file: TiffFile,
  p0: TiffPage,
  count: number,
  { format, knownPageCount }: DetectSeriesOptions,
): Promise<boolean> {
  const pages = format === "multi_page";
  if (pages && knownPageCount !== undefined) return knownPageCount > count;
  if (count === 1) return nextPageIsAlike(file, p0);
  const next = await file.contiguousPagesContinue(count);
  if (next !== null) return next;
  const run = pages
    ? await file.uniformRunLength()
    : await file.uniformRunWithin(MAX_COUNT_READS);
  return run !== null && run > count;
}

/** Whether page 1 exists and has the size and sample type of page 0. */
async function nextPageIsAlike(file: TiffFile, p0: TiffPage): Promise<boolean> {
  if (!(await file.hasPage(1))) return false;
  // A page that cannot be read (e.g. a JPEG thumbnail) is unlike page 0.
  const p1 = await file.page(1).catch(() => null);
  return (
    p1?.width === p0.width &&
    p1.height === p0.height &&
    p1.samplesPerPixel === p0.samplesPerPixel &&
    p1.dtype === p0.dtype
  );
}

/** T/Z/C sizes and plane order from tifffile axes letters. */
function axisSizes(
  axes: string,
  shape: number[],
): { sizeT: number; sizeZ: number; sizeC: number; order: string } {
  let sizeT = 1;
  let sizeZ = 1;
  let sizeC = 1;
  let order = "";
  const yx = axes.indexOf("YX");
  const lead = yx >= 0 ? yx : Math.max(0, shape.length - 2);
  for (let i = 0; i < lead; i++) {
    const a = axes[i];
    if (a === "Z") {
      sizeZ *= shape[i];
      if (!order.includes("Z")) order += "Z";
    } else if (a === "C") {
      sizeC *= shape[i];
      if (!order.includes("C")) order += "C";
    } else {
      sizeT *= shape[i];
      if (!order.includes("T")) order += "T";
    }
  }
  for (const a of "TZC") if (!order.includes(a)) order += a;
  return { sizeT, sizeZ, sizeC, order };
}

/**
 * Reads of the source to spend at open on checking a page count that metadata
 * gives. Enough to walk a compact IFD table; a file with its IFDs spread among
 * compressed pages would take one read (an HTTP request, for a URL) per page.
 */
const MAX_COUNT_READS = 16;

/**
 * How many of the `want` pages that metadata promises from page `start` on the
 * file has: metadata can be wrong, or describe a file that was cut short or
 * split over several. When finding out would take many reads, `want` is
 * returned unchecked unless `exact` is set (the video is then shortened when a
 * read runs past the last page).
 *
 * @param known Page count to trust without checking (a saved `.slp` shape).
 */
async function availablePages(
  file: TiffFile,
  p0: TiffPage,
  start: number,
  want: number,
  known: number | undefined,
  exact: boolean,
): Promise<number> {
  if (start === 0) {
    if (want <= 1) return want;
    const contiguous = await tryContiguous(file, p0, want);
    if (contiguous > 0) return contiguous;
  }
  if (known !== undefined && want <= known) return want;
  const maxReads = exact ? Infinity : MAX_COUNT_READS;
  const have =
    start === 0
      ? await file.uniformRunWithin(maxReads)
      : await file.pageCountWithin(maxReads);
  if (have === null) return want;
  return Math.max(0, Math.min(want, have - start));
}

/**
 * Switch `file` to computed page offsets when the series is one contiguous
 * uncompressed block. With more than one IFD present, the IFDs of pages 1 and
 * `count - 1` must confirm the layout; with only one (as ImageJ writes large
 * stacks), the pages are those the file has room for, up to `count`.
 *
 * @returns The number of computed pages, or 0 when the series is not one.
 */
async function tryContiguous(
  file: TiffFile,
  p0: TiffPage,
  count: number,
): Promise<number> {
  if (p0.compression !== 1 || p0.tiled) return 0;
  let pages = count;
  if (await file.hasPage(1)) {
    const p1 = await file.page(1);
    if (p1?.offsets[0] !== p0.offsets[0] + pageDataBytes(p0)) return 0;
    if (!(await file.listsContiguousPages(count))) return 0;
  } else {
    pages = Math.min(count, await file.contiguousCapacity());
  }
  return (await file.setContiguousPages(pages)) ? pages : 0;
}

/**
 * Whether frames of a time-last `layout` can be read, which takes decoding the
 * whole series array.
 */
function fitsWhole(
  layout: "HWT" | "CHWT",
  { shape }: TiffSeriesInfo,
  page: TiffPage,
): boolean {
  const bytes = decodedSampleBytes(page);
  const [c, h, w] = layout === "HWT" ? [1, ...shape] : shape;
  return (
    prod(shape) * bytes <= MAX_ARRAY_BYTES &&
    h * w * Math.max(4, c * bytes) <= MAX_PAGE_BYTES
  );
}

/**
 * The frame layout for a detected series: explicit metadata first, then
 * Python `TiffVideo.detect_format`'s heuristics on the series shape and the
 * first page.
 *
 * Differences from Python, where Python's answer cannot be right: a file
 * without metadata whose pages all share one shape is `THW`/`THWC` (each page
 * a frame) whatever its shape, and ImageJ/OME hyperstacks with Z slices or several
 * channels are `multi_page` (one plane per frame) where Python cannot read
 * them as video at all. An array that Python's guess makes `HWT` or `CHWT` but
 * that is too large to decode whole is `THW`/`THWC` too: one page per frame is
 * the only way to read it, and the likelier meaning of one that large.
 *
 * @param page The series' first page.
 */
export function detectLayout(
  series: TiffSeriesInfo,
  page: TiffPage,
): TiffLayout {
  if (series.multiSeries) return "multi_page";
  const { kind, shape, samples, pageCount } = series;
  const stackLayout = (): TiffLayout =>
    pageCount <= 1 ? "multi_page" : samples > 1 ? "THWC" : "THW";

  if (kind === "imagej" || kind === "ome") {
    if (series.sizeZ > 1 || series.sizeC > 1) return "multi_page";
    return stackLayout();
  }
  const rank3 = (): TiffLayout => {
    const f = detectRank3Format(shape, page);
    if (f === "HWT" && !fitsWhole(f, series, page)) return stackLayout();
    return f === "single_frame" ? "multi_page" : f;
  };
  if (kind === "generic") {
    // One page of several samples that are not color holds frames, as it does
    // when described.
    const array = pageCount === 1 && shape.length === 3;
    return array && !hasColorSamples(page) ? rank3() : stackLayout();
  }

  // tifffile shaped series.
  const axes = series.axes;
  const m = axes.match(/^([A-Z]*?)YX(S?)$/);
  // (A leading S, when it is not colors, does not say what else it is.)
  if (m && !/[QS]/.test(m[1])) {
    const leading = m[1].length;
    if (leading === 0) {
      // "YXS" whose samples are not color: frames, unless they were moved last
      // (an "SYX" image).
      const array = m[2] && page.planarConfig !== 2;
      return array && !hasColorSamples(page) ? rank3() : "multi_page";
    }
    if (leading === 1) return m[2] ? "THWC" : "THW";
    return "multi_page"; // several leading axes: one plane per frame
  }
  switch (shape.length) {
    case 3:
      return rank3();
    case 4: {
      const f = detectRank4Format(shape, page);
      return f === "CHWT" && !fitsWhole(f, series, page) ? stackLayout() : f;
    }
    default:
      // Rank 2 is a single frame; rank >= 5 (Python cannot read it) is read
      // one page per frame.
      return "multi_page";
  }
}
