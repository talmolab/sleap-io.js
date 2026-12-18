# API Reference

This document covers the public API exported from `src/index.ts`. All examples assume:
```ts
import {
  loadSlp,
  saveSlp,
  saveSlpToBytes,
  loadVideo,
  Video,
  Mp4BoxVideoBackend,
  Labels,
  LabeledFrame,
  Instance,
  PredictedInstance,
  Skeleton,
  Track,
  LabelsSet,
  SuggestionFrame,
  ROI,
  UserROI,
  PredictedROI,
  SegmentationMask,
  UserSegmentationMask,
  PredictedSegmentationMask,
  BoundingBox,
  UserBoundingBox,
  PredictedBoundingBox,
  Centroid,
  UserCentroid,
  PredictedCentroid,
  getCentroidSkeleton,
  CENTROID_SKELETON,
  LabelImage,
  UserLabelImage,
  PredictedLabelImage,
  normalizeLabelIds,
  readTrackMateCsv,
  loadTrackMate,
  isTrackMateFile,
  loadUltralytics,
  saveUltralytics,
  readLabels as readUltralytics,
  writeLabels as writeUltralytics,
  readLabelsSet as readUltralyticsSet,
  parseLabelFile,
  detectLineFormat,
  loadJabs,
  JABS_DEFAULT_SKELETON,
  makeJabsDefaultSkeleton,
  predictionToInstance,
  staticObjectToRoi,
  makeSimpleSkeleton,
  Identity,
  Instance3D,
  PredictedInstance3D,
  Camera,
  CameraGroup,
  RecordingSession,
  toDict,
  fromDict,
  toNumpy,
  fromNumpy,
  roisToGeoJSON,
  roisFromGeoJSON,
  writeGeoJSON,
  readGeoJSON,
} from "@talmolab/sleap-io.js";
```

## Core I/O

### `loadSlp(source, options)`
Read `.slp` from a path, URL, `File`, `FileSystemFileHandle`, or byte buffer.

```ts
const labels = await loadSlp("/data/session.slp", {
  openVideos: false,
  h5: { stream: "auto", filenameHint: "session.slp" },
});
```

- `source`: string path/URL, `File`, `FileSystemFileHandle`, `Uint8Array`, or `ArrayBuffer`.
- `options.openVideos` (default `true`): set `false` to skip opening video backends.
- `options.h5.stream`: `"auto" | "range" | "download"` (browser URL streaming).
- `options.h5.filenameHint`: helps name temporary files.
- `options.lazy` (default `false`): use lazy loading for on-demand frame materialization.
- `options.videoCache` (`VideoBackendCacheOptions`): frame-cache sizes and a shared `FrameCacheBudget` for the video backends `loadSlp` opens (see [Frame caches and memory](#frame-caches-and-memory)). The browser streaming reader opens only embedded videos, which keep no decoded-frame cache, so it applies to the main-thread reader (Node, `h5.stream: "download"`, or a browser without workers). `loadSlpSet` takes it too, sharing one budget across every file's videos.
- `options.format3`: what a later save may do with an SLP format 3.0 file: `"keep"` (default) loads it editable and saves keep format 3.0; `"view"` marks it view-only, so every SLP writer refuses it; `"edit"` saves it in the 2.x layout, dropping what that layout cannot store; `"ask"` throws `SlpFormat3ChoiceError` with a summary of the file, for applications that ask the user first. Without the option, a file holding content this version does not read (the summary's `unreadTables`) throws as `"ask"` does. Ignored for files before 3.0; any other value throws a `TypeError`. See "Opening a format 3.0 file" in the usage guide.
- `options.cleanLegacyPoints`: whether to clean up the points of a file older than SLP format 3.0, as Python sleap-io's `clean_legacy_points` (default `true`): hidden points get NaN coordinates and stay labelled (absent), and visible points without coordinates become hidden. `false` keeps the stored points as they are. Files in format 3.0 are never changed.
- `options.legacyHidden`: how hidden points in a file older than 3.0 are read, as Python's `legacy_hidden`: `"absent"` (default) or `"unlabeled"` (not labelled). `"unlabeled"` with `cleanLegacyPoints: false` throws a `TypeError`, as does any other value of either option, before anything is read. The same two options are taken by `loadSlpSet`, `readSlp`, `readSlpLazy` and `readSlpStreaming`. See "Hidden points in files older than format 3.0" in the usage guide.
- After a raw load, `labels.cleanLegacyPoints(legacyHidden?)` applies the same cleanup in memory and returns the number of points changed (0 unless `labels.sourceFormatId`, the `format_id` of the source file or of the last source save, is below 3.0). `sourceFormatId` is `null` for labels built in memory; a save marked as written to the source (`savedToSource: true` or `markSavedToSource`) in format 3.0 sets it to 3.0, and a 2.x source save keeps a value below 3.0 and otherwise leaves `null`, as Python's `Labels.source_format_id`. Copies saved without `savedToSource` leave `sourceFormatId` unchanged.

### `saveSlp(labels, filename, options)`
Write `.slp` (Node/Electron).

```ts
await saveSlp(labels, "/tmp/roundtrip.slp", {
  embed: false,
  restoreOriginalVideos: true,
});
```

- `options.embed`: which frame images to embed, as Python sleap-io's `embed`:
  - `true` / `"all"`: every labeled frame and every suggestion (`"all+suggestions"` is an alias)
  - `"user"`: user-labeled frames (user instances, negative frames, user centroids/boxes/masks/ROIs)
  - `"suggestions"` / `"user+suggestions"`
  - an explicit list of `[video, frameIdx]` pairs: exactly those frames
  - `"source"`: no images; restore source video paths before writing
  - `false` (default): no embedding (already-embedded images are still kept)
- `options.embedAllVideos` (default `true`, as Python's `embed_all_videos`): when embedding, a video with no frames to embed becomes an empty embedded video referencing the package (keeping its shape and source video), so the package is portable. `false` leaves such videos as external references.
- `options.onProgress(current, total, message)`: called as frames are read (`"Embedding frames"`) and written (`"Writing frames"`). Return `false` to cancel: the save throws `ExportCancelled`.
- `options.restoreOriginalVideos` (default `true`): keep original video paths.
- `options.imageFormat`: the image format embedded frames are stored in, as Python's `image_format`: `"png"` (lossless) or `"jpg"` (lossy, smaller); `"jpeg"` is stored as `"jpg"`. With it, frames already encoded in that format are stored verbatim and the rest are decoded and encoded in it, including the images of already-embedded videos stored in another format (a PNG package becomes a JPEG one); a grayscale video stores one-channel images. Omitted (default): new frames are stored as PNG and already-embedded images are copied as they are. See "Image format" in the usage guide.
- `options.imageQuality`: JPEG quality (0-100, default 95) with `"jpg"`, or PNG compression level (0-9) with `"png"`, as Python's `image_quality`. Needs an explicit `imageFormat`. Frames stored verbatim keep their bytes.
- Invalid `imageFormat` / `imageQuality` throw before anything is written.
- `options.slpVersion`: the layout written. `"auto"` (default) writes format 3.0 when the labels were last saved to their source in format 3.0; otherwise the 2.x layout for labels loaded with `format3: "edit"`; otherwise format 3.0 when the format 3.0 defaults are on (`setV3Defaults`), the labels were loaded from a 3.0 file (and not since saved to their source in the 2.x layout), or they hold what only 3.0 can store, including occluded estimates (hidden points with coordinates) unless the labels were loaded raw (`cleanLegacyPoints: false`) from a file older than 3.0 (with a warning); and the 2.x layout in every other case. `"v2"` always writes the 2.x layout and `"v3"` always format 3.0. Any other value throws before anything is written. See "Which layout a save writes" in the usage guide.
- `options.savedToSource`: set `true` when writing to the file `labels` were read from (so the save records both the written layout/`sourceFormatId` and the category catalog + instance links after the write succeeds). Leave unset for copies, drafts, and exports so `labels` are not mutated.

### `saveSlpToBytes(labels, options)`
Serialize Labels to SLP format and return the bytes. Works in both Node.js and browser environments.

```ts
const bytes: Uint8Array = await saveSlpToBytes(labels, { embed: false });
```

- `labels`: `Labels` object to serialize.
- `options`: the same `embed`, `embedAllVideos`, `onProgress`, `restoreOriginalVideos`, `imageFormat`, `imageQuality`, `unlabeledAs`, `slpVersion`, `preview`, and `savedToSource` options as `saveSlp` (when writing the returned bytes to the source file yourself, prefer calling `markSavedToSource(labels, { layout? })` after the write succeeds rather than setting `savedToSource: true`).
- Returns `Promise<Uint8Array>`.

### `markSavedToSource(labels, options?)`
Record that a full save of `labels` was written to the file they were read from (the file a later `"auto"` or in-place save targets).

```ts
import {
  saveSlpToBytes,
  markSavedToSource,
  type MarkSavedToSourceOptions,
} from "@talmolab/sleap-io.js";

const bytes = await saveSlpToBytes(labels, { slpVersion: "v3" });
await writeFileBytes(sourcePath, bytes);
markSavedToSource(labels, { layout: "v3" });
```

- `labels`: `Labels` object whose source file was just overwritten.
- `options` (`MarkSavedToSourceOptions`, exported from both entry points):
  - `options.layout`: concrete SLP layout written (`"v2" | "v3"`, i.e. `SlpLayout`). When omitted, resolved with `resolveSlpVersion(labels, "auto", { warn: false })`. Pass this when the save used an explicit `slpVersion` that may differ from `"auto"`. Throws a `TypeError` for any other value before mutating anything.
- Atomically updates both the remembered layout state (`sourceFormatId`, the layout kept by future `slpVersion: "auto"` saves, and clearing the raw-legacy exemption on `"v3"`) and the category catalog + instance links snapshot used by `checkInPlaceWritable`.
- Leave unmarked for copies, autosave drafts, and exports so `labels` are not mutated. See [Category catalog](#category-catalog) for the full consumer contract and lazy-label caveats.

### `loadVideo(source, options)`
Open a `Video` with an appropriate backend.

```ts
// From file path (Node.js) or URL (browser)
const video = await loadVideo("/data/movie.mp4", { openBackend: true });
const frame0 = await video.getFrame(0);
video.close();

// From File object (browser)
const video = await loadVideo(fileInput.files[0]);
```

- `source` (`VideoSource`): `string` (path or URL), `File`/`Blob` (browser), `string[]` or `File[]`/`Blob[]` (an image sequence, one image per frame; in-memory files need no `setImageBytesReader`; named `File`s are filtered to images and sorted, see `options.fileOrder`), or a `RangeSource` (name it with `options.filename`; without a name TIFF/MP4/SEQ are sniffed from the first bytes).
- `options.dataset`: dataset path for embedded HDF5 sources.
- `options.openBackend` (default `true`): set `false` for deferred open.
- `options.backend`: explicit backend type (`"mp4box"`, `"mediabunny"`, `"media"`, `"avi"`). HDF5/SLP, Norpix `.seq`, TIFF and image-sequence inputs select their dedicated backend automatically.
- `options.filename`: name (and extension) of a source that carries none.
- `options.tiffFormat`: TIFF frame layout to use instead of detecting it.
- `options.fileOrder`: frame order of a `File[]` image sequence: `"name"` (default) sorts by file name in plain character order, as Python sleap-io does, so labels made there on the same folder match (`img1`, `img10`, `img2`); `"natural"` compares numbers as numbers (`img1`, `img2`, `img10`); `"given"` keeps the order of the list. Files without an image extension and hidden files are left out, unless no file has one, when the list is used as given.
- `options.shape`, `options.fps`, `options.displayRange`, `options.grayscale`, `options.headers`: forwarded to the backend (see `CreateVideoBackendOptions`).
- `options.cacheSize`, `lookahead`, `bytesCacheBytes`, `decodedCacheBytes`, `prefetchAhead`, `prefetchBehind`, `cacheBytes`, `cacheBudget` (`VideoBackendCacheOptions`): frame-cache sizes and a shared `FrameCacheBudget`, forwarded to the backend; each backend takes the ones that apply to it (see [Frame caches and memory](#frame-caches-and-memory)). `createVideoBackend` takes the same options; a negative or non-finite size rejects with a `RangeError`.

## Video Backends

### `Video`
`Video` wraps a backend and exposes `shape`, `fps`, `getFrame`, `getFrameTimes`, and `close`.

```ts
const video = await loadVideo("/data/movie.mp4");
const timestamps = await video.getFrameTimes(); // number[] | null

// shape and fps have setters
video.shape = [100, 480, 640, 3];
video.fps = 30;
```

- `shape` and `fps` have both getters and setters.
- `getFrame(index, opts?)` accepts optional `GetFrameOptions` (`{ signal?, prefetch?, scrub?, pinned? }`) — pass `{ signal }` to cancel in-flight decodes.
- `getFrameTimes()` returns `null` if the backend does not implement it.
- `dtype` (`PixelDtype | null`): the backend's native sample type (`"uint16"` for a 16-bit TIFF), `"uint8"` for 8-bit-only backends, `null` without a backend.
- `getRawFrame(index, opts?)` → `RawPixelFrame | null`: `{ data, width, height, channels, dtype, min, max }` in native units, channel-interleaved (HWC). Uses the backend's `getRawFrame` (TIFF stacks, image sequences, and crop/grayscale wrappers of them); otherwise the 8-bit frame as `uint8`.

#### Virtual crops

`Video.crop` returns a virtual, on-read cropped view (no pixels are copied or
re-encoded). See [Virtual Cropping](cropping.md) for the full guide.

```ts
const view = full.crop([320, 200, 576, 456]); // [x1, y1, x2, y2], x2/y2 exclusive
view.shape; // [frames, 256, 256, channels]
view.cropRect; // [320, 200, 576, 456]
view.isCropped; // true
view.cropFill; // 0
view.sourceVideo === full; // true

// Region specs (exactly one): explicit rect, bbox, roi, or center+size.
full.crop(null, { bbox: [x1, y1, x2, y2] });
full.crop(null, { roi: myRoi, margin: 8 });
full.crop(null, { center: [cx, cy], size: [128, 128], fill: 0 });

// Coordinate helpers (identity passthrough on an uncropped video):
const local = view.toCropCoords(sourcePts); // subtract (x1, y1)
const back = view.toSourceCoords(local); // add (x1, y1)
```

- `Video.crop(crop?, opts?)` — one region spec across `crop` / `opts.bbox` /
  `opts.roi` / (`opts.center` + `opts.size`); plus `opts.margin`, `opts.fill`
  (out-of-bounds pad value, default `0`), and `opts.shareDecode` (default `true`,
  reuse the source decoder for mosaics).
- `Video.fromCrop(video, crop?, opts?)` — static wrapper around `video.crop(...)`
  (`video` must be a `Video`; path strings are unsupported in the JS port).
- Getters: `isCropped`, `cropRect` (`[x1,y1,x2,y2] | null`), `cropFill`.
- `toCropCoords(pts)` / `toSourceCoords(pts)` — NaN-preserving copies; accept
  `[x,y]` pairs or a flat interleaved buffer.
- Standalone primitives: `cropPoints`, `uncropPoints`, `cropFrame`, and the
  `CropVideoBackend` class are all exported (browser-safe).

### Frame caches and memory

Backends keep decoded frames in a cache for as long as they are open:
`Mp4BoxVideoBackend`, `WorkerMp4BoxBackend`, `MediaBunnyVideoBackend` and
`AviVideoBackend` up to `cacheSize` frames (default 120) as `ImageBitmap`s,
`ImageVideoBackend` up to `bytesCacheBytes` (128 MB) of read bytes plus
`decodedCacheBytes` (64 MB) of decoded frames, and `TiffVideoBackend` up to
`cacheBytes` (256 MB).

- `backend.clearCache?.()` frees a backend's decoded frames (closing its
  `ImageBitmap`s) without closing it: the parsed index, decoder setup and byte
  source stay, so the next `getFrame` decodes again. Use it for a video that is
  not being viewed. Read-ahead in flight is cancelled; a `getFrame` in flight
  still resolves to its frame. `CropVideoBackend` and `GrayscaleVideoBackend`
  forward it to the backend they wrap. Backends without a frame cache
  (`.seq`, HDF5, `MediaVideoBackend`) don't have it.
- `backend.setCacheOptions?.(options)` changes sizes on an open backend.
  `options` is a `VideoCacheOptions`, with the names the constructors take:
  `cacheSize` and `lookahead` (frames; mp4/MediaBunny/AVI, `lookahead` only
  mp4), `bytesCacheBytes`, `decodedCacheBytes`, `prefetchAhead` and
  `prefetchBehind` (`ImageVideoBackend`), `cacheBytes` and `prefetchAhead`
  (`TiffVideoBackend`). Each backend applies the options that concern it and
  ignores the others, so one settings object can be passed to every video. A
  smaller cache evicts down to its new size at once, least recently used
  first (for the mp4 backends, frames that were never returned before ones
  that were); read-ahead sizes apply from the next read. A negative or
  non-finite size throws a `RangeError` and changes nothing. The wrappers
  forward it.

  ```ts
  // Apply changed preferences to every open video.
  for (const video of labels.videos) {
    video.backend?.setCacheOptions?.({ cacheSize: 60, lookahead: 30, cacheBytes: 128 << 20 });
  }
  ```
- `FrameCacheBudget` bounds the total across videos. Pass one instance as
  `cacheBudget` to every backend (constructor option of all six backends
  above, `WorkerMp4BoxBackend` included). Each backend still evicts within its
  own size. When a backend's cache grows and the members' total is over
  `maxBytes`, the budget evicts from the *other* members, least recently used
  video first (a video is used when `getFrame` or `decodeAhead` is called on
  it), until the total fits. Nothing is closed or reopened: an evicted video
  just decodes again when it is next read.

  ```ts
  const cacheBudget = new FrameCacheBudget(1024 ** 3); // 1 GiB for all videos
  const a = new Mp4BoxVideoBackend(fileA, { cacheBudget });
  const b = await TiffVideoBackend.create(fileB, { cacheBudget });
  cacheBudget.totalBytes; // bytes held by a and b together
  cacheBudget.setMaxBytes(512 * 1024 ** 2); // evicts at once if over
  ```

  The video being read is never evicted by the budget (a decode would lose
  the frame it is decoding); it is bounded by its own size. Nor is each
  video's most recently returned frame. So the total can exceed `maxBytes`
  by the part of the active video's own cache above the budget, plus one
  frame per other video; keep per-video sizes below the budget for a tight
  bound. Bytes counted: 4 per pixel for an `ImageBitmap`, the buffer size of
  `ImageData`, decoded TIFF pixels and read image bytes. `close()` and
  `clearCache()` give a video's bytes back. Members: `maxBytes`,
  `totalBytes`, `memberCount`, `setMaxBytes(n)`.

  The budget holds its videos weakly, so it never keeps a backend alive. A
  backend you drop without `close()` stays a member, and its frames stay
  evictable, until it is garbage collected; then its remaining bytes are
  given back and `memberCount` no longer counts it. `close()` is still the
  prompt way to leave.
- `createVideoBackend`, `loadVideo` and `loadSlp` (`options.videoCache`)
  forward all of the above (`VideoBackendCacheOptions`: the
  `VideoCacheOptions` sizes plus `cacheBudget`) to the backends they build.
- **Lifetime of a returned frame.** `getFrame` returns the cached object
  itself: don't close or modify it. An `ImageBitmap` stays open until your
  code next yields (an `await`), unless you call `clearCache()`,
  `setCacheOptions()` or `close()` on that backend before then (a shared
  budget never closes a video's most recently returned frame); after that
  any call into the backend, or another video's read under a shared budget,
  may close it, so copy it (e.g. `drawImage` onto your own canvas) before your next
  `await` if you need it longer. `ImageData` frames (image sequences, TIFF)
  are never closed.

### `Mp4BoxVideoBackend`
Browser-only backend for `.mp4` with WebCodecs + mp4box. Supports range requests when the server honors `Range` and falls back to full download.

```ts
// From URL
const backend = new Mp4BoxVideoBackend("/data/movie.mp4");

// From File or Blob (browser)
const backend = new Mp4BoxVideoBackend(file);

const video = new Video({ filename: "/data/movie.mp4", backend });
const t = await video.getFrameTimes();
```

Constructor: `new Mp4BoxVideoBackend(source: string | File | Blob, options?)`

Notes:
- Requires WebCodecs (`VideoDecoder`, `EncodedVideoChunk`).
- Uses a `Range: bytes=0-0` probe to detect range support (no longer requires HEAD).
- Provides precise frame timestamps via `getFrameTimes()`.
- `getFrame()` uses an async queue internally to prevent race conditions, and accepts optional `GetFrameOptions` (including `signal`, `prefetch`, `scrub`, `pinned`).
- Honors MP4/MOV edit lists (`elst`) and exposes `hiddenLeadingFrames` (see below).

### MP4/MOV edit lists and `hiddenLeadingFrames`
Clips cut between keyframes with stream copy (e.g., `ffmpeg -ss 1.0 -i in.mp4 -t 9 -c copy out.mp4`) keep leading samples back to the previous keyframe as decode references and mark them hidden in an `elst` edit list. `Mp4BoxVideoBackend`, `WorkerMp4BoxBackend`, and `MediaBunnyVideoBackend` (MP4/MOV containers only) keep those samples for decoding while excluding them from public frame indexing, so frame `0` is the first shown frame — matching ffmpeg and Python `sleap-io`:

- `shape[0]`, `getFrame()`, `getFrameTimes()`, `decodeAhead()`, and `nearestKeyframe()` all use public (shown) frame indices.
- `VideoBackend.hiddenLeadingFrames` (`number | undefined`, `0` or unset when nothing is hidden) reports how many leading frames the edit list hid. It is also included on `Mp4ParseResult` and forwarded by `CropVideoBackend` and `GrayscaleVideoBackend`.
- Older versions (`sleap-io.js <= 0.5.17` and `0.6.0-alpha.0`–`0.6.0-alpha.2`) counted hidden leading frames, so callers can subtract `backend.hiddenLeadingFrames` to migrate old label frame indices.

Two low-level edit-list helpers and the `EditListEntry` interface are exported from both the Node and browser entry points:

```ts
import {
  editListStartTime,
  countHiddenLeadingSamples,
  type EditListEntry,
} from "@talmolab/sleap-io.js";

const entries: EditListEntry[] = [{ segment_duration: 9000, media_time: 1024 }];
const startTime = editListStartTime(entries); // 1024 (or null if no media-mapping edit)
const hidden = countHiddenLeadingSamples([0, 512, 1024, 1536], startTime); // 2
```

- `EditListEntry`: `{ segment_duration: number; media_time: number }` (`segment_duration === 0` is ignored; `media_time === -1` denotes an empty gap edit).
- `editListStartTime(entries)`: returns the `media_time` of the first edit entry that maps media, or `null` when there is no edit list or only empty edits.
- `countHiddenLeadingSamples(sortedTimes, startTime)`: returns how many presentation-ordered samples start before `startTime` (returns `0` if `startTime === null` or if every sample would be hidden).

### `TiffVideoBackend`
TIFF stacks as video (port of Python `TiffVideo`), decoded lazily by a built-in
reader (no extra dependency). Selected automatically for `.tif`/`.tiff`.

```ts
const backend = await TiffVideoBackend.create(source, {
  filename: "stack.tif",   // name for a RangeSource / nameless Blob
  format: "THW",           // skip layout detection (e.g. from a saved .slp)
  shape: [n, h, w, 1],     // trusted frame count when the page count is unknown
  displayRange: [0, 4095], // initial display window
  cacheBytes: 256 << 20,   // decoded-frame LRU budget
  prefetchAhead: 1,        // frames decoded ahead in the direction of travel
});
```

- `source`: local path (Node, or any runtime with `setFileByteSourceFactory`), `http(s)`/`gs://` URL, `File`/`Blob`, `RangeSource`, or `ByteSource`.
- `shape` `[T, H, W, C]` (`C` is that of the raw frames: 1 gray, 3 RGB, 4 RGBA, ...), `fps` (ImageJ/OME metadata or the option), `format` (`TiffLayout`), `dtype` (`PixelDtype`), `rawChannels`, `displayChannels` (3 when `getFrame` shows color, else 1: the first channel, gray), `series` (`TiffSeriesInfo`: `kind`, `shape`, `axes`, `sizeT`, `sizeZ`, `sizeC`, `order`, `samples`, `fps`), `keepOpen`.
- `getFrame(i, opts?)`: 8-bit RGBA `ImageData`; non-uint8 data is mapped with `displayRange` (auto: min/max of the first, middle and last frames that can be read, estimated once). MinIsWhite is shown inverted. `opts.signal` aborts (resolves `null`); `opts.prefetch: false` / `opts.scrub` skip read-ahead.
- `getRawFrame(i, opts?)`: native values (`RawPixelFrame`), as a copy that the caller may modify; palette images are expanded to 8-bit RGB.
- `displayRange` (get/set, `null` = automatic), `getDisplayRange()`, `computeAutoDisplayRange()`.
- `planeIndex(t, z?, c?)` / `planeCoords(i)`: hyperstack plane ↔ frame index.
- `close()` releases the byte source.
- Errors: `UnsupportedTiffError` (`feature`, `value`; extends `UnsupportedVideoFormatError`) for unsupported compression/photometric/bit depth; `TiffFormatError` for corrupt or truncated files and pages over 1 GiB.
- Saved in `.slp` in the form of Python's `{"type": "TiffVideo", "shape", "filename", "grayscale", "keep_open", "format", "fps"}`.
- Decoding runs on the calling thread (no worker).

Lower-level exports: `TiffFile` (lazy page/IFD access), `isTiffBytes`,
`ByteSource` adapters (`BlobByteSource`, `RangeByteSource`, `UrlByteSource`,
`MemoryByteSource`, `openByteSource`, `setFileByteSourceFactory`), and raw-frame
helpers (`rawToRgba`, `pixelMinMax`, `cropRawFrame`, `selectRawChannel`).

### `ImageVideoBackend`
Image sequences (one image per frame). `ImageVideoBackend.create({ filename?, files?, fileOrder?, reader?, shape?, displayRange? })`: pass `files` (`File[]`/`Blob[]`) to read frames from in-memory files without a global reader; without `filename` they are filtered to images and sorted by name as Python sleap-io does (see `options.fileOrder` of `loadVideo`), with it `files[i]` is frame `i`. TIFF images decode with the built-in reader; for deeper-than-8-bit TIFFs `getRawFrame()` returns native values and `displayRange` (default: min/max of the first frame that can be read and is not blank) keeps the display stable across frames.

### `Hdf5VideoBackend`
Used for `.slp`, `.h5`, or `.hdf5` sources (embedded frames).

- Selected automatically by `loadVideo()` for HDF5 inputs.
- Decodes embedded PNG/JPEG frames in browsers; raw frames require `shape` + `channelOrder`.
- Color PNG/JPEG frames stored with BGR channel order (`channel_order` attribute; files below format 1.4 default to BGR) are returned as RGB in browsers. Outside a browser `getFrame()` returns the stored bytes, in the order given by `backend.embeddedChannelOrder`; the crop wrapper, and the grayscale wrapper when it collapses channels, decode them to RGB (with the optional `skia-canvas` package on Node). As in Python sleap-io, the order applies only to 3-channel PNG/JPEG images: raw pixel frames and images with alpha are returned as stored outside a browser.
- Saving a new embed from a BGR source re-encodes its color frames as RGB PNGs, or in `imageFormat` when one is given (decoding them needs `skia-canvas` on Node).

### `MediaVideoBackend`
Browser fallback when WebCodecs/mp4box is unavailable.

- Uses `HTMLVideoElement` + canvas.
- No `getFrameTimes()` support.

## Labels & Model Classes

Key types:

- `Labels`, `LabeledFrame`, `Instance`, `PredictedInstance`
- `Skeleton`, `Track`
- `Video`, `SuggestionFrame`, `LabelsSet`
- `Camera`, `CameraGroup`, `RecordingSession`, `InstanceGroup` (camera/3D utilities)
- `Identity` (ground-truth animal identity across sessions)
- `Instance3D`, `PredictedInstance3D` (3D keypoint data)
- `LazyDataStore`, `LazyFrameList` (lazy loading)
- `ROI`, `UserROI`, `PredictedROI` (spatial annotations)
- `SegmentationMask`, `UserSegmentationMask`, `PredictedSegmentationMask` (binary masks)
- `BoundingBox`, `UserBoundingBox`, `PredictedBoundingBox` (detection/tracking)
- `Centroid`, `UserCentroid`, `PredictedCentroid` (point detections/tracking)
- `LabelImage`, `UserLabelImage`, `PredictedLabelImage` (dense instance segmentation)
- `Point` has fields `{ xy, visible, complete, labeled?, score?, name? }` where `labeled` (SLP format 3.0; absent means `true`) distinguishes unlabelled from hidden points and `score` is an optional confidence value.
- `LabeledFrame.isNegative` (`boolean`, default `false`): marks negative-annotated frames.
- `SuggestionFrame.group` (`string`, default `"default"`): the suggestion group name.

```ts
const skeleton = new Skeleton(["nose", "tail"]);
const inst = Instance.fromArray([[10, 20], [30, 40]], skeleton);
const video = new Video({ filename: "/data/movie.mp4" });
const frame = new LabeledFrame({ video, frameIdx: 0, instances: [inst] });
const labels = new Labels({ labeledFrames: [frame], skeletons: [skeleton], videos: [video] });

// Add a video with deduplication
labels.addVideo(video); // no-op if already present
```

### Frame and track index lookups

`Labels` builds lazy `Map` indices for O(1) frame and track lookups, replacing linear scans through `labeledFrames`. The frame-aware `find()` / `getCentroids()` / `getBboxes()` / `getMasks()` / `getLabelImages()` / `getRois()` methods use these indices internally when both `video` and `frameIdx` are passed.

```ts
// O(1) frame lookup
const lf = labels.getFrame(video, 42);  // LabeledFrame | null

// O(1) track annotation lookup, sorted by frameIdx
const annotations = labels.getTrackAnnotations(video, track);

// Force index rebuild after external mutations
labels.reindex();
```

Indices are built lazily on first access and auto-invalidated when frames are added or videos replaced. See the [Lazy Loading](#lazy-loading) section below for the caveat that applies when the `Labels` is lazy.

### Deep copy and video remapping

`Labels.copy()` produces a fully independent copy of a `Labels` object with consistent internal references — frame videos point to the copy's video objects, instance skeletons point to the copy's skeletons, etc. Both eager and lazy `Labels` are supported.

`Labels.replaceVideos()` rewrites video references across every collection in one call: `labeledFrames`, `suggestions`, `sessions`, `staticRois`, `temporalRois`, `masks`, `labelImages`, and `centroids`.

```ts
// Deep copy (eager or lazy — matches the original)
const copy = labels.copy();

// Suppress backend auto-opening on the new copy (faster, safer for bulk ops)
const detached = labels.copy({ openVideos: false });

// Replace video references — specify both old and new
labels.replaceVideos({ oldVideos: [oldVid], newVideos: [newVid] });

// Or infer old from current
labels.replaceVideos({ newVideos: [newVid] });

// Or pass a Map
labels.replaceVideos({ videoMap: new Map([[oldVid, newVid]]) });
```

`LazyDataStore.copy()` duplicates the underlying HDF5 column arrays so that two `Labels` wrapping the same source file can diverge safely.

### Frame merging

Merge annotations from one `LabeledFrame` into another with strategy-aware handling. `LabeledFrame.mergeAnnotations(other, strategy?, threshold?)` supports six strategies, applied across all annotation modalities (centroids, bboxes, masks, label images, ROIs). To populate a single `LabeledFrame` in the first place, see [Adding annotations to frames](#adding-annotations-to-frames) below.

| Strategy | Behavior |
|---|---|
| `"keep_original"` | Keep self only, discard everything from `other` |
| `"keep_new"` | Replace self's annotations with (copies of) `other`'s |
| `"keep_both"` *(default)* | Deduplicate by object identity, union both sets (items from `other` are shallow-copied before insertion) |
| `"replace_predictions"` | Keep user annotations from self; drop self's predicted and take all predicted from `other` |
| `"auto"` | Spatially match by centroid distance; user beats predicted; add unmatched |
| `"update_tracks"` | Spatially match and cascade track assignments only |

The `auto` and `update_tracks` strategies compare centroid distances against `threshold` (default `5.0` px). Empty masks and ROIs whose centroid is `null` are skipped by the matcher.

Under `"auto"`, mask merging honors the `fromPredicted` provenance link *before* spatial matching: if a user mask in either frame links to a predicted mask in the other (by object identity), that pair is matched regardless of distance, and only falls back to centroid proximity when no link exists. Other annotation modalities have no `fromPredicted` link, so they are unaffected.

The strategy argument is typed as `MergeStrategy`, re-exported from the package root for type-safe call sites:

```ts
import type { MergeStrategy } from "@talmolab/sleap-io.js";

const strategy: MergeStrategy = "auto";
lfA.mergeAnnotations(lfB, strategy, 3.0);
```

```ts
// Default behavior (keep_both): dedupe by identity, union everything
lfA.mergeAnnotations(lfB);

// Spatial auto merge with a 3 px threshold
lfA.mergeAnnotations(lfB, "auto", 3.0);

// Keep only predicted updates from other, leave user annotations alone
lfA.mergeAnnotations(lfB, "replace_predictions");
```

## Lazy Loading

Load SLP files with on-demand frame materialization for better performance on large datasets.

```ts
// Load lazily - only metadata is parsed initially
const labels = await loadSlp("large_dataset.slp", { lazy: true });
console.log(labels.isLazy);  // true

// Access individual frames on demand
const frame = labels.labeledFrames.at(0);

// Materialize all frames when needed
labels.materialize();
console.log(labels.isLazy);  // false
```

Key classes:

- **`LazyDataStore`**: Holds raw HDF5 column data; supports `materializeFrame(idx)`, `materializeAll()`, `copy()`, and `toNumpy()` fast path.
- **`LazyFrameList`**: Array-like container with `at(idx)`, `length`, `toArray()`, `[Symbol.iterator]()`, and `materializedCount`.

> **Note:** `labels.getFrame()` and `labels.getTrackAnnotations()` **throw** on lazy `Labels`. These O(1) lookups rely on fully materialized frame/track indices and would otherwise silently return stale or partial results. You have two options, both of which trigger full materialization under the hood:
>
> 1. Call `labels.materialize()` explicitly, then use the O(1) lookups.
> 2. Call `labels.find({ video, frameIdx })`, which materializes internally on first call and then uses the same O(1) index. It returns `LabeledFrame[]` — take the first element.
>
> Both paths do the same amount of work on the first call; there's no cheap "lazy-preserving" variant of frame lookup by `(video, frameIdx)`.

```ts
// Option 1: materialize first, then O(1) lookup
labels.materialize();
const lf = labels.getFrame(video, 42);

// Option 2: find() — equivalent, materializes on first call
const [frame] = labels.find({ video, frameIdx: 42 });   // LabeledFrame | undefined
```

## ROI & Segmentation Masks

Spatial annotations stored alongside pose data (SLP format 1.5+).

### `ROI`
Region of interest with GeoJSON-like geometry. `ROI` is abstract; use `UserROI` or `PredictedROI` for construction, or use the static factory methods which return `UserROI`.

```ts
// Create from polygon vertices
const roi = ROI.fromPolygon([[0,0], [100,0], [100,100], [0,100]], {
  category: "region",
});

// Create from multi-polygon
const roi = ROI.fromMultiPolygon([
  [[[0,0], [10,0], [10,10], [0,10], [0,0]]],
  [[[20,20], [30,20], [30,30], [20,30], [20,20]]],
]);

// Predicted ROI with confidence score
const pred = new PredictedROI({
  geometry: { type: "Polygon", coordinates: [[[0,0],[10,0],[10,10],[0,10],[0,0]]] },
  score: 0.95,
});

// Properties
roi.bounds;       // { minX, minY, maxX, maxY }
roi.area;         // polygon area
roi.centroidXy;   // [x, y]
roi.isBbox;       // true if axis-aligned rectangle
roi.isPredicted;  // false for UserROI, true for PredictedROI

// Explode multi-geometries into individual ROIs (preserves subclass)
const parts = roi.explode();  // ROI[]

// Convert to GeoJSON Feature
const feature = roi.toGeoJSON();

// Convert to mask
const mask = roi.toMask(480, 640);
```

> **Note:** `ROI.fromBbox()` and `ROI.fromXyxy()` are deprecated. Use `BoundingBox.fromXywh()` or `BoundingBox.fromXyxy()` instead.

> **Note:** `ROI.video` is retained for static ROIs (arena boundaries, chamber outlines stored on `labels.staticRois`); `ROI.frameIdx` was removed in v0.3.0. Frame-bound ROIs derive their frame from the parent `LabeledFrame` — attach them with `lf.append(roi)`.

### `SegmentationMask`
RLE-encoded binary mask. `SegmentationMask` is abstract; use `UserSegmentationMask` or `PredictedSegmentationMask` for direct construction. The `fromArray()` factory returns `UserSegmentationMask`.

```ts
// Create from 2D boolean array
const mask = SegmentationMask.fromArray(boolArray, 480, 640, {
  category: "segmentation",
});

// Create from array with stride (downsampled prediction)
const mask = SegmentationMask.fromArray(data, 120, 160, {
  stride: 4,  // sets scale to [0.25, 0.25]
});

// Predicted mask with score and optional score map
const pred = new PredictedSegmentationMask({
  rleCounts, height: 480, width: 640,
  score: 0.92,
  scoreMap: new Float32Array(480 * 640),  // optional per-pixel confidence
});

// Properties
mask.data;                // Uint8Array (decoded)
mask.area;                // pixel count
mask.bbox;                // { x, y, width, height }
mask.isPredicted;         // false for User, true for Predicted
mask.scale;               // [number, number] spatial scale (default [1, 1])
mask.offset;              // [number, number] spatial offset (default [0, 0])
mask.hasSpatialTransform; // true if scale != [1,1] or offset != [0,0]
mask.imageExtent;         // { height, width } in image coordinates

// Resample to target size (removes spatial transform)
const fullRes = mask.resampled(480, 640);

// Trace the actual mask boundary as closed polygon rings in image space
// (honors scale/offset). Disjoint blobs and holes each get their own ring;
// an empty mask returns []. Pure data — works in the browser.
const rings = mask.contours();   // number[][][]

// Convert to a polygon ROI tracing the real outline: a Polygon (one blob,
// holes nested as interior rings) or MultiPolygon (disjoint blobs). A
// predicted mask yields a PredictedROI carrying its score.
const roi = mask.toPolygon();

// Convert to BoundingBox object (with metadata)
const bb = mask.toBbox();
```

> **`toPolygon()` traces the boundary** (as of v0.5.0) rather than returning the
> bounding-box rectangle. For the axis-aligned box use `mask.bbox` or
> `mask.toBbox()`. The traced outline is exact and axis-aligned ("staircase");
> consumers wanting smooth curves can post-process the rings (e.g. Chaikin
> subdivision — the demo does this). `get data()` memoizes the decoded raster, so
> repeated `data`/`area`/`bbox`/`contours()` reads decode the RLE once (treat the
> returned buffer as read-only).

**Adopting predictions (human-in-the-loop).** `PredictedSegmentationMask.toUser()`
mirrors `Instance.fromPredicted`: it returns a new `UserSegmentationMask` that
copies the RLE raster and carries over metadata (`name`, `category`, `source`,
`track`, `trackingScore`, `instance`, `scale`, `offset`) while dropping
prediction-only fields (`score`, `scoreMap`). It sets `fromPredicted` on the
returned mask as a provenance link.

```ts
const userMask = pred.toUser();      // userMask.fromPredicted === pred
const detached = pred.toUser(false); // detached.fromPredicted === null
```

> **Note:** like `Instance.fromPredicted`, the mask's `fromPredicted` link IS
> persisted to the SLP format. It is stored as an index into the saved mask list
> and re-linked on read, so it survives a save/load round-trip as long as the
> source prediction is also saved (in the same or another frame). If the source
> prediction is not saved, the link loads as `null`. Recording at least one link
> bumps the SLP `format_id` to 2.4; the column is always written and reads are
> presence-gated, so files written before this column existed load the link as
> `null`.

`LabeledFrame.unusedPredictedMasks` returns the predicted masks in a frame that
no user mask has adopted — the mask analogue of `LabeledFrame.unusedPredictions`.
A prediction is adopted when a user mask in the same frame links to it via
`fromPredicted` (checked first, by identity) or, lacking a link, spatially
overlaps it (bbox-centroid within 5 px). The remaining unclaimed predictions are
returned, e.g. for surfacing unreviewed detections in a proofreading UI.

#### Rendering masks in the browser

`drawMasks` and `drawLabelImage` are **browser-safe** raster compositors (pure
`ImageData` blending — no `skia-canvas`, no Node built-ins). They are exported
from the browser entry, so a UI can composite masks onto a `<canvas>`
client-side without the Node `renderImage` path:

```ts
import { drawMasks } from "@talmolab/sleap-io.js"; // browser build

const ctx = canvas.getContext("2d");
ctx.drawImage(videoFrame, 0, 0);
const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
drawMasks(img, frame.masks, {
  colors: frame.masks.map(maskColorRgb),  // e.g. by track identity
  alpha: 0.45,
});
ctx.putImageData(img, 0, 0);

// Crisp vector outlines on top, from the data model:
for (const mask of frame.masks) {
  for (const ring of mask.contours()) {
    ctx.beginPath();
    ctx.moveTo(ring[0][0], ring[0][1]);
    for (const [x, y] of ring) ctx.lineTo(x, y);
    ctx.closePath();
    ctx.stroke();
  }
}
```

The vector overlays (`drawBboxes`, `drawRois`, `drawCentroids`, `applyOverlay`)
and the full `renderImage`/`renderVideo` pipeline draw through `skia-canvas` and
remain Node-only (main entry). See `demo/` for a complete browser example that
fills masks with `drawMasks` and outlines them with smoothed `contours()`.

`renderImage`/`renderVideo` auto-draw a frame's `centroids` (filled circle
markers, colored by track via the pose palette, scoped to the rendered video),
so a centroid-only frame renders without an explicit overlay. `drawCentroids`
is also exported for standalone use:

```ts
import { drawCentroids } from "@talmolab/sleap-io.js"; // Node (skia-canvas)

drawCentroids(imageData, frame.centroids, {
  colors: frame.centroids.map(centroidColorRgb), // e.g. by track identity
  markerSize: 5,
  alpha: 1,
});
```

### `BoundingBox`
Axis-aligned or rotated bounding box for detection/tracking workflows. `BoundingBox` is abstract; use `UserBoundingBox` or `PredictedBoundingBox` for direct construction.

Bounding boxes use corner coordinates (`x1`, `y1`, `x2`, `y2`) as their primary storage. Center-based properties (`xCenter`, `yCenter`, `width`, `height`) are available as computed getters.

Construct a user-annotated bbox and attach it to a frame:

```ts
const bbox = new UserBoundingBox({
  x1: 0, y1: 20, x2: 100, y2: 100,
  category: "animal",
});

// The parent LabeledFrame provides video + frameIdx context
let lf = labels.getFrame(labels.videos[0], 3);
if (!lf) {
  lf = new LabeledFrame({ video: labels.videos[0], frameIdx: 3 });
  labels.append(lf);
}
lf.append(bbox);
```

Construct a predicted bbox with confidence score:

```ts
const predBbox = new PredictedBoundingBox({
  x1: 0, y1: 20, x2: 100, y2: 100,
  score: 0.95,
});
```

Factory methods (return `UserBoundingBox`):

```ts
const fromCorners = BoundingBox.fromXyxy(10, 20, 110, 100);  // corner coords
const fromTopLeft = BoundingBox.fromXywh(10, 20, 100, 80);   // top-left + size
```

Properties and conversions:

```ts
// Stored properties
bbox.x1; bbox.y1; bbox.x2; bbox.y2;  // corner coordinates
bbox.angle;      // rotation in radians (default 0)

// Computed properties
bbox.xCenter;    // (x1 + x2) / 2
bbox.yCenter;    // (y1 + y2) / 2
bbox.width;      // abs(x2 - x1)
bbox.height;     // abs(y2 - y1)
bbox.xyxy;       // [x1, y1, x2, y2] (axis-aligned bounding box)
bbox.xywh;       // { x, y, width, height }
bbox.corners;    // number[][] (4 corner points, respects rotation)
bbox.bounds;     // { minX, minY, maxX, maxY }
bbox.area;       // width * height
bbox.centroidXy; // [x, y]
bbox.isPredicted; // true for PredictedBoundingBox
bbox.isRotated;  // true if angle != 0

// Conversion
const roi = bbox.toRoi();              // Polygon ROI
const mask = bbox.toMask(480, 640);    // SegmentationMask
```

### `Centroid`
Point representing the center of an object. `Centroid` is abstract; use `UserCentroid` or `PredictedCentroid`.

```ts
// Create user centroid (attach to a frame to provide video + frameIdx context)
const c = new UserCentroid({ x: 100, y: 200, track });
let lf = labels.getFrame(video, 0);
if (!lf) {
  lf = new LabeledFrame({ video, frameIdx: 0 });
  labels.append(lf);
}
lf.append(c);

// Create predicted centroid with confidence
const pc = new PredictedCentroid({
  x: 50, y: 60, z: 3.5,
  score: 0.95,
  trackingScore: 0.8,
  track,
  name: "spot1", source: "trackmate",
});
let lf1 = labels.getFrame(video, 1);
if (!lf1) {
  lf1 = new LabeledFrame({ video, frameIdx: 1 });
  labels.append(lf1);
}
lf1.append(pc);

// Properties
c.xy;           // [x, y]
c.yx;           // [y, x] (row, col)
c.xyz;          // [x, y, z | null]
c.isPredicted;  // false for User, true for Predicted

// Convert to single-node Instance
const inst = pc.toInstance();  // PredictedInstance with centroid skeleton

// Create from Instance (center of mass, bbox center, or anchor node)
const centroid = Centroid.fromInstance(instance);
const centroid = Centroid.fromInstance(instance, { method: "bboxCenter" });
const centroid = Centroid.fromInstance(instance, { method: "anchor", node: "head" });

// Instance convenience method (requires centroid.ts import)
const centroid = instance.toCentroid();
const centroid = instance.toCentroid("anchor", "head");

// Instance centroid shortcut (no Centroid object, just coordinates)
instance.centroidXy;  // [x, y] | null (mean of visible points)
```

#### Centroid Skeleton
```ts
// Shared single-node skeleton for centroid conversions
const skel = getCentroidSkeleton();  // Skeleton(["centroid"])
CENTROID_SKELETON === getCentroidSkeleton();  // true (singleton)
```

### `Labels` Annotation Access

Annotations (`Centroid`, `BoundingBox`, `SegmentationMask`, `LabelImage`, frame-bound `ROI`) live on individual `LabeledFrame` instances, not on `Labels`. The `Labels` getters return flattened read-only views across all frames; mutation always goes through the owning frame.

```ts
// Read-only property getters (flat views across all frames)
labels.rois;           // ROI[]
labels.masks;          // SegmentationMask[]
labels.bboxes;         // BoundingBox[]
labels.centroids;      // Centroid[]
labels.labelImages;    // LabelImage[]
labels.identities;     // Identity[]
labels.categories;     // Category[]: the category catalog with metadata (see below)
labels.staticRois;     // Static (video-level) ROIs, e.g. arena boundaries
labels.temporalRois;   // Frame-bound ROIs (flat view across frames)

// Filtered queries (all support `predicted` filter; frame-aware filters use O(1) indices)
labels.getRois({ video, frameIdx: 0, category: "arena", predicted: false });
labels.getMasks({ video, category: "segmentation", predicted: true });
labels.getBboxes({ video, frameIdx: 0, predicted: true });
labels.getCentroids({ video, frameIdx: 0, track, predicted: true });
labels.getLabelImages({ video, frameIdx: 0, track, category: "cell" });

// Note: getRois({ video }) returns only frame-bound ROIs for that video.
// For static ROIs, use labels.staticRois directly.

// Add a video (deduplicates automatically)
labels.addVideo(video);
```

#### Adding annotations to frames

Use `LabeledFrame.append(annotation)` to add any annotation type. It routes by runtime type to the appropriate per-frame list (`lf.centroids`, `.bboxes`, `.masks`, `.labelImages`, `.rois`) and handles `Instance` and `PredictedInstance` as well. If you know the target list at the call site, you can also push directly.

> **Note:** `Labels` and `LabeledFrame` each have an `append()` method. `labels.append(lf)` adds a `LabeledFrame` to a `Labels` (and also registers its video and tracks). `lf.append(annotation)` adds an annotation to a single `LabeledFrame`. They're different operations at different levels of the hierarchy.

```ts
import {
  Labels,
  LabeledFrame,
  UserCentroid,
  UserBoundingBox,
  UserSegmentationMask,
} from "@talmolab/sleap-io.js";

// Build a frame with mixed annotations
const lf = new LabeledFrame({ video, frameIdx: 5 });
lf.append(new UserCentroid({ x: 100, y: 200, track }));
lf.append(new UserBoundingBox({ x1: 50, y1: 50, x2: 150, y2: 150 }));
lf.append(UserSegmentationMask.fromArray(maskData, 480, 640));

// Or push directly if you know the type
lf.centroids.push(new UserCentroid({ x: 10, y: 20 }));

// Pass frames as labeledFrames when constructing Labels
const labels = new Labels({ labeledFrames: [lf], videos: [video], skeletons: [skeleton] });

// To mutate an existing Labels, look up the target frame first
let existing = labels.getFrame(video, 5);
if (!existing) {
  existing = new LabeledFrame({ video, frameIdx: 5 });
  labels.append(existing);
}
existing.append(anotherBbox);
```

Static ROIs (video-level, e.g. arena boundaries) live on `labels.staticRois`. Use `labels.addStaticRoi(roi)` to add one — the method also registers the ROI's track on `labels.tracks` if present:

```ts
labels.addStaticRoi(arenaRoi);
```

#### SLP format versions

In the 2.x layout, the SLP format version (`format_id`) is set automatically based on content. Whether a save writes format 3.0 instead is decided by the writers' `slpVersion` option (see `saveSlp`):

| Version | Trigger |
|---------|---------|
| 1.5 | ROIs or masks present |
| 1.6 | ROIs with instance associations |
| 1.7 | Bounding boxes |
| 1.8 | Label images |
| 1.9 | Identities or predicted annotations |
| 2.0 | BBox corner-based format |
| 2.1 | Spatial metadata (scale/offset) |
| 2.2 | Chunked label image storage |
| 2.3 | Virtual video crops present |
| 2.4 | Persisted mask `fromPredicted` provenance link |
| 2.5 | Identity links or embeddings on detections |
| 2.7 | Categories on detections |
| 2.8 | Recording session frame groups |
| 3.0 | Every table stored as columns (written when `slpVersion` selects format 3.0) |

##### Skeletons (`/skeletons_json`)

A format 3.0 file written by this version stores its skeletons in a top-level
`/skeletons_json` dataset (a scalar fixed-length byte string of UTF-8 JSON)
instead of the legacy `skeletons` and `nodes` keys of the `/metadata` `json`
attribute, which HDF5 caps at 64 KiB. Its `/metadata` lists `skeletons_json` in
`required_features`, so readers that don't know the dataset refuse the file
instead of loading it without skeletons. The dataset holds one object per
skeleton, in skeleton order:

```json
[{"name":"fly","nodes":["head","thorax","wingL","wingR"],"edges":[[1,0],[1,2],[1,3]],"symmetries":[[2,3]]}]
```

Edges and symmetries are indices into the skeleton's own `nodes` (each
symmetry smaller index first); `name` is left out for a skeleton without one.
Every reader reads the dataset when the file has it and the legacy JSON
otherwise, and ignores NUL bytes after the JSON (an in-place save leaves them,
see "Saving in place" in the usage guide). The 2.x layout is unchanged; when
its skeletons don't fit the attribute, `slpVersion: "auto"` saves format 3.0
(naming the reason in its warning) and `"v2"` throws.
`buildSkeletonsJson(labels)` returns the dataset's text, and
`buildMetadataJson(labels, { omitSkeletons: true })` the attribute's.

##### Virtual Crops (Format 2.3+)

A [virtually-cropped video](cropping.md) stores its crop rect in a dedicated
top-level `/video_crops` dataset (a single JSON string), written **only when at
least one video is cropped**. Its `videos_json` entry describes the **uncropped
source**, and its `source_video` is the uncropped original — so a reader that does
not understand `/video_crops` simply loads the full-frame source (a graceful, lossy
degrade, never an error).

```json
[
  { "video": 2, "crop": [128, 96, 384, 352], "fill": 0 },
  { "video": 5, "crop": [0, 0, 256, 256], "fill": 0 }
]
```

- `video` — integer index into the `videos_json` video list.
- `crop` — `[x1, y1, x2, y2]` in **source** pixel coordinates, `x2`/`y2` exclusive.
- `fill` — out-of-bounds fill value (regions outside the source are padded, not
  clamped).

The presence of any crop bumps `format_id` to `2.3`. Files with no crops are
byte-identical to earlier versions (no `/video_crops` dataset, no version bump).

## Label Images (Dense Segmentation)

Dense integer label images for instance segmentation workflows (Cellpose, StarDist, SAM, Mask R-CNN output). Each pixel stores an object ID (0 = background, positive integers = objects) with per-object metadata (track, category, name).

`LabelImage` is abstract; use `UserLabelImage` or `PredictedLabelImage`, or use the static factory methods which return `UserLabelImage`.

### Creating Label Images

```ts
// From a 2D integer array. Tracks are NOT created by default — pass them
// explicitly, or set `createTracks: true` to auto-create one per label ID.
const li = LabelImage.fromArray(
  new Int32Array([0, 0, 1, 1, 0, 2, 2, 0, 0]),
  3, 3,  // height, width
  { tracks: [trackA, trackB] },
);

// Pure segmentation (no tracking): omit tracks (objects carry track = null).
const segLi = LabelImage.fromArray(maskData, 480, 640);
// Opt in to auto-created tracks named by label ID:
const trackedLi = LabelImage.fromArray(maskData, 480, 640, { createTracks: true });

// From segmentation masks (composites multiple binary masks)
const li2 = LabelImage.fromMasks(masks);

// From per-object binary masks (SAM / Mask R-CNN output)
const li3 = LabelImage.fromBinaryMasks(
  [mask1_2d, mask2_2d, mask3_2d],
  {
    tracks: [trackA, trackB, trackC],
    categories: ["cell", "cell", "debris"],
    scores: [0.95, 0.88, 0.72],  // creates PredictedLabelImage if provided
  },
);

// Batch creation from a stack of 2D arrays (one per frame)
const labelImages = LabelImage.fromStack({
  data: [frame0_2d, frame1_2d, frame2_2d],
  tracks: new Map([[1, trackA], [2, trackB]]),
  createTracks: true,  // auto-create Track objects from label IDs
});

// Attach each label image to its frame
labelImages.forEach((li, i) => {
  let lf = labels.getFrame(video, i);
  if (!lf) {
    lf = new LabeledFrame({ video, frameIdx: i });
    labels.append(lf);
  }
  lf.append(li);
});
```

Frame and video context for label images comes from the parent `LabeledFrame`. Factory methods return plain `UserLabelImage` objects; use `lf.append(li)` to attach them to a frame.

### Properties and Methods

```ts
// Data access
li.data;       // Int32Array (flat, row-major)
li.height;     // number
li.width;      // number
li.objects;    // Map<number, LabelImageObjectInfo>
li.nObjects;   // number of objects
li.labelIds;   // sorted unique non-zero label IDs in data
li.tracks;     // Track[] from object metadata
li.categories; // Set<string> from object metadata

// Spatial transforms (for downsampled predictions)
li.scale;               // [number, number] (default [1, 1])
li.offset;              // [number, number] (default [0, 0])
li.hasSpatialTransform; // boolean
li.imageExtent;         // { height, width } in image coordinates

// Mask extraction
const mask = li.getObjectMask(1);         // Uint8Array for label ID 1
const mask = li.getTrackMask(trackA);     // Uint8Array for all objects with trackA
const mask = li.getCategoryMask("cell");  // Uint8Array for all "cell" objects

// Iteration over objects
for (const [track, category, binaryMask] of li.items()) {
  console.log(track?.name, category, binaryMask.length);
}

// Conversion
const masks = li.toMasks();                       // SegmentationMask[]
const bboxes = li.toBboxes();                     // BoundingBox[]
const fullRes = li.resampled(480, 640);           // new LabelImage at full resolution

// Predicted label image
li.isPredicted;  // false for UserLabelImage, true for PredictedLabelImage
// PredictedLabelImage also has: score, scoreMap, scoreMapScale, scoreMapOffset
```

### `LabelImageObjectInfo`

Per-object metadata stored in `LabelImage.objects`:

```ts
interface LabelImageObjectInfo {
  track: Track | null;
  category: string;
  name: string;
  instance: Instance | null;
  score?: number | null;           // per-object confidence (PredictedLabelImage)
  trackingScore?: number | null;   // per-link tracking cost
}
```

### `normalizeLabelIds()`

Normalize label IDs across multiple frames so each Track or category gets a globally consistent ID. Mutates label images in place.

```ts
// Normalize by track (default) — each Track gets a unique, consistent ID
const trackMap: Map<Track, number> = normalizeLabelIds(labelImages);

// Normalize by category — same category string gets the same ID
const catMap: Map<string, number> = normalizeLabelIds(labelImages, { by: "category" });
```

## Identity & 3D Data Structures

### `Identity`

Ground-truth animal identity that persists across videos, sessions, and experiments. Unlike `Track` (which represents a temporal trajectory within a single video), `Identity` represents the actual animal.

```ts
const id = new Identity({ name: "mouse_A", color: "#ff0000" });

id.name;      // "mouse_A"
id.color;     // "#ff0000"
id.metadata;  // Record<string, unknown>
```

### `Instance3D` and `PredictedInstance3D`

3D keypoint data from multi-camera triangulation.

```ts
// User-annotated 3D instance
const inst3d = new Instance3D({
  points: [[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]],
  skeleton,
  score: 0.95,
});

inst3d.nVisible;  // number of non-NaN keypoints
inst3d.isEmpty;   // true if all keypoints are NaN/null

// Predicted 3D instance (with per-keypoint scores)
const pred3d = new PredictedInstance3D({
  points: [[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]],
  skeleton,
  score: 0.95,
  pointScores: [0.99, 0.87],
});
```

### Category catalog

Detections name their category with a string (`instance.category`,
`bbox.category`, ...). `labels.categories` is the catalog, as Python
sleap-io's `Labels.categories`: each `Category` has a `name` and string
`metadata` (for example a color), and the catalog may list categories no
detection uses.

The SLP readers (2.x and format 3.0, every read path) and the analysis HDF5
reader fill it from the file (`/categories/name` with
`meta_owner`/`meta_key`/`meta_val`, or `category_names` with
`category_metadata`). The writers write it first, then any other category a
detection names, so metadata and unused categories survive a round trip. The
2.x streaming writer (`openSlpWriter` with the 2.x layout, and
`saveSlpMergedFromStores` when it writes 2.x) writes the header's `categories`
but no per-detection category links.

- `copy()` copies the catalog and each instance's category; `extract()` keeps
  the catalog entries the extracted detections use, as Python does;
  `merge()` adds the other labels' entries whose names these labels lack (an
  entry of the same name here wins).
- **Names identify categories.** A detection's string names the *first*
  catalog entry with that name. If the catalog holds two entries of the same
  name (Python allows it), every detection linked to the second one is linked
  to the first when this library writes the file.
- **Equal categories are one entry.** Categories with the same name and the
  same metadata (whatever the order of its keys) are written once, at the
  first one's place, and the readers leave out catalog entries that repeat an
  earlier one, as Python sleap-io does. Entries of the same name with
  different metadata stay separate. Files written by Python sleap-io before
  it applied this rule can hold an entry per detection (a file of N boxes of
  the category `"body"` held N entries named `"body"`): every reader gives
  such a file one `Category` per distinct name and metadata, with each
  detection's category and score as stored. A full save writes the short
  catalog; an in-place save leaves the file's `/categories` and
  `/categories/links` as they are, which is still consistent.
- Metadata values are strings, as Python declares them
  (`dict[str, str]`). An analysis HDF5 file whose `category_metadata` holds
  other JSON values (numbers, booleans, objects, `null`) reads them back as
  their JSON text (`true` becomes `"true"`, where Python's `str()` would give
  `"True"`).
- **In-place saves.** An in-place save rewrites only the label tables, so
  it can't write `/categories`, `/categories/links` or `/identity/links`.
  `checkInPlaceWritable` therefore refuses (the caller does a full save)
  when, compared with the file the labels were read from:
  - the catalog changed (compared with the on-disk side's `categories` when
    the caller gives them, otherwise with the catalog recorded when the labels
    were read; labels not read from a file that have a catalog refuse);
  - an instance's category or identity, or their scores, changed;
  - instances were added or removed while any instance is linked, or (eager
    labels) a linked instance moved to another row. Any add or remove in a
    linked file takes the full-save path, also a harmless append after the
    last linked instance;
  - the labels are lazy and have links (rows can't be checked without reading
    every frame): call `buildLabelTableUpdate`, which materializes them,
    before `buildExpectedSidecars`, and the check is exact.

  **Consumer contract.** Both the remembered layout (`_slpLayout`,
  `sourceFormatId`, raw-legacy exemption) and the in-place sidecar state
  (category catalog and instance links) track the file the labels were read
  from. Saving copies elsewhere (autosave drafts, exports, packages) needs
  nothing and mutates none of that state on `labels`. After a full save **to
  that file**, mark it once its bytes are on disk, or the remembered layout
  stays unchanged and the next in-place save of a catalog/link edit is refused
  and a full save follows:
  - `saveSlp(labels, sourcePath, { savedToSource: true })` and `saveSlpSet`
    with `savedToSource` mark both layout and catalog/links themselves after
    the file is written (a save that fails marks nothing);
  - after writing the bytes of `saveSlpToBytes` / `saveSlpStructureToBytes`
    (plus any appended frames) to the source path yourself, call
    `markSavedToSource(labels)` (or `markSavedToSource(labels, { layout })`
    when the save used an explicit `slpVersion` — `"v2"` or `"v3"` — that may
    differ from `"auto"`), before any further edit. When `layout` is omitted,
    it is resolved with `resolveSlpVersion(labels, "auto", { warn: false })`.
    Their `savedToSource` option marks when the bytes are built, before you
    write them, so prefer `markSavedToSource`;
  - `openSlpWriter(labels, { savedToSource: true })` marks both layout and
    catalog/links on `close()` (when the bytes are returned) or `writeToSink`
    (after the sink closes). It requires the frames to be appended in the order
    the labels hold them; otherwise the recorded rows are wrong.

  Limits: a marked save of **lazy** labels with links can't say what links
  the file holds (a lazy save copies the store's links, not edits of frames
  already read), so the check refuses until the file is read again or a save
  of materialized labels is marked. Two live `Labels` of one file: after one
  is saved and marked, an in-place save from the other would mix its tables
  with the first one's links, so don't keep a second live `Labels` of a file
  you overwrite.
  Build the `expected` side with `buildExpectedSidecars(labels)`. Categories
  of boxes, centroids, masks and ROIs are not checked (no annotation edit is).
  `buildLabelTableUpdate` materializes lazy labels in either layout, so an
  in-place save of lazy labels costs what an eager one does.

```ts
import { Category } from "@talmolab/sleap-io.js";

labels.categories = [
  new Category({ name: "adult", metadata: { color: "#ff0000" } }),
];
instance.category = "adult";
```

### 3D Fields on Existing Types

```ts
// Labels.identities — all ground-truth identities
labels.identities;  // Identity[]

// Camera.size — image dimensions
camera.size;  // [width, height] | undefined

// InstanceGroup — links identity and 3D data to multi-camera groups
group.identity;    // Identity | undefined
group.instance3d;  // Instance3D | undefined
group.points;      // delegates to instance3d.points if available
```

### Lossless, lazy-native session grouping

Cross-camera grouping (`FrameGroup` / `InstanceGroup`) round-trips losslessly
through read → object model → write **without** materializing frames, on all
three read paths (eager, lazy, streaming). Instead of resolving the grouping
against a materialized frame table at read time, the model stores the as-read
index refs (`camcorder_to_lf_and_inst_idx_map` and `labeled_frame_by_camera`)
and resolves them lazily:

```ts
// Typed access — same public API as before, now lazy under the hood.
const fg = labels.sessions[0].frameGroups.get(0)!;
fg.instanceGroups[0].instanceByCamera; // Map<Camera, Instance> (resolved on demand)
fg.labeledFrameByCamera;               // Map<Camera, LabeledFrame> (resolved on demand)
```

Under the lazy reader, resolving one cross-camera ref materializes only that one
frame (via `Labels.frameAt(i)`); an untouched session serializes straight from
the stored refs with **zero** frame materialization. Mutating a group (accessing
its map, then editing/reordering instances) re-derives indices from the live
objects on write, so edits are reflected correctly.

On write, the `sessions_json` shape matches Python `sleap-io`'s `session_to_dict`
byte-for-byte: `calibration` is keyed `cam_0`, `cam_1`, … (with each camera's
`name` kept as a field inside its dict), while `camcorder_to_video_idx_map`,
`camcorder_to_lf_and_inst_idx_map`, and `labeled_frame_by_camera` are keyed by the
bare integer camera index (`"0"`, `"1"`, …). These are two different key spaces on
purpose — both Python and sleap-io.js resolve cameras by their **order** in
`calibration` / positional index, so the calibration key string is cosmetic. This
is a convergence to Python's existing format, **not** a new on-disk feature, so it
does **not** bump `format_id` (that namespace is shared with Python, which already
defines 2.5+). Reading stays tolerant of legacy name-keyed calibration, so loading
an older file and re-saving upgrades the sessions to the canonical shape in place.

### Raw `sessions_json` access (`rawJson` / `rawSessionsJson`) — deprecated

> **Deprecated / transitional, opt-in only.** The typed session model above is
> now a faithful projection of `sessions_json`, so consumers should read typed
> objects rather than this raw dict. `rawJson` is a temporary bridge that will be
> removed once LUCID migrates. It is **`undefined` by default** — pass
> `{ rawSessions: true }` to a read entrypoint to capture it. Capturing it
> deep-clones the whole session payload (doubling session memory in
> `Labels.copy()`), which is why it is off by default.

```ts
// OPT-IN: capture the verbatim parsed sessions_json dict per session.
const labels = await readSlp(path, { rawSessions: true });
labels.sessions[0].rawJson;
//   -> { calibration, camcorder_to_video_idx_map,
//        camcorder_to_lf_and_inst_idx_map, frame_group_dicts, metadata, ... }

// Index-aligned convenience getter (derived from sessions, no stored field)
labels.rawSessionsJson;         // Array<Record<string, unknown> | undefined>
labels.rawSessionsJson[0];      // === labels.sessions[0].rawJson

// Default (no option): rawJson is undefined, no clone, no copy() bloat.
const lean = await readSlp(path);
lean.sessions[0].rawJson;       // undefined
```

`rawSessions` is accepted by `readSlp`, `readSlpLazy`, and `readSlpStreaming`.
When captured, `rawJson` exposes every key, including ones sleap-io.js does not
itself model.

Caveats (when captured):

- **Read-time snapshot.** `rawJson` is captured at read time and is NOT updated
  when you mutate the object model afterwards.
- **Never re-written to disk.** Writes are rebuilt from the object model (the
  single source of truth); `rawJson` is a pure in-memory read surface over the
  already-existing `sessions_json` dataset. It is not stored in `provenance` or
  the `/metadata` blob, so saving does not bloat those.
- **Index-aligned.** `rawSessionsJson[i]` corresponds to `sessions[i]`; entries
  are `undefined` for sessions constructed in-memory or read without
  `rawSessions`.

#### Metadata round-trip (Option 1)

Opaque `metadata` dicts round-trip losslessly through read → object model →
write at every level — `RecordingSession.metadata` (including nested
`metadata.lucid`), `FrameGroup.metadata`, `InstanceGroup.metadata`, and
`CameraGroup.metadata`. Arbitrary unknown keys survive by JSON-equality.

> Note: `CameraGroup.metadata` previously read back as `{}` (silently dropped on
> read); it is now populated from `calibration.metadata`.

#### Object-model write limitations (Option 3)

The write path (`serializeSession`) rebuilds `sessions_json` from a fixed field
set, so it is lossless for everything sleap-io.js structurally models —
per-camera intrinsics/extrinsics (`name`, `rotation`, `translation`, `matrix`,
`distortions`, `size`), `cam_N`-keyed `calibration` with `name` kept as a field,
integer-index-keyed `camcorder_to_video_idx_map` /
`camcorder_to_lf_and_inst_idx_map` / `labeled_frame_by_camera`, and all `metadata`
dicts. `camcorder_to_lf_and_inst_idx_map`
now survives losslessly — it is derived from live objects when the group was
mutated, and otherwise falls back to the as-read index refs (so it is preserved
even in lazy mode). The following remain recoverable only via `rawSessions`:

1. Any unmodeled top-level key NOT under a `metadata` sub-dict (at session /
   per-camera / frame-group / instance-group level) is dropped.
2. Frame groups with zero instance groups are skipped entirely on write.
3. Frame groups are keyed by `frame_idx`; groups sharing (or missing) a
   `frame_idx` collapse to one entry on read (a pre-existing fidelity gap).

> Legacy note: older sleap-io.js builds keyed `calibration` by camera `name`
> when a camera had a distinct name, diverging from Python's `cam_N` convention.
> Reading tolerates both (cameras resolve by order); re-saving canonicalizes to
> `cam_N`.

## SLEAP Analysis CSV export

Export `Labels` to the SLEAP Analysis CSV — one row per animal per frame with
columns `track, frame_idx, instance.score, {node}.score, {node}.x, {node}.y, …`
(node columns sorted alphabetically; missing points, points marked not visible
and user-instance scores are empty cells). `labelsToCsv` is browser-safe
(returns the string); `saveLabelsCsv` writes to disk (Node).

"One row per animal" uses the Analysis HDF5 export's selection, like Python
`sleap_io.save_csv(..., format="sleap")` (sleap-io PR #591): a prediction is
skipped when a user instance in the same frame was made from it
(`fromPredicted`) or is on the same track; in a single-instance project any user
instance replaces the frame's predictions; other predictions are kept.

```ts
import { labelsToCsv, saveLabelsCsv } from "@talmolab/sleap-io.js";

const csv = labelsToCsv(labels);               // string (browser + Node)
await saveLabelsCsv(labels, "out.csv");        // Node file write

// Span the whole video: emit NaN rows for unlabeled frames, padded to the video
// length when known (mirrors the Analysis-HDF5 export; sleap-io PR #480).
await saveLabelsCsv(labels, "out.csv", { includeEmpty: true });

// Write every user and predicted instance instead of one row per animal.
labelsToCsv(labels, { preferUserInstances: false });

// Other options: video (Video | index filter), includeScore (default true),
// startFrame / endFrame (inclusive / exclusive).
```

## GeoJSON I/O

Convert ROIs to/from GeoJSON format.

```ts
// Convert ROIs to GeoJSON FeatureCollection
const geojson = roisToGeoJSON(labels.rois);

// Serialize to JSON string
const json = writeGeoJSON(labels.rois);

// Parse GeoJSON back to ROIs
const rois = roisFromGeoJSON(geojson);
const rois = readGeoJSON(jsonString);
```

## TrackMate CSV I/O

Import TrackMate (ImageJ/Fiji) CSV tracking exports as `PredictedCentroid` objects. Node.js only.

```ts
import { readTrackMateCsv, loadTrackMate, isTrackMateFile } from "@talmolab/sleap-io.js";

// Check if a file is a TrackMate spots CSV
isTrackMateFile("data_spots.csv");  // true/false

// Load spots CSV (auto-detects sibling _edges.csv and .tif video)
const labels = readTrackMateCsv("data_spots.csv");
labels.centroids;  // PredictedCentroid[]
labels.tracks;     // Track[] (from TRACK_ID column)

// With explicit options
const labels = readTrackMateCsv("data_spots.csv", {
  edgesPath: "data_edges.csv",  // optional, auto-detected from _spots suffix
  video: "data.tif",            // optional, auto-detected from _spots suffix
});

// Public API alias
const labels = loadTrackMate("data_spots.csv");
```

TrackMate CSV format:
- `*_spots.csv` — spot detections with `POSITION_X`, `POSITION_Y`, `POSITION_Z`, `FRAME`, `QUALITY`, `TRACK_ID`
- `*_edges.csv` — frame-to-frame linkages; `LINK_COST` is stored as `trackingScore` on target centroids

## Ultralytics YOLO I/O

Read and write [Ultralytics YOLO](https://docs.ultralytics.com/datasets/) datasets — pose, detection, and segmentation. A dataset is a directory of `data.yaml` + per-split `images/` and `labels/`. The format of each label line is auto-detected by value count. Node.js only (directory-based I/O).

```ts
import { loadUltralytics, saveUltralytics } from "@talmolab/sleap-io.js";

// Load a split (auto-detects pose/detection/segmentation per line)
const labels = loadUltralytics("path/to/yolo_dataset", { split: "train" });
labels.labeledFrames;  // pose instances (5 + 3k value lines)
labels.bboxes;         // UserBoundingBox / PredictedBoundingBox (5 / 6 value lines)
labels.rois;           // UserROI from segmentation polygons

// Pointing at data.yaml directly also works
loadUltralytics("path/to/yolo_dataset/data.yaml");

// Write a dataset (default task "pose"; also "detect" / "segment")
await saveUltralytics(labels, "out_dir", { splitRatios: { train: 0.8, val: 0.2 } });
await saveUltralytics(labels, "out_dir", { task: "detect" });   // writes labels.bboxes
await saveUltralytics(labels, "out_dir", { task: "segment" });  // writes labels.rois
```

Lower-level helpers are also exported: `parseLabelFile(path, skeleton, [h, w], { classNames })` returns `{ instances, rois, bboxes }`; `detectLineFormat(parts)` returns `"detection" | "detection_conf" | "segmentation" | "pose"`; plus `writeLabelFile`, `writeBboxLabelFile`, `writeRoiLabelFile`, `readLabelsSet`, `parseDataYaml`, `createDataYaml`, and `createSkeletonFromConfig`.

Label-line formats (coordinates normalized to `[0, 1]`):
- **Detection** — `class_id x_center y_center width height [confidence]` → `UserBoundingBox` (5 values) or `PredictedBoundingBox` (6 values).
- **Segmentation** — `class_id x1 y1 x2 y2 … xn yn` → `UserROI` polygon (multi-polygons are exploded on write; interior holes are dropped with a warning).
- **Pose** — `class_id x_center y_center width height x1 y1 v1 … xn yn vn` → `Instance` (visibility `0` = invisible, `1`/`2` = visible).

> **Image I/O note:** image dimensions are read from the file header (PNG/JPEG/GIF/BMP/TIFF) rather than by decoding pixels. On write, frames backed by an on-disk image file are copied verbatim; frames yielding raw `ImageData` pixels are encoded to PNG; otherwise the frame is skipped with a warning. The `imageFormat`/`imageQuality` options apply only to the raw-pixel PNG path.

## JABS Pose I/O

Read [JABS](https://github.com/KumarLabJax/JABS-behavior-classifier) (Jackson Lab Animal Behavior System) pose files. JABS files are HDF5 on disk, so this reader is Node.js only. Matches Python sleap-io v0.7.0 (PR #371): instances are `PredictedInstance` objects with per-point confidence, and static objects are `UserROI`s rather than synthetic skeletons.

```ts
import { loadJabs } from "@talmolab/sleap-io.js";

// Read a JABS pose file (pose versions 2–6). Async (HDF5 via h5wasm).
const labels = await loadJabs("recording_pose_est_v5.h5");

labels.labeledFrames;   // frames of PredictedInstance poses
labels.tracks;          // one Track per JABS identity (v2 → a single track "1")
labels.staticRois;      // static objects as UserROI (also in labels.rois)
labels.videos[0];       // Video named after the pose file (…_pose_est_vN.h5 → ….avi)

// Optional: override the skeleton (must have one node per keypoint column)
const labels2 = await loadJabs("recording_pose_est_v2.h5", { skeleton: myMouseSkeleton });
```

Static objects become `UserROI`s with `source: "jabs"` and `category: "arena"` for `corners` (or `"anchor"` otherwise); a single-point object (e.g. `lixit`) is a `Point` geometry, multi-point (e.g. `corners`) is a `MultiPoint`. The default `JABS_DEFAULT_SKELETON` is the 12-node "Mouse" skeleton; `makeJabsDefaultSkeleton()`, `predictionToInstance()`, `staticObjectToRoi()`, and `makeSimpleSkeleton()` are also exported.

> JABS coordinates are stored `(y, x)` and flipped to `(x, y)` on read. Static-object coordinates are kept as-stored. The writer (`saveJabs`) is not yet implemented — the common path is a one-time JABS → SLP conversion.

## Skeleton Codecs

### JSON (jsonpickle format)
```ts
import { readSkeletonJson, isSkeletonJson } from "@talmolab/sleap-io.js";

const skeleton = readSkeletonJson(jsonString);
```

### Training Config
```ts
import { readTrainingConfigSkeletons, isTrainingConfig } from "@talmolab/sleap-io.js";

const skeletons = readTrainingConfigSkeletons(jsonString);
```

## Codecs & Numpy Helpers

### Dictionary codec
```ts
const dict = toDict(labels);
const restored = fromDict(dict);
```

### Numpy codec
```ts
const array = toNumpy(labels, { returnConfidence: true });
const rebuilt = fromNumpy(array, { video, skeleton, returnConfidence: true });
```

Also available:
- `Labels.numpy({ video, returnConfidence })`
- `Labels.fromNumpy(data, { video, skeleton, trackNames, firstFrame })`

## Streaming Options

SLP streaming is handled by HDF5 open helpers:

```ts
const labels = await loadSlp("https://example.com/session.slp", {
  openVideos: false,
  h5: { stream: "range", filenameHint: "session.slp" },
});
```

- `stream: "auto"` uses range streaming when available.
- `stream: "download"` forces full file download.
- Node only supports string paths or byte buffers for SLP inputs.
- Browser supports URL, `File`, `FileSystemFileHandle`, or byte buffers.

## Error Handling Notes

Common runtime errors to anticipate:

- SLP parsing:
  - Missing `/metadata` group in invalid `.slp`.
  - Unsupported source type in browser or Node.
  - Failed fetch for remote SLP (bad URL/status).
  - `h5wasm` FS unavailable in unsupported environments.

- MP4/WebCodecs:
  - WebCodecs not supported or non-browser environment.
  - No video tracks or unsupported codec.
  - Failed fetch or no video source available.

- Media backend:
  - Browser-only usage.
  - Video load or seek failures.
