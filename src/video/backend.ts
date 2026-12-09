import type { CropRect } from "../transform/points.js";
import type { Fill, RawFrame } from "../transform/frame.js";

export type VideoFrame = ImageData | ImageBitmap | Uint8Array | ArrayBuffer;

/** Per-call options for {@link VideoBackend.getFrame}. */
export interface GetFrameOptions {
  /**
   * When `false`, suppress this backend's read-ahead prefetch for this call.
   * Read-ahead helps sequential playback but is wasted (and saturates I/O) while
   * scrubbing, where the caller jumps past the prefetched frames. Backends with
   * no prefetch ignore it. Defaults to `true` (prefetch enabled).
   */
  prefetch?: boolean;
  /**
   * Optional cancellation signal. Backends that decode asynchronously (e.g. the
   * MP4 backend) bail early when it aborts; backends that don't ignore it.
   */
  signal?: AbortSignal;
  /**
   * Scrub mode: decode only what's needed to show THIS frame (keyframe→target),
   * skipping the forward read-ahead/lookahead window. During a seekbar drag the
   * lookahead frames are dragged past and never seen, so decoding them just slows
   * the frame the user is actually on. Backends without a lookahead ignore it.
   */
  scrub?: boolean;
  /**
   * Pinned read: never superseded. Backends that drop stale reads when a newer
   * one arrives (the mp4/AVI decoders keep only the newest read so scrubbing
   * stays responsive) neither cancel this read for a newer one nor let it
   * cancel older ones. For batch readers that need every frame, e.g. embedding
   * frames into a `.pkg.slp` while the app keeps showing other frames.
   */
  pinned?: boolean;
}

/**
 * Cache and read-ahead sizes of the backends, under the names their
 * constructors take. {@link VideoBackend.setCacheOptions} changes them on an
 * open backend; `createVideoBackend`, `loadVideo` and `loadSlp` forward them
 * (with a shared `FrameCacheBudget`) to the backends they build. Each backend uses the ones that apply to it and ignores the rest,
 * so one object can carry an application's settings for every kind of video.
 * Values must be finite and not negative; frame counts are rounded down.
 */
export interface VideoCacheOptions {
  /**
   * Decoded frames kept (`Mp4BoxVideoBackend`, `WorkerMp4BoxBackend`,
   * `MediaBunnyVideoBackend`, `AviVideoBackend`; default 120).
   */
  cacheSize?: number;
  /**
   * Frames decoded past the requested one on a cache miss
   * (`Mp4BoxVideoBackend`, `WorkerMp4BoxBackend`; default 60).
   */
  lookahead?: number;
  /** Bytes of read (still encoded) images kept (`ImageVideoBackend`; 128 MB). */
  bytesCacheBytes?: number;
  /** Bytes of decoded frames kept (`ImageVideoBackend`; 64 MB). */
  decodedCacheBytes?: number;
  /**
   * Frames read ahead in the direction of travel (`ImageVideoBackend`,
   * default 8; `TiffVideoBackend`, default 1; 0 disables).
   */
  prefetchAhead?: number;
  /** Frames read behind the direction of travel (`ImageVideoBackend`; 2). */
  prefetchBehind?: number;
  /** Bytes of decoded frames kept (`TiffVideoBackend`; 256 MB). */
  cacheBytes?: number;
}

/**
 * Native sample type of a backend's pixels (see {@link VideoBackend.dtype}).
 * Backends that only produce 8-bit frames (every codec-based backend) report
 * `"uint8"` or leave `dtype` unset.
 */
export type PixelDtype =
  | "uint8"
  | "uint16"
  | "int16"
  | "uint32"
  | "int32"
  | "int8"
  | "float32"
  | "float64";

/** Typed array matching a {@link PixelDtype}. */
export type PixelTypedArray =
  | Uint8Array
  | Uint16Array
  | Int16Array
  | Uint32Array
  | Int32Array
  | Int8Array
  | Float32Array
  | Float64Array;

/**
 * One frame's pixels in their native units, as returned by
 * {@link VideoBackend.getRawFrame}: channel-interleaved (row-major HWC, i.e.
 * `data[(y * width + x) * channels + c]`), never rescaled.
 */
export interface RawPixelFrame {
  /** Pixel values; a typed array matching `dtype`. */
  data: PixelTypedArray;
  width: number;
  height: number;
  /** Values per pixel (1 = grayscale, 3 = RGB, 4 = RGBA, ...). */
  channels: number;
  dtype: PixelDtype;
  /** Smallest finite value in `data` (NaN for an all-NaN float frame). */
  min: number;
  /** Largest finite value in `data` (NaN for an all-NaN float frame). */
  max: number;
}

/** Per-call options for {@link VideoBackend.getRawFrame}. */
export interface GetRawFrameOptions {
  /** Cancellation signal; an aborted read resolves to `null`. */
  signal?: AbortSignal;
  /** When `false`, skip the backend's read-ahead for this call. */
  prefetch?: boolean;
}

/**
 * A lazy, seekable byte source for a video file — the video counterpart of the
 * HDF5 streaming reader's range source. Lets a backend read only the byte ranges
 * it needs (the container index + the samples for the frames being viewed)
 * instead of materializing the whole file in memory.
 *
 * The canonical use is desktop (Tauri), where the WebView has no lazy disk-backed
 * `File` for a raw path: `readRange` is backed by a native `read_range` command
 * so a multi-GB video never has to be read whole into RAM. Structurally mirrors
 * the HDF5 `RangeSource` used by `readSlpStreaming`.
 */
export interface RangeSource {
  /** Total file size in bytes. */
  size: number;
  /** Read `[offset, offset + length)`; may return fewer bytes at EOF. */
  readRange: (offset: number, length: number) => Promise<Uint8Array>;
}

/**
 * True for a {@link RangeSource} — distinguishes it from a `string` URL / `File`
 * / `Blob`. A `Blob` also has a numeric `size`, so the `readRange` function is
 * the discriminator.
 */
export function isRangeSource(source: unknown): source is RangeSource {
  return (
    typeof source === "object" &&
    source !== null &&
    typeof (source as RangeSource).size === "number" &&
    typeof (source as RangeSource).readRange === "function"
  );
}

export interface VideoBackend {
  filename: string | string[];
  shape?: [number, number, number, number];
  fps?: number;
  dataset?: string | null;
  /**
   * Embedded-image (HDF5 / `pkg.slp`) backends: the source frame numbers that
   * have a stored image, in storage order. Left unset by continuous-video
   * backends (mp4 / seq / image-sequence), where every frame is decodable.
   */
  frameNumbers?: number[];
  /**
   * MP4/MOV backends: how many frames at the start of the file the container's
   * edit list hides (stored only as decode references for a clip cut between
   * keyframes, e.g. `ffmpeg -ss 1 -i in.mp4 -c copy out.mp4`). They are not
   * part of the frame index: frame 0 is the first frame actually shown, exactly
   * as in ffmpeg and Python sleap-io. sleap-io.js 0.5.17 and earlier DID count
   * them, so frame indices saved by those versions for this video are too high
   * by this many — callers can use it to migrate old labels. `0` or unset when
   * nothing is hidden. See issue #274.
   */
  hiddenLeadingFrames?: number;
  /**
   * Read frame `frameIndex`, from the backend's cache or by decoding it.
   *
   * **Lifetime of the returned frame.** Backends that cache decoded frames
   * return the cached object itself, so the caller must not close or modify
   * it. An `ImageBitmap` (the mp4, MediaBunny and AVI backends) stays open
   * until the caller's code next yields (an `await`, or returning to the event
   * loop), unless the caller itself calls {@link clearCache},
   * {@link setCacheOptions} or {@link close} on this backend before then.
   * After that, any call into the backend may close it, and so may another
   * video's read when they share a `FrameCacheBudget` (which spares only each
   * backend's most recently returned frame). Copy it (e.g. `drawImage` onto
   * your own canvas) before your next `await` if you need it longer.
   * `ImageData` frames (image sequences, TIFF) are never closed, only dropped
   * from the cache.
   */
  getFrame(
    frameIndex: number,
    opts?: GetFrameOptions,
  ): Promise<VideoFrame | null>;
  /**
   * Optional: native sample type of {@link getRawFrame}'s pixels (e.g.
   * `"uint16"` for a 16-bit TIFF stack). {@link getFrame} always returns 8-bit
   * frames; backends with deeper data map them to 8 bits for display.
   */
  readonly dtype?: PixelDtype;
  /**
   * Optional: one frame's pixels in native units (not rescaled to 8 bits),
   * channel-interleaved, with their min/max. `null` past the last frame or
   * when aborted. Implemented by backends whose source can hold more than 8
   * bits per sample (TIFF); wrappers forward it when they can do so correctly.
   */
  getRawFrame?(
    frameIndex: number,
    opts?: GetRawFrameOptions,
  ): Promise<RawPixelFrame | null>;
  getFrameTimes?(): Promise<number[] | null>;
  /**
   * Optional cheap liveness probe: resolve to `true` if the backend can read its
   * first frame's SOURCE bytes (no decode), else `false` (never throws). Used to
   * detect a backend built from stored metadata (an `ImageVideo` given a `shape`
   * skips the up-front decode) whose media is not actually reachable, so a
   * consumer can offer a locate/repair affordance instead of rendering blanks.
   * Backends that always read on `getFrame` (or verify at construction) may omit
   * this. See issue #213.
   */
  probeFirstFrame?(): Promise<boolean>;
  /**
   * Optional crop pushdown hook (Item 1 of JS issue #153, mirroring Python
   * `read_crop`, `video_reading.py:1647`).
   *
   * When a backend can read *only* the requested crop region directly from
   * storage — e.g. a raw rank-4 chunked HDF5 pixel array via an N-D hyperslab —
   * it implements this to return a `(y2-y1) x (x2-x1) x C` {@link RawFrame}
   * that is **byte-identical** to `cropFrame(fullFrame, crop, fill)` (same pad
   * value, same clamp arithmetic). Returning `null` signals "I cannot push this
   * down — fall back to a full decode + `cropFrame`". It must never throw for
   * out-of-bounds crops.
   *
   * Backends that store opaque encoded blobs (PNG/JPEG) or per-frame-indexed
   * rows (the embedded `pkg.slp` case) cannot spatially hyperslab a frame and
   * always return `null`. The JS port ships no raw rank-4 HDF5 video backend
   * today, so this is a no-op on every current fixture; the hook keeps the
   * architecture aligned with Python and leaves the fast path open.
   */
  readCrop?(
    frameIndex: number,
    crop: CropRect,
    fill: Fill,
  ): Promise<RawFrame | null>;
  /**
   * Embedded-image (pkg.slp) backends: return the RAW stored encoded bytes
   * (PNG/JPEG blob, or raw-pixel row) for source frame number `frameNumber`,
   * WITHOUT decoding — the JS analog of Python `HDF5Video.get_frame_raw_bytes`.
   * Returns null if this backend has no stored image for that frame or cannot
   * provide raw bytes. Continuous-video backends omit this method.
   */
  getFrameBuffer?(frameNumber: number): Promise<Uint8Array | null>;
  /** Encoded format of stored blobs ("png"|"jpg"|"jpeg"|raw). Embedded only. */
  readonly embeddedFormat?: string;
  /**
   * Channel order of stored blobs ("RGB"|"BGR"). Embedded only. A frame that
   * {@link getFrame} returns undecoded (encoded or raw pixel bytes, as outside
   * a browser) is in this order; decode it with this order to get RGB. A
   * decoded frame (`ImageBitmap` / `ImageData`) is always RGB already.
   */
  readonly embeddedChannelOrder?: string;
  /**
   * Deferred (lazyVideoMetadata) backends: fetch per-video metadata skipped at
   * load. Idempotent; callers await it before reading frameNumbers. No-op /
   * omitted when everything is already loaded.
   */
  ensureLoaded?(): Promise<void>;
  /**
   * Optional playback helper: proactively decode a run of frames AHEAD of
   * `fromFrame` into the backend's cache so sequential playback finds cache hits
   * instead of blocking on a decode. Fire-and-forget (returns immediately);
   * no-ops when the runway is already decoded or ahead-work is already in flight.
   * A demand {@link getFrame} always preempts it. Backends without an internal
   * decode cache (or that decode synchronously) omit this. See scrub-proxy v2.
   */
  decodeAhead?(fromFrame: number, opts?: GetFrameOptions): void;
  /**
   * Optional: the frame index of the keyframe at or before `frameIndex` — the
   * cheapest frame to show near it (a lone I-frame decode, no delta chain). The
   * scrub UI snaps to this during a fast drag so the preview keeps up. Backends
   * without keyframes (image sequences, where every frame is independent) omit
   * this. See scrub-proxy v2 keyframe-preview.
   */
  nearestKeyframe?(frameIndex: number): number;
  /**
   * Optional: release every decoded frame this backend caches (closing
   * `ImageBitmap`s) while keeping it open: the parsed index, decoder setup and
   * byte source stay, so the next {@link getFrame} decodes again. Use it to
   * free the memory of a video that is not being viewed without paying a
   * reopen when the user comes back to it. Frames returned earlier may be
   * closed (see {@link getFrame}). Read-ahead in flight is cancelled; a
   * demand read in flight still resolves to its frame, decoding it again if
   * this call closed it. Backends without a frame cache omit this; wrappers
   * forward it to the backend they wrap.
   */
  clearCache?(): void;
  /**
   * Optional: change cache and read-ahead sizes of an open backend. The
   * options that apply to this backend take effect at once (a smaller cache
   * evicts down to its new size, least recently used first; frames returned
   * earlier may be closed, see {@link getFrame}); the others, and options left
   * out, are ignored. Throws a `RangeError` for a negative or non-finite size.
   * Wrappers forward it to the backend they wrap.
   */
  setCacheOptions?(options: VideoCacheOptions): void;
  close(): void;
}
