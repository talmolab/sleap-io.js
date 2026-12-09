# sleap-io.js

JavaScript/TypeScript utilities for reading and writing SLEAP `.slp` files with streaming-friendly access patterns and a lightweight data model.

## Quick start

```bash
bun install
bun run build
```

```ts
import { loadSlp, saveSlp } from "@talmolab/sleap-io.js";

const labels = await loadSlp("/path/to/session.slp", { openVideos: false });
await saveSlp(labels, "/tmp/session-roundtrip.slp", { embed: false });
```

## Why this project

- Bring SLP parsing to browser and serverless environments.
- Keep large file workflows streaming-first.
- Mirror the sleap-io data model and codec behaviors in JS.

## Features

- SLP read/write with embedded frame support (formats 1.x, 2.x and 3.0; saves write the 2.x layout or format 3.0).
- ROI and segmentation mask annotations (format 1.5), ROI-instance associations (format 1.6), bounding boxes (format 1.7), label images (format 1.8), identities (format 1.9), corner-based bounding boxes (format 2.0), spatial metadata (format 2.1), chunked label image storage (format 2.2), virtual video crops (format 2.3), identity links and embeddings (format 2.5), categories (format 2.7), recording session frame groups (format 2.8), every table stored as columns (format 3.0).
- [Virtual cropping](cropping.md): lazy, non-destructive on-read crops of videos that round-trip through SLP.
- Browser-compatible SLP writing via `saveSlpToBytes()`.
- Streaming inputs (URL, `File`, `FileSystemFileHandle`, `Blob`).
- Data model types (`Labels`, `LabeledFrame`, `Instance`, `Skeleton`, `Video`, `ROI`, `SegmentationMask`, `BoundingBox`, `Centroid`, `LabelImage`, `Identity`, `Category`, `Instance3D`).
- TrackMate CSV import (`readTrackMateCsv`, `loadTrackMate`).
- Video backends accept `string` (path or URL), `File`, `Blob`, or `RangeSource` sources; image sequences accept a list of paths or of `File`s.
- TIFF stacks as video (multi-page, ImageJ/OME hyperstacks, tifffile arrays; 8/16/32-bit and float; uncompressed, LZW, Deflate, PackBits), read lazily with a built-in decoder, with native-depth frames via `getRawFrame()`.
- Browser-safe: Node.js-only code is fully isolated from the browser bundle.
- Dictionary and numpy codecs.
- **Lite mode** for Workers-compatible metadata extraction (no WASM).

## Environments

- **Static SPA**: Browser-only usage with URL streaming or File System Access API.
- **Server/Worker**: Stream from URLs or byte buffers for containerized runtimes.
- **Local Node/Electron**: Optional local filesystem access for `.slp` paths.

## Links

- Python sleap-io: https://github.com/talmolab/sleap-io
- Docs: https://iojs.sleap.ai
