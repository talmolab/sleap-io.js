import { V as Video, n as Labels, I as Instance, R as ROI, B as BoundingBox, S as Skeleton, o as LabeledFrame, p as LabelsSet, T as Track, q as PredictedInstance, U as UserROI, C as Centroid, r as LabelImage, s as SegmentationMask } from './dictionary-rpr-H6hK.js';
export { ai as AUTO_VIDEO_MATCHER, be as AnnotationType, ak as BASENAME_VIDEO_MATCHER, bv as BboxFromInstanceOptions, bu as BboxPadding, bw as BoundingBoxOptions, bB as CENTROID_SKELETON, a$ as Camera, b0 as CameraGroup, b7 as Category, bC as CentroidOptions, a4 as ConflictResolution, aM as CropOptions, bX as CropRect, aS as DEFAULT_PREVIEW_MAX_SIZE, aT as DEFAULT_PREVIEW_QUALITY, ad as DUPLICATE_MATCHER, D as DeferredPointLoader, u as DeferredPointsProgress, aL as EXISTS_TTL_MS, E as Edge, b8 as Embedding, aW as EncodePreviewOptions, $ as ErrorMode, c3 as Fill, bY as FlatPoints, j as Format3Access, k as Format3Option, a as Format3Summary, F as FrameGroup, c1 as FrameLike, _ as FrameStrategy, ao as FsResolver, bf as Geometry, bL as GetFrameOptions, bQ as GetRawFrameOptions, H as HdfFilterInfo, af as IDENTITY_INSTANCE_MATCHER, ah as IDENTITY_TRACK_MATCHER, al as IMAGE_DEDUP_VIDEO_MATCHER, ae as IOU_MATCHER, b6 as Identity, b9 as Instance3D, b1 as InstanceGroup, X as InstanceMatchMethod, a1 as InstanceMatcher, v as LEGACY_HIDDEN_MODES, L as LOSSLESS_FORMAT3_ASKS, bF as LabelImageObjectInfo, bG as LabelImageOptions, bS as LabelsDict, bb as LazyDataStore, bc as LazyFrameList, w as LegacyHidden, x as LegacyPointsOptions, a8 as MatchResult, a5 as MergeError, a9 as MergeProgressBar, a7 as MergeResult, ap as MergeStrategy, M as MetadataKindsByTable, l as MetadataTableName, ag as NAME_TRACK_MATCHER, N as Node, aK as NodeOrIndex, ac as OVERLAP_SKELETON_MATCHER, aj as PATH_VIDEO_MATCHER, aR as PREVIEW_FORMAT_VERSION, bN as PixelDtype, bO as PixelTypedArray, ax as Point, aB as PointColumns, y as PointMetadata, z as PointMetadataValues, bZ as PointPairs, aH as PointView, az as PointsArray, by as PredictedBoundingBox, bE as PredictedCentroid, ba as PredictedInstance3D, bI as PredictedLabelImage, ay as PredictedPoint, aA as PredictedPointsArray, bk as PredictedROI, bt as PredictedSegmentationMask, aV as PreviewFrame, aU as PreviewFrameOptions, P as PreviewMetadata, bg as ROIOptions, c2 as RawFrame, bP as RawPixelFrame, A as RecordMetadata, G as RecordMetadataValue, b2 as RecordingSession, am as SHAPE_VIDEO_MATCHER, d as SLP_FORMAT_ID_LIMIT, e as SLP_SUPPORTED_FEATURES, aa as STRUCTURE_SKELETON_MATCHER, ab as SUBSET_SKELETON_MATCHER, bq as SegmentationMaskOptions, W as SkeletonMatchMethod, a0 as SkeletonMatcher, a6 as SkeletonMismatchError, f as SlpFormat3ChoiceError, c as SlpFormatError, t as SlpPointsPendingError, i as SlpReadError, m as SlpSourceFormat, h as SlpTableError, g as SlpViewOnlyError, aQ as SuggestionFrame, b as Symmetry, Y as TrackMatchMethod, a2 as TrackMatcher, bx as UserBoundingBox, bD as UserCentroid, bH as UserLabelImage, bs as UserSegmentationMask, br as UserSegmentationMaskOptions, bR as VideoBackend, aP as VideoBackendError, aO as VideoBackendErrorKind, bM as VideoCacheOptions, bK as VideoFrame, Z as VideoMatchMethod, a3 as VideoMatcher, ar as _annotationCentroidXy, at as _findAnnotationLinkMatches, as as _findAnnotationMatches, aw as _registerBboxFactory, av as _registerCentroidFactory, bd as _registerMaskFactory, aq as _relinkFromPredicted, au as _resolveMergedIsNegative, J as checkPointMetadata, aE as clonePoint, b4 as cloneRecordingSession, K as copyPointMetadata, aY as createPreviewFrameFromPixels, aZ as createPreviewFrameFromVideoFrame, b_ as cropFrame, bV as cropPoints, bm as decodeRle, bj as decodeWkb, b$ as detectGrayscale, aX as encodePreviewJpeg, bl as encodeRle, bi as encodeWkb, bU as fromDict, bA as getCentroidSkeleton, c0 as grayscaleFrame, bp as groupRingsIntoPolygons, b3 as injectSessionFrameResolver, O as isMissingPointValue, b5 as makeCameraFromDict, bz as normalizeCentroidSource, bJ as normalizeLabelIds, aC as pointsEmpty, aF as pointsFromArray, aI as pointsFromDict, aD as predictedPointsEmpty, aG as predictedPointsFromArray, aJ as predictedPointsFromDict, bh as rasterizeGeometry, Q as remapPointMetadata, bn as resizeNearest, aN as resolveCropRect, a_ as rodriguesTransformation, an as setFsResolver, bT as toDict, bo as traceMaskContours, bW as uncropPoints } from './dictionary-rpr-H6hK.js';
import { R as ReadCocoOptions, D as DlcFileSystem, C as Config, a as RenderOptions, V as VideoOptions, b as RGB, c as RawLabelImage, P as PaletteName } from './index.browser-GX7t0JzG.js';
export { by as AnalysisH5ReadOptions, bz as AnalysisH5WriteOptions, cg as AppendEncodedVideosOptions, c7 as AppendStoreOptions, br as AviVideoBackend, bq as AviVideoOptions, E as BlobByteSource, N as ByteSource, bc as ByteSourceDescriptor, O as ByteSourceInput, b1 as CACHE_WINDOW_BEHIND, cQ as CLOUD_SCHEMES, di as CocoAnnotation, de as CocoCategory, df as CocoImage, dj as CocoJson, dg as CocoRle, dh as CocoSegmentation, dW as ColorScheme, dV as ColorSpec, al as CreateVideoBackendOptions, an as CropVideoBackend, ao as CropWrapOptions, cO as CsvExportOptions, ay as DEFAULT_MAX_BYTES, cI as DatasetMetaLike, a5 as DecodedPage, ae as DisplayRange, dJ as DlcDataframe, ec as DrawTrailsOptions, b$ as EMBED_IMAGE_FORMATS, aS as EditListEntry, c0 as EmbedImageFormat, bX as EmbedOption, cb as EmbeddedVideoAttrs, ch as EncodeFramePayload, ci as EncodedVideoSink, bW as ExportCancelled, cj as ExternalFrameReader, aZ as FeedEntry, Q as FileByteSourceFactory, ar as FrameCacheBudget, at as FrameCacheBudgetMember, as as FrameCacheShare, cR as GDRIVE_HOSTS, d8 as GeoJSONFeature, d9 as GeoJSONFeatureCollection, ap as GrayscaleVideoBackend, aq as GrayscaleWrapOptions, ah as IMAGE_EXTENSIONS, I as ImageBytesReader, bt as ImageFileOrder, bx as ImageVideoBackend, bv as ImageVideoOptions, cH as InPlaceWritable, ek as InstanceContext, bO as LabelImageFileReader, cz as LabelTable, cA as LabelTableRows, cB as LabelTableUpdate, f as LibavDecoderConfig, L as LibavH264Decoder, bN as LoadLabelImagesOptions, bI as LoadVideoOptions, eb as MARKER_FUNCTIONS, bf as MP4_DECODE_WORKER_CODE, cC as MarkSavedToSourceOptions, dX as MarkerShape, bl as MediaBunnyOptions, bm as MediaBunnyVideoBackend, M as MemoryByteSource, c9 as MergeStoresOptions, aV as Mp4BoxVideoBackend, aY as Mp4ParseResult, aW as Mp4Sample, d_ as NAMED_COLORS, cD as OnDiskMember, cG as OnDiskSidecars, cE as OnDiskTable, cF as OnDiskTables, dY as Overlay, d$ as PALETTES, bM as PagesAs, aO as PointSpanMismatch, x as PosixPath, y as PrefixSwap, bZ as PreviewOption, cU as RETRYABLE_STATUSES, dU as RGBA, F as RangeByteSource, aK as RangeSink, aJ as RangeSource, af as RawToRgbaOptions, dH as ReadDlcOptions, dI as ReadDlcProjectOptions, a_ as ReadRegion, cZ as RemoteIOError, ej as RenderContext, c_ as ResolvedUrl, z as ResolvedVideoSource, cS as SENSITIVE_HEADERS, cT as SENSITIVE_QUERY_PARAMS, A as SeqHeader, B as SeqIndex, S as SeqVideoBackend, aX as SerializableDecoderConfig, cc as SerializableEmbedEntry, ce as SerializableEmbedPlan, cd as SerializableEncodeEntry, bV as SlpLayout, aN as SlpPointSpanError, c3 as SlpStreamWriter, bU as SlpVersion, c6 as SlpWriteHeader, bY as SlpWriteOptions, c8 as SlpWriteSink, az as StreamingH5File, aI as StreamingH5Source, aA as StreamingH5Writer, bs as StreamingHdf5VideoBackend, aM as StreamingIncompleteError, ai as TIFF_EXTENSIONS, Y as TIFF_LAYOUTS, a2 as TiffFile, a8 as TiffFormatError, a0 as TiffLayout, a4 as TiffPage, a1 as TiffSeriesInfo, X as TiffSource, T as TiffVideoBackend, W as TiffVideoOptions, ei as Trail, eh as TrailTarget, cP as URL_SCHEMES, a7 as UnsupportedTiffError, a9 as UnsupportedTiffFeature, a6 as UnsupportedVideoFormatError, U as UrlByteSource, bT as V3_DEFAULTS_ENV, am as VideoBackendCacheOptions, aj as VideoBackendType, dZ as VideoOverlay, ak as VideoSource, bn as WebDemuxerConfig, bj as WorkerBackendParams, bd as WorkerInMessage, bi as WorkerLike, bk as WorkerMp4BoxBackend, be as WorkerOutMessage, j as anchorCandidate, cf as appendEncodedVideos, l as applyPrefixSwap, dz as attachConfigSkeleton, cr as buildExpectedSidecars, ck as buildLabelTableRows, cl as buildLabelTableUpdate, cm as buildMetadataJson, ca as buildSerializableEmbedPlan, cn as buildSkeletonsJson, cp as buildSuggestionsJson, co as buildTracksJson, cq as buildVideoSignatures, aw as checkDownloadHost, b_ as checkEmbedImageFormat, cs as checkInPlaceWritable, eg as collectTracks, b3 as computeCacheWindow, bw as computePrefetchWindow, ee as computeTrails, d as configureLibavDecoder, bo as configureWebDemuxer, aP as copySourceMark, aU as countHiddenLeadingSamples, bg as createDecodeWorker, K as createFileByteSource, dm as createSkeletonFromCategory, ag as createVideoBackend, ac as cropRawFrame, dq as decodeCocoRle, dp as decodeCompressedRleCounts, dn as decodeKeypoints, dr as decodeSegmentation, dN as decodeYamlSkeleton, k as derivePrefixSwap, _ as detectRank3Format, $ as detectRank4Format, e3 as determineColorScheme, e4 as drawCircle, e8 as drawCross, e6 as drawDiamond, em as drawLabelImage, el as drawMasks, e5 as drawSquare, e9 as drawTrails, e7 as drawTriangle, aT as editListStartTime, dO as encodeYamlSkeleton, e as ensureNativeH264Probe, dB as extractFrameIndex, d6 as fetchRetrying, a$ as findKeyframeBefore, dE as findProjectCsvs, q as formatPath, dL as fromNumpy, g as getImageBytesReader, ea as getMarkerFunction, e0 as getPalette, bS as getV3Defaults, J as hasFileByteSourceFactory, d7 as headOrRangeProbe, d2 as identityHeaders, cJ as isAnalysisH5File, dk as isCocoData, dw as isDlcData, cW as isGdriveUrl, i as isLibavDecoderConfigured, cL as isNwbFile, aE as isRangeSource, aD as isStreamingSupported, a3 as isTiffBytes, Z as isTiffLayout, dT as isTrainingConfig, cV as isUrl, bp as isWebDemuxerConfigured, bh as isWorkerDecodeAvailable, dM as labelsFromNumpy, cM as labelsToCsv, bC as loadAnalysisH5, bK as loadLabelImages, bF as loadNwb, bA as loadSlp, bG as loadSlpSet, bJ as loadVideo, dy as looksLikeDlcConfig, ct as markSavedToSource, b4 as markViewed, ef as nTrailPaletteColors, n as nativeH264DecodableSync, ba as nextUncached, cv as onDiskColumnTableFromMeta, cx as onDiskSkeletonsJson, cu as onDiskTableFromMeta, cw as onDiskTablesFromFile, G as openByteSource, ax as openGdrive, aC as openH5Worker, c2 as openSlpWriter, aB as openStreamingH5, o as overrideNativeH264Decodable, dl as parseCocoJson, dx as parseDlcCrop, au as parseGdrive, p as parsePath, d5 as parseRetryAfterMs, b6 as pickEvictionVictim, ab as pixelMinMax, b0 as planDecodeRange, b8 as planReadRegions, u as posixBasename, t as posixDirname, w as posixJoin, d1 as raiseRemote, aa as rawToRgba, ds as readCoco, dt as readCocoSet, du as readDlc, dG as readDlcDataframe, dv as readDlcProject, dd as readGeoJSON, cK as readNwb, b9 as readSamplesByDecodeOrder, dP as readSkeletonJson, aL as readSlpStreaming, dS as readTrainingConfigSkeleton, dR as readTrainingConfigSkeletons, cX as redactUrl, cY as redactedCauseSummary, r as registerLibavH264Decoder, e1 as resolveColor, dC as resolveConfig, m as resolveFirstExisting, dF as resolveProjectConfigPath, bQ as resolveSlpVersion, ed as resolveTrailNode, c$ as resolveUrl, h as resolveVideoSource, e2 as rgbToCSS, db as roisFromGeoJSON, da as roisToGeoJSON, bD as saveAnalysisH5, bE as saveAnalysisH5ToBytes, cN as saveLabelsCsv, bB as saveSlp, c4 as saveSlpMergedFromStores, c5 as saveSlpMergedToSink, bH as saveSlpSet, c1 as saveSlpStructureToBytes, bP as saveSlpToBytes, b7 as selectFeedSamples, bu as selectImageFiles, ad as selectRawChannel, aF as serviceRangeBridge, aH as serviceTruncateBridge, aG as serviceWriteBridge, H as setFileByteSourceFactory, s as setImageBytesReader, bL as setLabelImageFileReader, aR as setSourceAccess, dD as setSourceVideo, bR as setV3Defaults, bb as shouldDecodeAhead, aQ as sourceMarkOf, d0 as statusToMessage, d3 as stripCrossOriginHeaders, dK as toNumpy, b5 as trimViewed, av as urlFromConfirmation, v as videoPathCandidates, dA as videoSetsStemMap, b2 as viewedFrameCapacity, d4 as withRetries, dc as writeGeoJSON, cy as writeLabelTablesInPlace, dQ as writeSkeletonJson } from './index.browser-GX7t0JzG.js';
import 'mediabunny';

/**
 * Read TrackMate CSV exports into sleap-io data structures.
 *
 * TrackMate (ImageJ/Fiji) exports tracking results as CSV files:
 * - `*_spots.csv` - Individual spot detections (required).
 * - `*_edges.csv` - Frame-to-frame linkages with assignment cost (optional).
 *
 * All CSVs have 4 header rows (field names, descriptions, abbreviations,
 * units) followed by data rows.
 */

/** Options for loading TrackMate CSV files. */
interface TrackMateOptions {
    /** Path to the edges CSV file. Auto-detected if not given. */
    edgesPath?: string;
    /** Video to associate with centroids. Can be a Video object or file path. */
    video?: Video | string;
}
/**
 * Check if a CSV file is a TrackMate spots export.
 *
 * Reads the first line and checks for the TrackMate column signature.
 */
declare function isTrackMateFile(filePath: string): boolean;
/**
 * Load TrackMate CSV exports into a Labels object.
 *
 * The spots CSV is required. The edges CSV is optional but provides
 * per-link `trackingScore` (from TrackMate's `LINK_COST`).
 *
 * @param spotsPath - Path to the `*_spots.csv` file.
 * @param options - Optional loading settings.
 * @returns A Labels object with centroids, tracks, and optionally videos.
 */
declare function readTrackMateCsv(spotsPath: string, options?: TrackMateOptions): Labels;
/**
 * Load TrackMate CSV exports and return a Labels object.
 *
 * Public API wrapper for readTrackMateCsv.
 *
 * @param filename - Path to the TrackMate spots CSV file.
 * @param options - Optional loading settings.
 * @returns Labels with centroids from TrackMate data.
 */
declare function loadTrackMate(filename: string, options?: TrackMateOptions): Labels;

/**
 * Ultralytics YOLO format I/O (detection + segmentation + pose).
 *
 * This is a TypeScript port of `sleap_io/io/ultralytics.py` (Python sleap-io
 * v0.7.x, PR #395), adapted to the JS/Node data model and runtime.
 *
 * Ultralytics YOLO format specification:
 * - Directory structure: `dataset_root/<split>/images/` and
 *   `dataset_root/<split>/labels/`.
 * - Configuration: a `data.yaml` file defining dataset structure.
 * - Supported tasks (auto-detected per label line by value count):
 *   - **Pose**: `class_id x_center y_center width height x1 y1 v1 ... xn yn vn`
 *     (5 + 3k values) → {@link Instance}.
 *   - **Detection**: `class_id x_center y_center width height [confidence]`
 *     (5 or 6 values) → {@link UserBoundingBox} / {@link PredictedBoundingBox}.
 *   - **Segmentation**: `class_id x1 y1 x2 y2 ... xn yn` (polygon) →
 *     {@link UserROI}.
 * - Coordinates: normalized to `[0, 1]`, origin at top-left.
 * - Visibility (pose only): `0` = not visible, `1` = visible but occluded,
 *   `2` = visible and not occluded.
 *
 * Node-only: datasets are directory trees of many files, so this module reads
 * and writes through the Node `fs`/`path` APIs (like `io/trackmate.ts`) and is
 * exported only from the Node entry point (`src/index.ts`), never the browser
 * bundle.
 *
 * ## Image I/O divergence from Python
 *
 * Python uses `imageio` to read image dimensions and to extract/encode video
 * frames. JS/Node has no equivalent always-available image codec, so:
 *
 * - **Reading**: image dimensions are obtained by parsing the image file header
 *   ({@link probeImageSize}, supporting PNG/JPEG/GIF/BMP/TIFF) rather than
 *   decoding the pixels. Falls back to the `imageSize` option when probing
 *   fails.
 * - **Writing**: when a frame is backed by an on-disk image file, the file is
 *   **copied verbatim** (preserving its encoding and extension); when a frame
 *   yields raw `ImageData`-shaped pixels (`{ data, width, height }`), it is
 *   encoded to PNG via `pako`; otherwise the frame is skipped with a warning
 *   (mirroring Python's "could not load frame → skip" behavior). The
 *   `imageFormat`/`imageQuality` options apply only to the raw-pixel PNG path.
 */

/** Image dimensions as `[height, width]` in pixels. */
type ImageShape = [number, number];
/** Auto-detected YOLO annotation format for a single label line. */
type LineFormat = "detection" | "detection_conf" | "segmentation" | "pose";
/** Result of {@link parseLabelFile}: the 3-tuple of parsed annotations. */
interface ParsedLabelFile {
    instances: Instance[];
    rois: ROI[];
    bboxes: BoundingBox[];
}
/** Parse an Ultralytics `data.yaml` configuration file. */
declare function parseDataYaml(yamlPath: string): Record<string, unknown>;
/**
 * Build a class-id → category-name map from a parsed data.yaml `names` field.
 *
 * Accepts either a YAML list (`names: [cat, dog]`) or a mapping
 * (`names: {0: cat, 1: dog}`). Keys are coerced to integers so lookups work
 * regardless of how the YAML parser represented numeric keys.
 */
declare function classNamesFromConfig(config: Record<string, unknown>): Map<number, string>;
/** Create a {@link Skeleton} from an Ultralytics configuration object. */
declare function createSkeletonFromConfig(config: Record<string, unknown>): Skeleton;
/**
 * Detect the YOLO annotation format from a single line's parsed values.
 *
 * - **5 values** → `"detection"`
 * - **6 values** → `"detection_conf"`
 * - **5 + 3k values** → `"pose"`
 * - **even count > 5 with `(n - 1)` even** → `"segmentation"`
 * - otherwise → `"pose"`
 */
declare function detectLineFormat(parts: string[]): LineFormat;
/**
 * Normalize an instance's point coordinates to the `[0, 1]` range.
 *
 * @returns One `[xNorm, yNorm, visibility]` triple per point, where
 *   `visibility` is `2` for visible points and `0` for invisible/NaN points.
 */
declare function normalizeCoordinates(instance: Instance, imageShape: ImageShape): Array<[number, number, number]>;
/**
 * Denormalize coordinates from the `[0, 1]` range back to pixel coordinates.
 *
 * @returns One `[x, y, visible]` row per point. Invisible points (visibility
 *   `0`) become `[NaN, NaN, 0]`; visible points become `[xPx, yPx, 1]`.
 */
declare function denormalizeCoordinates(normalizedPoints: Array<[number, number, number]>, imageShape: ImageShape): number[][];
/** Options for {@link parseLabelFile}. */
interface ParseLabelFileOptions {
    /** Class-id → category-name mapping for category assignment. */
    classNames?: Map<number, string>;
    /** Video to associate with ROIs / bounding boxes (currently unused field). */
    video?: Video | null;
    /** Frame index for ROIs / bounding boxes. Defaults to 0. */
    frameIdx?: number;
}
/**
 * Parse a single Ultralytics label file into instances, ROIs, and bounding
 * boxes.
 *
 * The format is auto-detected per line via {@link detectLineFormat}:
 *
 * - **5 values** → {@link UserBoundingBox}
 * - **6 values** → {@link PredictedBoundingBox}
 * - **5 + 3k values** → {@link Instance} (pose)
 * - **segmentation polygon** → {@link UserROI}
 *
 * @param labelPath - Path to the `.txt` label file.
 * @param skeleton - Skeleton to use for pose instances.
 * @param imageShape - Image dimensions `[height, width]` for denormalization.
 * @param options - Optional category mapping / video / frame index.
 * @returns `{ instances, rois, bboxes }` parsed from the file.
 */
declare function parseLabelFile(labelPath: string, skeleton: Skeleton, imageShape: ImageShape, options?: ParseLabelFileOptions): ParsedLabelFile;
/**
 * Write a single Ultralytics **pose** label file for a frame.
 *
 * Each instance becomes a line `class_id x_center y_center width height` (a
 * 10px-padded bounding box over visible keypoints, normalized) followed by
 * `x y v` triples per keypoint. Instances whose point count does not match the
 * skeleton, or that have no visible points, are skipped.
 */
declare function writeLabelFile(labelPath: string, frame: LabeledFrame, skeleton: Skeleton, imageShape: ImageShape, classId?: number): void;
/**
 * Write a single Ultralytics label file for detection/segmentation ROIs.
 *
 * Multi-geometries are exploded so each polygon gets its own line. Polygon
 * ROIs are written as segmentation lines (normalized exterior vertices); ROIs
 * that are axis-aligned rectangles are written as detection bounding boxes.
 * Interior rings (holes) are dropped with a warning (YOLO segmentation has no
 * hole support).
 */
declare function writeRoiLabelFile(labelPath: string, rois: ROI[], imageShape: ImageShape, nameToId: Map<string, number>): void;
/**
 * Write a single Ultralytics label file for detection bounding boxes.
 *
 * {@link UserBoundingBox} → 5 values; {@link PredictedBoundingBox} → 6 values
 * (the trailing value is the confidence score).
 */
declare function writeBboxLabelFile(labelPath: string, bboxes: BoundingBox[], imageShape: ImageShape, nameToId: Map<string, number>): void;
/** Options for {@link createDataYaml}. */
interface CreateDataYamlOptions {
    /** YOLO task type. One of `"pose"` (default), `"detect"`, or `"segment"`. */
    task?: string;
    /** Class-id → category-name mapping. Defaults to `{ 0: "animal" }`. */
    classNames?: Map<number, string>;
}
/**
 * Create an Ultralytics `data.yaml` configuration file.
 *
 * For pose tasks, writes `kpt_shape`, `flip_idx`, `skeleton`, and `node_names`
 * derived from the skeleton. For detection/segmentation, writes the `task` key.
 */
declare function createDataYaml(yamlPath: string, skeleton: Skeleton | null, splitRatios: Record<string, number>, options?: CreateDataYamlOptions): void;
/** Build a class-id → name map from the distinct, sorted ROI categories. */
declare function buildClassNamesFromRois(rois: ROI[]): Map<number, string>;
/** Build a class-id → name map from the distinct, sorted bbox categories. */
declare function buildClassNamesFromBboxes(bboxes: BoundingBox[]): Map<number, string>;
/** Options for {@link readLabels}. */
interface ReadLabelsOptions {
    /** Dataset split to read (`"train"`, `"val"`, `"test"`, ...). Default `"train"`. */
    split?: string;
    /** Skeleton to use. If omitted, inferred from `data.yaml` (pose only). */
    skeleton?: Skeleton | null;
    /** Fallback image size `[height, width]` if header probing fails. Default `[480, 640]`. */
    imageSize?: ImageShape;
}
/**
 * Read an Ultralytics YOLO dataset into a {@link Labels} object.
 *
 * Automatically detects the annotation format (pose / detection / segmentation)
 * per label line. Pose lines become instances; detection lines become bounding
 * boxes; segmentation lines become ROIs.
 *
 * @param datasetPath - Path to the dataset root (containing `data.yaml`) or to
 *   the `data.yaml` file itself.
 * @param options - Optional split / skeleton / fallback image size.
 */
declare function readLabels(datasetPath: string, options?: ReadLabelsOptions): Labels;
/** Options for {@link readLabelsSet}. */
interface ReadLabelsSetOptions {
    /** Splits to load. If omitted, auto-detects `train`/`val`/`test`/`valid`. */
    splits?: string[];
    /** Skeleton to use. If omitted, inferred from `data.yaml`. */
    skeleton?: Skeleton | null;
    /** Fallback image size `[height, width]` if header probing fails. */
    imageSize?: ImageShape;
}
/**
 * Read multiple splits from an Ultralytics dataset as a {@link LabelsSet}.
 *
 * @param datasetPath - Path to the dataset root directory.
 * @param options - Optional splits / skeleton / fallback image size.
 */
declare function readLabelsSet(datasetPath: string, options?: ReadLabelsSetOptions): LabelsSet;
/** Options for {@link writeLabels}. */
interface WriteLabelsOptions {
    /** Split-name → ratio mapping (must sum to 1.0). Default `{ train: 0.8, val: 0.2 }`. */
    splitRatios?: Record<string, number>;
    /** Class ID to use for all pose instances. Default `0`. */
    classId?: number;
    /** Image format for raw-pixel frames (`"png"` default, lossless). */
    imageFormat?: string;
    /** PNG compression level (0–9) for raw-pixel frames. */
    imageQuality?: number | null;
    /** Show progress logging. Default `true`. */
    verbose?: boolean;
    /** YOLO task type: `"pose"` (default), `"detect"`, or `"segment"`. */
    task?: string;
}
/**
 * Write a {@link Labels} object to an Ultralytics YOLO dataset on disk.
 *
 * For `"pose"`, writes images + pose label files per labeled frame. For
 * `"detect"` and `"segment"`, writes bounding boxes / ROIs from the Labels
 * object instead of pose instances.
 *
 * See the module-level "Image I/O divergence" note for how frame images are
 * obtained (on-disk copy, raw-pixel PNG encode, or skip-with-warning).
 *
 * @param labels - Labels to export.
 * @param datasetPath - Output dataset root directory.
 * @param options - Export options (see {@link WriteLabelsOptions}).
 */
declare function writeLabels(labels: Labels, datasetPath: string, options?: WriteLabelsOptions): Promise<void>;
/**
 * Build dataset splits from a Labels object.
 *
 * - **Two splits**: a single fractional {@link Labels#split} (`split1`/`split2`).
 * - **Three splits**: mirrors Python `Labels.make_training_splits` — splits in
 *   `train → test → val` order, recomputing each later fraction relative to the
 *   original total and the current remainder so the per-split counts match the
 *   Python writer. (JS Labels has no `makeTrainingSplits`, so the algorithm is
 *   inlined here; unlike Python it does not pre-clean predictions, leaving the
 *   caller's frames untouched.)
 */
declare function createSplitsFromLabels(labels: Labels, splitRatios: Record<string, number>): Record<string, Labels>;
/**
 * Load an Ultralytics YOLO dataset into a {@link Labels} object.
 *
 * Convenience wrapper around {@link readLabels}.
 *
 * @param datasetPath - Path to the dataset root or its `data.yaml` file.
 * @param options - Optional split / skeleton / fallback image size.
 */
declare function loadUltralytics(datasetPath: string, options?: ReadLabelsOptions): Labels;
/**
 * Save a {@link Labels} object to an Ultralytics YOLO dataset on disk.
 *
 * Convenience wrapper around {@link writeLabels}.
 *
 * @param labels - Labels to export.
 * @param datasetPath - Output dataset root directory.
 * @param options - Export options (see {@link WriteLabelsOptions}).
 */
declare function saveUltralytics(labels: Labels, datasetPath: string, options?: WriteLabelsOptions): Promise<void>;
/**
 * Probe an image file's `[height, width]` from its header, without decoding
 * pixels. Supports PNG, JPEG, GIF, BMP, and TIFF. Returns `null` if the
 * dimensions cannot be determined.
 */
declare function probeImageSize(filePath: string): ImageShape | null;
/**
 * Encode RGBA pixels to a PNG byte stream using `pako` for the zlib stream.
 *
 * @param rgba - Row-major RGBA bytes (length `width * height * 4`).
 * @param width - Image width in pixels.
 * @param height - Image height in pixels.
 * @param compressLevel - zlib compression level 0–9 (default 6).
 */
declare function encodePng(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number, compressLevel?: number | null): Uint8Array;

/**
 * Node-only path-based COCO loaders (file I/O + image-path resolution).
 *
 * Wraps the browser-safe core in `coco.ts`. Reads the annotation JSON from disk
 * and installs a default fs-based image resolver replicating Python
 * `resolve_image_path` (direct path, common prefixes, recursive basename glob).
 */

/**
 * Read a COCO dataset from a JSON file on disk. Defaults `datasetRoot` to the
 * JSON file's directory and installs the fs-based image resolver unless the
 * caller supplied one. Mirrors Python `read_labels(json_path)`.
 */
declare function loadCoco(jsonPath: string, options?: ReadCocoOptions): Labels;
/**
 * Read multiple COCO splits from a directory of `*.json` annotation files. When
 * `jsonFiles` is omitted, discovers all top-level `.json` files (non-recursive).
 * Split names are filename stems. Tracks are independent per split. Mirrors
 * Python `read_labels_set`.
 */
declare function loadCocoSet(datasetPath: string, options?: ReadCocoOptions & {
    jsonFiles?: string[];
}): Record<string, Labels>;

/**
 * JABS (Jackson Lab Animal Behavior System) pose-file reader.
 *
 * A TypeScript port of the reader half of Python sleap-io's
 * `sleap_io/io/jabs.py` (v0.7.x, PR #371), which:
 *
 * - returns {@link PredictedInstance} objects (with per-point confidence
 *   scores), and
 * - emits static objects (arena corners, lixit, food hopper, …) as
 *   {@link UserROI} objects in `labels.staticRois` — `category: "arena"` for
 *   `corners`, `category: "anchor"` otherwise, and `source: "jabs"` — rather
 *   than as synthetic instances/skeletons in frame 0.
 *
 * JABS pose files are HDF5 on disk, so this reader is Node-only (it reads
 * through `openH5File`, which uses h5wasm/node) and is exported from the Node
 * entry point only.
 *
 * Supported pose versions: 2 (single mouse) through 6. Segmentation data (v6)
 * and per-file attributes such as `cm_per_pixel` are ignored, matching Python.
 *
 * The writer half (`convert_labels` / `write_jabs_v*`) is intentionally not
 * ported: per issue #99, `saveJabs` is lower priority since the common workflow
 * is a one-time JABS → SLP conversion.
 */

/** Ordered JABS keypoint names (pose versions 2–6). */
declare const JABS_DEFAULT_KEYPOINT_NAMES: readonly ["NOSE", "LEFT_EAR", "RIGHT_EAR", "BASE_NECK", "LEFT_FRONT_PAW", "RIGHT_FRONT_PAW", "CENTER_SPINE", "LEFT_REAR_PAW", "RIGHT_REAR_PAW", "BASE_TAIL", "MID_TAIL", "TIP_TAIL"];
/** Edge connections (by node index) for the default JABS skeleton. Root is BASE_NECK (3). */
declare const JABS_DEFAULT_EDGE_INDICES: Array<[number, number]>;
/** Symmetric node pairs (by node index) for the default JABS skeleton. */
declare const JABS_DEFAULT_SYMMETRY_INDICES: Array<[number, number]>;
/** Build a fresh copy of the default JABS "Mouse" skeleton. */
declare function makeJabsDefaultSkeleton(): Skeleton;
/**
 * The default JABS "Mouse" skeleton (12 nodes, 11 edges, 3 symmetries).
 *
 * Shared module-level instance used as the default for {@link loadJabs}.
 * Treat it as read-only; callers needing a mutable skeleton should use
 * {@link makeJabsDefaultSkeleton}.
 */
declare const JABS_DEFAULT_SKELETON: Skeleton;
/** Create a `Skeleton` with `numPoints` nodes connected in a line. */
declare function makeSimpleSkeleton(name: string, numPoints: number): Skeleton;
/**
 * Build a {@link PredictedInstance} from JABS prediction data.
 *
 * @param data - Keypoint locations as `(nNodes, 2)` in `[x, y]` order (JABS
 *   stores `[y, x]`; the reader flips before calling this).
 * @param confidence - Per-keypoint confidence scores, length `nNodes`.
 * @param skeleton - Skeleton to use for the instance.
 * @param track - Optional track to assign.
 * @returns A `PredictedInstance` with per-point scores, or `null` if no
 *   keypoint has positive confidence.
 */
declare function predictionToInstance(data: number[][], confidence: number[], skeleton: Skeleton, track?: Track | null): PredictedInstance | null;
/**
 * Convert JABS static-object keypoints into a {@link UserROI}.
 *
 * A single point becomes a `Point` geometry; multiple points become a
 * `MultiPoint`. Coordinates are kept in their stored order (static objects are
 * NOT y/x-flipped, unlike poses). Category is `"arena"` for `corners`,
 * `"anchor"` otherwise; `source` is `"jabs"`.
 */
declare function staticObjectToRoi(name: string, coords: number[][], video: Video): UserROI;
/** Options for {@link loadJabs}. */
interface LoadJabsOptions {
    /**
     * Skeleton to use for instances. Defaults to {@link JABS_DEFAULT_SKELETON}
     * (the JABS v2–6 "Mouse" skeleton). Must have one node per keypoint column.
     */
    skeleton?: Skeleton | null;
}
/**
 * Read a JABS pose file (HDF5) into a {@link Labels} object.
 *
 * Instances are {@link PredictedInstance} objects with per-point confidence
 * scores; v5+ static objects are loaded as {@link UserROI} static ROIs. The
 * associated {@link Video} filename is derived from the pose-file name
 * (`*_pose_est_vN.h5` → `*.avi`).
 *
 * Node-only (reads HDF5 via h5wasm).
 *
 * Divergence from Python: a missing file raises (matching Python's
 * `FileNotFoundError`), but Python's separate `os.R_OK` `PermissionError` for a
 * present-but-unreadable file is not replicated — such a file instead surfaces
 * whatever error the underlying h5wasm reader throws.
 *
 * @param labelsPath - Path to the JABS pose file.
 * @param options - Optional `skeleton` override.
 */
declare function loadJabs(labelsPath: string, options?: LoadJabsOptions): Promise<Labels>;

/**
 * DeepLabCut (DLC) format I/O — Node file-path wrappers + train/test splits.
 *
 * Node-only companion to the browser-safe `dlc.ts` core (mirrors the
 * `coco.ts` / `coco-node.ts` split). This module:
 *
 * - supplies a real-`fs` {@link DlcFileSystem} adapter and re-exposes the core
 *   readers as path-based `loadDlc` / `loadDlcProject` (plus fs-backed
 *   `isDlcFile` / `readDlcConfig` / `discoverConfig` / `isDlcProjectPath`);
 * - implements `loadDlcSplits`, which recovers a DLC project's train/test
 *   partition from its `Documentation_data-*.pickle` — this needs a Python
 *   pickle decoder built on `Buffer`, so it lives here and never enters the
 *   browser bundle.
 *
 * Exported only from the Node entry point (`src/index.ts`), never the browser
 * bundle (`src/index.browser.ts` exports the `dlc.ts` core).
 */

/** A {@link DlcFileSystem} backed by the Node `fs` module. */
declare const nodeDlcFileSystem: DlcFileSystem;
interface LoadDlcOptions {
    videoSearchPaths?: string[];
    config?: string | false | null;
    /** Accepted-and-ignored (PR #488 parity): openVideos, lazy, etc. */
    [key: string]: unknown;
}
/** Load DeepLabCut annotations from a single CSV file on disk. */
declare function loadDlc(filename: string, options?: LoadDlcOptions): Labels;
interface LoadDlcProjectOptions {
    videoSearchPaths?: string[];
    /** Accepted-and-ignored (PR #488 parity). */
    [key: string]: unknown;
}
/** Load an entire DeepLabCut project from its `config.yaml` on disk. */
declare function loadDlcProject(config: string, options?: LoadDlcProjectOptions): Labels;
/**
 * Check if a file on disk appears to be a DLC annotation CSV. Reads the file
 * and delegates the header sniff to {@link isDlcData}; any read error (missing/
 * empty file) yields `false`.
 */
declare function isDlcFile(filename: string): boolean;
/** Read a DLC project `config.yaml` on disk into a dictionary (or `null`). */
declare function readDlcConfig(p: string): Config | null;
/** Search upward from a CSV on disk for a DLC project `config.yaml`. */
declare function discoverConfig(csvPath: string, maxLevels?: number): string | null;
/** Whether a path on disk refers to a DLC project directory or `config.yaml`. */
declare function isDlcProjectPath(filename: string): boolean;
/**
 * Read train/test positional indices from a DLC Documentation pickle.
 *
 * The pickle is a 4-element list `[data, trainIndices, testIndices,
 * trainFraction]`. `trainIndices` (`meta[1]`) and `testIndices` (`meta[2]`) are
 * the only elements consumed. Real DeepLabCut writes these as numpy integer
 * ndarrays (decoded by {@link readPickle} into {@link NumpyArray}); a
 * hand-rolled writer may instead emit plain Python `list[int]`. Both are
 * supported here; the `-1` padding sentinel (from `enforce_train_fraction`) is
 * filtered out, mirroring Python `_read_dlc_split`.
 */
declare function readDlcSplit(picklePath: string): [number[], number[]];
/** Read the scorer name from the first row of a DLC CSV. */
declare function readCsvScorer(csv: string): string | null;
/** Reconstruct DLC's globally merged frame order as `(folder, filename)`. */
declare function dlcMergedOrder(projectDir: string, cfg: Config): Array<[string, string]>;
/** Warn if numeric filename order differs from DLC's lexicographic order. */
declare function warnIfNonlexicographic(merged: Array<[string, string]>): void;
interface LoadDlcSplitsOptions {
    shuffle?: number;
    trainFraction?: number;
    iteration?: number;
    videoSearchPaths?: string[];
    /** Accepted-and-ignored (PR #488/#492 parity). */
    [key: string]: unknown;
}
/**
 * Load DeepLabCut train/test splits from a project's Documentation pickle.
 *
 * @param config Path to a DLC project `config.yaml` (or its project directory).
 * @param options Selector + loader options ({@link LoadDlcSplitsOptions}).
 * @returns A {@link LabelsSet} with `"train"` and `"test"` keys.
 */
declare function loadDlcSplits(config: string, options?: LoadDlcSplitsOptions): LabelsSet;
/**
 * Decode a Python pickle into JS values, supporting the subset of opcodes
 * needed for DLC's `Documentation_data-*.pickle`: a shallow
 * `[data, trainIndices, testIndices, trainFraction]` list. `trainIndices` /
 * `testIndices` may be plain Python `list[int]` (as a hand-rolled writer emits)
 * **or** numpy integer ndarrays — which is what real DeepLabCut writes, since
 * `SplitTrials` slices `np.random.permutation(...)` and `save_metadata` pickles
 * the resulting `np.ndarray`s without a `list()` conversion.
 *
 * Numpy arrays are decoded via two reductions:
 *   - modern numpy (1.17+/2.x): `numpy[._]core.numeric._frombuffer(rawbytes,
 *     dtype, shape, order)` — a single `REDUCE`, with `rawbytes` carried by a
 *     `BYTEARRAY8` opcode;
 *   - older numpy: `numpy.core.multiarray._reconstruct(...)` + `BUILD` with
 *     state `(version, shape, dtype, fortran_order, rawdata)`, where `rawdata`
 *     is often a `_codecs.encode(latin1str, 'latin1')` bytes reduction.
 * The `numpy.dtype(name, ...)` reduction is decoded to a {@link NumpyDtype} so
 * the raw bytes can be interpreted (int8/16/32/64, signed/unsigned, byteorder).
 *
 * The DLC split reader only consumes `meta[1]` / `meta[2]`; the lossy `data`
 * payload need not be perfectly reconstructed, so any unrecognized reduction is
 * returned as an opaque marker object.
 */
declare function readPickle(buffer: Buffer): unknown;

/**
 * Render poses on a single frame.
 *
 * @param source - Labels, LabeledFrame, or array of Instances to render
 * @param options - Rendering options
 * @returns ImageData with rendered poses
 */
declare function renderImage(source: Labels | LabeledFrame | (Instance | PredictedInstance)[], options?: RenderOptions): Promise<ImageData>;
/**
 * Convert ImageData to PNG buffer (Node.js only).
 */
declare function toPNG(imageData: ImageData): Promise<Buffer>;
/**
 * Convert ImageData to JPEG buffer (Node.js only).
 */
declare function toJPEG(imageData: ImageData, quality?: number): Promise<Buffer>;
/**
 * Convert ImageData to data URL.
 */
declare function toDataURL(imageData: ImageData, format?: "png" | "jpeg"): Promise<string>;
/**
 * Save ImageData to a file.
 */
declare function saveImage(imageData: ImageData, path: string): Promise<void>;

/**
 * Check if ffmpeg is available in PATH.
 */
declare function checkFfmpeg(): Promise<boolean>;
/**
 * Render video with pose overlays.
 * Requires ffmpeg to be installed and in PATH.
 *
 * @param source - Labels or array of LabeledFrames to render
 * @param outputPath - Path to save the output video
 * @param options - Video rendering options
 */
declare function renderVideo(source: Labels | LabeledFrame[], outputPath: string, options?: VideoOptions): Promise<void>;

/**
 * Draw bounding boxes on an image.
 *
 * Each box is drawn as a closed path through its (rotation-aware) corners, with
 * an optional translucent fill, and—for `PredictedBoundingBox`—a "score" label
 * near the top-left corner. Rendered through an internal skia-canvas `Canvas`.
 * Port of `draw_bboxes` (overlays.py L363-510).
 *
 * @param image - RGBA ImageData, mutated in place.
 * @param bboxes - Bounding boxes to draw.
 * @param opts - `color` (default [0,255,0]), per-bbox `colors`, `lineWidth`
 *   (2), `fillAlpha` (0).
 * @returns The same ImageData.
 */
declare function drawBboxes(image: ImageData, bboxes: BoundingBox[], opts?: {
    color?: RGB;
    colors?: RGB[];
    lineWidth?: number;
    fillAlpha?: number;
}): ImageData;
/**
 * Draw ROI geometries on an image.
 *
 * Renders each ROI's GeoJSON geometry: polygons (with even-odd holes), points
 * and multipoints (filled circles, radius = max(lineWidth, 2)), and line
 * strings. Rendered through an internal skia-canvas `Canvas`. Port of
 * `draw_rois` + `_draw_geometry` (overlays.py L22-112, L513-640).
 *
 * @param image - RGBA ImageData, mutated in place.
 * @param rois - ROIs to draw.
 * @param opts - `color` (default [0,255,0]), per-ROI `colors`, `lineWidth` (2),
 *   `fillAlpha` (0).
 * @returns The same ImageData.
 */
declare function drawRois(image: ImageData, rois: ROI[], opts?: {
    color?: RGB;
    colors?: RGB[];
    lineWidth?: number;
    fillAlpha?: number;
}): ImageData;
/**
 * Draw centroids as filled circle markers on an image.
 *
 * Each centroid is drawn as a filled circle of radius `markerSize` at
 * `(centroid.x - offsetX, centroid.y - offsetY)`, in a single `color` or a
 * per-centroid `colors` list (cycled when shorter than the centroid list).
 * Rendered through an internal skia-canvas `Canvas`. Port of `draw_centroids`
 * (overlays.py, sleap-io PR #506).
 *
 * @param image - RGBA ImageData, mutated in place.
 * @param centroids - Centroids to draw.
 * @param opts - `color` (default [0,255,0]), per-centroid `colors`, `markerSize`
 *   (5), `alpha` (1), `offset` ([0,0]).
 * @returns The same ImageData.
 */
declare function drawCentroids(image: ImageData, centroids: Centroid[], opts?: {
    color?: RGB;
    colors?: RGB[];
    markerSize?: number;
    alpha?: number;
    offset?: [number, number];
}): ImageData;
/**
 * Apply an annotation overlay to an image, dispatching by type.
 *
 * Mirrors Python `_apply_overlay` (core.py L473-566): a `LabelImage` (or raw
 * Int32Array-backed object) routes to {@link drawLabelImage}; a non-empty list
 * routes to {@link drawMasks} / {@link drawRois} / {@link drawBboxes} with
 * per-item palette colors. A `list[LabelImage]` raises (per-frame dispatch must
 * happen at the renderVideo level), and unknown element types raise.
 *
 * @param image - RGBA ImageData, mutated in place.
 * @param overlay - A LabelImage, or a list of SegmentationMask / ROI / BoundingBox.
 * @param opts - `alpha` (0.3), `palette` ("distinct"), `outline` (false),
 *   `outlineWidth` (1), `outlineColor` (null), plus optional per-element
 *   `colors` for a list overlay. When `colors` is provided it overrides the
 *   positional `palette` coloring (used by callers to color overlays by track
 *   identity); it must match the overlay length and is ignored for label
 *   images. Mirrors Python `_apply_overlay` (core.py L473-566, PR #470).
 * @returns The same ImageData.
 */
declare function applyOverlay(image: ImageData, overlay: LabelImage | RawLabelImage | SegmentationMask | ROI | BoundingBox | SegmentationMask[] | ROI[] | BoundingBox[], opts?: {
    alpha?: number;
    palette?: PaletteName | string;
    outline?: boolean;
    outlineWidth?: number;
    outlineColor?: RGB | null;
    colors?: RGB[] | null;
}): ImageData;

export { BoundingBox, Centroid, Config, type CreateDataYamlOptions, DlcFileSystem, type ImageShape, Instance, JABS_DEFAULT_EDGE_INDICES, JABS_DEFAULT_KEYPOINT_NAMES, JABS_DEFAULT_SKELETON, JABS_DEFAULT_SYMMETRY_INDICES, LabelImage, LabeledFrame, Labels, LabelsSet, type LineFormat, type LoadDlcOptions, type LoadDlcProjectOptions, type LoadDlcSplitsOptions, type LoadJabsOptions, PaletteName, type ParseLabelFileOptions, type ParsedLabelFile, PredictedInstance, RGB, ROI, RawLabelImage, ReadCocoOptions, type ReadLabelsOptions, type ReadLabelsSetOptions, RenderOptions, SegmentationMask, Skeleton, Track, type TrackMateOptions, UserROI, Video, VideoOptions, type WriteLabelsOptions, applyOverlay, buildClassNamesFromBboxes, buildClassNamesFromRois, checkFfmpeg, classNamesFromConfig, createDataYaml, createSkeletonFromConfig, createSplitsFromLabels, denormalizeCoordinates, detectLineFormat, discoverConfig, dlcMergedOrder, drawBboxes, drawCentroids, drawRois, encodePng, isDlcFile, isDlcProjectPath, isTrackMateFile, loadCoco, loadCocoSet, loadDlc, loadDlcProject, loadDlcSplits, loadJabs, loadTrackMate, loadUltralytics, makeJabsDefaultSkeleton, makeSimpleSkeleton, nodeDlcFileSystem, normalizeCoordinates, parseDataYaml, parseLabelFile, predictionToInstance, probeImageSize, readCsvScorer, readDlcConfig, readDlcSplit, readLabels, readLabelsSet, readPickle, readTrackMateCsv, renderImage, renderVideo, saveImage, saveUltralytics, staticObjectToRoi, toDataURL, toJPEG, toPNG, warnIfNonlexicographic, writeBboxLabelFile, writeLabelFile, writeLabels, writeRoiLabelFile };
