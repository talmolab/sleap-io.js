import {
  type RangeSource,
  type VideoBackend,
  type VideoCacheOptions,
  isRangeSource,
} from "./backend.js";
import { checkCacheOptions } from "./frame-cache.js";
import type { FrameCacheBudget } from "./frame-cache-budget.js";
import { GrayscaleVideoBackend } from "./grayscale-backend.js";
import { Hdf5VideoBackend } from "./hdf5-video.js";
import { MediaVideoBackend } from "./media-video.js";
import { Mp4BoxVideoBackend } from "./mp4box-video.js";
import { MediaBunnyVideoBackend } from "./mediabunny-video.js";
import { AviVideoBackend } from "./avi-video.js";
import {
  ensureNativeH264Probe,
  isLibavDecoderConfigured,
} from "./libav-h264-decoder.js";
import { SeqVideoBackend } from "./seq-video.js";
import {
  IMAGE_EXTENSIONS,
  type ImageFileOrder,
  ImageVideoBackend,
} from "./image-video.js";
import { TiffVideoBackend } from "./tiff-video.js";
import { type TiffLayout, isTiffLayout } from "./tiff/series.js";
import { isTiffBytes } from "./tiff/tiff-file.js";
import type { DisplayRange } from "./raw-frame.js";
import { UnsupportedVideoFormatError } from "./errors.js";
import { openH5File } from "../codecs/slp/h5.js";
import { RemoteIOError, isUrl, redactUrl, resolveUrl } from "../io/remote.js";

export { UnsupportedVideoFormatError, UnsupportedTiffError } from "./errors.js";

/** Supported video backend identifiers for user selection. */
export type VideoBackendType = "mp4box" | "mediabunny" | "media" | "avi";

/**
 * File extensions that MediaBunny handles (non-MP4 formats). `ts` is MPEG-TS,
 * which MediaBunny demuxes (its typical H.264/H.265 payload is WebCodecs-decodable);
 * `.mpeg`/`.mpg` (MPEG program streams) and `.avi` are NOT here — MediaBunny has no
 * demuxer for them (see {@link UnsupportedVideoFormatError} and UNSUPPORTED_EXTENSIONS).
 */
const MEDIABUNNY_EXTENSIONS = ["webm", "mkv", "ogg", "mov", "ts"];

/**
 * Containers handled by {@link AviVideoBackend}: demuxed with web-demuxer
 * (ffmpeg-wasm), then decoded by the platform — H.264/H.265/VP8/VP9/AV1 via
 * WebCodecs, MJPEG via `ImageDecoder`. `.wmv` (ASF) demuxes here too, though its
 * usual WMV3/VC-1 payload is not WebCodecs-decodable and falls to the transcode
 * message (see {@link AviVideoBackend.initialize}).
 */
const AVI_EXTENSIONS = ["avi", "wmv"];

/**
 * File extensions no web video backend can decode. MPEG program streams have a
 * demuxer but an MPEG-1/2 payload WebCodecs can't decode, so we reject them up
 * front rather than fail opaquely mid-decode. (`.avi` is now handled by
 * {@link AviVideoBackend}.) Transcode to MP4 (H.264) as a workaround.
 */
const UNSUPPORTED_EXTENSIONS = ["mpeg", "mpg"];

// A single `.tif`/`.tiff` source (not a list) opens as a TiffVideoBackend
// instead of an image sequence (every page a frame, see TIFF_EXTENSIONS).
export { IMAGE_EXTENSIONS, type ImageFileOrder } from "./image-video.js";

/** Extensions a single source opens as a {@link TiffVideoBackend}. */
export const TIFF_EXTENSIONS = ["tif", "tiff"];

/** Lower-cased extension of a path/URL/filename (query and fragment stripped). */
function extensionOf(name: string): string {
  const path = name.split(/[?#]/)[0] ?? "";
  const base = path.split(/[\\/]/).pop() ?? "";
  return base.includes(".") ? (base.split(".").pop()?.toLowerCase() ?? "") : "";
}

/**
 * True if `source` denotes an image-sequence (ImageVideo): a LIST of image
 * paths, or a single non-TIFF image-extension filename. Used by the SLP
 * loader to classify a backend-creation failure. (A single TIFF is a
 * {@link TiffVideoBackend} video, not an image sequence.)
 */
export function isImageSource(source: string | string[]): boolean {
  if (Array.isArray(source)) return true;
  const ext = extensionOf(source);
  return IMAGE_EXTENSIONS.includes(ext) && !TIFF_EXTENSIONS.includes(ext);
}

/**
 * Every source {@link createVideoBackend} accepts: a path or URL, a list of
 * image paths, a `File`/`Blob`, a list of image `File`s/`Blob`s (an image
 * sequence), or a {@link RangeSource} (name it with
 * {@link CreateVideoBackendOptions.filename}).
 */
export type VideoSource =
  | string
  | string[]
  | File
  | Blob
  | File[]
  | Blob[]
  | RangeSource;

/**
 * Frame-cache settings {@link createVideoBackend} (and `loadVideo` /
 * `loadSlp`) hand to the backend they build: the sizes of
 * {@link VideoCacheOptions}, under the backends' own option names (each
 * backend takes the ones that apply to it), and a {@link FrameCacheBudget}
 * shared with other videos. Left out, every backend keeps its defaults.
 */
export interface VideoBackendCacheOptions extends VideoCacheOptions {
  /** Memory budget shared with other videos' frame caches. */
  cacheBudget?: FrameCacheBudget;
}

export interface CreateVideoBackendOptions extends VideoBackendCacheOptions {
  dataset?: string;
  embedded?: boolean;
  frameNumbers?: number[];
  frameSizes?: number[];
  /**
   * Embedded image format (`"png"`/`"jpg"`) for HDF5/`.slp` sources. For a
   * TIFF source a TIFF layout name here (`"multi_page"`, `"THW"`, ...) is
   * accepted too; prefer {@link tiffFormat}.
   */
  format?: string;
  /**
   * TIFF frame layout (Python `TiffVideo.format`) to use instead of
   * detecting it, e.g. the `format` of a saved `TiffVideo` entry.
   */
  tiffFormat?: TiffLayout;
  /**
   * Name of the source when it carries none (a {@link RangeSource}, or a
   * `Blob` without a name); its extension picks the backend. Without one, a
   * `RangeSource` is sniffed (TIFF, MP4/MOV, SEQ).
   */
  filename?: string;
  /**
   * Initial display range for sources deeper than 8 bits (TIFF); see
   * {@link TiffVideoBackend.displayRange}.
   */
  displayRange?: DisplayRange;
  /**
   * Frame order of a `File[]` image sequence (default `"name"`, as Python
   * sleap-io orders a folder; see {@link ImageFileOrder}). Files that are not
   * images are left out.
   */
  fileOrder?: ImageFileOrder;
  channelOrder?: string;
  shape?: [number, number, number, number];
  fps?: number;
  backend?: VideoBackendType;
  /**
   * Extra HTTP request headers (e.g. `{ Authorization: "Bearer …" }`) applied
   * to remote video byte fetches. Forwarded to {@link Mp4BoxVideoBackend} and
   * {@link MediaBunnyVideoBackend.fromUrl}. URL filenames are run through
   * {@link resolveUrl} (rejecting `s3://`/`az://`/`abfs://`).
   */
  headers?: Record<string, string>;
  /**
   * Whether to force (or autodetect) grayscale. Mirrors Python
   * `Video.from_filename(..., grayscale)`: `true` forces every frame to 1
   * channel, `false` forces the source's native channel count (never
   * collapses), `null` autodetects on the first frame read. Omitting this
   * option entirely (`undefined`) skips grayscale-wrapping altogether — the
   * returned backend reports whatever channel count it naturally decodes,
   * exactly as before this option existed.
   *
   * When set, the backend built below is wrapped in a
   * {@link GrayscaleVideoBackend}; see that class for the wrapping contract.
   */
  grayscale?: boolean | null;
}

/** Cache options for the mp4box backend. */
function mp4CacheOptions(o?: VideoBackendCacheOptions) {
  return {
    cacheSize: o?.cacheSize,
    lookahead: o?.lookahead,
    cacheBudget: o?.cacheBudget,
  };
}

/** Cache options for the MediaBunny and AVI backends. */
function bitmapCacheOptions(o?: VideoBackendCacheOptions) {
  return { cacheSize: o?.cacheSize, cacheBudget: o?.cacheBudget };
}

/** Cache options for {@link ImageVideoBackend}. */
function imageCacheOptions(o?: VideoBackendCacheOptions) {
  return {
    bytesCacheBytes: o?.bytesCacheBytes,
    decodedCacheBytes: o?.decodedCacheBytes,
    prefetchAhead: o?.prefetchAhead,
    prefetchBehind: o?.prefetchBehind,
    cacheBudget: o?.cacheBudget,
  };
}

/** Cache options for {@link TiffVideoBackend}. */
function tiffCacheOptions(o?: VideoBackendCacheOptions) {
  return {
    cacheBytes: o?.cacheBytes,
    prefetchAhead: o?.prefetchAhead,
    cacheBudget: o?.cacheBudget,
  };
}

/**
 * Build a {@link VideoBackend} for `source`, auto-selecting the concrete
 * backend by file extension/environment (see the branches below), then
 * optionally wrapping it in a {@link GrayscaleVideoBackend} when
 * `options.grayscale` is given (any value including `null` — `undefined`
 * skips wrapping).
 */
export async function createVideoBackend(
  source: VideoSource,
  options?: CreateVideoBackendOptions,
): Promise<VideoBackend> {
  if (options) checkCacheOptions(options);
  const backend = await createConcreteVideoBackend(source, options);
  if (options?.grayscale === undefined) return backend;
  return GrayscaleVideoBackend.wrap({
    inner: backend,
    grayscale: options.grayscale,
  });
}

/** The TIFF layout requested by `options`, if any. */
function requestedTiffLayout(
  options?: CreateVideoBackendOptions,
): TiffLayout | undefined {
  if (options?.tiffFormat) return options.tiffFormat;
  return isTiffLayout(options?.format) ? options.format : undefined;
}

/** Sniff a nameless {@link RangeSource}'s container from its first bytes. */
async function sniffExtension(source: RangeSource): Promise<string> {
  const head = await source.readRange(0, Math.min(16, source.size));
  if (isTiffBytes(head)) return "tif";
  if (
    head.length >= 8 &&
    head[4] === 0x66 && // "ftyp"
    head[5] === 0x74 &&
    head[6] === 0x79 &&
    head[7] === 0x70
  ) {
    return "mp4";
  }
  if (
    head.length >= 4 &&
    head[0] === 0xed &&
    head[1] === 0xfe &&
    head[2] === 0 &&
    head[3] === 0
  ) {
    return "seq";
  }
  return "";
}

/** The original `createVideoBackend` body, before grayscale-wrapping. */
async function createConcreteVideoBackend(
  source: VideoSource,
  options?: CreateVideoBackendOptions,
): Promise<VideoBackend> {
  // Image-sequence video (Python `ImageVideo`): `source` is a LIST of image
  // paths (or image File/Blob objects), one image per frame. Route to
  // ImageVideoBackend before the single-filename logic below.
  if (Array.isArray(source)) {
    if (source.every((s) => typeof s === "string")) {
      return ImageVideoBackend.create({
        filename: source as string[],
        shape: options?.shape,
        displayRange: options?.displayRange,
        ...imageCacheOptions(options),
      });
    }
    if (
      typeof Blob !== "undefined" &&
      source.every((s) => (s as unknown) instanceof Blob)
    ) {
      return ImageVideoBackend.create({
        files: source as Blob[],
        fileOrder: options?.fileOrder,
        shape: options?.shape,
        displayRange: options?.displayRange,
        ...imageCacheOptions(options),
      });
    }
    throw new TypeError(
      "An image-sequence source must be all paths (string[]) or all " +
        "File/Blob objects.",
    );
  }

  // Lazy byte-range source (e.g. a desktop app's native range reader): pick
  // the backend from the filename hint, else from the file's magic bytes.
  if (isRangeSource(source)) {
    const name = options?.filename ?? "";
    const ext = extensionOf(name) || (await sniffExtension(source));
    if (TIFF_EXTENSIONS.includes(ext)) {
      return TiffVideoBackend.create(source, {
        filename: name,
        format: requestedTiffLayout(options),
        shape: options?.shape,
        fps: options?.fps,
        displayRange: options?.displayRange,
        ...tiffCacheOptions(options),
      });
    }
    if (ext === "seq")
      return SeqVideoBackend.create(source, { filename: name });
    if (ext === "mp4" || ext === "mov" || ext === "m4v") {
      return new Mp4BoxVideoBackend(source, {
        filename: name,
        headers: options?.headers,
        ...mp4CacheOptions(options),
      });
    }
    throw new UnsupportedVideoFormatError(
      ext || "unknown",
      `A RangeSource can be opened for TIFF (.tif/.tiff), MP4/MOV and .seq ` +
        `files; got ${name ? `"${name}"` : "a source with no filename hint"}. ` +
        "Pass a File/Blob or a path instead, or set options.filename.",
    );
  }

  const isBlob = typeof Blob !== "undefined" && source instanceof Blob;
  const filename = isBlob
    ? (options?.filename ?? (source as File).name ?? "")
    : (source as string);
  const ext = extensionOf(filename);
  const headers = options?.headers;

  // HDF5/SLP files always use the HDF5 backend (not overridable). Embedded
  // videos reuse the parent `.slp` (resolved/authenticated by the SLP reader),
  // so they are NOT run through the video scheme gate below.
  if (options?.embedded || ext === "slp" || ext === "h5" || ext === "hdf5") {
    const { file } = await openH5File(isBlob ? (source as File) : filename, {
      headers,
    });
    const datasetPath = options?.dataset ?? "";
    return new Hdf5VideoBackend({
      filename,
      file,
      datasetPath,
      frameNumbers: options?.frameNumbers,
      frameSizes: options?.frameSizes,
      format: options?.format,
      channelOrder: options?.channelOrder,
      shape: options?.shape,
      fps: options?.fps,
    });
  }

  // Norpix .seq files use the dedicated SeqVideo backend (not overridable; no
  // other backend can read the format).
  if (ext === "seq") {
    return SeqVideoBackend.create(source as string | Blob);
  }

  // TIFF (single file): every page is a frame (Python `TiffVideo`; a
  // single-page file is a 1-frame video). Read lazily — a path through the
  // registered file byte source, a URL by range requests, a File/Blob by
  // slicing — so a multi-GB stack never has to fit in memory.
  if (TIFF_EXTENSIONS.includes(ext)) {
    return TiffVideoBackend.create(source as string | Blob, {
      filename,
      format: requestedTiffLayout(options),
      shape: options?.shape,
      fps: options?.fps,
      headers,
      displayRange: options?.displayRange,
      ...tiffCacheOptions(options),
    });
  }

  // Single image file (Python `ImageVideo` single-frame / from_filename): route
  // to ImageVideoBackend with a one-element list. Multi-image lists are handled
  // at the top of this function via Array.isArray. This must come before the
  // MediaVideo fallback, which would otherwise try (and fail) to play a .jpg.
  // A File/Blob is read from its own bytes (no global reader needed).
  if (IMAGE_EXTENSIONS.includes(ext)) {
    return ImageVideoBackend.create({
      filename: [filename],
      files: isBlob ? [source as Blob] : undefined,
      shape: options?.shape,
      displayRange: options?.displayRange,
      ...imageCacheOptions(options),
    });
  }

  // For real remote VIDEO backends (below), resolve the URL through the scheme
  // gate: gs:// -> storage.googleapis.com, http(s) passthrough, s3/az/abfs ->
  // RemoteIOError, Google Drive video -> unsupported. Local paths and Blobs are
  // left untouched. (HDF5/seq/image sources above are never resolved here.)
  const videoUrl =
    !isBlob && typeof filename === "string" && isUrl(filename)
      ? resolveVideoUrl(filename)
      : filename;

  // User-specified backend override
  if (options?.backend === "mediabunny") {
    if (isBlob)
      return MediaBunnyVideoBackend.fromBlob(
        source as Blob,
        filename,
        bitmapCacheOptions(options),
      );
    return MediaBunnyVideoBackend.fromUrl(videoUrl, {
      headers,
      ...bitmapCacheOptions(options),
    });
  }
  if (options?.backend === "mp4box") {
    if (isBlob) return new Mp4BoxVideoBackend(source, mp4CacheOptions(options));
    return new Mp4BoxVideoBackend(videoUrl, {
      headers,
      ...mp4CacheOptions(options),
    });
  }
  if (options?.backend === "media") {
    if (isBlob)
      return new MediaVideoBackend(URL.createObjectURL(source as Blob));
    return new MediaVideoBackend(videoUrl);
  }
  if (options?.backend === "avi") {
    if (isBlob)
      return AviVideoBackend.fromBlob(
        source as Blob,
        filename,
        bitmapCacheOptions(options),
      );
    return AviVideoBackend.fromUrl(videoUrl, bitmapCacheOptions(options));
  }

  // Formats no web backend can decode: fail loudly with a clean, catchable
  // error rather than silently routing them to a backend that chokes mid-decode.
  // (Explicit `backend` overrides above are honored as an escape hatch.)
  if (UNSUPPORTED_EXTENSIONS.includes(ext)) {
    throw new UnsupportedVideoFormatError(ext);
  }

  // Auto-select by format
  const supportsWebCodecs =
    typeof window !== "undefined" &&
    typeof window.VideoDecoder !== "undefined" &&
    typeof window.EncodedVideoChunk !== "undefined";

  // MP4 with the libav H.264 fallback configured: Mp4Box (the default MP4 path)
  // uses a raw WebCodecs VideoDecoder and has NO custom-decoder hook, so when
  // native H.264 decode is unavailable (e.g. Linux/WebKitGTK without the codec),
  // route through MediaBunny instead — that's where the registered software
  // decoder engages. Only diverts when native genuinely can't decode, so the
  // Mp4Box happy path is untouched on capable machines.
  if (ext === "mp4" && isLibavDecoderConfigured()) {
    const nativeOk = await ensureNativeH264Probe();
    if (!nativeOk) {
      if (isBlob)
        return MediaBunnyVideoBackend.fromBlob(
          source as Blob,
          filename,
          bitmapCacheOptions(options),
        );
      return MediaBunnyVideoBackend.fromUrl(videoUrl, {
        headers,
        ...bitmapCacheOptions(options),
      });
    }
  }

  // MP4: prefer Mp4Box (better sequential performance)
  if (supportsWebCodecs && ext === "mp4") {
    if (isBlob) return new Mp4BoxVideoBackend(source, mp4CacheOptions(options));
    return new Mp4BoxVideoBackend(videoUrl, {
      headers,
      ...mp4CacheOptions(options),
    });
  }

  // Non-MP4 video formats: use MediaBunny
  if (supportsWebCodecs && MEDIABUNNY_EXTENSIONS.includes(ext)) {
    if (isBlob)
      return MediaBunnyVideoBackend.fromBlob(
        source as Blob,
        filename,
        bitmapCacheOptions(options),
      );
    return MediaBunnyVideoBackend.fromUrl(videoUrl, {
      headers,
      ...bitmapCacheOptions(options),
    });
  }

  // AVI/WMV: demux with web-demuxer, decode via WebCodecs (H.264/…) or
  // ImageDecoder (MJPEG). Requires WebCodecs; undecodable payloads (Xvid/DivX,
  // WMV3/VC-1) throw a transcode message from the backend's initialize().
  if (supportsWebCodecs && AVI_EXTENSIONS.includes(ext)) {
    if (isBlob)
      return AviVideoBackend.fromBlob(
        source as Blob,
        filename,
        bitmapCacheOptions(options),
      );
    return AviVideoBackend.fromUrl(videoUrl, bitmapCacheOptions(options));
  }

  // Fallback: HTML5 video element
  if (isBlob) return new MediaVideoBackend(URL.createObjectURL(source as Blob));
  return new MediaVideoBackend(videoUrl);
}

/**
 * Resolve a video URL through the scheme gate. `gs://`/`gcs://` map to
 * `storage.googleapis.com`; `http(s)://` pass through; `s3://`/`az://`/`abfs://`
 * throw a redacted {@link RemoteIOError}; Google Drive videos are unsupported.
 */
function resolveVideoUrl(url: string): string {
  const { url: resolved, gdrive } = resolveUrl(url);
  if (gdrive) {
    // Drive video is unsupported (single-file download quota; no range access).
    throw new RemoteIOError({
      message: `Google Drive videos are not supported: ${redactUrl(url)}`,
      url,
      status: null,
    });
  }
  return resolved;
}
