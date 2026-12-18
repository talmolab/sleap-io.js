import type { Labels } from "../model/labels.js";
import { LabelsSet } from "../model/labels-set.js";
import { Video } from "../model/video.js";
import { readSlp, readSlpLazy } from "../codecs/slp/read.js";
import { readSlpStreaming } from "../codecs/slp/read-streaming.js";
import {
  writeSlp,
  saveSlpToBytes,
  checkSlpSavable,
  resolveSlpVersion,
  refuseViewOnlyLabels,
  type EmbedOption,
  type SlpWriteOptions,
  type UnlabeledAs,
} from "../codecs/slp/write.js";
import type { PreviewOption } from "../codecs/slp/preview.js";
import { checkSlpVersion, type SlpVersion } from "../codecs/slp/slp-version.js";
import { checkEmbedImageFormat } from "../codecs/slp/embed-format.js";
import {
  checkFormat3Option,
  type Format3Option,
} from "../codecs/slp/format3.js";
import {
  createVideoBackend,
  type VideoBackendCacheOptions,
  type VideoBackendType,
  type VideoSource,
} from "../video/factory.js";
import { isRangeSource } from "../video/backend.js";
import type { TiffLayout } from "../video/tiff/series.js";
import type { DisplayRange } from "../video/raw-frame.js";
import type { ImageFileOrder } from "../video/image-video.js";
import {
  type OpenH5Options,
  type SlpSource,
  isStreamingSupported,
} from "../codecs/slp/h5.js";
import { readStreamingOrNull } from "./load-route.js";
import {
  checkLegacyPointsOptions,
  type LegacyPointsOptions,
} from "../codecs/slp/legacy-points.js";
import {
  readLabels as readAnalysisH5,
  writeLabels as writeAnalysisH5,
  writeLabelsToBytes as writeAnalysisH5ToBytes,
  type ReadLabelsOptions as AnalysisH5ReadOptions,
  type WriteLabelsOptions as AnalysisH5WriteOptions,
} from "./analysis-h5.js";
import { readNwb } from "./nwb.js";

// TIFF label-image reader (browser-safe core; Node path reading is registered
// via the side-effect import of ./label-images-node.js in the Node entry).
export {
  loadLabelImages,
  setLabelImageFileReader,
  type PagesAs,
  type LoadLabelImagesOptions,
  type LabelImageFileReader,
} from "./label-images.js";

function isNode(): boolean {
  return typeof process !== "undefined" && !!process.versions?.node;
}

function isBrowserWithWorkerSupport(): boolean {
  return typeof window !== "undefined" && isStreamingSupported();
}

/**
 * Load a SLEAP labels file (.slp).
 *
 * Automatically selects the best loading strategy:
 * - Browser with Worker support: uses streaming reader via Web Worker. The
 *   streaming reader does not read ROIs, masks, label images, or links and
 *   embeddings of detections other than instances, centroids and bounding
 *   boxes. In the default `"auto"`
 *   stream mode, a file in SLP format 3.0 that holds any of those is read with
 *   the standard reader on the main thread instead, so nothing is lost: the
 *   whole file is read into memory (a URL is downloaded whole, a `File` read
 *   whole), which blocks the page while it reads. Pass `h5: { stream: "range" }`
 *   to keep streaming; the file's `format3` summary then lists what is not
 *   read. Files before 3.0 always take the streaming route, which skips that
 *   content in them without a summary (the lite `loadSlpMetadata`'s
 *   `streamingUnreadTables` says whether a file holds any).
 * - Node.js or fallback: uses standard HDF5 reader
 *
 * @param source - Path to .slp file, ArrayBuffer, Uint8Array, File, or FileSystemFileHandle
 * @param options - Loading options
 * @param options.openVideos - Whether to open video backends (default: true)
 * @param options.h5 - HDF5 opening options (stream mode, filename hint)
 * @param options.lazy - If true, use lazy loading for on-demand frame materialization (default: false)
 * @param options.onProgress - Optional callback fired as loading advances through
 *   its stages: (current, total, message?), where current/total count completed
 *   stages and message labels the stage about to run. Emitted by all reader
 *   paths (streaming, eager, and lazy); the final call is (total, total,
 *   "Finalizing"). Stage counts differ by path (streaming is finer-grained).
 * @param options.format3 - What a later save may do with a file in SLP format
 *   3.0. `"keep"` (the default): load it editable, and saves keep format
 *   3.0; without the option, a file holding what this version does not read
 *   throws as `"ask"` does, since a save would drop it.
 *   `"view"` loads it read-only (every writer refuses the labels), `"edit"`
 *   lets a save write the 2.x layout and drop what it cannot store, and
 *   `"ask"` throws `SlpFormat3ChoiceError`, whose `summary` lists what an
 *   edit would drop. That error comes after the pose tables have been read; to
 *   avoid reading a large or remote file twice, ask with the lite
 *   `loadSlpMetadata` first.
 * @param options.cleanLegacyPoints - Whether to clean up the points of a file
 *   older than SLP format 3.0, as Python sleap-io does (default `true`): hidden
 *   points lose their stale coordinates and stay labelled (absent), and
 *   visible points without coordinates become hidden. `false` keeps the
 *   stored points as they are. Files in format 3.0 are never changed.
 * @param options.legacyHidden - How hidden points in a file older than 3.0
 *   are read: `"absent"` (default: labelled, NaN coordinates) or
 *   `"unlabeled"` (not labelled, NaN coordinates). Can't be combined with
 *   `cleanLegacyPoints: false`.
 * @throws {TypeError} For an invalid `format3`, `cleanLegacyPoints` or
 *   `legacyHidden`, or `cleanLegacyPoints: false` with
 *   `legacyHidden: "unlabeled"`, before anything is read.
 * @returns Loaded Labels object
 */
export async function loadSlp(
  source: SlpSource,
  options?: {
    openVideos?: boolean;
    h5?: OpenH5Options;
    lazy?: boolean;
    /**
     * Recover files whose instance point spans don't match their skeleton's
     * node count (written by older sleap-io.js versions) instead of throwing
     * `SlpPointSpanError`, when that's provably safe. Default `false`. See
     * `readSlp`.
     */
    repairPointSpans?: boolean;
    onProgress?: (current: number, total: number, message?: string) => void;
    format3?: Format3Option;
    /**
     * Frame-cache sizes and a shared `FrameCacheBudget` for the video
     * backends `loadSlp` opens itself (see `VideoBackendCacheOptions`). The
     * browser streaming reader opens only embedded videos, which keep no
     * decoded-frame cache, so there it has no effect.
     */
    videoCache?: VideoBackendCacheOptions;
    /**
     * Open a large format 3.0 file from its small tables and read the points
     * in the background (`labels.pointsLoader`); see
     * `StreamingSlpOptions.deferPoints`. Applies where the streaming reader
     * reads the file (a browser with Worker support) and `lazy` is off;
     * ignored otherwise, and the points are read in full. Default `false`.
     */
    deferPoints?: boolean | { minRows?: number };
  } & LegacyPointsOptions,
): Promise<Labels> {
  // A wrong option is the caller's error: refuse it before reading anything.
  checkFormat3Option(options?.format3);
  checkLegacyPointsOptions(options);
  const legacyPoints: LegacyPointsOptions = {
    cleanLegacyPoints: options?.cleanLegacyPoints,
    legacyHidden: options?.legacyHidden,
  };
  const streamMode = options?.h5?.stream ?? "auto";
  const openVideos = options?.openVideos ?? true;
  const lazy = options?.lazy ?? false;

  if (isBrowserWithWorkerSupport() && !isNode() && streamMode !== "download") {
    let streamingSource: string | ArrayBuffer | Uint8Array | File;

    if (typeof source === "string") {
      streamingSource = source;
    } else if (source instanceof ArrayBuffer || source instanceof Uint8Array) {
      streamingSource = source;
    } else if (typeof File !== "undefined" && source instanceof File) {
      streamingSource = source;
    } else if (
      typeof FileSystemFileHandle !== "undefined" &&
      "getFile" in source
    ) {
      streamingSource = await (source as FileSystemFileHandle).getFile();
    } else {
      streamingSource = null as unknown as File;
    }

    if (streamingSource !== null) {
      // In "auto" mode, a 3.0 file holding content the streaming reader does
      // not read (ROIs, masks, label images, links of other detections) is
      // read on the main thread instead, so nothing is lost.
      const labels = await readStreamingOrNull(
        streamingSource,
        {
          filenameHint: options?.h5?.filenameHint,
          headers: options?.h5?.headers,
          h5wasmUrl: options?.h5?.h5wasmUrl,
          openVideos,
          onProgress: options?.onProgress,
          lazy,
          repairPointSpans: options?.repairPointSpans,
          format3: options?.format3,
          deferPoints: lazy ? false : options?.deferPoints,
          ...legacyPoints,
        },
        streamMode,
        readSlpStreaming,
      );
      if (labels) return labels;
    }
  }

  // Fall back to standard reader (Node.js, or browser without Worker support, or download mode)
  if (lazy) {
    return readSlpLazy(source, {
      openVideos,
      h5: options?.h5,
      onProgress: options?.onProgress,
      repairPointSpans: options?.repairPointSpans,
      format3: options?.format3,
      videoCache: options?.videoCache,
      ...legacyPoints,
    });
  }
  return readSlp(source, {
    openVideos,
    h5: options?.h5,
    onProgress: options?.onProgress,
    repairPointSpans: options?.repairPointSpans,
    format3: options?.format3,
    videoCache: options?.videoCache,
    ...legacyPoints,
  });
}

/**
 * Save labels to a SLEAP labels file (.slp).
 *
 * @param labels - Labels object to save
 * @param filename - Output file path
 * @param options - Save options
 * @param options.embed - Embed video frames: true/"all", "user", "suggestions", "user+suggestions", "all+suggestions", "source", or a list of `[video, frameIdx]` pairs
 * @param options.restoreOriginalVideos - Restore source video paths on save (default: true)
 * @param options.embedAllVideos - When embedding, also turn videos with no
 *   frames to embed into empty embedded videos (default: true); see
 *   `SlpWriteOptions.embedAllVideos`.
 * @param options.onProgress - Progress callback while embedding; return
 *   `false` to cancel (throws `ExportCancelled`); see
 *   `SlpWriteOptions.onProgress`.
 * @param options.imageFormat - Image format for embedded frames: "png" or
 *   "jpg" ("jpeg" is stored as "jpg"); see `SlpWriteOptions.imageFormat`.
 * @param options.imageQuality - JPEG quality (0-100) or PNG compression level
 *   (0-9), with an explicit `imageFormat`.
 * @param options.unlabeledAs - How the 2.x layout saves unlabelled points,
 *   which it cannot store (see `SlpWriteOptions.unlabeledAs`).
 * @param options.slpVersion - The layout: `"auto"` (default) writes the 2.x
 *   layout unless the labels need format 3.0, `"v2"` always the 2.x layout,
 *   `"v3"` always format 3.0 (see `resolveSlpVersion`).
 * @throws {SlpViewOnlyError} For labels loaded with `format3: "view"`.
 * @throws {TypeError} For an invalid `slpVersion`, before anything is written.
 */
export async function saveSlp(
  labels: Labels,
  filename: string,
  options?: {
    embed?: EmbedOption;
    restoreOriginalVideos?: boolean;
    embedAllVideos?: boolean;
    onProgress?: SlpWriteOptions["onProgress"];
    imageFormat?: SlpWriteOptions["imageFormat"];
    imageQuality?: number | null;
    unlabeledAs?: UnlabeledAs;
    slpVersion?: SlpVersion;
    preview?: PreviewOption;
    /**
     * `filename` is the file the labels were read from: record the written
     * layout (`sourceFormatId`, remembered layout) and the catalog and links
     * written, for later `"auto"` and in-place saves (see
     * `SlpWriteOptions.savedToSource`). Leave unset for copies.
     */
    savedToSource?: boolean;
  },
): Promise<void> {
  await writeSlp(filename, labels, {
    savedToSource: options?.savedToSource,
    embed: options?.embed ?? false,
    restoreOriginalVideos: options?.restoreOriginalVideos ?? true,
    embedAllVideos: options?.embedAllVideos,
    onProgress: options?.onProgress,
    imageFormat: options?.imageFormat,
    imageQuality: options?.imageQuality,
    unlabeledAs: options?.unlabeledAs,
    slpVersion: options?.slpVersion,
    preview: options?.preview,
  });
}

export { saveSlpToBytes, resolveSlpVersion } from "../codecs/slp/write.js";
export {
  setV3Defaults,
  getV3Defaults,
  V3_DEFAULTS_ENV,
  type SlpVersion,
  type SlpLayout,
} from "../codecs/slp/slp-version.js";
export { ExportCancelled } from "../codecs/slp/write.js";
export type { EmbedOption, SlpWriteOptions } from "../codecs/slp/write.js";
export type { PreviewOption } from "../codecs/slp/preview.js";
export {
  checkEmbedImageFormat,
  EMBED_IMAGE_FORMATS,
  type EmbedImageFormat,
} from "../codecs/slp/embed-format.js";
// Main-thread half of the streaming pkg.slp writer (Phase 2 / Task 2.1):
// write the small label/metadata structure only, skipping the big
// `video{i}/video` embedded-image datasets — a Web Worker adds those later by
// appending straight to disk (see `buildSerializableEmbedPlan` below).
export { saveSlpStructureToBytes } from "../codecs/slp/write.js";
// Streaming / incremental SLP writer + multi-store merge (issue #207): build a
// large multi-camera `.slp` without holding the whole `Labels` graph in memory.
export {
  openSlpWriter,
  SlpStreamWriter,
  saveSlpMergedFromStores,
  saveSlpMergedToSink,
} from "../codecs/slp/write.js";
export type {
  SlpWriteHeader,
  AppendStoreOptions,
  SlpWriteSink,
  MergeStoresOptions,
} from "../codecs/slp/write.js";
// Serializable embed plan for the streaming pkg.slp writer's Web Worker half
// (Task 1.1: raw copies, plus new embeds with `allowEncode`) — the app needs
// this to build a structuredClone-safe description of what to embed before
// handing off to the worker.
export { buildSerializableEmbedPlan } from "../codecs/slp/write.js";
export type {
  EmbeddedVideoAttrs,
  SerializableEmbedEntry,
  SerializableEncodeEntry,
  SerializableEmbedPlan,
} from "../codecs/slp/write.js";
// Streaming new-embed: read each frame of a continuous video and let the
// writer's worker encode (PNG or JPEG) and append it straight to disk.
export { appendEncodedVideos } from "../codecs/slp/stream-embed.js";
export type {
  AppendEncodedVideosOptions,
  EncodeFramePayload,
  EncodedVideoSink,
  ExternalFrameReader,
} from "../codecs/slp/stream-embed.js";
// Fast in-place label save (edit re-save): patch ONLY the small label tables +
// the /metadata json attr of an existing .pkg.slp, never touching the multi-GB
// embedded `video{i}/video` groups — ~100x faster edit-saves on network shares.
export {
  buildLabelTableRows,
  buildLabelTableUpdate,
  buildMetadataJson,
  buildSkeletonsJson,
  buildTracksJson,
  buildSuggestionsJson,
  buildVideoSignatures,
  buildExpectedSidecars,
  checkInPlaceWritable,
  markSavedToSource,
  onDiskTableFromMeta,
  onDiskColumnTableFromMeta,
  onDiskTablesFromFile,
  onDiskSkeletonsJson,
  writeLabelTablesInPlace,
} from "../codecs/slp/write.js";
export type {
  LabelTable,
  LabelTableRows,
  LabelTableUpdate,
  MarkSavedToSourceOptions,
  OnDiskMember,
  OnDiskTable,
  OnDiskTables,
  OnDiskSidecars,
  InPlaceWritable,
  DatasetMetaLike,
} from "../codecs/slp/write.js";

/**
 * Load a SLEAP Analysis HDF5 file (.h5).
 *
 * Mirrors Python's `load_analysis_h5`. The axis ordering is detected from the
 * stored `dims` attributes, and extended metadata (skeleton symmetries, video
 * backend metadata) is used to reconstruct the full Labels context when present.
 *
 * @param filename - Path or bytes accepted by `openH5File`
 * @param options - Loading options
 * @param options.video - Video to associate with the data. If omitted, uses the
 *   `video_path` stored in the file. Can be a Video object or path string.
 * @returns Loaded Labels object
 */
export async function loadAnalysisH5(
  filename: string | ArrayBuffer | Uint8Array,
  options?: AnalysisH5ReadOptions,
): Promise<Labels> {
  return readAnalysisH5(filename, { video: options?.video });
}

/**
 * Save labels to a SLEAP Analysis HDF5 file (.h5).
 *
 * Mirrors Python's `save_analysis_h5`. Node-only for disk I/O.
 *
 * @param labels - Labels object to save
 * @param filename - Output file path
 * @param options - Save options
 * @param options.video - Video to export. If omitted, uses the first video. Can
 *   be a Video object or an integer index.
 * @param options.labelsPath - Source labels path (stored as metadata)
 * @param options.allFrames - Include all frames from 0 to last labeled frame (default: true)
 * @param options.minOccupancy - Minimum track occupancy ratio (0-1) to keep (default: 0)
 * @param options.preset - Axis ordering preset ("matlab" default, "standard"); mutually exclusive with explicit dims
 * @param options.frameDim - Explicit position of the frame dimension (0-3)
 * @param options.trackDim - Explicit position of the track dimension (0-3)
 * @param options.nodeDim - Explicit position of the node dimension (0-3)
 * @param options.xyDim - Explicit position of the xy dimension (0-3)
 * @param options.saveMetadata - Store extended metadata for full round-trip (default: true)
 * @param options.includeOccluded - Keep estimated (x, y) coords of OCCLUDED points in `tracks` (default: false)
 * @param options.saveEmbeddingVectors - Opt-in `/embeddings` group export (default: false)
 * @param options.startFrame - Inclusive start frame index
 * @param options.endFrame - Exclusive end frame index
 * @param options.includeScores - Include score arrays (`point_scores`, `instance_scores`, `tracking_scores`, 3D scores) (default: true)
 */
export async function saveAnalysisH5(
  labels: Labels,
  filename: string,
  options?: AnalysisH5WriteOptions,
): Promise<void> {
  await writeAnalysisH5(labels, filename, options);
}

/**
 * Build SLEAP Analysis HDF5 (.h5) bytes from labels, in memory.
 *
 * Browser-safe counterpart to {@link saveAnalysisH5} (which writes to disk):
 * assembles the file in an h5wasm in-memory virtual FS and returns the bytes, so
 * callers in the browser or the Tauri WebView can save them however they like
 * (native dialog, download, etc.). Mirrors {@link saveSlpToBytes}.
 *
 * @param labels - Labels object to export
 * @param options - Same options as {@link saveAnalysisH5} (minus the filename)
 * @returns The `.h5` file contents
 */
export async function saveAnalysisH5ToBytes(
  labels: Labels,
  options?: AnalysisH5WriteOptions,
): Promise<Uint8Array> {
  return writeAnalysisH5ToBytes(labels, options);
}

/** Re-export the Analysis HDF5 format detector and option types for public use. */
export { isAnalysisH5File } from "./analysis-h5.js";
export type { AnalysisH5ReadOptions, AnalysisH5WriteOptions };

/** NWB (ndx-pose) predictions reader + format detector. */
export { readNwb, isNwbFile } from "./nwb.js";

/**
 * Load an NWB (ndx-pose) file into a {@link Labels} object.
 *
 * Mirrors {@link loadAnalysisH5}: bytes-accepting public wrapper over
 * {@link readNwb}. Reads both ndx-pose flavors — `PoseEstimation` (predictions),
 * recovering track identity (from the `track={name}` container names) and integer
 * frame indices (from each series' timestamps / `starting_time`); and
 * `PoseTraining` (user annotations), reading the explicit
 * `source_video_frame_index` and per-instance track `id`.
 *
 * @param filename - Path or bytes accepted by `openH5File`.
 */
export async function loadNwb(
  filename: string | ArrayBuffer | Uint8Array,
): Promise<Labels> {
  return readNwb(filename);
}

/** SLEAP Analysis CSV export (browser-safe string + Node file write). */
export {
  labelsToCsv,
  saveLabelsCsv,
  type CsvExportOptions,
} from "./csv.js";

/**
 * Load multiple SLP files in parallel.
 *
 * Accepts either an array of file paths (keys default to filenames) or a
 * record mapping custom keys to file paths.
 *
 * Note: Uses Promise.all internally — if any single file fails to load,
 * the entire operation fails.
 *
 * @param sources - Array of file paths or record mapping keys to paths
 * @param options - Loading options (forwarded to loadSlp)
 * @returns LabelsSet containing all loaded labels
 */
export async function loadSlpSet(
  sources: string[] | Record<string, string>,
  options?: {
    openVideos?: boolean;
    h5?: OpenH5Options;
    format3?: Format3Option;
    /** See `loadSlp`: one budget passed here is shared by every file's videos. */
    videoCache?: VideoBackendCacheOptions;
  } & LegacyPointsOptions,
): Promise<LabelsSet> {
  // Refuse a wrong option before any file is read.
  checkFormat3Option(options?.format3);
  checkLegacyPointsOptions(options);
  const set = new LabelsSet();

  if (Array.isArray(sources)) {
    const results = await Promise.all(
      sources.map((src) => loadSlp(src, options)),
    );
    for (let i = 0; i < sources.length; i++) {
      set.set(sources[i], results[i]);
    }
  } else {
    const entries = Object.entries(sources);
    const results = await Promise.all(
      entries.map(([, src]) => loadSlp(src, options)),
    );
    for (let i = 0; i < entries.length; i++) {
      set.set(entries[i][0], results[i]);
    }
  }

  return set;
}

/**
 * Save all labels in a LabelsSet to their respective file paths.
 *
 * Each key in the set is used as the output filename, so keys should be
 * valid file paths.
 *
 * The files share one layout, decided once before any is written: with
 * `slpVersion: "auto"` (the default), format 3.0 if any of them needs it, with
 * one warning (see `resolveSlpVersion`).
 *
 * @param labelsSet - LabelsSet to save
 * @param options - Save options (forwarded to saveSlp)
 * @throws {SlpViewOnlyError} If any of the labels were loaded with
 *   `format3: "view"`; checked before any file is written.
 * @throws Error If `imageFormat` / `imageQuality` are invalid; checked before
 *   any file is written.
 * @throws {TypeError} For an invalid `slpVersion`, before any file is written.
 */
export async function saveSlpSet(
  labelsSet: LabelsSet,
  options?: {
    embed?: boolean | string;
    restoreOriginalVideos?: boolean;
    imageFormat?: SlpWriteOptions["imageFormat"];
    imageQuality?: number | null;
    unlabeledAs?: UnlabeledAs;
    slpVersion?: SlpVersion;
    /**
     * Each file is the one its labels were read from (see `saveSlp`'s
     * `savedToSource`). Leave unset for copies.
     */
    savedToSource?: boolean;
  },
): Promise<void> {
  // Refuse the whole set before writing any file: bad image options, an
  // invalid `slpVersion`, view-only labels, unlabelled points the
  // `unlabeledAs` mode refuses (2.x layout), metadata of mixed kinds (3.0).
  checkEmbedImageFormat(options?.imageFormat, options?.imageQuality);
  const version = checkSlpVersion(options?.slpVersion);
  const all = [...labelsSet].map(([, labels]) => labels);
  // Refuse view-only labels first, then decide one layout for every file.
  for (const labels of all) refuseViewOnlyLabels(labels);
  const layout = resolveSlpVersion(all, version);
  for (const labels of all) {
    checkSlpSavable(labels, {
      unlabeledAs: options?.unlabeledAs,
      slpVersion: layout,
    });
  }
  const promises: Promise<void>[] = [];
  for (const [filename, labels] of labelsSet) {
    promises.push(
      saveSlp(labels, filename, { ...options, slpVersion: layout }),
    );
  }
  await Promise.all(promises);
}

/**
 * Options for {@link loadVideo}. The frame-cache sizes and `cacheBudget` of
 * {@link VideoBackendCacheOptions} are forwarded to the backend.
 */
export interface LoadVideoOptions extends VideoBackendCacheOptions {
  /** HDF5 dataset path for embedded videos. */
  dataset?: string;
  /** Whether to open the backend (default: true). */
  openBackend?: boolean;
  /** Explicit backend selection (MP4/WebM/AVI sources). */
  backend?: VideoBackendType;
  /**
   * Name of a source that carries none (a {@link RangeSource}, or a nameless
   * `Blob`); its extension picks the backend and it becomes the
   * `Video.filename`.
   */
  filename?: string;
  /** TIFF frame layout to use instead of detecting it. */
  tiffFormat?: TiffLayout;
  /** `[frames, height, width, channels]` from saved metadata, if known. */
  shape?: [number, number, number, number];
  /** Frames per second, when the file does not record it. */
  fps?: number;
  /** Initial display range for sources deeper than 8 bits (TIFF). */
  displayRange?: DisplayRange;
  /**
   * Frame order of a `File[]` image sequence: by file name as Python sleap-io
   * orders a folder (`"name"`, the default), by file name with numbers compared
   * as numbers (`"natural"`), or as given (`"given"`).
   */
  fileOrder?: ImageFileOrder;
  /** Force (`true`/`false`) or autodetect (`null`) grayscale. */
  grayscale?: boolean | null;
  /** Extra HTTP headers for URL sources. */
  headers?: Record<string, string>;
}

/**
 * Load a video file and create a Video object with an active backend.
 *
 * @param source - A path or URL, a browser `File`/`Blob`, a list of image
 *   paths or image `File`s (an image sequence; files that are not images are
 *   left out and the rest sorted by name, see `options.fileOrder`), or a
 *   `RangeSource` (set `options.filename`). A `.tif`/`.tiff` opens as a `TiffVideoBackend`.
 * @param options - Video loading options ({@link LoadVideoOptions}).
 * @returns Video object with backend
 */
export async function loadVideo(
  source: VideoSource,
  options?: LoadVideoOptions,
): Promise<Video> {
  let filename: string | string[];
  if (typeof source === "string") filename = source;
  else if (Array.isArray(source)) filename = source as string[];
  else if (isRangeSource(source)) filename = options?.filename ?? "";
  else filename = options?.filename ?? (source as File).name ?? "";
  const backend = await createVideoBackend(source, {
    dataset: options?.dataset,
    backend: options?.backend,
    filename: options?.filename,
    tiffFormat: options?.tiffFormat,
    shape: options?.shape,
    fps: options?.fps,
    displayRange: options?.displayRange,
    fileOrder: options?.fileOrder,
    grayscale: options?.grayscale,
    headers: options?.headers,
    cacheSize: options?.cacheSize,
    lookahead: options?.lookahead,
    bytesCacheBytes: options?.bytesCacheBytes,
    decodedCacheBytes: options?.decodedCacheBytes,
    prefetchAhead: options?.prefetchAhead,
    prefetchBehind: options?.prefetchBehind,
    cacheBytes: options?.cacheBytes,
    cacheBudget: options?.cacheBudget,
  });
  // The frames of a File[] are not the files as given (see `fileOrder`).
  if (Array.isArray(source) && source.some((s) => typeof s !== "string")) {
    filename = backend.filename;
  }
  return new Video({
    filename,
    backend,
    openBackend: options?.openBackend ?? true,
  });
}
