// src/video/tiff-video.ts
//
// `TiffVideoBackend` — TIFF stacks as video, read lazily with the in-house
// TIFF reader (`tiff/`). Port of Python sleap-io's `TiffVideo`
// (`sleap_io/io/video_reading.py`): the same frame layouts (`multi_page`,
// `HWT`, `THW`, `THWC`, `CHWT`) and detection fallbacks, and the same entry in
// `.slp` files, plus what a viewer needs for scientific stacks:
//
//   - `getFrame` returns 8-bit RGBA `ImageData` (rendering, crop, grayscale and
//     SLP embedding work unchanged). Deeper data is mapped with ONE display
//     range for the whole video (no per-frame flicker): auto-estimated once
//     from a few sampled frames, or set via `displayRange`.
//   - `getRawFrame` returns native-unit pixels (`dtype`) with min/max.
//   - `series` describes ImageJ/OME hyperstack axes (T/Z/C) of flattened
//     planes.
//
// Browser-reachable: no Node-only imports (paths go through the registered
// file byte source, see `byte-source-node.ts`).

import type {
  GetFrameOptions,
  GetRawFrameOptions,
  PixelDtype,
  PixelTypedArray,
  RangeSource,
  RawPixelFrame,
  VideoBackend,
  VideoCacheOptions,
  VideoFrame,
} from "./backend.js";
import { type ByteSource, openByteSource } from "./byte-source.js";
import { checkCacheOptions, frameCount } from "./frame-cache.js";
import {
  type FrameCacheBudget,
  type FrameCacheShare,
  reportTo,
} from "./frame-cache-budget.js";
import { LruCache } from "./lru-cache.js";
import {
  type DisplayRange,
  allocPixels,
  makeImageData,
  makeRawFrame,
  rawToRgba,
} from "./raw-frame.js";
import {
  MAX_ARRAY_BYTES,
  MAX_PAGE_BYTES,
  TiffFile,
  type TiffPage,
  decodedSampleBytes,
} from "./tiff/tiff-file.js";
import {
  decodedPageToRaw,
  displayHints,
  expandPalette,
} from "./tiff/decode-image.js";
import {
  type TiffLayout,
  type TiffSeriesInfo,
  detectLayout,
  detectSeries,
} from "./tiff/series.js";
import { TiffFormatError, UnsupportedTiffError } from "./errors.js";
import { isUrl, resolveUrl } from "../io/remote.js";

export type { TiffLayout, TiffSeriesInfo } from "./tiff/series.js";

/** Options for {@link TiffVideoBackend.create}. */
export interface TiffVideoOptions {
  /**
   * Display name / `filename` (defaults to the path, URL, or `File.name`;
   * required to name a {@link RangeSource}).
   */
  filename?: string;
  /**
   * Frame layout to use instead of detecting it (e.g. the `format` stored in
   * a `.slp`). Detection still reads page 0 and the series metadata.
   */
  format?: TiffLayout;
  /**
   * `[frames, height, width, channels]` from saved metadata. Its frame count
   * is trusted for files whose page count would otherwise need an IFD walk.
   */
  shape?: [number, number, number, number];
  /** Frames per second (overrides metadata). */
  fps?: number;
  /** Extra HTTP headers for a URL source. */
  headers?: Record<string, string>;
  /** Initial display range (see {@link TiffVideoBackend.displayRange}). */
  displayRange?: DisplayRange;
  /** Byte budget of the decoded-frame cache (default 256 MB). */
  cacheBytes?: number;
  /** Frames to decode ahead of a `getFrame` in the direction of travel (default 1; 0 disables). */
  prefetchAhead?: number;
  /** Memory budget shared with other backends' frame caches. */
  cacheBudget?: FrameCacheBudget;
}

/** Inputs {@link TiffVideoBackend.create} accepts. */
export type TiffSource = string | File | Blob | RangeSource | ByteSource;

const DEFAULT_CACHE_BYTES = 256 * 1024 * 1024;
/**
 * A whole HWT/CHWT stack decoded at once is kept when it fits in the larger
 * of the cache budget and 512 MB.
 */
const fullArrayBudget = (cacheBytes: number) =>
  Math.max(cacheBytes, 512 * 1024 * 1024);
const RGBA_CACHE_BYTES = 64 * 1024 * 1024;
/** Leading frames searched for a readable one to base the display range on. */
const AUTO_RANGE_FRAMES = 16;

/** How a frame is assembled from pages. */
type FrameSource =
  | { kind: "page" } // frame i = page pageStart + i
  | { kind: "slab"; elems: number } // contiguous run of the flattened series
  | { kind: "gather" }; // strided (HWT / CHWT): needs the whole series

/**
 * Video backend for TIFF stacks (multi-page, ImageJ/OME hyperstacks,
 * tifffile shaped arrays, single images). Construct with
 * {@link TiffVideoBackend.create}.
 */
export class TiffVideoBackend implements VideoBackend {
  filename: string;
  dataset: string | null = null;
  /**
   * `[frames, height, width, channels]`; channels is that of
   * {@link getRawFrame} (1 for gray, 3 for RGB, 4 for RGBA, ...).
   * A frame count that came from metadata and was too costly to check at open
   * is corrected when a read runs past the last page.
   */
  shape: [number, number, number, number];
  fps?: number;
  /** Frame layout (Python `TiffVideo.format`). */
  readonly format: TiffLayout;
  /** Native sample type of {@link getRawFrame}. */
  readonly dtype: PixelDtype;
  /** The first image series and its plane axes. */
  readonly series: TiffSeriesInfo;
  /** Serialized like Python's `keep_open` (the source stays open). */
  readonly keepOpen = true;
  /** Values per pixel in {@link getRawFrame} (e.g. 4 for RGBA). */
  readonly rawChannels: number;
  /** Channels that {@link getFrame} shows: 3 (color), or 1 (the first, gray). */
  readonly displayChannels: 1 | 3;
  /**
   * Promise of the most recent read-ahead (resolves when it finishes or is
   * superseded). For coordination/tests; callers normally ignore it.
   */
  lastPrefetch: Promise<void> = Promise.resolve();

  private file: TiffFile;
  private page0: TiffPage;
  private frameSource: FrameSource;
  private frameDims: { height: number; width: number; channels: number };
  private rgb: boolean;
  private invert: boolean;
  private rawCache: LruCache<number, RawPixelFrame>;
  private rgbaCache: LruCache<number, ImageData>;
  private inflight = new Map<number, Promise<RawPixelFrame | null>>();
  private fullArray: Promise<PixelTypedArray | null> | null = null;
  /** Bytes of {@link fullArray} once it has been decoded and kept, else 0. */
  private fullArrayBytes = 0;
  private fullArrayBudget: number;
  private explicitRange: DisplayRange | null;
  private autoRange: DisplayRange | null = null;
  private autoRangePromise: Promise<DisplayRange> | null = null;
  /** Bumped by the `displayRange` setter (frames mapped before are stale). */
  private rangeGen = 0;
  private prefetchAhead: number;
  private prefetchGen = 0;
  private lastIndex: number | null = null;
  private closed = false;
  /** This backend's part of a shared {@link FrameCacheBudget}, if any. */
  private share: FrameCacheShare | null;

  private constructor(init: {
    filename: string;
    file: TiffFile;
    page0: TiffPage;
    series: TiffSeriesInfo;
    format: TiffLayout;
    frames: number;
    frameDims: { height: number; width: number; channels: number };
    frameSource: FrameSource;
    rgb: boolean;
    invert: boolean;
    fps?: number;
    options: TiffVideoOptions;
  }) {
    this.filename = init.filename;
    this.file = init.file;
    this.page0 = init.page0;
    this.series = init.series;
    this.format = init.format;
    this.frameDims = init.frameDims;
    this.frameSource = init.frameSource;
    this.rgb = init.rgb;
    this.invert = init.invert;
    this.fps = init.fps;
    this.dtype = init.page0.photometric === 3 ? "uint8" : init.page0.dtype;
    this.rawChannels = init.frameDims.channels;
    this.displayChannels = init.rgb ? 3 : 1;
    this.shape = [
      init.frames,
      init.frameDims.height,
      init.frameDims.width,
      init.frameDims.channels,
    ];
    const budget = init.options.cacheBytes ?? DEFAULT_CACHE_BYTES;
    this.share =
      init.options.cacheBudget?.join({
        evictForBudget: (bytes) => this.evictForBudget(bytes),
      }) ?? null;
    const report = reportTo(() => this.share);
    this.rawCache = new LruCache(budget, (f) => f.data.byteLength, report);
    this.rgbaCache = new LruCache(
      Math.min(RGBA_CACHE_BYTES, budget),
      (f) => f.data.byteLength,
      report,
    );
    this.fullArrayBudget = fullArrayBudget(budget);
    this.explicitRange = init.options.displayRange
      ? [...init.options.displayRange]
      : null;
    this.prefetchAhead = Math.max(0, init.options.prefetchAhead ?? 1);
  }

  /**
   * Open a TIFF as a video: reads the header, page 0 and the series metadata
   * (and walks the IFD chain only when the page count is not known any other
   * way). Pixel data is read on demand.
   *
   * @param source A local path (Node, or any runtime with a registered file
   *   byte source), an `http(s)`/`gs://` URL (range requests), a `File`/`Blob`,
   *   a {@link RangeSource}, or a `ByteSource`.
   * @throws TiffFormatError / UnsupportedTiffError for invalid or unsupported
   *   files (the source is closed).
   */
  static async create(
    source: TiffSource,
    options: TiffVideoOptions = {},
  ): Promise<TiffVideoBackend> {
    let filename = options.filename ?? "";
    let input: TiffSource = source;
    let url = false;
    if (typeof source === "string") {
      filename = options.filename ?? source;
      if (isUrl(source)) {
        url = true;
        input = resolveUrl(source).url;
      }
    } else if (typeof Blob !== "undefined" && source instanceof Blob) {
      filename = options.filename ?? (source as File).name ?? "";
    }
    const bytes = await openByteSource(input as never, {
      headers: options.headers,
      isUrl: url,
    });
    let file: TiffFile | null = null;
    try {
      file = await TiffFile.open(bytes, { name: filename || "TIFF" });
      return await TiffVideoBackend.build(file, filename, options);
    } catch (err) {
      if (file) file.close();
      else bytes.close();
      throw err;
    }
  }

  private static async build(
    file: TiffFile,
    filename: string,
    options: TiffVideoOptions,
  ): Promise<TiffVideoBackend> {
    // The saved frame count is a page count only when each frame is a page
    // (HWT / CHWT frames run along the last axis, so their count says nothing
    // about the pages: let series detection count those).
    // Nor for `multi_page`, where older files count stacks: the pages decide.
    const pagePerFrame = options.format === "THW" || options.format === "THWC";
    const trustedFrames =
      pagePerFrame && options.shape && options.shape[0] > 0
        ? options.shape[0]
        : undefined;
    const series = await detectSeries(file, {
      knownPageCount: trustedFrames,
      format: options.format,
    });
    const page0 = await file.page(series.pageStart, true);
    if (!page0) {
      throw new TiffFormatError(
        `"${filename}" has no page ${series.pageStart} (first series plane).`,
      );
    }
    const format = options.format ?? detectLayout(series, page0);
    const S = page0.samplesPerPixel;
    const pageChannels = page0.photometric === 3 ? 3 : S;
    const pageElems = page0.width * page0.height * S;
    const shape = series.shape;

    let frames: number;
    let dims: { height: number; width: number; channels: number };
    let frameSource: FrameSource;
    switch (format) {
      case "multi_page": {
        // Frames are the leading run of pages shaped like page 0 (a trailing
        // thumbnail or reduced-resolution page is not a frame). Counting the
        // run costs what counting the pages does (stride prediction or the
        // walk).
        if (!series.multiSeries) frames = series.pageCount;
        else if (series.pageStart === 0) frames = await file.uniformRunLength();
        else frames = (await file.pageCount()) - series.pageStart;
        dims = {
          height: page0.height,
          width: page0.width,
          channels: pageChannels,
        };
        frameSource = { kind: "page" };
        break;
      }
      case "THW":
      case "THWC": {
        // Frame = the trailing (H, W) — plus C for THWC, or the samples of
        // RGB pages — of the series array; every leading axis is time.
        const rank = shape.length;
        let trail: number[];
        if (rank <= 2) trail = [page0.height, page0.width, S];
        else if (rank >= 4 && (format === "THWC" || S > 1)) {
          trail = shape.slice(-3);
        } else trail = [shape[rank - 2], shape[rank - 1], 1];
        const [h, w, c] = trail;
        const elems = h * w * c;
        frames =
          rank <= 2
            ? 1
            : Math.max(1, Math.floor((series.pageCount * pageElems) / elems));
        if (elems === pageElems && h === page0.height && w === page0.width) {
          dims = { height: h, width: w, channels: pageChannels };
          frameSource = { kind: "page" };
        } else {
          dims = { height: h, width: w, channels: c };
          frameSource = { kind: "slab", elems };
        }
        break;
      }
      case "HWT":
      case "CHWT": {
        const want = format === "HWT" ? 3 : 4;
        if (shape.length !== want) {
          throw new TiffFormatError(
            `"${filename}": format "${format}" needs a rank-${want} array, ` +
              `but the TIFF series has shape [${shape.join(", ")}].`,
          );
        }
        if (format === "HWT") {
          dims = { height: shape[0], width: shape[1], channels: 1 };
          frames = shape[2];
        } else {
          dims = { height: shape[1], width: shape[2], channels: shape[0] };
          frames = shape[3];
        }
        frameSource = { kind: "gather" };
        break;
      }
      default:
        throw new TiffFormatError(`Unknown TIFF video format "${format}".`);
    }
    // Frames cut out of the series array hold palette indices, which become
    // RGB like those of a whole page (which `dims` already counts as 3).
    if (frameSource.kind !== "page" && page0.photometric === 3) {
      if (dims.channels !== 1) {
        throw new UnsupportedTiffError(
          "layout",
          `palette color with ${dims.channels} channels (format "${format}")`,
        );
      }
      dims = { ...dims, channels: 3 };
    }
    // Bound what one read allocates: a frame, or (HWT / CHWT) the whole array.
    // (A detected layout is never HWT / CHWT past the limits; see detectLayout.)
    const sampleBytes = decodedSampleBytes(page0);
    const frameBytes =
      dims.height * dims.width * Math.max(4, dims.channels * sampleBytes);
    if (frameBytes > MAX_PAGE_BYTES) {
      throw new TiffFormatError(
        `"${filename}": a "${format}" frame is ${dims.height} x ` +
          `${dims.width} x ${dims.channels}, over the reader's limit of ` +
          `${MAX_PAGE_BYTES} bytes (corrupt file?).`,
      );
    }
    const arrayBytes = series.pageCount * pageElems * sampleBytes;
    if (frameSource.kind === "gather" && arrayBytes > MAX_ARRAY_BYTES) {
      throw new TiffFormatError(
        `"${filename}": reading frames as "${format}" decodes the ` +
          `whole array (${arrayBytes} bytes), over the reader's limit of ` +
          `${MAX_ARRAY_BYTES}. If each page is a frame, open it with ` +
          'tiffFormat "THW".',
      );
    }
    // Plane axes must account for every frame; otherwise it is a plain stack.
    if (series.sizeT * series.sizeZ * series.sizeC !== frames) {
      series.sizeT = frames;
      series.sizeZ = 1;
      series.sizeC = 1;
      series.order = "TZC";
    }
    const hints = displayHints(page0, {
      channels: dims.channels,
    } as RawPixelFrame);
    const rgb =
      dims.channels === 3 || (frameSource.kind === "page" && hints.rgb);
    return new TiffVideoBackend({
      filename,
      file,
      page0,
      series,
      format,
      frames,
      frameDims: dims,
      frameSource,
      rgb,
      invert: page0.photometric === 0,
      fps: options.fps ?? series.fps,
      options,
    });
  }

  /** Number of frames. */
  get numFrames(): number {
    return this.shape[0];
  }

  /**
   * The intensity window `[min, max]` that {@link getFrame} maps to 0..255.
   * An explicitly set range wins; uint8 data defaults to `[0, 255]` (pixels
   * unchanged); deeper data uses an automatic range estimated ONCE from a few
   * sampled frames (first, middle, last) on the first read, so frames do not
   * flicker. `null` until that estimate exists (see
   * {@link getDisplayRange}). Assign `null` to go back to the automatic range.
   */
  get displayRange(): DisplayRange | null {
    if (this.explicitRange) return [...this.explicitRange];
    if (this.dtype === "uint8") return [0, 255];
    return this.autoRange ? [...this.autoRange] : null;
  }

  set displayRange(range: DisplayRange | null) {
    if (range && !(Number.isFinite(range[0]) && Number.isFinite(range[1]))) {
      throw new Error("displayRange must be two finite numbers [min, max].");
    }
    this.explicitRange = range ? [range[0], range[1]] : null;
    this.rangeGen++;
    this.rgbaCache.clear();
  }

  /** The display range in effect, computing the automatic one if needed. */
  async getDisplayRange(): Promise<DisplayRange> {
    const current = this.displayRange;
    if (current) return current;
    return [...(await this.computeAutoDisplayRange())];
  }

  /**
   * Estimate (once) the automatic display range: the min/max of finite values
   * over the first, middle and last frames, skipping any that cannot be read;
   * when none of them has a value, of the first leading frame that does.
   * Failing that the result is `[0, 1]` and is NOT kept, so it is estimated
   * again next time.
   */
  computeAutoDisplayRange(): Promise<DisplayRange> {
    if (this.autoRange) return Promise.resolve(this.autoRange);
    if (!this.autoRangePromise) {
      const p = (async (): Promise<DisplayRange> => {
        const n = this.numFrames;
        const picks = [...new Set([0, Math.floor((n - 1) / 2), n - 1])].filter(
          (i) => i >= 0 && i < n,
        );
        let lo = Infinity;
        let hi = -Infinity;
        const sample = async (i: number): Promise<void> => {
          let raw: RawPixelFrame | null;
          try {
            raw = await this.readRaw(i);
          } catch (err) {
            // One bad frame must not stop the others from being shown. (HWT /
            // CHWT frames all come from the same array: none can be read.)
            if (this.frameSource.kind === "gather") throw err;
            return;
          }
          if (!raw || Number.isNaN(raw.min)) return;
          lo = Math.min(lo, raw.min);
          hi = Math.max(hi, raw.max);
        };
        for (const i of picks) await sample(i);
        // None of those: the first frame that has values.
        for (let i = 0; i < Math.min(n, AUTO_RANGE_FRAMES); i++) {
          if (Number.isFinite(lo)) break;
          if (!picks.includes(i)) await sample(i);
        }
        // No samples: a placeholder, not an estimate (never cached).
        if (!Number.isFinite(lo)) return [0, 1];
        const range: DisplayRange = hi > lo ? [lo, hi] : [lo, lo + 1];
        if (!this.closed) this.autoRange = range;
        return range;
      })();
      this.autoRangePromise = p;
      const settle = () => {
        if (this.autoRangePromise === p && !this.autoRange) {
          this.autoRangePromise = null;
        }
      };
      p.then(settle, settle);
    }
    return this.autoRangePromise;
  }

  /**
   * Frame index of plane `(t, z, c)` of a hyperstack (see {@link series}).
   */
  planeIndex(t: number, z = 0, c = 0): number {
    const sizes: Record<string, number> = {
      T: this.series.sizeT,
      Z: this.series.sizeZ,
      C: this.series.sizeC,
    };
    const coords: Record<string, number> = { T: t, Z: z, C: c };
    let idx = 0;
    for (const a of this.series.order) idx = idx * sizes[a] + coords[a];
    return idx;
  }

  /** `(t, z, c)` of frame `frameIndex` (inverse of {@link planeIndex}). */
  planeCoords(frameIndex: number): { t: number; z: number; c: number } {
    const sizes: Record<string, number> = {
      T: this.series.sizeT,
      Z: this.series.sizeZ,
      C: this.series.sizeC,
    };
    const out: Record<string, number> = { T: 0, Z: 0, C: 0 };
    let rest = frameIndex;
    for (let i = this.series.order.length - 1; i >= 0; i--) {
      const a = this.series.order[i];
      out[a] = rest % sizes[a];
      rest = Math.floor(rest / sizes[a]);
    }
    return { t: out.T, z: out.Z, c: out.C };
  }

  async getFrame(
    frameIndex: number,
    opts?: GetFrameOptions,
  ): Promise<VideoFrame | null> {
    if (frameIndex < 0 || frameIndex >= this.numFrames || this.closed) {
      return null;
    }
    if (opts?.signal?.aborted) return null;
    this.share?.touch();
    if (opts?.prefetch !== false && !opts?.scrub)
      this.triggerPrefetch(frameIndex);
    const cached = this.rgbaCache.get(frameIndex);
    if (cached) return cached;
    // The decode is shared with other callers of this frame, so it ignores
    // this caller's signal; the signal is checked once it settles.
    const raw = await this.readRaw(frameIndex);
    if (!raw || opts?.signal?.aborted || this.closed) return null;
    let img: ImageData | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const gen = this.rangeGen;
      const range = await this.getDisplayRange();
      const rgba = rawToRgba(raw, range, {
        rgb: this.rgb,
        invert: this.invert,
      });
      img = await makeImageData(rgba, raw.width, raw.height);
      if (this.closed || opts?.signal?.aborted) return null;
      // `displayRange` was assigned while mapping: map again with the new one.
      if (gen !== this.rangeGen) continue;
      // Cache only frames mapped with a settled range (not the placeholder
      // used before an automatic range exists).
      if (this.displayRange) this.rgbaCache.set(frameIndex, img);
      return img;
    }
    return img;
  }

  /**
   * Frame `frameIndex` in native units (palette images as 8-bit RGB). `null`
   * past the last frame or when aborted. The returned pixels are a copy that
   * the caller owns and may modify.
   */
  async getRawFrame(
    frameIndex: number,
    opts?: GetRawFrameOptions,
  ): Promise<RawPixelFrame | null> {
    if (frameIndex < 0 || frameIndex >= this.numFrames || this.closed) {
      return null;
    }
    if (opts?.signal?.aborted) return null;
    this.share?.touch();
    if (opts?.prefetch === true) this.triggerPrefetch(frameIndex);
    // Shared decode: the signal is checked once it settles (see getFrame).
    const raw = await this.readRaw(frameIndex);
    if (!raw || opts?.signal?.aborted || this.closed) return null;
    // A copy: the decoded frame stays in the cache, shared with getFrame, the
    // automatic display range and other callers.
    return { ...raw, data: raw.data.slice() };
  }

  /** Cheap liveness probe: resolves page 0's tags (no pixel decode). */
  async probeFirstFrame(): Promise<boolean> {
    try {
      return (await this.file.page(this.series.pageStart)) !== null;
    } catch {
      return false;
    }
  }

  /**
   * Drop the decoded frames (native and display tiers, and a whole-stack
   * array kept for HWT/CHWT layouts), keeping the open source, the parsed
   * page index and the display range (see {@link VideoBackend.clearCache}).
   * Read-ahead stops; decodes already in flight still land in the cache.
   * Frames returned earlier stay usable (`ImageData` is never closed).
   */
  clearCache(): void {
    if (this.closed) return;
    this.prefetchGen++;
    this.rawCache.clear();
    this.rgbaCache.clear();
    this.dropFullArray();
  }

  /**
   * Change `cacheBytes` and/or `prefetchAhead` (see
   * {@link VideoBackend.setCacheOptions}); other options are ignored. A
   * smaller budget evicts the least recently used frames at once (and a kept
   * whole-stack array that no longer fits); `prefetchAhead` applies from the
   * next `getFrame`.
   */
  setCacheOptions(options: VideoCacheOptions): void {
    checkCacheOptions(options);
    if (options.prefetchAhead !== undefined) {
      this.prefetchAhead = frameCount(options.prefetchAhead);
    }
    if (options.cacheBytes !== undefined) {
      const budget = options.cacheBytes;
      this.rawCache.setMaxBytes(budget);
      this.rgbaCache.setMaxBytes(Math.min(RGBA_CACHE_BYTES, budget));
      this.fullArrayBudget = fullArrayBudget(budget);
      if (this.fullArrayBytes > this.fullArrayBudget) this.dropFullArray();
    }
  }

  /** Forget the kept whole-stack array (a decode in flight keeps running). */
  private dropFullArray(): void {
    this.fullArray = null;
    this.share?.remove(this.fullArrayBytes);
    this.fullArrayBytes = 0;
  }

  /**
   * Evict for the shared budget: display frames first, then native frames,
   * least recently used first, then a kept whole-stack array. `ImageData`
   * and raw frames are never closed, so frames returned earlier stay usable.
   */
  private evictForBudget(bytes: number): number {
    let freed = 0;
    while (freed < bytes && this.rgbaCache.size > 0) {
      freed += this.rgbaCache.evictOldest();
    }
    while (freed < bytes && this.rawCache.size > 0) {
      freed += this.rawCache.evictOldest();
    }
    if (freed < bytes && this.fullArrayBytes > 0) {
      freed += this.fullArrayBytes;
      this.dropFullArray();
    }
    return freed;
  }

  /**
   * Release the source. Reads still in flight resolve `null` (like the
   * worker MP4 backend's pending reads) and cache nothing; later reads return
   * `null`.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.prefetchGen++;
    this.rawCache.clear();
    this.rgbaCache.clear();
    this.inflight.clear();
    this.fullArray = null;
    this.share?.leave();
    this.file.close();
  }

  // ---------------------------------------------------------------------------
  // Frame assembly
  // ---------------------------------------------------------------------------

  /**
   * Read (or reuse) frame `i` in native units. The decode is shared by every
   * caller of frame `i` (demand reads, prefetch, the auto display range), so
   * it takes no abort signal: callers check their own once it settles.
   * Resolves `null` when the backend is closed before it finishes.
   */
  private readRaw(i: number): Promise<RawPixelFrame | null> {
    if (this.closed) return Promise.resolve(null);
    const cached = this.rawCache.get(i);
    if (cached) return Promise.resolve(cached);
    const existing = this.inflight.get(i);
    if (existing) return existing;
    const p = (async () => {
      try {
        const raw = await this.assemble(i);
        if (this.closed) return null;
        if (raw) this.rawCache.set(i, raw);
        return raw;
      } catch (err) {
        // Reads cut off by close() (the source rejects) are not errors.
        if (this.closed) return null;
        throw err;
      } finally {
        this.inflight.delete(i);
      }
    })();
    this.inflight.set(i, p);
    return p;
  }

  private async assemble(i: number): Promise<RawPixelFrame | null> {
    const { height, width } = this.frameDims;
    // Values per pixel as stored (a palette image stores one index).
    const channels = this.page0.photometric === 3 ? 1 : this.frameDims.channels;
    const src = this.frameSource;
    if (src.kind === "page") {
      const index = this.series.pageStart + i;
      const tp = await this.file.page(index);
      if (!tp) return this.endOfFile();
      const p0 = this.page0;
      if (
        tp.width !== p0.width ||
        tp.height !== p0.height ||
        tp.samplesPerPixel !== p0.samplesPerPixel ||
        tp.dtype !== p0.dtype
      ) {
        throw new TiffFormatError(
          `"${this.filename}" page ${index} (${tp.width} x ${tp.height}, ` +
            `${tp.samplesPerPixel} x ${tp.dtype}) differs from page ` +
            `${p0.index} (${p0.width} x ${p0.height}, ${p0.samplesPerPixel} x ` +
            `${p0.dtype}), so it is not frame ${i} of this video (a ` +
            "thumbnail or another image series?).",
        );
      }
      const page = await this.file.decodePage(tp);
      if (!page) return null;
      return decodedPageToRaw(page, p0);
    }
    if (src.kind === "slab") {
      const pageElems =
        this.page0.width * this.page0.height * this.page0.samplesPerPixel;
      const start = i * src.elems;
      const end = start + src.elems;
      const out = allocPixels(this.page0.dtype, src.elems);
      for (let p = Math.floor(start / pageElems); p * pageElems < end; p++) {
        const page = await this.readArrayPage(p);
        if (!page) return this.endOfFile();
        const pStart = p * pageElems;
        const from = Math.max(start, pStart);
        const to = Math.min(end, pStart + pageElems);
        out.set(
          page.subarray(from - pStart, to - pStart) as never,
          from - start,
        );
      }
      return this.arrayFrame(out);
    }
    // gather: HWT / CHWT
    const full = await this.getFullArray();
    if (!full) return null;
    const T = this.numFrames;
    const out = allocPixels(this.page0.dtype, height * width * channels);
    if (this.format === "HWT") {
      for (let p = 0, s = i; p < height * width; p++, s += T) out[p] = full[s];
    } else {
      const plane = height * width;
      for (let c = 0; c < channels; c++) {
        for (let p = 0; p < plane; p++) {
          out[p * channels + c] = full[(c * plane + p) * T + i];
        }
      }
    }
    return this.arrayFrame(out);
  }

  /**
   * A page that the metadata (or a saved shape) counts is not in the file:
   * shorten the video to the frames that are. Frames past the end read `null`.
   */
  private async endOfFile(): Promise<null> {
    const { series, frameSource } = this;
    // Cheap: the failed lookup has walked to the last page.
    const pages = (await this.file.pageCount()) - series.pageStart;
    const pageElems =
      this.page0.width * this.page0.height * this.page0.samplesPerPixel;
    const frames =
      frameSource.kind === "slab"
        ? Math.floor((pages * pageElems) / frameSource.elems)
        : pages;
    if (frames < this.shape[0]) {
      this.shape[0] = frames;
      series.pageCount = pages;
      series.sizeT = frames;
      series.sizeZ = 1;
      series.sizeC = 1;
      series.order = "TZC";
    }
    return null;
  }

  /** A frame cut out of the series array (slab / gather) as a raw frame. */
  private arrayFrame(data: PixelTypedArray): RawPixelFrame {
    const { height, width, channels } = this.frameDims;
    const { colormap, photometric, bitsPerSample, dtype } = this.page0;
    if (photometric === 3 && colormap) {
      const rgb = expandPalette(
        data,
        width * height,
        1,
        colormap,
        bitsPerSample,
      );
      return makeRawFrame(rgb, width, height, 3, "uint8");
    }
    return makeRawFrame(data, width, height, channels, dtype);
  }

  /** Values of the series' page `k` in the order of the series array. */
  private async readArrayPage(k: number): Promise<PixelTypedArray | null> {
    const page = await this.file.readPage(this.series.pageStart + k);
    if (!page || !this.series.planesFirst) return page?.data ?? null;
    // Decoded pages are interleaved: put their planes back one after another.
    const { data, samples, dtype } = page;
    const plane = page.width * page.height;
    const out = allocPixels(dtype, data.length);
    for (let s = 0; s < samples; s++) {
      for (let p = 0; p < plane; p++)
        out[s * plane + p] = data[p * samples + s];
    }
    return out;
  }

  /** Decode the whole series once (HWT/CHWT); kept when within budget. */
  private getFullArray(): Promise<PixelTypedArray | null> {
    if (this.fullArray) return this.fullArray;
    const p = (async () => {
      const pageElems =
        this.page0.width * this.page0.height * this.page0.samplesPerPixel;
      const n = this.series.pageCount;
      const out = allocPixels(this.page0.dtype, n * pageElems);
      for (let k = 0; k < n; k++) {
        const page = await this.readArrayPage(k);
        if (!page) {
          throw new TiffFormatError(
            `"${this.filename}" ends before page ${this.series.pageStart + k}.`,
          );
        }
        out.set(page as never, k * pageElems);
      }
      return out;
    })();
    this.fullArray = p;
    // Only forget this decode: a clearCache() may have started another.
    p.then(
      (arr) => {
        if (this.fullArray !== p) return;
        if (!arr || arr.byteLength > this.fullArrayBudget) this.dropFullArray();
        else {
          this.fullArrayBytes = arr.byteLength;
          this.share?.add(arr.byteLength);
        }
      },
      () => {
        if (this.fullArray === p) this.dropFullArray();
      },
    );
    return p;
  }

  /** Decode the next frame(s) in the direction of travel (fire-and-forget). */
  private triggerPrefetch(frameIndex: number): void {
    const dir =
      this.lastIndex === null || frameIndex >= this.lastIndex ? 1 : -1;
    this.lastIndex = frameIndex;
    if (this.prefetchAhead === 0 || this.frameSource.kind === "gather") return;
    const gen = ++this.prefetchGen;
    const targets: number[] = [];
    for (let k = 1; k <= this.prefetchAhead; k++) {
      const t = frameIndex + dir * k;
      if (t >= 0 && t < this.numFrames && !this.rawCache.has(t))
        targets.push(t);
    }
    if (targets.length === 0) return;
    this.lastPrefetch = (async () => {
      // Let the demand read go first.
      await new Promise((r) => setTimeout(r, 0));
      for (const t of targets) {
        if (gen !== this.prefetchGen || this.closed) return;
        try {
          await this.readRaw(t);
        } catch {
          // A demand read of this frame will surface the error.
        }
      }
    })();
  }
}
