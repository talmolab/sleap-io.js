# Usage Guide

This guide covers how to use `sleap-io.js` in both Node.js and browser environments.

## Installation

```bash
npm install @talmolab/sleap-io.js
```

## Node.js Usage

In Node.js, all features work out of the box:

```ts
import { loadSlp, loadVideo } from "@talmolab/sleap-io.js";

// Load from file path
const labels = await loadSlp("path/to/file.slp");

// Access data
console.log(labels.skeletons[0].nodeNames);
console.log(labels.labeledFrames.length);

// Iterate over frames
for (const frame of labels.labeledFrames) {
  console.log(`Frame ${frame.frameIdx}: ${frame.instances.length} instances`);
}
```

### Loading Videos

```ts
import { loadVideo } from "@talmolab/sleap-io.js";

const video = await loadVideo("path/to/video.mp4");
const frame = await video.getFrame(0);  // Returns ImageData or raw bytes
```

#### MP4/MOV edit lists

A clip cut between keyframes with stream copy (for example `ffmpeg -ss 1.0 -i in.mp4 -t 9 -c copy out.mp4`) keeps leading samples back to the previous keyframe as decode references and hides them with an edit list (`elst`). `Mp4BoxVideoBackend`, `WorkerMp4BoxBackend`, and `MediaBunnyVideoBackend` (MP4/MOV only) keep those samples for decoding while excluding them from public frame indexing, so frame `0` is the first shown frame — matching ffmpeg and Python `sleap-io`.

`video.backend?.hiddenLeadingFrames` reports how many leading frames were hidden (`0` or `undefined` when none). Older versions (`<= 0.5.17` and `0.6.0-alpha.0`–`0.6.0-alpha.2`) counted those hidden frames, so callers can subtract `hiddenLeadingFrames` to migrate labels saved by those versions.

#### Norpix `.seq` files

Norpix StreamPix `.seq` files (common in behavioral neuroscience) are supported
natively — no conversion needed. Uncompressed (raw grayscale / BGR) and
compressed (JPEG, PNG) codecs are read; Bayer codecs are not supported. Decoding
JPEG/PNG frames requires an image decoder (a browser, or the optional
`skia-canvas` package on Node).

```ts
import { loadVideo, SeqVideoBackend } from "@talmolab/sleap-io.js";

const video = await loadVideo("recording.seq");
const frame = await video.getFrame(0);        // ImageData (RGBA)
console.log(video.shape);                      // [frames, height, width, channels]
console.log(video.fps);                        // auto-computed from frame timestamps

// Per-frame timestamps (seconds since the Unix epoch):
const seq = video.backend as SeqVideoBackend;
const timestamps = await seq.getTimestamps();
```

In the browser, pass a `File`/`Blob` instead of a path:

```ts
const video = await loadVideo(fileFromInput); // fileFromInput: File ending in .seq
```

#### TIFF stacks

A `.tif`/`.tiff` opens as a `TiffVideoBackend` (Python sleap-io's
`TiffVideo`): every page — or every plane of an ImageJ/OME hyperstack — is a
frame, and a single-page file is a 1-frame video. A built-in decoder reads it
lazily: only the header, the image directories and the strips/tiles of the
frames you ask for are read, from a path (Node), an `http(s)` URL (range
requests), a `File`/`Blob` (browser), or a `RangeSource` (e.g. a desktop app's
native range reader).

```ts
import { loadVideo, TiffVideoBackend } from "@talmolab/sleap-io.js";

const video = await loadVideo(fileFromInput);          // File ending in .tif
// or: await loadVideo(rangeSource, { filename: "/data/stack.tif" })

video.shape;  // [frames, height, width, channels]: 1 gray, 3 RGB, 4 RGBA, ...
video.dtype;  // "uint8" | "uint16" | "int16" | "uint32" | "int32" | "int8" | "float32" | "float64"

// 8-bit RGBA for display, mapped with ONE display range for the whole video
// (no per-frame flicker): auto-estimated once from the first, middle and last
// frames, or set explicitly. uint8 data is shown as stored.
const img = await video.getFrame(10);
const tiff = video.backend as TiffVideoBackend;
tiff.displayRange;                  // [min, max] (null until estimated)
await tiff.getDisplayRange();       // estimate now if needed
tiff.displayRange = [120, 4000];    // custom contrast; null = automatic again

// Native values, channel-interleaved (HWC), with min/max:
const raw = await video.getRawFrame(10);
raw.data;   // Uint16Array for a 16-bit stack
raw.min; raw.max; raw.channels;

// ImageJ / OME hyperstacks: frames are planes in file order.
tiff.series;                        // { sizeT, sizeZ, sizeC, order: "TZC", kind, axes, ... }
const k = tiff.planeIndex(t, z, c); // frame index of plane (t, z, c)
tiff.fps;                           // from ImageJ finterval/fps or OME TimeIncrement
```

Supported: classic TIFF and BigTIFF in either byte order; strips and tiles;
chunky and planar samples; uncompressed, LZW, Deflate/zlib and PackBits with
horizontal (2) or floating-point (3) prediction; 8/16/32-bit unsigned and signed
integer and 32/64-bit float samples (16-bit float is widened to float32);
grayscale (MinIsBlack/MinIsWhite), RGB with optional extra (alpha) samples, and
palette color. Anything else — JPEG-in-TIFF, CCITT fax, JPEG 2000, Zstandard,
CMYK/YCbCr, 1/4/12-bit samples — throws `UnsupportedTiffError` (also an
`UnsupportedVideoFormatError`) naming the feature, never garbage pixels.

The frame layout (`format`) follows Python: `multi_page` (each page a frame),
`THW`/`THWC` (time first), `HWT`/`CHWT` (time last; the whole array is decoded
once and cached). Metadata decides first — ImageJ `images/channels/slices/frames`,
OME-XML `SizeT/SizeZ/SizeC`, tifffile's `{"shape": [...]}` (with its `axes` when
written). A description that claims more frames than the file has pages is cut
down to the pages that are there: at open, or, when counting them would take a
read for each page (many compressed stacks), once a frame past the end is read,
which gives `null`.

A tifffile array without axes is classified by its shape and first page:

| Shape | Layout |
| --- | --- |
| `(d1, d2, 1)` or `(d1, d2, 3)` | one image |
| `(d1, d2, d3)` with `d1 == d2` | `HWT` (also for a stack with as many frames as rows; see below) |
| `(d1, d2, d3)` with `d2 == d3` | `THW` |
| any other `(d1, d2, d3)` | `HWT` if the first page is `d1` x `d2` (it holds the frames as samples); else `THW`, so a non-square stack with one frame per page reads as such |
| `(1 or 3, d2, d3, d4)` | `CHWT`, unless each page is `d2` x `d3` with `d4` samples: then `THWC` |
| any other `(d1, d2, d3, d4)` | `THWC` |

tifffile saves an 8- or 16-bit `(3, H, W)` or `(4, H, W)` array as one page of 3 or
4 color planes. It is read by its shape like any other, so each plane is a gray
frame (`THW`), unless the file has axes that say `S` (samples).

Where the axes or the lack of any metadata leave it to the samples of a page,
samples that are colors (RGB, with or without alpha) are one image, and any other
samples are frames.

More pages of the same size after the array, such as a second one, make every page
a frame (`multi_page`); a page of another size, such as a thumbnail, is not one.
(In a long compressed stack, where finding out would take a read for each page, the
file is taken to end with the first array unless opened as `multi_page`.)

The layout cannot always be told from these, so some arrays read as another one
than was meant:

- A stack with as many frames as rows reads as `HWT`. For example, 480 frames of
  480 x 640 saved as shape `(480, 480, 640)` open as 640 frames of 480 x 480:
  nothing tells them from square frames with time last, which is how they have
  always been read. Pass `tiffFormat: "THW"`, or save the file with axes metadata
  (`tifffile.imwrite(..., metadata={"axes": "TYX"})`). Over 2 GiB it cannot be
  read as `HWT` and is read as `THW` here, but still as `HWT` in Python.
- A non-square `(H, W, T)` array reads as `THW`. tifffile saves one by default as
  `H` pages of `W` x `T`, just like a stack of `H` frames, so in practice this
  holds for every such file. Pass `tiffFormat: "HWT"`.
- A `(C, H, W, T)` array of 1 or 3 channels, saved as pages with the time points
  as samples, reads as `THWC` (it used to be `CHWT`): it looks just like a stack
  of 1 or 3 color frames. tifffile saves 3 or 4 time points that way by default,
  as RGB or RGBA pages, e.g. `(3, H, W, 3)`. Pass `tiffFormat: "CHWT"`.

Pass `tiffFormat` to `loadVideo`/`createVideoBackend` (or `format` to
`TiffVideoBackend.create`). A layout given that way, or stored in a `.slp` file,
always wins. A TIFF without any metadata reads one page per frame (`THW`), or, if
it is a single page, by the shape of its samples like an array without axes
(`HWT`, or `THW` when stored as planes), unless they are RGB or RGBA.

A `.slp` file stores the layout and shape with the video, so a stack reopens with
the ones it was saved with. The tests check this against Python sleap-io (when
`uv` can install it) for 8-bit grayscale stacks only: an 8-page file
(`multi_page`) and a single 128 x 128 x 8 array (`HWT`), each saved by one
library and read by the other with the same layout, shape and pixel sum of one
frame; and a 10-page file without metadata saved by Python as `HWT`, read here
with the same shape and the same pixels in one frame. Color, 16-bit, float and
compressed stacks and ImageJ/OME hyperstacks are tested in this library only, so
check them if you move such labels between the two.

Files that are not what they say fail with a `TiffFormatError` instead of wrong
pixels or runaway memory: compressed data that expands past its strip, a page
over 1 GiB (decoded, or as the RGBA image it is shown as), an array over 2 GiB
opened as `HWT`/`CHWT` explicitly (when detected, it is read one page per frame
instead), a palette image without a ColorMap. In a truncated file, the frames
whose pixels are missing fail and the others still read.

A URL whose server does not support range requests, or does not let the page
read `Content-Range` (a cross-origin server must list it in
`Access-Control-Expose-Headers`), is downloaded whole when it is opened.

A list of image files is an image sequence (`ImageVideoBackend`); TIFF files in
it decode too, and in a browser you can pass the `File` objects directly, with
no `setImageBytesReader`:

```ts
const video = await loadVideo(Array.from(input.files)); // File[] of PNG/JPEG/TIFF
video.filename;                                         // the frames, in order

// img1, img2, ..., img10 instead of img1, img10, img2, ...:
await loadVideo(files, { fileOrder: "natural" });
// The order of the list:
await loadVideo(files, { fileOrder: "given" });
```

A file picker gives files in arbitrary order along with anything else in the
folder, so files without an image extension (`.png`, `.jpg`, `.jpeg`, `.tif`,
`.tiff`, `.bmp`) and hidden files are left out (unless no file has one), and the
rest are sorted by name. Labels refer to frames by index, so the default order
is the one Python sleap-io gives the images of a folder: plain character order,
in which `img10.png` comes before `img2.png`. Labels made in Python on such a
folder then land on the right images. A list of paths, or of `Blob`s without
names, is used as given.

### Server-Side Rendering

For server-side skeleton rendering (e.g., generating thumbnails):

```ts
import { loadSlp, renderImage, toPNG } from "@talmolab/sleap-io.js";

const labels = await loadSlp("file.slp");
const imageData = await renderImage(labels.labeledFrames[0], {
  width: 640,
  height: 480,
});
const pngBuffer = await toPNG(imageData);
// pngBuffer is a Node.js Buffer containing PNG data
```

See [rendering.md](./rendering.md) for more details.

### Saving SLP (Browser)

Use `saveSlpToBytes()` to serialize labels to SLP bytes in the browser:

```ts
import { loadSlp, saveSlpToBytes } from "@talmolab/sleap-io.js";

const labels = await loadSlp(source);
const bytes: Uint8Array = await saveSlpToBytes(labels);

// Download via blob
const blob = new Blob([bytes], { type: "application/octet-stream" });
const a = document.createElement("a");
a.href = URL.createObjectURL(blob);
a.download = "labels.slp";
a.click();
```

## Browser Usage

In the browser, `sleap-io.js` automatically uses a **Web Worker** for all HDF5 operations. This keeps the main thread responsive and avoids bundler issues with Node.js dependencies.

### How It Works

When you call `loadSlp()` in the browser:

1. A Web Worker is automatically created with h5wasm loaded from CDN
2. All HDF5 operations (reading datasets, attributes, etc.) run in the worker
3. For URLs, HTTP Range requests stream only the needed data
4. The main thread stays responsive - no blocking!

**No configuration needed** - this happens transparently.

### Required Import Map

Browser usage requires an [import map](https://developer.mozilla.org/en-US/docs/Web/HTML/Element/script/type/importmap) to resolve external dependencies:

```html
<script type="importmap">
{
  "imports": {
    "h5wasm": "https://unpkg.com/h5wasm@0.11.1/dist/esm/hdf5_hl.js",
    "yaml": "https://esm.sh/yaml@2.6.1"
  }
}
</script>
```

**Dependencies explained:**

| Module | Purpose | Browser handling |
|--------|---------|------------------|
| `h5wasm` | HDF5 file reading (WebAssembly) | Loaded in Worker from CDN |
| `yaml` | YAML skeleton parsing | Load from CDN |

> **Note:** `skia-canvas` and `child_process` stubs are no longer needed in the import map. These Node.js-only dependencies are now dynamically imported, so browser bundlers can safely tree-shake them.

### Loading SLP Files

```html
<script type="module">
import { loadSlp } from "./dist/index.js";

// From URL - automatically uses Worker + range requests
const labels = await loadSlp("https://example.com/file.slp");

// From file input - automatically uses Worker
const file = document.querySelector('input[type="file"]').files[0];
const labels = await loadSlp(file);

// From ArrayBuffer - automatically uses Worker
const buffer = await file.arrayBuffer();
const labels = await loadSlp(buffer, {
  h5: { filenameHint: file.name }
});

// Force full download (disable range requests)
const labels = await loadSlp("https://example.com/file.slp", {
  h5: { stream: "download" }
});
</script>
```

### External Video Mode

For SLP files with separate video files:

```ts
import { loadSlp, loadVideo } from "./dist/index.js";

// Load SLP without opening embedded videos
const labels = await loadSlp(slpUrl, { openVideos: false });

// Load external video separately
const video = await loadVideo(videoUrl);
const frame = await video.getFrame(frameIndex);
```

### Embedded Images Mode

For SLP files with embedded images (`.pkg.slp` files):

```ts
import { loadSlp } from "./dist/index.js";

// Load SLP with embedded video backends
const labels = await loadSlp(buffer, { openVideos: true });

// Access frames via video backend
for (const frame of labels.labeledFrames) {
  const video = frame.video;
  const imageData = await video.backend.getFrame(frame.frameIdx);
  // imageData is ImageBitmap or ImageData
}
```

### Multi-Video Files

Some SLP files contain multiple videos (e.g., validation datasets). Each `LabeledFrame` references its source video:

```ts
const labels = await loadSlp(buffer, { openVideos: true });

console.log(`${labels.videos.length} videos`);

for (const frame of labels.labeledFrames) {
  const videoIndex = labels.videos.indexOf(frame.video);
  console.log(`Frame from video ${videoIndex}, index ${frame.frameIdx}`);

  // Get embedded image
  const image = await frame.video.backend?.getFrame(frame.frameIdx);
}
```

### Complete Browser Example

```html
<!DOCTYPE html>
<html>
<head>
  <script type="importmap">
  {
    "imports": {
      "h5wasm": "https://unpkg.com/h5wasm@0.11.1/dist/esm/hdf5_hl.js",
      "yaml": "https://esm.sh/yaml@2.6.1"
    }
  }
  </script>
</head>
<body>
  <input type="file" id="file" accept=".slp" />
  <pre id="output"></pre>

  <script type="module">
    import { loadSlp } from "./dist/index.js";

    document.getElementById("file").addEventListener("change", async (e) => {
      const file = e.target.files[0];
      const buffer = await file.arrayBuffer();

      const labels = await loadSlp(buffer, {
        openVideos: true,
        h5: { filenameHint: file.name }
      });

      const output = [
        `Skeletons: ${labels.skeletons.length}`,
        `Videos: ${labels.videos.length}`,
        `Labeled Frames: ${labels.labeledFrames.length}`,
        `Tracks: ${labels.tracks.length}`,
        ``,
        `Skeleton nodes: ${labels.skeletons[0]?.nodeNames.join(", ")}`,
      ];

      document.getElementById("output").textContent = output.join("\\n");
    });
  </script>
</body>
</html>
```

## Opening large predictions files: deferred points

A predictions file is nearly all points. With a few hundred nodes over
100,000 frames, `/pred_points` is gigabytes, while the tables that say what
the file holds (frames, instances, videos, the skeleton) are a few megabytes.
`deferPoints` opens such a file from the small tables and reads the points
afterwards:

```ts
import { loadSlp } from "@talmolab/sleap-io.js";

const labels = await loadSlp(file, { deferPoints: true });

// Every frame and instance exists already. Points not read yet are empty:
// NaN coordinates and scores, nothing visible.
console.log(labels.labeledFrames.length);

const loader = labels.pointsLoader; // null when nothing was deferred
if (loader) {
  // Read the frames on screen first; the rest follows in file order.
  await loader.whenLoaded(labels.labeledFrames[1200].instances);

  loader.onProgress(({ loadedRows, totalRows }) => {
    console.log(`${Math.round((100 * loadedRows) / totalRows)}%`);
  });
  await loader.done; // every point is in
}
```

Each instance's point arrays are views into one buffer per table, which the
loader fills block by block, so an instance has its points as soon as its
block is read and the points are held once, in their stored types (a third of
the memory of a full read). `loader.prioritize(instances)` moves the read to
those instances without waiting; `loader.isLoaded(instance)` says whether an
instance's points are in. For labels being discarded, `loader.cancel()` stops
the read and `loader.release()` also frees the point buffers (the instances
are left with no points), so their memory does not wait for the last
reference to the labels to go.

Until `loader.done` resolves the labels are incomplete: the SLP writers refuse
them (`SlpPointsPendingError`), and `copy()` / `extract()` copy the points as
they are, so await `done` first. If a read fails, `done` rejects with the
error and the unread points stay empty.

It applies where the streaming reader reads the file (`loadSlp` in a browser
with Worker support, and `readSlpStreaming`), to point tables in the format
3.0 layout with at least 500,000 rows (`deferPoints: { minRows }` to change
that) and no per-point metadata or unknown columns. Other tables are read in
full as always, and `labels.pointsLoader` stays `null` when none is deferred.
The file's format 3.0 summary counts no unlabelled points for a deferred
table. It can't be combined with `lazy` or `userInstancesOnly`.

## Lazy Loading

For large SLP files, lazy loading defers frame parsing until individual frames are accessed:

```ts
import { loadSlp } from "@talmolab/sleap-io.js";

// Only metadata is parsed upfront
const labels = await loadSlp("large_dataset.slp", { lazy: true });
console.log(labels.isLazy);           // true
console.log(labels.labeledFrames.length); // frame count available immediately

// Frames are materialized on demand
const frame = labels.labeledFrames.at(0);

// Fast numpy conversion without materializing frames
const array = labels.numpy();

// Fully materialize when needed
labels.materialize();
```

> **Note:** `labels.getFrame()` and `labels.getTrackAnnotations()` **throw** on lazy `Labels`. These O(1) lookups rely on fully materialized frame/track indices and would otherwise silently return stale results. Either call `labels.materialize()` first, or use `labels.find({ video, frameIdx })`, which also materializes internally on the first call and then uses the O(1) index. Both paths do the same amount of work — there is no cheap lazy-preserving variant.
>
> ```ts
> // Option 1: materialize first, then O(1) lookup
> labels.materialize();
> const lf = labels.getFrame(video, 42);
>
> // Option 2: find() — equivalent, materializes on first call
> const [frame] = labels.find({ video, frameIdx: 42 });   // LabeledFrame | undefined
> ```

### Tracking load progress

Pass an `onProgress` callback to `loadSlp` to surface load progress (for example,
to drive a progress bar). It fires `(current, total, message?)` as the loader
advances through its stages: `current` counts completed stages out of `total`,
and `message` labels the stage about to run. The final call is always
`(total, total, "Finalizing")`. This matches the `(current, total, message?)`
convention used elsewhere in the library (`Labels.merge`,
`RenderOptions.onProgress`).

```ts
import { loadSlp } from "@talmolab/sleap-io.js";

const labels = await loadSlp("dataset.slp", {
  onProgress: (current, total, message) => {
    // Update a progress bar: current / total, with a stage label.
    const pct = Math.round((current / total) * 100);
    console.log(`[${pct}%] ${message ?? ""}`);
  },
});
```

All reader paths emit progress — the streaming reader (browser, HTTP range
requests), the eager reader, and the lazy reader (Node, or the no-Worker browser
fallback). The stage lists differ per path (the streaming reader reports finer
stages than the eager/lazy readers), but the `(current, total, message?)`
contract is identical, so a single bar works for any path. When `openVideos` is
enabled, the videos stage additionally reports `"Opening videos (i/n)"` as each
embedded video backend is opened. Reporting is a pure side effect and never
changes the loaded `Labels`.

### Files with broken point spans

Each instance in an SLP file points at its coordinates with a row range in the
`points` (or `pred_points`) table, and row `k` of that range is node `k`. If a
range's length differs from the skeleton's node count, the points can't be put
on the right nodes, so every reader throws `SlpPointSpanError`, as Python
sleap-io does. The error names the first bad instance (its row, frame and
video) and how many instances are affected.

Older sleap-io.js versions wrote two kinds of such files, and
`repairPointSpans: true` opens both:

- **Shifted ranges** (for example 16 and 18 rows for a 17-node skeleton) whose
  point rows are intact. #230 first traced these to a ≤0.5.4 off-by-one; #231
  found its example came from the `instances` table being written as float32.
  The ranges are rebuilt exactly, but only when that's provable: they cover the
  point table with no gaps or overlaps, and the table has exactly one row per
  node.
- **An instance saved with skeleton 0** because its own skeleton wasn't in
  `labels.skeletons`. Its rows are its own, so they're loaded as stored, with a
  warning, the same as before this check; check those instances' nodes.

Anything else still throws. After a rebuild, saving writes a file that reads
cleanly. Instances loaded as stored still have the wrong number of points for
their skeleton, so fix or remove them before saving. The writers now refuse to save an instance whose skeleton isn't in
`labels.skeletons`, as Python sleap-io does; add it there, or add frames with
`labels.append()`, which registers it.

```ts
import { loadSlp, SlpPointSpanError } from "@talmolab/sleap-io.js";

let labels;
try {
  labels = await loadSlp("dataset.slp");
} catch (e) {
  if (!(e instanceof SlpPointSpanError)) throw e;
  console.warn(e.message);
  labels = await loadSlp("dataset.slp", { repairPointSpans: true });
}
```

### Hidden points in files older than format 3.0

SLEAP hides a node by clearing its `visible` flag and keeping its last
position, so in a file older than SLP format 3.0 the coordinates of a hidden
point are stale, not an estimate of where it is. Every SLP reader (`loadSlp`,
`loadSlpSet`, `readSlp`, `readSlpLazy` and `readSlpStreaming`) cleans these up
by default, as Python sleap-io 0.10 does:

- hidden points get NaN coordinates and stay labelled (Python's
  `PointState.ABSENT`);
- visible points without coordinates become hidden.

Two options change that, with the names and defaults of Python's
`clean_legacy_points` and `legacy_hidden`:

- `cleanLegacyPoints: false` keeps the stored points as they are (a later 2.x
  save writes them back unchanged);
- `legacyHidden: "unlabeled"` reads hidden points as not labelled
  (`PointState.UNLABELED`). It can't be combined with
  `cleanLegacyPoints: false`; saving such labels needs format 3.0.

A wrong value throws a `TypeError` before anything is read. Files in format
3.0 are never changed. It is the layout of the point tables that decides (a
compound table is legacy, a group of columns is not), as in Python.

A point that is hidden but has an estimated position (occluded) is only kept
by format 3.0: saved in the 2.x layout, it reads back as absent by default, in
this library and in Python. So a default save writes format 3.0 for labels
holding one (see "Which layout a save writes"), except labels loaded raw from
an old file, which stay in the 2.x layout.

```ts
const raw = await loadSlp("old.slp", { cleanLegacyPoints: false });
const asUnlabeled = await loadSlp("old.slp", { legacyHidden: "unlabeled" });
```

Labels read raw can be cleaned later, in memory, with
`labels.cleanLegacyPoints()` (or `cleanLegacyPoints("unlabeled")`), which
returns the number of points changed, as Python's `Labels.clean_legacy_points`.
It does nothing unless `labels.sourceFormatId`, the `format_id` of the file
the labels came from (or were last saved to as their source), is below 3.0.
For lazy labels it cleans both the store's tables and any frames already read
from them (cached and supplementary frames).

### Format 3.0 files, and formats this version cannot read

sleap-io.js reads SLP formats 1.x, 2.x and 3.0, which Python sleap-io 0.10
introduces, and writes both the 2.x layout and format 3.0. Format 3.0 stores
every table as a group with one dataset per column: the pose tables (`/frames`, `/instances`, `/points`, `/pred_points`),
`/rois`, `/masks` (with `score_maps/`), `/label_images` (with `objects/` and
`score_maps/`), the identity and category links (`/identity/links`,
`/categories/links`) and the recording session tables
(`/session_data/frame_groups`, `instance_groups`, `instance_group_members`).
Every reader handles both layouts and returns the same `Labels`. A 3.0 table
missing an optional column reads it as Python sleap-io does (for example, an
ROI without `is_predicted` is a user ROI), and the range checks Python runs
over these tables (links to videos, tracks, instances, catalogs and frames,
byte ranges inside their buffers) raise `SlpTableError`. The streaming reader
reads, of these tables, the links of instances, centroids and bounding boxes
and the session tables (it reads no ROIs, masks or label images in any
layout), and the summary it gives
for a 3.0 file lists the rest in `unreadTables` (below), as something an edit
drops. `loadSlp` in a browser uses the streaming reader, except that in its
default stream mode (`"auto"`) a 3.0 file holding ROIs, masks, label images,
or links or embeddings of detections other than instances, centroids and
bounding boxes is read with the
standard reader on the main thread, so nothing is lost. That read takes the
whole file into memory (a URL is downloaded whole, a `File` read whole) and
blocks the page while it runs; pass `h5: { stream: "range" }` with
`format3: "keep"` to keep streaming (without `format3`, such a file asks, see
below), and the summary then lists what is not read. Files before 3.0 take
the streaming route as before, which skips that content in them without a
word. The lite `loadSlpMetadata` reads the session tables, and its
`streamingUnreadTables` lists what a streaming read would leave out, for files
of any format (the link tables of Python-written 2.x files are listed whenever
present, as the lite reader cannot read their owner types); its `format3`
summary describes `readSlp`, `readSlpLazy` and `loadSlp`. The range checks run in the
readers that read a table, so the streaming and lite readers do not check the
tables they leave out. The streaming reader's `userInstancesOnly`, which skips
predicted instances and sessions, opens a 3.0 file only with
`format3: "view"`.

A recording session's metadata is stored at the top level of its
`sessions_json` entry, beside `calibration`, `camcorder_to_video_idx_map`,
`fg_start` and `fg_end`, as Python sleap-io stores it. A metadata key with one
of those names is not saved, and the readers read the entries of a `metadata`
key that holds an object as metadata (files from earlier sleap-io.js versions
stored it there), so avoid those keys.

What format 3.0 adds is read into the model: `point.labeled` (`false` with
`visible` false means the source did not annotate the node; absent means
`true`), `metadata` on instances, labeled frames and bounding boxes, and
per-point metadata on instances (`instance.pointMetadata`, below). Labels
built in memory can hold them too.

`instance.pointMetadata` maps a key to one value per point, in the order of
the instance's points (Python sleap-io's `Instance.point_metadata`):

```ts
const inst = PredictedInstance.fromNumpy({
  pointsData: [[10, 20], [30, 40], [50, 60]],
  skeleton, // nodes head, thorax, tail
  score: 0.9,
  pointMetadata: {
    p_visible: new Float64Array([0.95, 0.8, Number.NaN]), // float
    in_crop: [true, true, false],
    tag: ["clear", null, "occluded"],
  },
});
```

A `Float64Array` is a `float` column, NaN marking a point without a value.
An array holds booleans, numbers or strings, with `null` (or NaN) for points
without a value; whole numbers are `int`, other numbers `float`. Each key
holds one kind across a table's points (`int` and `float` mix as `float`):
user instances share `/points/metadata/<key>` and predicted instances
`/pred_points/metadata/<key>`. The readers give a `float` key as a
`Float64Array` and leave out the keys an instance's points don't hold. A
column must keep one value per point: a save throws a `RangeError` for one
that doesn't, and a `TypeError` for a key that mixes kinds, before anything
is written. An instance whose point count differs from its skeleton's node
count is written with one row per node, padded or cut, and so are its
columns. Integers are read as JavaScript numbers, so a value beyond 2^53 (in
point or record metadata) is rounded, and a save writes it rounded.
`Labels.merge` moves the values with the points when it maps them to another
node order (a node the source lacks gets none); copies and extracts copy the
columns.

Code that copies an instance or changes its points (adds, removes or
reorders nodes) has to do the same, or a later save throws. The package
exports the helpers the library uses:

```ts
import {
  checkPointMetadata,
  copyPointMetadata,
  isMissingPointValue,
  remapPointMetadata,
} from "@talmolab/sleap-io.js";

// A copy of an instance of the same skeleton: new arrays, same values.
copy.pointMetadata = copyPointMetadata(inst.pointMetadata);

// Nodes [head, thorax, tail] -> [tail, head, wing]: point i of the result
// takes point sourceIndex[i] (-1: none). A key left with no value is dropped.
inst.pointMetadata = remapPointMetadata(inst.pointMetadata, [2, 0, -1]);

checkPointMetadata(inst.pointMetadata, inst.points.length); // throws if not
isMissingPointValue(Number.NaN); // true, as for null and undefined
```

#### Which layout a save writes

SLEAP and sleap-io < 0.10 cannot open format 3.0 files, so a save writes the
2.x layout unless something needs format 3.0. The `slpVersion` option of every
SLP writer chooses the layout: `saveSlp`, `saveSlpToBytes`,
`saveSlpStructureToBytes`, `writeSlp`, `saveSlpSet`, `openSlpWriter` (and the
writer's `appendStore` and `appendFrames`), `saveSlpMergedFromStores`,
`saveSlpMergedToSink` and the in-place save (`buildLabelTableUpdate`).

| `slpVersion` | Layout written |
| --- | --- |
| `"auto"` (default) | The 2.x layout, unless the rule below calls for format 3.0 |
| `"v2"` | Always the 2.x layout |
| `"v3"` | Always format 3.0 |

Any other value throws a `TypeError` before anything is written. With
`"auto"`, a save writes format 3.0 when:

1. the labels were last saved to their source (`savedToSource: true` or
   `markSavedToSource`) in format 3.0 (labels remember the layout they were
   saved to their source in, so the next default save keeps it);
2. otherwise, for labels loaded from a 3.0 file with `format3: "edit"` (below),
   never: that choice saves the 2.x layout;
3. the format 3.0 defaults are on: `setV3Defaults(true)` for the process, or,
   in Node, the environment variable `SLEAP_IO_V3_DEFAULTS=1` (also `true`,
   `yes` or `on`). Explicit options win; `setV3Defaults(null)` defers to the
   environment again;
4. the labels, or any of their records, were loaded from a 3.0 file without
   `format3: "edit"`, so a file never changes layout silently. Copies,
   extracts, materialized lazy labels and records moved into other labels keep
   this. Labels since saved to their source in the 2.x layout no longer count
   as loaded from 3.0;
5. the labels hold something only format 3.0 can store: points marked as not
   labelled, occluded estimates (hidden points with coordinates, see below),
   metadata on points, instances, frames or bounding boxes, or unknown columns
   kept from a newer file. The save then warns once (`console.warn`), naming
   the content and the option.

Otherwise it writes the 2.x layout, exactly as earlier versions did.

Occluded estimates: the 2.x layout stores the coordinates of a hidden point,
but every reader (here and in Python sleap-io 0.10) clears them on a default
load of a 2.x file, taking them for SLEAP's stale positions. So, as in Python
sleap-io, a hidden point with coordinates counts as content only format 3.0
keeps, with one exception: labels loaded from a file older than 3.0 with
`cleanLegacyPoints: false` hold that file's stale positions, and a save keeps
the 2.x layout for them (also after `copy()`, `extract()` and
`materialize()`, until they are cleaned with `cleanLegacyPoints()` or saved to
their source in format 3.0; a 2.x save keeps it). The exception belongs to the
labels, not to points: every hidden coordinate in them counts as stale, also
one set after loading, and labels merged into them stay exempt, and labels with
no frames take the exception on when raw legacy labels are merged into them;
new labels built from their frames, and labels with frames they are merged
into, are not exempt. An explicit `slpVersion: "v2"` writes the coordinates
and warns that a default load clears them; it does not refuse. Labels with no
frames that raw legacy labels are merged into take on their exception (and
`sourceFormatId`), as in Python, also when they were themselves read from a 3.0
file and emptied (they then count as read from the old file); estimates merged
into them later count as stale positions too.

Only a save marked as written to the labels' source (`savedToSource: true`, or
`markSavedToSource(labels, { layout })` after writing bytes to disk) remembers
the layout it wrote, updates `sourceFormatId`, or clears the raw-legacy
exemption. Copies, autosave drafts, and exports (where `savedToSource` is
unset) leave `labels` untouched: writing a background draft or a 2.x copy
(`saveSlpToBytes(labels, { slpVersion: "v2" })`) does not alter what a later
default save writes. After a source save in a chosen layout — for example
`saveSlp(labels, sourcePath, { slpVersion: "v2", savedToSource: true })` or
`markSavedToSource(labels, { layout: "v2" })` — the next default save writes
the 2.x layout unless the labels hold what only format 3.0 can store. Pass
`slpVersion` again to choose.

```ts
import { saveSlp, resolveSlpVersion, setV3Defaults } from "@talmolab/sleap-io.js";

await saveSlp(labels, "labels.slp");                       // 2.x unless needed
await saveSlp(labels, "labels.slp", { slpVersion: "v3" }); // always format 3.0
await saveSlp(labels, "labels.slp", { slpVersion: "v2" }); // always the 2.x layout
resolveSlpVersion(labels, "auto", { warn: false }); // what "auto" would write
setV3Defaults(true);       // "auto" writes format 3.0 for the whole process
```

The streaming writer (`SlpStreamWriter.appendStore` and `appendFrames`,
`saveSlpMergedFromStores`, `saveSlpMergedToSink`) writes only the identities
and sessions given in its header. In the 2.x layout it also writes no
per-detection identity or category links or embeddings (the category of a
centroid, box, mask or ROI is kept, in its own column, but not its score), so
it refuses stores and frames loaded from a 3.0 file that hold any of those,
before writing them, and names what would be lost. In format 3.0 it writes the
links and embeddings, so only identities and sessions missing from the header
are refused there. Save such labels with `saveSlp` or `saveSlpToBytes`, which
keep everything.

The streaming writer's layout is decided when it opens, from its header. A 2.x
writer writes occluded estimates (hidden points with coordinates) appended
later with `appendStore` or `appendFrames`, warning once per append that a
default load clears them; open the writer with `slpVersion: "v3"` to keep
them. Stores read raw from a file older than 3.0 (`cleanLegacyPoints: false`)
don't warn: their hidden coordinates are stale positions.

Files written together share one layout: `saveSlpSet` and
`saveSlpMergedFromStores` decide once for all of them (format 3.0 if any needs
it, with one warning), before writing any. `resolveSlpVersion(labelsList)`
makes the same decision for code that writes several files itself.

**The 2.x layout, written strictly.** `slpVersion: "v2"` follows Python's
`legacy_format=True`: points marked as not labelled throw before anything is
written unless `unlabeledAs: "absent"` saves them as hidden points with no
location (with a warning), and metadata and unknown columns are dropped with a
warning. Records loaded with `format3: "edit"` drop all of this without a word,
since the caller chose. Like Python's `legacy_format=True`, the 2.x layout
stores some numbers in narrower types than 3.0: scores, tracking scores,
scales and offsets of ROIs, masks, label images and score maps as 32-bit
floats, and their video, track and instance indices as 32-bit integers.

**Format 3.0, as Python sleap-io 0.10 writes it.** Every table is a group of
1-D columns and no dataset is compound: the pose tables without id columns,
`/frames/video` as the index into the videos list, `/frames/is_negative` in
place of `/negative_frames`, points with `verified` (the 2.x `complete`) and
`labeled` written as `labeled | visible`, and unlabelled points without
coordinates. Record metadata goes to `<table>/metadata/<key>/{values,present}`
(`/instances`, `/frames`, `/bboxes`), and per-point metadata likewise to
`/points` and `/pred_points` (one row per point), one kind per key (bool, int,
float or string; a key that mixes kinds throws a `TypeError` before anything
is written), with a placeholder and `present` for records (or points) lacking
the key. For per-point metadata NaN means "no value", as in Python sleap-io;
for record metadata NaN is a value. h5wasm
cannot write HDF5 booleans, so flags are written as `uint8`, which Python
reads as it reads booleans; a boolean metadata key is written as `uint8` with
the attribute `kind = "bool"`, which sleap-io.js reads back as booleans and
Python sleap-io reads as the integers 0 and 1. A format 3.0 save that writes
boolean metadata says so once (`console.warn`), naming the keys. Lazy labels are written from
their raw tables without materializing.

**Unknown columns.** Columns a newer writer added to a 3.0 table (the pose
tables, `/bboxes`, the ROI, mask, label image, score map, link and session
tables), of any shape, are kept when the file is read and written back by a format 3.0 save while the
table's rows still line up with the records that own them: lazy labels always
keep their pose tables' columns; otherwise the records must be the ones loaded,
in the same order (editing values is fine; adding, removing or reordering
records is not), and link rows are matched by their owner and catalog index.
When they no longer line up, or with the 2.x layout, the columns are dropped
with a warning. What a save cannot write back is listed in the summary's
`unreadTables`, so a load without `format3` asks: groups inside the pose
tables and `/bboxes` other than `metadata`, unknown columns of a type that
cannot be written (a string column of rank 2 or more, an enum other than a
boolean), and members of a `metadata/` group the readers do not read (not a
group with a 1-D `values` dataset of a supported kind). Unknown attributes
are not listed: a save drops them, as Python sleap-io's does.

#### Opening a format 3.0 file

Every reader (and `loadSlp`) takes a `format3` option that says what a later
save may do with a 3.0 file:

- `format3: "keep"`, or unset: load it editable; `labels.sourceFormat.access`
  is `"keep"`, and saves keep format 3.0 (rule 4 above). Unset, a file
  holding what the reader does not read (the summary's `unreadTables`, below;
  for the streaming reader also ROIs, masks and label images) throws as
  `"ask"` does instead, since any save would drop that content; pass
  `"keep"` (or `"edit"`) to accept it;
- `format3: "view"` loads everything and marks the labels view-only
  (`labels.sourceFormat.access === "view"`). Every SLP writer (`saveSlp`,
  `saveSlpToBytes`, `saveSlpStructureToBytes`, `saveSlpSet`, `openSlpWriter`,
  `SlpStreamWriter.appendStore` and `appendFrames`, `saveSlpMergedFromStores`,
  `saveSlpMergedToSink` and the in-place save functions) refuses them with
  `SlpViewOnlyError` before it touches its target, whatever the layout;
- `format3: "edit"` loads the same, and a save writes the 2.x layout and drops
  what that layout cannot store: points marked as not labelled are written as
  hidden points with no location, and metadata and unknown columns (of any
  table) are not written. ROIs, masks, label images, links and session tables
  are written in their 2.x form. `slpVersion: "v3"` still saves such labels in
  format 3.0, with everything;
- `format3: "ask"` throws `SlpFormat3ChoiceError` (a subclass of
  `SlpFormatError`), for applications that ask the user first. Its `summary`
  (also returned as `format3` by the lite `loadSlpMetadata`, so an application
  can ask before a full read) says what an edit would drop. Besides unlabelled
  points, metadata and unknown columns, that is anything in the file this
  version does not read at all, in `unreadTables`: for example the
  frame-spanning events (`events`, `event_types`), the metadata of categories
  (`categories/meta_*`), a table added by a newer writer, or a sub-table it
  does not know inside one it reads (`masks/<name>`). A save of a 3.0 file
  drops those in either layout.

```ts
import { loadSlp, SlpFormat3ChoiceError } from "@talmolab/sleap-io.js";

let labels;
try {
  labels = await loadSlp("dataset.slp", { format3: "ask" });
} catch (e) {
  if (!(e instanceof SlpFormat3ChoiceError)) throw e;
  // e.summary: { formatId, unlabeledPoints, metadataKeys, unknownColumns,
  //              unreadTables, lossless }; metadataKeys lists the keys
  //              of instances, frames, bboxes, points and pred_points
  const choice = confirm(e.message) ? "keep" : "view";
  labels = await loadSlp("dataset.slp", { format3: choice });
}
```

The choice travels with the content, not only with the `Labels` it was loaded
into. Every labeled frame, instance and annotation (static ROIs included), and
every frame group and instance group of a recording session, read from a 3.0
file carries it, and copies keep it (`Labels.copy` with its sessions, `extract`, `merge`, `BoundingBox.pad`,
`toRoi`, `toMask` and the other conversions between boxes, centroids, masks,
ROIs and label images). So content from a view-only file is refused by every
SLP writer wherever it ends up (merged into other labels, passed to
`new Labels({ labeledFrames })`, or appended to a streaming writer), content
from an edit-loaded file (its instances and annotations) is saved as the caller
chose wherever it ends up, and content of a file loaded to be kept in format
3.0 makes the labels it ends up in save as format 3.0. A merge passes only a
view-only choice on to records of your own, and only with what they take: a
frame of your own that takes nothing from a view-only frame (for example with
`frame: "keep_original"`) stays yours. An edit choice is not passed on to your
own frames: metadata keys they take from an edit-loaded frame count as your
own.

Exports to other formats (Analysis HDF5, CSV, NWB, COCO and the like) are
conversions, not SLP saves, and do not check the choice. Nor do `toDict` /
`fromDict` and the numpy codec: records rebuilt from their output are new and
carry no choice. An application that rebuilds records itself, for example for
undo snapshots, carries it with `copySourceMark(original, rebuilt)`
(`sourceMarkOf(record)` reads it).

`labels.sourceFormat` and the records' choice are frozen. To change the choice
after loading (say, the user decides to edit a file opened view-only), call
`setSourceAccess(labels, "keep")` (or `"edit"`): it switches
`labels.sourceFormat`, if set, and every record the labels hold that carries a
choice, whatever file it came from. So it also works on a project of your own
into which view-only content was merged. Records held elsewhere keep their
choice: copies in other labels (switch those too), and a lazy frame released
from the cache and still held (materialize it again). A lazy copy shares its
annotation records with the labels it was copied from, so switching either
switches those for both.

After saving edit-loaded labels over their source file, that file is in the
2.x layout. Set `labels.sourceFormat = null` to say so; the in-place save
functions then patch it as a 2.x file.

A reader learns that a file is in format 3.0, and what it holds, only after it
has read the file's pose tables, so `loadSlp` with `format3: "ask"` followed by
a second `loadSlp` reads them twice. For a large or remote file, call the lite
`loadSlpMetadata` first (it reads only the flags and names it needs), or pass
the choice from the start.

#### Saving in place

The in-place save (`buildLabelTableUpdate`, `checkInPlaceWritable`,
`writeLabelTablesInPlace`, and the streaming worker's `updateLabelsInPlace`)
patches the label tables of an existing file without rewriting its embedded
frames. `buildLabelTableUpdate` builds the update in the layout `"auto"` picks
(or `opts.slpVersion`): labels loaded from a 3.0 file to be kept build a 3.0
update, which patches the file column by column when only values changed
(the same rows, the same metadata keys and kinds; changed string metadata
values cannot be rewritten); otherwise `checkInPlaceWritable` returns
`ok: false` and the caller does a full save. Per-point metadata is never
patched in place: labels or a file holding any go to a full save
(`writeLabelTablesInPlace` and the worker refuse them too, before writing
anything). `onDiskTablesFromFile(file)`
describes an open file's tables in either layout, and
`onDiskColumnTableFromMeta` builds the description of a 3.0 table from the
worker's dataset metadata. 2.x files written by Python sleap-io, whose point
flags are HDF5 booleans, are patched in place too: the booleans are written
with the dataset's own type, then read back, a bounded slice at a time, and
checked. Only h5py's booleans are written this way; a table with another
HDF5 enum is sent to a full save. An in-place save writes back the NaN
tracking scores of instances read from the file with one (the 2.x readers
read them as 0), matched by instance, not by row.

Labels read from a 2.x file with the defaults in which a point is then hidden
but keeps its coordinates (an occluded estimate) need format 3.0 (see "Which
layout a save writes"), so `buildLabelTableUpdate` builds a 3.0 update and
`checkInPlaceWritable` refuses it for the 2.x file, naming the occluded points
as the reason: do a full save (format 3.0, which SLEAP and sleap-io < 0.10
can't open), clear the hidden point's coordinates, or pass
`slpVersion: "v2"`. Labels read with `cleanLegacyPoints: false` keep the 2.x
layout and patch in place.

A file with the `/skeletons_json` dataset (format 3.0, see the API reference)
keeps its skeletons there, so an in-place save of changed skeletons carries
them as `buildLabelTableUpdate(labels, { skeletonsJson: buildSkeletonsJson(labels) })`.
`onDiskSkeletonsJson(file)` reads the dataset's text and byte size into
`OnDiskSidecars`, and `checkInPlaceWritable` refuses changed skeletons the
update doesn't carry. h5wasm cannot delete a dataset, so the writers overwrite
its value in place, padded with NUL bytes to the dataset's size: skeletons
whose JSON is longer than that are refused (the reason says they grew), and
the caller does a full save. For such a file, pass `update.metadataJson` built
with `buildMetadataJson(labels, { omitSkeletons: true })`, or the full form
together with `skeletonsJson` (the writers then drop its `skeletons` and
`nodes` keys, so the skeletons are never stored twice). The full form without
`skeletonsJson`, as a caller that doesn't know the dataset passes it, is
refused before anything is written, since writing it would lose a skeleton
edit. A file without the dataset keeps its skeletons in the `/metadata`
attribute, carried by `metadataJson` as before.

**If an in-place write throws, the file may be partly written: the caller
must then do a full save to the same target.** `checkInPlaceWritable` and the
checks `writeLabelTablesInPlace` and the worker's `updateLabelsInPlace` run
before their first write catch what they can, but a failure after the first
write (an I/O error, a read-back check, a resize the caller's `onDisk` did not
describe) leaves tables patched and others not, and only a full save repairs
that. An update of lazy labels materializes them, in either layout
(`buildLabelTableUpdate` calls `labels.materialize()`, after refusing
view-only labels), so it costs time and memory like an eager update; before
0.6.0-alpha.2 a 2.x update of lazy labels held no rows, and writing it
emptied the file's tables.

An in-place save can't write the category catalog or the identity and
category links, so the check refuses edits of them (see "Category catalog"
in the API docs). It compares with what the labels were read with; after a
full save to the file they were read from, pass `savedToSource: true` to that
save, or call `markSavedToSource(labels)` (passing `{ layout }` if the save
used an explicit `slpVersion` that may differ from `"auto"`) after writing its
bytes there — which updates both the remembered layout/`sourceFormatId` and the
recorded catalog/links. Copies saved elsewhere need nothing and leave `labels`
unchanged.

Every reader (`loadSlp`, `readSlp`, `readSlpLazy`, `readSlpStreaming`, and
`loadSlpMetadata` and `validateSlpBuffer` in the lite build) throws
`SlpFormatError` for a file it cannot read:

- a file of format 4 or higher;
- a file whose `required_features` attribute on `/metadata` names a feature
  this version doesn't know;
- a format 3.0 file whose tables are inconsistent (a missing required column,
  columns of different lengths, instance or point ranges that do not fit,
  links to rows that do not exist, byte ranges outside their buffer, metadata
  without one row per record). This is `SlpTableError`, a subclass of
  `SlpFormatError`, and the message names the table.
- a file with a dataset or attribute that can't be read from disk: a
  compression filter this version doesn't have, a damaged chunk, or a failed
  remote read. This is `SlpReadError`, a subclass of `SlpFormatError` (not
  of `SlpTableError`: the tables may be fine). The message names the dataset
  and, for a missing filter, the filter. `datasetPath`, `attribute`,
  `filter` (`{ id, name }`), `filterMissing` and `variableLength` say
  which; a read that fails in the streaming worker arrives on the main thread
  as the same class.

The message names the file and its format and says which tool can read it. The
error also carries `formatId` and `unsupportedFeatures`.

Tables saved with Python sleap-io's `compression="gzip"` or `"lzf"` read in
every reader. LZF is an h5py filter, not part of HDF5: sleap-io.js embeds the
LZF plugin of [h5wasm-plugins](https://github.com/h5wasm/h5wasm-plugins) and
registers it in each h5wasm instance (Node, the browser and the streaming
worker), with no download or setup; the lite build decodes LZF in JavaScript.
Variable-length columns (string metadata, names) compressed with LZF need
h5wasm 0.11 or newer: an app that serves its own `h5wasm.js` to the streaming
worker (`h5wasmUrl`) must serve that version, or those reads fail with
`SlpReadError` (`variableLength: true`).
Other filters (Blosc, Zstandard, LZ4, bzip2, ...) raise `SlpReadError`;
re-save such a file with Python sleap-io using `compression="gzip"` or no
compression.

```ts
import { loadSlp, SlpFormatError } from "@talmolab/sleap-io.js";

try {
  const labels = await loadSlp("dataset.slp");
} catch (e) {
  if (!(e instanceof SlpFormatError)) throw e;
  console.error(e.message);
}
```

A format 3.0 file can also be saved in the 2.x layout with Python sleap-io 0.10
or newer, the equivalent of `slpVersion: "v2"`:

```python
import sleap_io as sio

sio.load_slp("dataset.slp").save("dataset.v2.slp", legacy_format=True)
```

The 2.x layout cannot store everything format 3.0 can. If the file holds points
marked as not labelled, that save raises; pass `unlabeled_as="absent"` as well
to write them as missing points.

## Saving with Embedded Frames

Embed video frames directly into the SLP file:

```ts
import { saveSlp } from "@talmolab/sleap-io.js";

// Embed all frames
await saveSlp(labels, "output.slp", { embed: true });

// Embed only user-labeled frames
await saveSlp(labels, "output.slp", { embed: "user" });

// Embed user + suggestion frames
await saveSlp(labels, "output.slp", { embed: "user+suggestions" });

// Restore source video references (strip embedded data)
await saveSlp(labels, "output.slp", { embed: "source" });

// Embed exactly these frames (any frames, labeled or not)
await saveSlp(labels, "output.slp", {
  embed: [
    [labels.videos[0], 100],
    [labels.videos[0], 250],
  ],
});

// Leave videos with no frames to embed as external references
// (by default they become empty embedded videos, as in Python sleap-io)
await saveSlp(labels, "output.slp", { embed: "user", embedAllVideos: false });

// Report progress, and cancel by returning false (throws ExportCancelled)
await saveSlp(labels, "output.slp", {
  embed: "user",
  onProgress: (current, total, message) => {
    console.log(message, current, total);
    return !userClickedCancel;
  },
});
```

### Image format

Newly embedded frames are stored as PNG by default. Choose the format with
`imageFormat` and the encoder setting with `imageQuality` (the same options as
Python sleap-io's `image_format` and `image_quality`):

```ts
// JPEG at quality 90
await saveSlp(labels, "labels.pkg.slp", {
  embed: "user",
  imageFormat: "jpg",
  imageQuality: 90,
});

// PNG at the highest compression level
await saveSlp(labels, "labels.pkg.slp", {
  embed: "user",
  imageFormat: "png",
  imageQuality: 9,
});
```

- **`imageFormat`**: `"png"` (lossless) or `"jpg"`. JPEG is **lossy**: the
  stored frames differ slightly from the source, in exchange for smaller files
  that decode faster. `"jpeg"` is accepted too and stored as `"jpg"`, the
  name the dataset's `format` attribute records (as Python).
- **`imageQuality`**: JPEG quality (0-100, default 95) with `"jpg"`, or PNG
  compression level (0-9) with `"png"`. It needs an explicit `imageFormat`;
  anything else throws before a file is written.
- **Frames already in the format** are stored verbatim, without decoding,
  with or without `imageQuality`: image files (an image-sequence video) and
  encoded frames a backend returns that need no red/blue swap. Other frames
  are decoded and encoded in the format. Colour frames stored BGR are
  converted to RGB first; grayscale frames and frames with alpha are kept as
  stored, since the channel order applies only to 3-channel colour images (as
  in Python).
- **Grayscale videos** store one-channel images (a grayscale JPEG or PNG), so
  they read back with one channel in JS and Python.
- **Already-embedded videos** (re-saving a `.pkg.slp`) follow the same rule
  as in Python: images already stored in the chosen format are copied as they
  are, and images in another format are converted, so `imageFormat: "jpg"`
  turns a PNG package into a JPEG one. Two things differ from Python, both
  because sleap-io.js always keeps a package's stored images:
  - All of a video's stored images are kept and converted, whatever `embed`
    selects. Python keeps only the frames `embed` selects.
  - A save without `embed` keeps the stored images too, so it converts them.
    Python's default save (`embed=False`) writes no images at all and refers
    to the source video, so it never converts.

  Converting in memory decodes and encodes every stored image, which takes
  about twice the memory of a plain re-save; convert large packages with the
  streaming writer (`saveSlpStructureToBytes`, then
  `buildSerializableEmbedPlan(…, { allowEncode: true, imageFormat })` and
  `appendEncodedVideos`), which handles a few frames at a time.
- **Packages of raw pixel arrays** (Python's `image_format="hdf5"`) are not
  embedded images here: a save without `embed` refers to them, as before, and
  `imageFormat` doesn't convert them; with `embed`, their frames are embedded
  as new frames in the chosen format.
- **Without `imageFormat`**, frames are stored as before: new frames as PNG
  (except encoded frames a backend returns, which are kept as they are unless
  they are colour images stored BGR, which become RGB PNGs), and
  already-embedded images copied as they are.
- **Frame readers** passed to the streaming writer (`frameReader`) must return
  RGB images (encoded bytes or pixels).

The same options are accepted by `saveSlpToBytes`, `saveSlpStructureToBytes`,
`writeSlp`, `saveSlpSet`, and `buildSerializableEmbedPlan` (for the streaming
writer, whose worker encodes the frames). The in-memory and streaming paths
store the same JPEG bytes; their PNGs decode to the same pixels but are
compressed differently (see below).

JPEGs are written by a small encoder in plain JS, the same bytes in a browser,
a worker and Node: baseline JPEG with the standard tables scaled by quality as
libjpeg does, colour as YCbCr 4:2:0, grayscale as one component, which is what
OpenCV writes for Python sleap-io (file sizes are close to OpenCV's at the same
quality). In the streaming writer's worker, PNG compression uses the
platform's zlib, whose level can't be set: there `imageQuality` 0 stores PNGs
uncompressed and any other level uses the default. Decoding a frame to encode
it again (an image in another format, a BGR colour image, or a conversion)
uses the browser's decoder, or the optional `skia-canvas` package on Node.

## Multi-File Loading

Load and save multiple SLP files in parallel:

```ts
import { loadSlpSet, saveSlpSet } from "@talmolab/sleap-io.js";

// Load from array of paths
const set = await loadSlpSet(["train.slp", "val.slp", "test.slp"]);

// Load from record (custom keys)
const set = await loadSlpSet({
  train: "/data/train.slp",
  val: "/data/val.slp",
});

// Access individual labels
const trainLabels = set.get("train");

// Save all back
await saveSlpSet(set);
```

## ROI, Segmentation Masks & Bounding Boxes

SLP format 1.5+ supports spatial annotations alongside pose data.

### Working with annotations

Annotations (`Centroid`, `BoundingBox`, `SegmentationMask`, `LabelImage`, and frame-bound `ROI`) live on individual `LabeledFrame` instances — not on `Labels`. The parent frame provides `video` and `frameIdx` context; annotation constructors no longer take those fields.

The primary mutation API is `LabeledFrame.append(annotation)`, which routes by runtime type to the correct per-frame list (`lf.centroids`, `lf.bboxes`, `lf.masks`, `lf.labelImages`, `lf.rois`). It also handles `Instance` and `PredictedInstance`.

```ts
// The mental model: create annotation → attach to frame → frame lives in Labels
const c = new UserCentroid({ x: 100, y: 200 });
let lf = labels.getFrame(video, 5);
if (!lf) {
  lf = new LabeledFrame({ video, frameIdx: 5 });
  labels.append(lf);
}
lf.append(c);
```

Static ROIs (e.g., arena boundaries that apply to an entire video rather than a specific frame) are the one exception — they live on `labels.staticRois` and are added via `labels.addStaticRoi(roi)`.

```ts
import {
  loadSlp, LabeledFrame, ROI, SegmentationMask,
  UserBoundingBox, PredictedBoundingBox, BoundingBox,
  writeGeoJSON, readGeoJSON,
} from "@talmolab/sleap-io.js";

const labels = await loadSlp("dataset.slp");

// Access annotations
console.log(`${labels.rois.length} ROIs, ${labels.masks.length} masks, ${labels.bboxes.length} bboxes, ${labels.centroids.length} centroids`);

// Query by video, frame, and predicted status
const frameRois = labels.getRois({ video: labels.videos[0], frameIdx: 0 });
const predMasks = labels.getMasks({ predicted: true });
const frameBboxes = labels.getBboxes({ video: labels.videos[0], frameIdx: 0 });

// Create a static arena ROI (video-level, not tied to a frame)
const arena = ROI.fromPolygon([[0,0], [100,0], [100,100], [0,100]], {
  category: "arena",
  video: labels.videos[0],
});
labels.addStaticRoi(arena);

// Or create a frame-bound ROI and attach it to a LabeledFrame
const frameRoi = ROI.fromPolygon([[10,10], [50,10], [50,50], [10,50]], {
  category: "crop",
});
let lf = labels.getFrame(labels.videos[0], 0);
if (!lf) {
  lf = new LabeledFrame({ video: labels.videos[0], frameIdx: 0 });
  labels.append(lf);
}
lf.append(frameRoi);

// Create a bounding box and attach it to the same frame
const bbox = new UserBoundingBox({
  x1: 125, y1: 200, x2: 175, y2: 280,
  category: "animal",
});
lf.append(bbox);

// Query centroids
const frameCentroids = labels.getCentroids({ video: labels.videos[0], frameIdx: 0 });

// Export ROIs to GeoJSON
const geojsonStr = writeGeoJSON(labels.rois);
const restoredRois = readGeoJSON(geojsonStr);

// Save — format version is set automatically based on content
await saveSlp(labels, "output.slp");
```

## Label Images (Dense Segmentation)

For dense instance segmentation workflows (Cellpose, StarDist, SAM, Mask R-CNN), use `LabelImage` to store per-pixel object IDs alongside pose data.

### From Segmentation Model Output

```ts
import { LabeledFrame, LabelImage, Track } from "@talmolab/sleap-io.js";

// Create from per-object binary masks (e.g., SAM output)
const trackA = new Track({ name: "cell_1" });
const trackB = new Track({ name: "cell_2" });

const li = LabelImage.fromBinaryMasks(
  [mask1, mask2],  // 2D boolean/number arrays or Uint8Arrays
  {
    height: 480, width: 640,  // required for Uint8Array input
    tracks: [trackA, trackB],
    categories: ["cell", "cell"],
  },
);

// Attach to a frame — video/frameIdx come from the parent LabeledFrame
let lf = labels.getFrame(video, 0);
if (!lf) {
  lf = new LabeledFrame({ video, frameIdx: 0 });
  labels.append(lf);
}
lf.append(li);

// Extract individual masks
const cellMask = li.getTrackMask(trackA);  // Uint8Array
const allCells = li.getCategoryMask("cell");
```

### Batch Processing Video Frames

```ts
import { LabeledFrame, LabelImage, normalizeLabelIds } from "@talmolab/sleap-io.js";

// Create label images for each frame from a stack of 2D arrays
const labelImages = LabelImage.fromStack({
  data: [frame0, frame1, frame2],  // number[][][] (per-frame 2D label arrays)
  createTracks: true,  // auto-create Track objects from label IDs
});

// Normalize IDs so the same track gets the same label ID across all frames
const trackMap = normalizeLabelIds(labelImages);

// Attach each label image to its corresponding frame
labelImages.forEach((li, frameIdx) => {
  let lf = labels.getFrame(video, frameIdx);
  if (!lf) {
    lf = new LabeledFrame({ video, frameIdx });
    labels.append(lf);
  }
  lf.append(li);
});
```

### Spatial Transforms

When predictions are at a different resolution than the source video:

```ts
// Create a downsampled label image
const li = LabelImage.fromArray(data, 120, 160, {
  scale: [0.25, 0.25],   // 4x downsampled
  offset: [0, 0],
});

li.imageExtent;  // { height: 480, width: 640 }

// Resample to full resolution
const fullRes = li.resampled(480, 640);
```

## 3D Pose Data

Multi-camera 3D pose estimation with cross-library interop (Python sleap-io, luc3d).

```ts
import { Identity, Instance3D, PredictedInstance3D } from "@talmolab/sleap-io.js";

// Ground-truth identity (persists across sessions)
const animal = new Identity({ name: "animal_A", color: "#ff0000" });

// 3D instance from triangulation
const inst3d = new Instance3D({
  points: [[1.0, 2.0, 3.0], [4.0, 5.0, 6.0], [NaN, NaN, NaN]],
  skeleton,
});
inst3d.nVisible;  // 2
inst3d.isEmpty;   // false

// Predicted 3D instance with per-keypoint confidence
const pred3d = new PredictedInstance3D({
  points: [[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]],
  skeleton,
  score: 0.95,
  pointScores: [0.99, 0.87],
});

// Link to an instance group
group.identity = animal;
group.instance3d = inst3d;

// Identities are stored on Labels
labels.identities.push(animal);
```

## TrackMate CSV Import

Import tracking results from TrackMate (ImageJ/Fiji) CSV exports (Node.js only):

```ts
import { readTrackMateCsv, isTrackMateFile } from "@talmolab/sleap-io.js";

// Check format before loading
if (isTrackMateFile("experiment_spots.csv")) {
  // Auto-detects sibling _edges.csv and .tif video
  const labels = readTrackMateCsv("experiment_spots.csv");

  console.log(`${labels.centroids.length} spots in ${labels.tracks.length} tracks`);

  for (const c of labels.centroids) {
    console.log(`Frame ${c.frameIdx}: (${c.x}, ${c.y}) score=${c.score} track=${c.track?.name}`);
  }
}
```

## Advanced: Low-Level Worker APIs

For fine-grained control over HDF5 file access, you can use the streaming APIs directly:

```ts
import { openH5Worker, isStreamingSupported } from "@talmolab/sleap-io.js";

if (isStreamingSupported()) {
  // Open from any source type
  const h5 = await openH5Worker("https://example.com/data.h5");
  // or: await openH5Worker(file);
  // or: await openH5Worker(arrayBuffer);

  // Access HDF5 structure
  const keys = h5.keys();                    // Root-level keys
  const childKeys = await h5.getKeys("/group");  // Group children

  // Read attributes
  const attr = await h5.getAttr("/", "format_id");
  const allAttrs = await h5.getAttrs("/metadata");

  // Read datasets
  const meta = await h5.getDatasetMeta("/points");  // { shape, dtype }
  const data = await h5.getDatasetValue("/points"); // { value, shape, dtype }

  // Cleanup
  await h5.close();
}
```

## Lite Mode (Workers-Compatible)

For environments that don't support WebAssembly compilation at runtime (e.g., Cloudflare Workers), use the lite entry point:

```ts
import { loadSlpMetadata } from "@talmolab/sleap-io.js/lite";

const metadata = await loadSlpMetadata(buffer);
console.log(metadata.skeletons);
console.log(metadata.counts.labeledFrames);
```

Lite mode uses pure JavaScript (jsfive) instead of WebAssembly (h5wasm), but only provides metadata - not pose coordinates.

See [lite.md](./lite.md) for full documentation.

## Options Reference

### `loadSlp(source, options?)`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `openVideos` | `boolean` | `true` | Open video backends for embedded images |
| `h5.stream` | `"auto"` \| `"range"` \| `"download"` | `"auto"` | HDF5 streaming mode |
| `h5.filenameHint` | `string` | `undefined` | Filename hint for embedded video paths |
| `lazy` | `boolean` | `false` | Use lazy loading for on-demand frame materialization |
| `deferPoints` | `boolean` \| `{ minRows?: number }` | `false` | Open from the small tables and read large format 3.0 point tables in the background (`labels.pointsLoader`). Streaming reader only. See [Opening large predictions files](#opening-large-predictions-files-deferred-points). |
| `repairPointSpans` | `boolean` | `false` | Recover shifted or legacy broken point spans when provably safe. See [Files with broken point spans](#files-with-broken-point-spans). |
| `onProgress` | `(current, total, message?) => void` | `undefined` | Progress callback fired per load stage; ends with `(total, total, "Finalizing")`. Emitted by all reader paths (streaming/eager/lazy). See [Tracking load progress](#tracking-load-progress). |
| `format3` | `"keep"` \| `"view"` \| `"edit"` \| `"ask"` | `"keep"` | What a later save may do with a format 3.0 file. See [Opening a format 3.0 file](#opening-a-format-30-file). |
| `cleanLegacyPoints` | `boolean` | `true` | Clean stale hidden coordinates and coordinate-less visible points in files older than format 3.0. See [Hidden points in files older than format 3.0](#hidden-points-in-files-older-than-format-30). |
| `legacyHidden` | `"absent"` \| `"unlabeled"` | `"absent"` | How hidden points in files older than format 3.0 are read (cannot be `"unlabeled"` with `cleanLegacyPoints: false`). |

### `saveSlp(labels, filename, options?)`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `embed` | `boolean` \| `string` \| `[Video, number][]` | `false` | Embed video frames (see [Saving with Embedded Frames](#saving-with-embedded-frames)) |
| `imageFormat` | `"png"` \| `"jpg"` \| `"jpeg"` | `undefined` | Image format for embedded frames (see [Image format](#image-format)) |
| `imageQuality` | `number \| null` | `undefined` | JPEG quality (0–100) or PNG compression level (0–9); requires `imageFormat` |
| `slpVersion` | `"auto"` \| `"v2"` \| `"v3"` | `"auto"` | The layout to write. See [Which layout a save writes](#which-layout-a-save-writes). |
| `unlabeledAs` | `"error"` \| `"absent"` | `"error"` | How the 2.x layout saves points marked as not labelled |
| `savedToSource` | `boolean` | `false` | Set `true` when overwriting the file `labels` were read from so remembered layout/`sourceFormatId` and in-place catalog/link state are updated after write succeeds. Leave unset for copies, drafts, and exports. |

### `loadVideo(source, options?)`

Supports:

- File paths (Node.js)
- URLs (browser, with CORS)
- `File` (browser)

Returns a `Video` wrapping a backend with:

- `getFrame(index, opts?)` - Get frame as `ImageBitmap`, `ImageData`, or raw bytes. `opts` (`GetFrameOptions`) accepts `{ signal?, prefetch?, scrub?, pinned? }`.
- `getFrameTimes()` - Get array of frame timestamps
- `fps` - Frames per second (getter and setter)
- `shape` - `[frames, height, width, channels]` (getter and setter)
- `backend?.hiddenLeadingFrames` - On MP4/MOV backends, the count of leading frames hidden by an edit list (`0` or `undefined` when none)

## Error Handling

```ts
try {
  const labels = await loadSlp(source);
} catch (error) {
  if (error.message.includes("Missing /metadata")) {
    console.error("Invalid SLP file: not a SLEAP labels file");
  } else if (error.message.includes("fetch")) {
    console.error("Network error loading file");
  } else {
    console.error("Unknown error:", error);
  }
}
```

## TypeScript Support

Full TypeScript definitions are included:

```ts
import type { Labels, LabeledFrame, Instance, Skeleton } from "@talmolab/sleap-io.js";

const labels: Labels = await loadSlp(source);
const frame: LabeledFrame = labels.labeledFrames[0];
const instance: Instance = frame.instances[0];
const skeleton: Skeleton = instance.skeleton;
```
