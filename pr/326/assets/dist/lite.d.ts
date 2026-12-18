import { F as FrameGroup, S as Skeleton, T as Track, a as Format3Summary, P as PreviewMetadata } from './dictionary-rpr-H6hK.js';
export { E as Edge, j as Format3Access, k as Format3Option, H as HdfFilterInfo, L as LOSSLESS_FORMAT3_ASKS, M as MetadataKindsByTable, l as MetadataTableName, N as Node, d as SLP_FORMAT_ID_LIMIT, e as SLP_SUPPORTED_FEATURES, f as SlpFormat3ChoiceError, c as SlpFormatError, i as SlpReadError, m as SlpSourceFormat, h as SlpTableError, g as SlpViewOnlyError, b as Symmetry } from './dictionary-rpr-H6hK.js';

/**
 * jsfive-based HDF5 file interface.
 * Pure JavaScript implementation for Workers-compatible environments.
 */
type JsfiveSource = ArrayBuffer | Uint8Array;

/**
 * Shared parsing functions for SLP file metadata.
 * Used by both the full h5wasm-based reader and the lite jsfive-based reader.
 */

/**
 * Video metadata extracted from videos_json without creating backends.
 */
interface VideoMetadata {
    /**
     * Original filename, or "." for embedded. For image-sequence videos
     * (Python `ImageVideo`) this is the FULL ordered list of image paths — one
     * per frame — not just the first image.
     */
    filename: string | string[];
    /** HDF5 dataset path for embedded videos */
    dataset?: string;
    /** Video format (e.g., "mp4", "hdf5") */
    format?: string;
    /** Video width in pixels */
    width?: number;
    /** Video height in pixels */
    height?: number;
    /** Number of color channels */
    channels?: number;
    /** Frames per second */
    fps?: number;
    /** Total number of frames */
    frameCount?: number;
    /** Channel order (e.g., "RGB", "BGR") */
    channelOrder?: string;
    /**
     * Persisted "force grayscale" intent (Python `MediaVideo`/`Video.grayscale`):
     * `true`/`false` force 1/3 channels regardless of the underlying decoder's
     * native channel count; `undefined`/`null` means unset (autodetect, or N/A
     * for backends where it was never recorded). Must survive the streaming
     * reader same as the eager one (read.ts) — see resolveVideos.ts's
     * `probeAndAssignBackend`, which reads this back to decide whether to wrap
     * the real playback backend in `GrayscaleVideoBackend`. Losing it here means
     * a grayscale-imported MP4's lazily-opened backend reports the raw
     * decoder's native channel count (3) instead of the intended 1.
     */
    grayscale?: boolean | null;
    /** Whether video is embedded in the SLP file */
    embedded: boolean;
    /**
     * Full serialized `source_video` lineage dict (`{ filename?, backend?,
     * source_video? }`) when present in `videos_json` — reconstructed with its
     * recorded shape via {@link buildSourceVideoFromDict}. Not the authoritative
     * source for embedded videos (that lives in the `{group}/source_video` HDF5
     * group); see the readers.
     */
    sourceVideo?: Record<string, unknown>;
}
/**
 * Suggestion frame metadata.
 */
interface SuggestionMetadata {
    /** Video index */
    video: number;
    /** Frame index within the video */
    frameIdx: number;
    /** Additional metadata */
    metadata?: Record<string, unknown>;
}
/**
 * Camera metadata from recording sessions.
 */
interface CameraMetadata {
    /** Camera name */
    name?: string;
    /** Rotation vector (Rodrigues) */
    rvec: number[];
    /** Translation vector */
    tvec: number[];
    /** 3x3 intrinsic camera matrix */
    matrix?: number[][];
    /** Lens distortion coefficients */
    distortions?: number[];
}
/**
 * Recording session metadata.
 */
interface SessionMetadata {
    /** Camera definitions with calibration */
    cameras: CameraMetadata[];
    /** Mapping of camera name/key to video index */
    videosByCamera: Record<string, number>;
    /** Additional session metadata */
    metadata?: Record<string, unknown>;
    /**
     * Reconstructed frame groups with 3D data (SLP 2.8+), when the columnar
     * `/session_data` group was supplied. Each `InstanceGroup` carries its
     * `instance3d` (concrete 3D points), `score`, `identity`, `metadata`, and member
     * index refs; the 2D `instanceByCamera` stays unresolved in the lite path (no
     * frames are materialized). Absent for legacy ≤2.7 files or when `/session_data`
     * was not read.
     */
    frameGroups?: FrameGroup[];
}

/**
 * Lightweight SLP file reader using jsfive (pure JavaScript).
 *
 * This module provides Workers-compatible SLP file reading without WASM.
 * It can extract all metadata but cannot read pose coordinates (which
 * require compound dataset support).
 *
 * @example
 * ```typescript
 * import { loadSlpMetadata } from '@talmolab/sleap-io.js/lite';
 *
 * const response = await fetch('https://example.com/file.slp');
 * const buffer = await response.arrayBuffer();
 * const metadata = await loadSlpMetadata(buffer);
 *
 * console.log('Skeletons:', metadata.skeletons.map(s => s.name));
 * console.log('Frames:', metadata.counts.labeledFrames);
 * ```
 *
 * @packageDocumentation
 */

/**
 * Metadata extracted from an SLP file without loading pose data.
 */
interface SlpMetadata {
    /** SLEAP version that created this file (e.g., "1.3.4") */
    version: string;
    /** HDF5 format ID (e.g., 1.2) */
    formatId: number;
    /** Skeleton definitions with nodes, edges, and symmetries */
    skeletons: Skeleton[];
    /** Track definitions */
    tracks: Track[];
    /** Video metadata (without loaded backends) */
    videos: VideoMetadata[];
    /** Suggestion frame metadata */
    suggestions: SuggestionMetadata[];
    /** Multi-camera recording session metadata */
    sessions: SessionMetadata[];
    /** Dataset counts */
    counts: {
        /** Number of labeled frames */
        labeledFrames: number;
        /** Total number of instances (user + predicted) */
        instances: number;
        /** Number of user-labeled points */
        points: number;
        /** Number of predicted points */
        predictedPoints: number;
    };
    /** Whether any video has embedded image data */
    hasEmbeddedImages: boolean;
    /** Whether the file includes an optional `/preview` group */
    hasPreview: boolean;
    /** Raw provenance data (SLEAP version, build info, etc.) */
    provenance?: Record<string, unknown>;
    /**
     * For a file in SLP format 3.0: what it holds that the 2.x layout cannot
     * store. The full readers throw `SlpFormat3ChoiceError` with this same
     * summary when given `format3: "ask"`, so an application can read it here
     * first and ask the user.
     * Absent for files before 3.0.
     */
    format3?: Format3Summary;
    /**
     * What the file holds that the streaming reader (`readSlpStreaming`) does
     * not read, as paths: ROI, mask and label image tables (in any layout), and
     * `identity/links`, `categories/links` or `embeddings` when they hold rows
     * of detections other than instances, centroids and bounding boxes. jsfive
     * cannot read compound
     * datasets, so the link tables of Python-written 2.x files are listed
     * whenever present, even when they link instances only (which the streaming
     * reader reads). Empty when that reader reads everything the others read.
     *
     * `format3` describes `readSlp`, `readSlpLazy` and `loadSlp`. A 3.0 file
     * read with `readSlpStreaming` also drops these on an edit (its own summary
     * lists them), and `loadSlp` reads such a 3.0 file with the in-memory
     * reader in its default mode. A file before 3.0 is streamed by `loadSlp` in
     * a browser, without these.
     */
    streamingUnreadTables: string[];
}
declare function loadSlpMetadata(source: JsfiveSource, options?: {
    filename?: string;
}): Promise<SlpMetadata>;
/**
 * Extract embedded preview frames from an SLP file's optional `/preview` group
 * using jsfive (pure JS, no WASM). Returns an empty array if absent.
 */
declare function loadSlpPreview(source: JsfiveSource, options?: {
    filename?: string;
}): Promise<PreviewMetadata[]>;
/**
 * Validate that a buffer contains a valid SLP file.
 *
 * Performs quick structural validation without fully parsing the file.
 * Returns true if valid, throws an error with details if invalid.
 *
 * @param source - ArrayBuffer or Uint8Array containing the SLP file
 * @returns true if the file is a valid SLP file
 * @throws Error with details if the file is invalid
 * @throws SlpFormatError if the file is in a format this version cannot read
 *
 * @example
 * ```typescript
 * try {
 *   validateSlpBuffer(buffer);
 *   console.log('Valid SLP file');
 * } catch (e) {
 *   console.error('Invalid:', e.message);
 * }
 * ```
 */
declare function validateSlpBuffer(source: JsfiveSource): boolean;
/**
 * Check if a buffer looks like an HDF5 file.
 *
 * Performs a quick magic number check without fully parsing.
 * This is faster than validateSlpBuffer for initial filtering.
 *
 * @param source - ArrayBuffer or Uint8Array to check
 * @returns true if the buffer starts with the HDF5 magic number
 *
 * @example
 * ```typescript
 * if (isHdf5Buffer(buffer)) {
 *   // Might be an SLP file, do full validation
 *   const metadata = await loadSlpMetadata(buffer);
 * }
 * ```
 */
declare function isHdf5Buffer(source: JsfiveSource): boolean;

export { type CameraMetadata, Format3Summary, type JsfiveSource, PreviewMetadata, type SessionMetadata, Skeleton, type SlpMetadata, type SuggestionMetadata, Track, type VideoMetadata, isHdf5Buffer, loadSlpMetadata, loadSlpPreview, validateSlpBuffer };
