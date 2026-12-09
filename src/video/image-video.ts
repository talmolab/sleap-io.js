// src/video/image-video.ts
//
// `ImageVideoBackend` — decoder for image-sequence videos, where `filename` is a
// LIST of image paths (one image per frame). Port of Python sleap-io's
// `ImageVideo` (`sleap_io/io/video_reading.py`).
//
// Bytes for each frame are obtained through an injected `ImageBytesReader`
// (`image-source.ts`) — the browser sandbox can't read disk paths, and even on
// desktop the reader is environment-specific (Tauri `plugin-fs`, Node `fs`).
// Decoding reuses the shared `decodeEncoded` (`image-decode.ts`), which works in
// both a browser (`createImageBitmap`) and Node (`skia-canvas`) for
// PNG/JPEG/BMP/…, and the built-in TIFF reader for TIFF files (which also gives
// native-depth pixels via `getRawFrame` and a stable `displayRange` for 16-bit
// / float sequences).
//
// Instead of paths + a reader, `files` (`File[]`/`Blob[]`, e.g. a dropped list
// in a browser) can be given; the images among them, sorted by name, are then
// the frames.

import type {
  GetFrameOptions,
  GetRawFrameOptions,
  PixelDtype,
  RawPixelFrame,
  VideoBackend,
  VideoCacheOptions,
  VideoFrame,
} from "./backend.js";
import { checkCacheOptions, frameCount } from "./frame-cache.js";
import {
  type FrameCacheBudget,
  type FrameCacheShare,
  leaveOnFailure,
  reportTo,
} from "./frame-cache-budget.js";
import { decodeEncoded } from "./image-decode.js";
import { getImageBytesReader, type ImageBytesReader } from "./image-source.js";
import { LruCache } from "./lru-cache.js";
import { detectGrayscale } from "../transform/frame.js";
import { isTiffBytes } from "./tiff/tiff-file.js";
import { decodeTiffImage } from "./tiff/decode-image.js";
import {
  type DisplayRange,
  imageDataToRawFrame,
  makeImageData,
  rawToRgba,
} from "./raw-frame.js";

/**
 * Image-sequence frame extensions (parity with Python `ImageVideo.EXTS`): one
 * image per frame. PNG/JPEG/BMP decode in both a browser (`createImageBitmap`)
 * and Node (`skia-canvas`); TIFF decodes everywhere with the built-in TIFF
 * reader.
 */
export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "tif", "tiff", "bmp"];

/**
 * Order of the frames of a `File[]` image sequence:
 *
 * - `"name"` (default): by file name, character by character, as Python
 *   sleap-io orders the images of a folder (`img1`, `img10`, `img2`). Labels
 *   refer to frames by index, so a folder labeled there must come in the same
 *   order here.
 * - `"natural"`: by file name with numbers compared as numbers (`img1`,
 *   `img2`, `img10`).
 * - `"given"`: the order of the list.
 */
export type ImageFileOrder = "name" | "natural" | "given";

/** `"en"` so that the order does not depend on the user's locale. */
const naturalOrder = new Intl.Collator("en", {
  numeric: true,
  sensitivity: "base",
});

/**
 * The image files among `files`, as the frames of an image sequence. A browser
 * hands over picked or dropped files in arbitrary order, along with any others
 * in the folder, so files without an image extension ({@link IMAGE_EXTENSIONS})
 * and hidden files are dropped, and the rest sorted (by path within the picked
 * folder, when there is one). A list in which no file has an image extension,
 * or with nameless `Blob`s, is returned as it is: there is nothing to go by.
 */
export function selectImageFiles(
  files: Blob[],
  order: ImageFileOrder = "name",
): Blob[] {
  const named = files as File[];
  if (!named.every((f) => f.name)) return [...files];
  const images = named.filter(({ name }) => {
    const dot = name.lastIndexOf(".");
    return (
      dot > 0 &&
      !name.startsWith(".") &&
      IMAGE_EXTENSIONS.includes(name.slice(dot + 1).toLowerCase())
    );
  });
  if (images.length === 0) return [...files];
  if (order === "given") return images;
  return images
    .map((file) => ({ file, key: file.webkitRelativePath || file.name }))
    .sort(
      (a, b) =>
        (order === "natural" ? naturalOrder.compare(a.key, b.key) : 0) ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    )
    .map(({ file }) => file);
}

export interface ImageVideoOptions {
  /**
   * Image paths, one per frame (used as names when `files` is given; defaults
   * to the `File` names, or `image_<i>` for a nameless `Blob`).
   */
  filename?: string[];
  /**
   * The image files themselves (`File[]` / `Blob[]`), so that no reader is
   * needed. Alone, they are filtered to images and sorted by name (see
   * {@link selectImageFiles} and `fileOrder`); with `filename`, frame i is
   * `files[i]`, as given.
   */
  files?: Blob[];
  /** Order of `files` given without `filename` (default `"name"`). */
  fileOrder?: ImageFileOrder;
  /** Byte reader; defaults to the globally-injected reader (`image-source`). */
  reader?: ImageBytesReader;
  /**
   * Optional `[frames, H, W, C]` from `.slp` metadata. When given, H/W/C are
   * trusted (frame count is always `filename.length`) and the first frame is
   * not decoded up front.
   */
  shape?: [number, number, number, number];
  /** Byte budget for the raw-bytes cache tier (default 128 MB). */
  bytesCacheBytes?: number;
  /** Byte budget for the decoded-frame cache tier (default 64 MB). */
  decodedCacheBytes?: number;
  /** Max concurrent prefetch reads (default 6). */
  prefetchConcurrency?: number;
  /** Frames to read ahead in the direction of travel (default 8; 0 disables). */
  prefetchAhead?: number;
  /** Frames to read behind the direction of travel (default 2). */
  prefetchBehind?: number;
  /**
   * Display range for TIFF frames deeper than 8 bits (see
   * {@link ImageVideoBackend.displayRange}).
   */
  displayRange?: DisplayRange;
  /** Memory budget shared with other backends' frame caches. */
  cacheBudget?: FrameCacheBudget;
}

/**
 * Indices to prefetch around `current`, biased ahead in the direction of travel
 * (`current` vs the previous index `last`). Reading is the dominant cost, so we
 * read ahead where the user is most likely to go next, plus a couple behind for
 * back-stepping. Clamped to `[0, length)` and excludes `current`. Pure.
 */
export function computePrefetchWindow(
  current: number,
  last: number | null,
  length: number,
  ahead: number,
  behind: number,
): number[] {
  const dir = last === null || current >= last ? 1 : -1;
  const out: number[] = [];
  for (let k = 1; k <= ahead; k++) out.push(current + dir * k);
  for (let k = 1; k <= behind; k++) out.push(current - dir * k);
  return out.filter((i) => i >= 0 && i < length && i !== current);
}

/**
 * Default byte budgets for the two cache tiers. Bytes (encoded jpgs, ~106 KB
 * each) are cached generously because they are cheap and caching them kills the
 * dominant cost — the network read. Decoded frames (~5 MB each, RGBA) are 50×
 * larger, so the decoded tier is smaller; re-decoding from a cached jpg is ~4 ms.
 */
const DEFAULT_BYTES_CACHE = 128 * 1024 * 1024;
const DEFAULT_DECODED_CACHE = 64 * 1024 * 1024;
const DEFAULT_PREFETCH_CONCURRENCY = 6;
const DEFAULT_PREFETCH_AHEAD = 8;
const DEFAULT_PREFETCH_BEHIND = 2;
/** Leading frames searched for a readable one to base the display range on. */
const AUTO_RANGE_FRAMES = 16;

export class ImageVideoBackend implements VideoBackend {
  filename: string[];
  shape: [number, number, number, number];
  private reader: ImageBytesReader | null;
  private files: Blob[] | null;
  private _dtype: PixelDtype | undefined;
  private explicitRange: DisplayRange | null = null;
  private autoRange: DisplayRange | null = null;
  private autoRangePromise: Promise<DisplayRange> | null = null;
  /** Bumped by the `displayRange` setter (frames decoded before are stale). */
  private rangeGen = 0;
  // Two-tier cache: a large tier of raw encoded bytes (kills the network read on
  // revisit/prefetch) and a small tier of decoded frames (kills the re-decode).
  private bytesCache: LruCache<number, Uint8Array>;
  private decodedCache: LruCache<number, ImageData>;
  // In-flight byte reads, so a getFrame and a prefetch of the same frame share
  // one read instead of racing.
  private inflight = new Map<number, Promise<Uint8Array>>();
  private prefetchConcurrency: number;
  private prefetchAhead: number;
  private prefetchBehind: number;
  private lastIndex: number | null = null;
  // Bumped each time a new prefetch window is issued; in-flight prefetch workers
  // stop pulling new frames once superseded (e.g. the user jumps away).
  private prefetchGen = 0;
  /**
   * The in-flight auto-prefetch promise from the most recent `getFrame`. Resolves
   * when that window finishes (or is superseded). Exposed for coordination/tests;
   * callers normally ignore it.
   */
  lastPrefetch: Promise<void> = Promise.resolve();
  /** This backend's part of a shared {@link FrameCacheBudget}, if any. */
  private share: FrameCacheShare | null;

  private constructor(
    filename: string[],
    reader: ImageBytesReader | null,
    files: Blob[] | null,
    shape: [number, number, number, number],
    cfg: {
      bytesCacheBytes: number;
      decodedCacheBytes: number;
      prefetchConcurrency: number;
      prefetchAhead: number;
      prefetchBehind: number;
      cacheBudget?: FrameCacheBudget;
    },
  ) {
    this.filename = filename;
    this.reader = reader;
    this.files = files;
    this.shape = shape;
    this.share =
      cfg.cacheBudget?.join({
        evictForBudget: (bytes) => this.evictForBudget(bytes),
      }) ?? null;
    const report = reportTo(() => this.share);
    this.bytesCache = new LruCache(
      cfg.bytesCacheBytes,
      (b) => b.byteLength,
      report,
    );
    this.decodedCache = new LruCache(
      cfg.decodedCacheBytes,
      (f) => f.data.byteLength,
      report,
    );
    this.prefetchConcurrency = cfg.prefetchConcurrency;
    this.prefetchAhead = cfg.prefetchAhead;
    this.prefetchBehind = cfg.prefetchBehind;
  }

  /**
   * Build a backend, inferring `shape` by decoding `filename[0]` once (cached)
   * when no `shape` is supplied — parity with Python `VideoBackend.img_shape`
   * (`read_test_frame` -> `_read_frame(0)`; index 0, not "first available").
   */
  static async create(opts: ImageVideoOptions): Promise<ImageVideoBackend> {
    const files =
      opts.files && !opts.filename
        ? selectImageFiles(opts.files, opts.fileOrder)
        : (opts.files ?? null);
    const reader = files ? null : (opts.reader ?? getImageBytesReader());
    if (!files && !reader) {
      throw new Error(
        "ImageVideoBackend requires an image-bytes reader, but none is " +
          "injected. On desktop/Node a default is registered; in the browser " +
          "pass the files (`files: File[]`) or supply a reader via " +
          "setImageBytesReader().",
      );
    }
    const filename =
      opts.filename ??
      (files ?? []).map((f, i) => (f as File).name || `image_${i}`);
    if (files && files.length !== filename.length) {
      throw new Error(
        `ImageVideoBackend got ${files.length} files but ${filename.length} filenames.`,
      );
    }
    const frames = filename.length;
    let height = 0;
    let width = 0;
    let channels = 0;
    let seedBytes: Uint8Array | undefined;

    if (opts.shape) {
      [, height, width, channels] = opts.shape;
    } else if (frames > 0) {
      seedBytes = files
        ? new Uint8Array(await files[0].arrayBuffer())
        : await reader!(filename[0]);
    }

    const be = new ImageVideoBackend(
      filename,
      reader,
      files,
      [frames, height, width, channels],
      {
        bytesCacheBytes: opts.bytesCacheBytes ?? DEFAULT_BYTES_CACHE,
        decodedCacheBytes: opts.decodedCacheBytes ?? DEFAULT_DECODED_CACHE,
        prefetchConcurrency:
          opts.prefetchConcurrency ?? DEFAULT_PREFETCH_CONCURRENCY,
        prefetchAhead: opts.prefetchAhead ?? DEFAULT_PREFETCH_AHEAD,
        prefetchBehind: opts.prefetchBehind ?? DEFAULT_PREFETCH_BEHIND,
        cacheBudget: opts.cacheBudget,
      },
    );
    if (opts.displayRange) be.explicitRange = [...opts.displayRange];
    // Seed the cache with frame 0 (decoded up front when no shape was given).
    if (seedBytes) {
      be.bytesCache.set(0, seedBytes);
      const seedFrame = await leaveOnFailure(
        be.share,
        be.decodeFrame(0, seedBytes),
      );
      be.decodedCache.set(0, seedFrame);
      be.shape = [
        frames,
        seedFrame.height,
        seedFrame.width,
        detectGrayscale(seedFrame) ? 1 : 3,
      ];
    }
    return be;
  }

  /**
   * Native sample type: `"uint8"` for PNG/JPEG/BMP, or the TIFF's own type
   * (e.g. `"uint16"`). Known once a frame has been read (frame 0 is read at
   * construction unless a `shape` was given).
   */
  get dtype(): PixelDtype | undefined {
    return this._dtype;
  }

  /**
   * Display range for TIFF frames deeper than 8 bits: `[min, max]` mapped to
   * 0..255, the same for every frame (no flicker). Defaults to the min/max
   * of the first frame that can be read and is not blank; assign a range to
   * override, or `null` to go back to the default. 8-bit images are shown as stored unless a range is set.
   */
  get displayRange(): DisplayRange | null {
    if (this.explicitRange) return [...this.explicitRange];
    if (this._dtype === "uint8") return [0, 255];
    return this.autoRange ? [...this.autoRange] : null;
  }

  set displayRange(range: DisplayRange | null) {
    this.explicitRange = range ? [range[0], range[1]] : null;
    this.rangeGen++;
    this.decodedCache.clear();
  }

  /** Decode frame bytes: TIFF via the built-in reader, else `decodeEncoded`. */
  private async decodeFrame(
    frameIndex: number,
    bytes: Uint8Array,
  ): Promise<ImageData> {
    if (!isTiffBytes(bytes)) {
      this._dtype ??= "uint8";
      const img = await decodeEncoded(bytes);
      if (this.explicitRange) {
        const raw = imageDataToRawFrame(img, 4);
        const rgba = rawToRgba(raw, this.explicitRange, { rgb: true });
        return makeImageData(rgba, img.width, img.height);
      }
      return img;
    }
    const { raw, hints } = await decodeTiffImage(bytes);
    this._dtype ??= raw.dtype;
    let range = this.explicitRange;
    if (!range) {
      if (raw.dtype === "uint8") range = [0, 255];
      else range = await this.tiffAutoRange(frameIndex, raw);
    }
    return makeImageData(rawToRgba(raw, range, hints), raw.width, raw.height);
  }

  /** Display range of a deep TIFF sequence, estimated once. */
  private tiffAutoRange(
    frameIndex: number,
    raw: RawPixelFrame,
  ): Promise<DisplayRange> {
    if (this.autoRange) return Promise.resolve(this.autoRange);
    this.autoRangePromise ??= this.estimateRange(frameIndex, raw).then(
      (range) => {
        this.autoRange = range;
        // No frame had a value: a placeholder, estimated again next time.
        if (!range) this.autoRangePromise = null;
        return range ?? [0, 1];
      },
    );
    return this.autoRangePromise;
  }

  /**
   * Min/max of the first deep TIFF frame that can be read and is not blank
   * (one single value), else of the first blank one; null when no frame has a
   * finite value. Looks at the leading frames, then at `frameIndex` (already
   * decoded to `raw`).
   */
  private async estimateRange(
    frameIndex: number,
    raw: RawPixelFrame,
  ): Promise<DisplayRange | null> {
    const lead = Math.min(this.filename.length, AUTO_RANGE_FRAMES);
    const candidates = Array.from({ length: lead }, (_, i) => i);
    if (frameIndex >= lead) candidates.push(frameIndex);
    let blank: DisplayRange | null = null;
    for (const i of candidates) {
      let frame = raw;
      if (i !== frameIndex) {
        try {
          const bytes = await this.startRead(i);
          if (!isTiffBytes(bytes)) continue;
          frame = (await decodeTiffImage(bytes)).raw;
        } catch {
          continue; // Reading this frame itself will surface the error.
        }
      }
      // 8-bit frames are shown as stored: their range says nothing here.
      if (frame.dtype === "uint8" || Number.isNaN(frame.min)) continue;
      if (frame.max > frame.min) return [frame.min, frame.max];
      blank ??= [frame.min, frame.min + 1];
    }
    return blank;
  }

  /**
   * Frame `frameIndex` in native units: a TIFF's own samples (e.g. uint16),
   * or 8-bit pixels for PNG/JPEG/BMP (1 channel when the video is
   * grayscale, else RGB). `null` past the last frame or when aborted.
   */
  async getRawFrame(
    frameIndex: number,
    opts?: GetRawFrameOptions,
  ): Promise<RawPixelFrame | null> {
    if (frameIndex < 0 || frameIndex >= this.filename.length) return null;
    if (opts?.signal?.aborted) return null;
    this.share?.touch();
    const bytes = await this.startRead(frameIndex);
    if (opts?.signal?.aborted) return null;
    if (isTiffBytes(bytes)) {
      const { raw } = await decodeTiffImage(bytes);
      this._dtype ??= raw.dtype;
      return raw;
    }
    this._dtype ??= "uint8";
    const img = await decodeEncoded(bytes);
    return imageDataToRawFrame(img, this.shape[3] === 1 ? 1 : 3);
  }

  async getFrame(
    frameIndex: number,
    opts?: GetFrameOptions,
  ): Promise<VideoFrame | null> {
    if (frameIndex < 0 || frameIndex >= this.filename.length) return null;
    this.share?.touch();
    // Kick off read-ahead before serving (so cache hits still prefetch ahead),
    // unless the caller opted out (e.g. while scrubbing, where read-ahead frames
    // are scrubbed past and just saturate I/O — slowing the requested frame).
    if (opts?.prefetch !== false) this.triggerPrefetch(frameIndex);
    const decoded = this.decodedCache.get(frameIndex);
    if (decoded) return decoded;
    const bytes = await this.startRead(frameIndex);
    let frame: ImageData | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const gen = this.rangeGen;
      frame = await this.decodeFrame(frameIndex, bytes);
      // `displayRange` was assigned while decoding: decode with the new one.
      if (gen !== this.rangeGen) continue;
      this.decodedCache.set(frameIndex, frame);
      return frame;
    }
    return frame;
  }

  /**
   * The image file's own encoded bytes for `frameIndex` (PNG, JPEG, ...), as
   * read from disk, without decoding them; `null` past the last frame. Used to
   * embed a frame verbatim when it is already in the stored format.
   */
  async getEncodedBytes(frameIndex: number): Promise<Uint8Array | null> {
    if (frameIndex < 0 || frameIndex >= this.filename.length) return null;
    return this.startRead(frameIndex);
  }

  /**
   * Read a frame's encoded bytes, serving from the bytes tier when present (no
   * network) and coalescing concurrent reads of the same frame via `inflight` so
   * a getFrame and a prefetch never read the same file twice.
   */
  private startRead(frameIndex: number): Promise<Uint8Array> {
    const cached = this.bytesCache.get(frameIndex);
    if (cached) return Promise.resolve(cached);
    const existing = this.inflight.get(frameIndex);
    if (existing) return existing;
    const p = (async () => {
      try {
        const bytes = this.files
          ? new Uint8Array(await this.files[frameIndex].arrayBuffer())
          : await this.reader!(this.filename[frameIndex]);
        this.bytesCache.set(frameIndex, bytes);
        return bytes;
      } finally {
        this.inflight.delete(frameIndex);
      }
    })();
    this.inflight.set(frameIndex, p);
    return p;
  }

  /**
   * Read a window of frames' bytes into the bytes tier, concurrency-capped, and
   * cancellable: a later prefetch (or a jump) bumps the generation so in-flight
   * workers stop pulling new frames. Resolves when this window finishes or is
   * superseded. Frames already cached or in flight are skipped.
   */
  prefetch(indices: number[]): Promise<void> {
    const gen = ++this.prefetchGen;
    const queue = [...new Set(indices)].filter(
      (i) => i >= 0 && i < this.filename.length && !this.bytesCache.has(i),
    );
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < queue.length && gen === this.prefetchGen) {
        const i = queue[next++];
        if (this.bytesCache.has(i)) continue;
        try {
          await this.startRead(i);
        } catch {
          // Leave uncached; a real getFrame for this index will surface the error.
        }
      }
    };
    const n = Math.min(this.prefetchConcurrency, queue.length);
    return Promise.all(Array.from({ length: n }, () => worker())).then(
      () => undefined,
    );
  }

  /** Compute and launch the read-ahead window for `frameIndex` (fire-and-forget). */
  private triggerPrefetch(frameIndex: number): void {
    const window = computePrefetchWindow(
      frameIndex,
      this.lastIndex,
      this.filename.length,
      this.prefetchAhead,
      this.prefetchBehind,
    );
    this.lastIndex = frameIndex;
    this.lastPrefetch = this.prefetch(window);
  }

  /**
   * Cheap liveness probe: attempt to read frame 0's ENCODED bytes (no decode),
   * serving from / seeding the bytes cache. Resolves `true` when the read
   * succeeds, `false` when it throws (missing file, unreadable path, injected
   * reader that rejects). Never throws.
   *
   * When {@link create} is given a `shape` it skips the up-front frame-0 decode,
   * so the returned backend can look healthy while pointing at media that isn't
   * there (issue #213). This lets the SLP loader — or any consumer that opens a
   * backend from stored metadata — confirm the first frame is reachable and drop
   * the backend if not.
   */
  async probeFirstFrame(): Promise<boolean> {
    if (this.filename.length === 0) return false;
    try {
      await this.startRead(0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Drop both cache tiers (read bytes and decoded frames), keeping the file
   * list and reader (see {@link VideoBackend.clearCache}). Read-ahead stops
   * starting new reads; reads already in flight still land in the bytes tier.
   * Frames returned earlier stay usable (`ImageData` is never closed).
   */
  clearCache(): void {
    this.prefetchGen++;
    this.bytesCache.clear();
    this.decodedCache.clear();
  }

  /**
   * Change `bytesCacheBytes`, `decodedCacheBytes`, `prefetchAhead` and/or
   * `prefetchBehind` (see {@link VideoBackend.setCacheOptions}); other
   * options are ignored. A smaller tier evicts its least recently used
   * entries at once; read-ahead sizes apply from the next `getFrame`.
   */
  setCacheOptions(options: VideoCacheOptions): void {
    checkCacheOptions(options);
    if (options.bytesCacheBytes !== undefined) {
      this.bytesCache.setMaxBytes(options.bytesCacheBytes);
    }
    if (options.decodedCacheBytes !== undefined) {
      this.decodedCache.setMaxBytes(options.decodedCacheBytes);
    }
    if (options.prefetchAhead !== undefined) {
      this.prefetchAhead = frameCount(options.prefetchAhead);
    }
    if (options.prefetchBehind !== undefined) {
      this.prefetchBehind = frameCount(options.prefetchBehind);
    }
  }

  /**
   * Evict for the shared budget: decoded frames first (rebuilt from the bytes
   * tier without a read), then read bytes, least recently used first.
   * `ImageData` is never closed, so frames returned earlier stay usable.
   */
  private evictForBudget(bytes: number): number {
    let freed = 0;
    while (freed < bytes && this.decodedCache.size > 0) {
      freed += this.decodedCache.evictOldest();
    }
    while (freed < bytes && this.bytesCache.size > 0) {
      freed += this.bytesCache.evictOldest();
    }
    return freed;
  }

  close(): void {
    this.bytesCache.clear();
    this.decodedCache.clear();
    this.inflight.clear();
    this.share?.leave();
  }
}
