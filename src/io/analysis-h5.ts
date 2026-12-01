/**
 * SLEAP Analysis HDF5 format I/O (v3-bridge).
 *
 * A portable, zero-dependency HDF5 format for exporting pose-tracking
 * predictions and the full SLP 3.0 data model as dense numpy arrays and clean
 * columnar tables (no HDF5 compound datasets). This is a 1:1 TypeScript port of
 * `sleap_io/io/analysis_h5.py` (`read_labels` / `write_labels` /
 * `is_analysis_h5_file`) together with the occupancy/location array builder
 * `to_analysis_arrays` from `sleap_io/codecs/numpy.py`.
 *
 * Format features:
 * - Configurable axis ordering via presets ("matlab" default, "standard") or
 *   explicit dimension positions.
 * - Gzip-compressed storage.
 * - Self-documenting: dimension names stored as the dataset `dims` attribute
 *   (a JSON array string, matching Python's `json.dumps`).
 * - Full SLP 3.0 parity: point states (`UNLABELED`/`OCCLUDED`/`VISIBLE`/`ABSENT`),
 *   `include_occluded`, `point_labeled`, `point_verified`, `instance_is_predicted`,
 *   `frame_is_negative`, `first_frame`, record metadata (`/frame_metadata`,
 *   `/instance_metadata`, `/bboxes/metadata`), identities & categories, standalone
 *   modalities (`/centroids`, `/bboxes`, `/rois` GeoJSON, `/masks` + score maps,
 *   `/label_images` + objects + score maps), 3D / `RecordingSession` (`/cameras`
 *   + `*_3d`), opt-in `/embeddings`, and pose-free projects.
 *
 * Canonical internal shape for `tracks` is `(frame, track, node, xy)`; other
 * arrays drop trailing dims: `point_scores` `(frame, track, node)`,
 * `instance_scores`/`tracking_scores`/`track_occupancy` `(frame, track)`.
 *
 * Reading works in both Node and the browser (via `openH5File`). Writing is
 * browser-safe too: `writeLabelsToBytes` builds the file in an h5wasm in-memory
 * virtual FS and returns the bytes. `writeLabels` wraps it to write those bytes
 * to disk through the Node filesystem ops registered by `h5-node.ts` — the only
 * Node-only step — so this module stays free of Node-only imports and the
 * browser bundle stays clean.
 */

import { Labels } from "../model/labels.js";
import {
  Instance,
  PredictedInstance,
  Track,
  type Point,
  type PredictedPoint,
} from "../model/instance.js";
import { LabeledFrame } from "../model/labeled-frame.js";
import { Skeleton } from "../model/skeleton.js";
import { Video } from "../model/video.js";
import { Identity } from "../model/identity.js";
import { Category } from "../model/category.js";
import { Embedding } from "../model/embedding.js";
import type {
  MetadataKind,
  RecordMetadata,
  RecordMetadataValue,
} from "../model/record-metadata.js";
import {
  type Centroid,
  UserCentroid,
  PredictedCentroid,
} from "../model/centroid.js";
import {
  type BoundingBox,
  UserBoundingBox,
  PredictedBoundingBox,
} from "../model/bbox.js";
import {
  type Geometry,
  type ROI,
  UserROI,
  PredictedROI,
} from "../model/roi.js";
import {
  type SegmentationMask,
  UserSegmentationMask,
  PredictedSegmentationMask,
  encodeRle,
} from "../model/mask.js";
import {
  type LabelImage,
  type LabelImageObjectInfo,
  UserLabelImage,
  PredictedLabelImage,
} from "../model/label-image.js";
import {
  Camera,
  CameraGroup,
  FrameGroup,
  InstanceGroup,
  RecordingSession,
} from "../model/camera.js";
import { Instance3D, PredictedInstance3D } from "../model/instance3d.js";
import {
  maxInstancesPerFrame,
  untrackedFrameInstances,
} from "./frame-instances.js";
import { redactUrl } from "./remote.js";
import {
  openH5File,
  getH5Module,
  getH5FileSystem,
  ensureH5StagingDir,
  nodeWriteFile,
  nodeFileExists,
  nodeReadPackageVersion,
} from "../codecs/slp/h5.js";
import {
  getDs,
  decodeStringElement,
  decodeStringArray,
  decodeScalarString,
  unwrapAttr,
  readStringAttr,
  readNumberAttr,
  type H5ReadDataset,
  type H5ReadFile,
} from "./h5-read-utils.js";

// =============================================================================
// Constants & PointState enum (matches Python PointState IntEnum)
// =============================================================================

const POINT_STATE_UNLABELED = 0;
const POINT_STATE_OCCLUDED = 1;
const POINT_STATE_VISIBLE = 2;
const POINT_STATE_ABSENT = 3;

const POINT_STATE_NAMES = ["unlabeled", "occluded", "visible", "absent"];

const OWNER_INSTANCE = 0;
const OWNER_CENTROID = 2;
const OWNER_MASK = 3;
const OWNER_BBOX = 4;
const OWNER_ROI = 5;

// =============================================================================
// Preset definitions (port of PRESETS / _get_axis_order / _get_transpose_axes /
// _get_dims_tuple)
// =============================================================================

/** Axis ordering as a map of dimension name -> position. */
export type AxisOrder = Record<string, number>;

/**
 * Dimension-position presets for the 4D `tracks` array.
 *
 * @internal Exported for unit testing.
 */
export const PRESETS: Record<string, AxisOrder> = {
  // Standard: (frame, track, node, xy) - intuitive Python indexing.
  standard: { frame: 0, track: 1, node: 2, xy: 3 },
  // MATLAB: (track, xy, node, frame) - SLEAP-compatible column-major.
  matlab: { frame: 3, track: 0, node: 2, xy: 1 },
};

/** Ordered dimension names for a given ndim (4/3/2). */
function dimsForNdim(ndim: number): string[] {
  if (ndim === 4) return ["frame", "track", "node", "xy"];
  if (ndim === 3) return ["frame", "track", "node"];
  return ["frame", "track"];
}

/**
 * Resolve axis ordering from a preset or explicit dimension positions.
 *
 * Port of `_get_axis_order`. Preset and explicit dims are mutually exclusive.
 * Explicit dims require all four and must be a permutation of [0, 1, 2, 3].
 * Defaults to the "matlab" preset.
 *
 * @internal Exported for unit testing.
 */
export function getAxisOrder(
  preset: string | undefined,
  frameDim: number | undefined,
  trackDim: number | undefined,
  nodeDim: number | undefined,
  xyDim: number | undefined,
): { axisOrder: AxisOrder; presetName: string } {
  const explicitDims = [frameDim, trackDim, nodeDim, xyDim];
  const hasExplicit = explicitDims.some((d) => d !== undefined);

  if (preset !== undefined && hasExplicit) {
    throw new Error(
      "Cannot specify both 'preset' and explicit dimension positions " +
        "(frame_dim, track_dim, node_dim, xy_dim). Use one or the other.",
    );
  }

  if (hasExplicit) {
    if (!explicitDims.every((d) => d !== undefined)) {
      throw new Error(
        "When using explicit dimensions, all four must be specified: " +
          "frame_dim, track_dim, node_dim, xy_dim",
      );
    }
    const sorted = [...(explicitDims as number[])].sort((a, b) => a - b);
    const isPermutation =
      sorted.length === 4 &&
      sorted[0] === 0 &&
      sorted[1] === 1 &&
      sorted[2] === 2 &&
      sorted[3] === 3;
    if (!isPermutation) {
      throw new Error(
        "Dimension positions must be a permutation of [0, 1, 2, 3]. " +
          `Got: frame_dim=${frameDim}, track_dim=${trackDim}, ` +
          `node_dim=${nodeDim}, xy_dim=${xyDim}`,
      );
    }
    return {
      axisOrder: {
        frame: frameDim as number,
        track: trackDim as number,
        node: nodeDim as number,
        xy: xyDim as number,
      },
      presetName: "custom",
    };
  }

  // Use preset (default to "matlab" for backwards compatibility).
  const presetName = preset ?? "matlab";
  if (!(presetName in PRESETS)) {
    throw new Error(
      `Unknown preset '${presetName}'. Available: ${JSON.stringify(Object.keys(PRESETS))}`,
    );
  }
  return { axisOrder: PRESETS[presetName], presetName };
}

/**
 * Compute the transpose axes that convert `fromOrder` into `toOrder`.
 *
 * Port of `_get_transpose_axes`. The returned tuple `axes[targetPos]` gives the
 * source position whose dimension lands at `targetPos`.
 *
 * @internal Exported for unit testing.
 */
export function getTransposeAxes(
  fromOrder: AxisOrder,
  toOrder: AxisOrder,
  ndim: number,
): number[] {
  const dims = dimsForNdim(ndim);
  const axes: number[] = [];
  for (let targetPos = 0; targetPos < ndim; targetPos++) {
    for (const dim of dims) {
      if (toOrder[dim] === targetPos) {
        axes.push(fromOrder[dim]);
        break;
      }
    }
  }
  return axes;
}

/**
 * Dimension-name tuple in stored order for a given axis ordering.
 *
 * Port of `_get_dims_tuple`.
 *
 * @internal Exported for unit testing.
 */
export function getDimsTuple(axisOrder: AxisOrder, ndim: number): string[] {
  const dims = dimsForNdim(ndim);
  const result: string[] = new Array(ndim).fill("");
  for (const dim of dims) {
    if (dim in axisOrder) {
      result[axisOrder[dim]] = dim;
    }
  }
  return result;
}

// =============================================================================
// Flat n-D array transpose helpers
// =============================================================================

/** Row-major strides for a shape. */
function rowMajorStrides(shape: number[]): number[] {
  const strides = new Array(shape.length).fill(1);
  for (let i = shape.length - 2; i >= 0; i--) {
    strides[i] = strides[i + 1] * shape[i + 1];
  }
  return strides;
}

/**
 * Transpose a flat row-major array according to `axes` (numpy `np.transpose`
 * semantics): output axis `i` is input axis `axes[i]`.
 *
 * Returns the transposed flat Float64Array plus its new shape.
 *
 * @internal Exported for unit testing.
 */
export function transposeFlat(
  data: ArrayLike<number | bigint>,
  shape: ArrayLike<number | bigint>,
  axes: number[],
): { data: Float64Array; shape: number[] } {
  return transposeTyped(data, shape, axes, Float64Array);
}

type NumericTypedArray =
  | Float64Array
  | Float32Array
  | Int32Array
  | Uint8Array
  | Int8Array;

/** Typed-array variant of {@link transposeFlat}, preserving exact storage dtype. */
function transposeTyped<T extends NumericTypedArray>(
  data: ArrayLike<number | bigint>,
  shape: ArrayLike<number | bigint>,
  axes: number[],
  Ctor: new (length: number) => T,
): { data: T; shape: number[] } {
  const numShape: number[] = Array.from(shape, (s) => Number(s));
  const ndim = numShape.length;
  const inStrides = rowMajorStrides(numShape);
  const outShape = axes.map((a) => numShape[a]);
  const total = outShape.reduce((a, b) => a * b, 1);
  const out = new Ctor(total);

  const outStridesInInput = axes.map((a) => inStrides[a]);
  const idx = new Array(ndim).fill(0);
  for (let flat = 0; flat < total; flat++) {
    let src = 0;
    for (let d = 0; d < ndim; d++) {
      src += idx[d] * outStridesInInput[d];
    }
    out[flat] = Number(data[src]);

    for (let d = ndim - 1; d >= 0; d--) {
      idx[d]++;
      if (idx[d] < outShape[d]) break;
      idx[d] = 0;
    }
  }

  return { data: out, shape: outShape };
}

/** Transpose a flat row-major string array according to `axes`. */
function transposeStrings(
  data: readonly string[],
  shape: ArrayLike<number | bigint>,
  axes: number[],
): { data: string[]; shape: number[] } {
  const numShape: number[] = Array.from(shape, (s) => Number(s));
  const ndim = numShape.length;
  const inStrides = rowMajorStrides(numShape);
  const outShape = axes.map((a) => numShape[a]);
  const total = outShape.reduce((a, b) => a * b, 1);
  const out = new Array<string>(total);

  const outStridesInInput = axes.map((a) => inStrides[a]);
  const idx = new Array(ndim).fill(0);
  for (let flat = 0; flat < total; flat++) {
    let src = 0;
    for (let d = 0; d < ndim; d++) {
      src += idx[d] * outStridesInInput[d];
    }
    out[flat] = data[src] ?? "";

    for (let d = ndim - 1; d >= 0; d--) {
      idx[d]++;
      if (idx[d] < outShape[d]) break;
      idx[d] = 0;
    }
  }

  return { data: out, shape: outShape };
}

/** Drop dims not in `keep`, then renumber positions by sorted rank (0-based). */
function renumberOrder(order: AxisOrder, keep: string[]): AxisOrder {
  const filtered: Array<[string, number]> = [];
  for (const k of keep) {
    if (k in order) filtered.push([k, order[k]]);
  }
  const positions = filtered.map(([, v]) => v).sort((a, b) => a - b);
  const result: AxisOrder = {};
  for (const [k, v] of filtered) {
    result[k] = positions.indexOf(v);
  }
  return result;
}

/** Normalize dimension names (mapping `"xyz"` -> `"xy"` and `"track_3d"` -> `"track"`). */
function orderFromDims(dims: string[]): AxisOrder {
  const order: AxisOrder = {};
  dims.forEach((rawDim, i) => {
    const dim =
      rawDim === "xyz" ? "xy" : rawDim === "track_3d" ? "track" : rawDim;
    order[dim] = i;
  });
  return order;
}

// =============================================================================
// HDF5 read & write utility helpers
// =============================================================================

const textDecoder = new TextDecoder();

/** Minimal h5wasm group surface for reading. */
interface H5ReadGroup {
  get(name: string): unknown;
  keys?: () => string[];
  attrs?: Record<string, unknown>;
}

/** Safe entity lookup (returns null on missing path or error). */
function safeGet(
  parent: { get(name: string): unknown },
  name: string,
): unknown {
  try {
    return parent.get(name);
  } catch {
    return null;
  }
}

/** Safe dataset lookup (returns null when absent or when entity is a group). */
function safeGetDs(
  parent: { get(name: string): unknown },
  name: string,
): H5ReadDataset | null {
  try {
    return getDs(parent, name);
  } catch {
    return null;
  }
}

/** Fetch an HDF5 group by name (returns null when absent or a dataset). */
function safeGetGroup(
  parent: { get(name: string): unknown },
  name: string,
): H5ReadGroup | null {
  const item = safeGet(parent, name);
  if (item == null || typeof item !== "object") return null;
  if ("value" in item) return null;
  return item as H5ReadGroup;
}

/** List direct child names of an HDF5 group. */
function groupKeys(group: H5ReadGroup | null): string[] {
  if (!group || typeof group.keys !== "function") return [];
  const k = group.keys();
  return Array.isArray(k) ? k : [];
}

/** Decode a dataset's shape into a plain number[]. */
function dsShape(ds: H5ReadDataset): number[] {
  if (!ds.shape) return [];
  return Array.from(ds.shape, (s) => Number(s));
}

/** Convert any numeric dataset `.value` to a plain number[] (coercing BigInt). */
function toNumberArray(value: unknown): number[] {
  if (value == null) return [];
  if (typeof value === "number") return [value];
  if (typeof value === "bigint") return [Number(value)];
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const arr = value as unknown as ArrayLike<number | bigint>;
    const out = new Array<number>(arr.length);
    for (let i = 0; i < arr.length; i++) out[i] = Number(arr[i]);
    return out;
  }
  if (Array.isArray(value)) {
    const out: number[] = [];
    const pushFlat = (x: unknown): void => {
      if (Array.isArray(x)) {
        for (const el of x) pushFlat(el);
      } else {
        out.push(Number(x));
      }
    };
    pushFlat(value);
    return out;
  }
  return [Number(value)];
}

/** Convert any string dataset `.value` (1D or nested 2D) into a flat string[]. */
function decodeFlatStringArray(value: unknown): string[] {
  if (value == null) return [];
  if (Array.isArray(value) && value.length > 0 && Array.isArray(value[0])) {
    const out: string[] = [];
    for (const row of value as unknown[][]) {
      for (const el of row) out.push(decodeStringElement(el));
    }
    return out;
  }
  return decodeStringArray(value);
}

/** Decode a scalar integer dataset `.value` (handles number, bigint, length-1 array). */
function decodeScalarInt(value: unknown, fallback: number): number {
  if (value == null) return fallback;
  if (typeof value === "number")
    return Number.isFinite(value) ? value : fallback;
  if (typeof value === "bigint") return Number(value);
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const av = value as unknown as ArrayLike<number | bigint>;
    return av.length > 0 ? Number(av[0]) : fallback;
  }
  if (Array.isArray(value)) {
    return value.length > 0 ? Number(value[0]) : fallback;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Read a `dims` attribute as a string[].
 *
 * The Python writer stores `dims` as `json.dumps(dim_names)` — a JSON-array
 * STRING — and the fixtures read back that way through h5wasm. A native
 * string-array attribute form is also accepted for robustness. Returns
 * undefined if absent.
 */
function readDimsAttr(
  attrs: Record<string, unknown> | undefined,
): string[] | undefined {
  if (!attrs || !("dims" in attrs)) return undefined;
  const raw = unwrapAttr(attrs["dims"]);
  if (raw == null) return undefined;
  if (Array.isArray(raw)) {
    return (raw as unknown[]).map(decodeStringElement);
  }
  let s: string;
  if (typeof raw === "string") s = raw;
  else if (raw instanceof Uint8Array) s = textDecoder.decode(raw);
  else s = String(raw);
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) return parsed.map((x) => String(x));
  } catch {
    // not JSON
  }
  return undefined;
}

/** Read a boolean attribute defensively (handles bool, 0/1 int/uint8, BigInt, length-1 array, string). */
function readBoolAttr(
  attrs: Record<string, unknown> | undefined,
  name: string,
  fallback = false,
): boolean {
  if (!attrs || !(name in attrs)) return fallback;
  let raw = unwrapAttr(attrs[name]);
  if (raw == null) return fallback;
  if (ArrayBuffer.isView(raw) && !(raw instanceof DataView)) {
    const av = raw as unknown as ArrayLike<number | bigint>;
    raw = av.length > 0 ? av[0] : undefined;
  } else if (Array.isArray(raw)) {
    raw = raw.length > 0 ? raw[0] : undefined;
  }
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  if (typeof raw === "bigint") return raw !== 0n;
  if (typeof raw === "string") {
    const low = raw.trim().toLowerCase();
    if (low === "true" || low === "1") return true;
    if (low === "false" || low === "0") return false;
  }
  return Boolean(raw);
}

/** Recursively redact credentials in URL strings inside metadata/provenance objects. */
function maskCredentialsDeep<T>(value: T): T {
  if (typeof value === "string") {
    if (value.includes("://")) {
      return redactUrl(value) as unknown as T;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskCredentialsDeep(item)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = maskCredentialsDeep(v);
    }
    return out as T;
  }
  return value;
}

// =============================================================================
// Record metadata helpers (1D & 2D, scalar kinds: bool / int / float / str)
// =============================================================================

function scalarMetadataKind(value: unknown): MetadataKind | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return "bool";
  if (typeof value === "string") return "str";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "float";
    return Number.isInteger(value) ? "int" : "float";
  }
  if (typeof value === "bigint") return "int";
  return null;
}

interface PreparedMetadataColumn {
  key: string;
  kind: MetadataKind;
  values: Uint8Array | Int32Array | Float64Array | string[];
  /** True when kind === "int" but a value exceeded int32 range (stored as float64 with @kind="int"). */
  intOverflow: boolean;
  present: Uint8Array | null;
}

/**
 * Prepare columnar metadata from a flat array of optional RecordMetadata dicts.
 * Enforces homogeneous kind per key (int + float -> float, mixed incompatible -> TypeError).
 */
function prepareMetadataColumns(
  records: ReadonlyArray<RecordMetadata | null | undefined>,
  tableName: string,
): PreparedMetadataColumn[] {
  const kinds = new Map<string, MetadataKind>();
  for (const meta of records) {
    if (!meta) continue;
    for (const [key, val] of Object.entries(meta)) {
      const k = scalarMetadataKind(val);
      if (k === null) continue;
      const seen = kinds.get(key);
      if (seen === undefined || seen === k) {
        kinds.set(key, k);
      } else if (
        (seen === "int" || seen === "float") &&
        (k === "int" || k === "float")
      ) {
        kinds.set(key, "float");
      } else {
        throw new TypeError(
          `Metadata key "${key}" of ${tableName} holds values of different ` +
            `kinds (${seen} and ${k}); every record must hold one kind ` +
            "(bool, int, float or str) per key.",
        );
      }
    }
  }

  const n = records.length;
  const cols: PreparedMetadataColumn[] = [];
  for (const key of [...kinds.keys()].sort()) {
    const kind = kinds.get(key)!;
    const present = new Uint8Array(n);
    let allPresent = true;
    let intOverflow = false;

    if (kind === "str") {
      const vals = new Array<string>(n).fill("");
      for (let i = 0; i < n; i++) {
        const v = records[i]?.[key];
        if (v === null || v === undefined) {
          allPresent = false;
        } else {
          vals[i] = String(v);
          present[i] = 1;
        }
      }
      cols.push({
        key,
        kind,
        values: vals,
        intOverflow: false,
        present: allPresent ? null : present,
      });
    } else if (kind === "bool") {
      const vals = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const v = records[i]?.[key];
        if (v === null || v === undefined) {
          allPresent = false;
        } else {
          vals[i] = v ? 1 : 0;
          present[i] = 1;
        }
      }
      cols.push({
        key,
        kind,
        values: vals,
        intOverflow: false,
        present: allPresent ? null : present,
      });
    } else if (kind === "int") {
      // Check int32 bounds (h5wasm cannot mix BigInt int64 after vlen strings).
      for (let i = 0; i < n; i++) {
        const v = records[i]?.[key];
        if (v !== null && v !== undefined) {
          const num = Number(v);
          if (num < -2147483648 || num > 2147483647) {
            intOverflow = true;
            break;
          }
        }
      }
      const vals = intOverflow ? new Float64Array(n) : new Int32Array(n);
      for (let i = 0; i < n; i++) {
        const v = records[i]?.[key];
        if (v === null || v === undefined) {
          allPresent = false;
        } else {
          vals[i] = Number(v);
          present[i] = 1;
        }
      }
      cols.push({
        key,
        kind,
        values: vals,
        intOverflow,
        present: allPresent ? null : present,
      });
    } else {
      const vals = new Float64Array(n).fill(Number.NaN);
      for (let i = 0; i < n; i++) {
        const v = records[i]?.[key];
        if (v === null || v === undefined) {
          allPresent = false;
        } else {
          vals[i] = Number(v);
          present[i] = 1;
        }
      }
      cols.push({
        key,
        kind,
        values: vals,
        intOverflow: false,
        present: allPresent ? null : present,
      });
    }
  }
  return cols;
}

/** Infer MetadataKind from dataset attrs (`@kind`) or dtype fallback. */
function readMetadataKind(ds: H5ReadDataset): MetadataKind {
  const attr = readStringAttr(ds.attrs, "kind");
  if (attr === "bool" || attr === "int" || attr === "float" || attr === "str") {
    return attr;
  }
  const dtype = String((ds as { dtype?: unknown }).dtype ?? "");
  if (dtype.includes("S") || dtype.includes("U") || dtype.includes("O")) {
    return "str";
  }
  if (dtype.includes("f") || dtype.includes("d")) return "float";
  if (dtype === "unknown" || dtype.includes("?")) return "bool";
  return "int";
}

/** Decode a single metadata value according to its MetadataKind. */
function decodeMetadataValue(
  kind: MetadataKind,
  raw: unknown,
): RecordMetadataValue {
  switch (kind) {
    case "bool":
      return Boolean(Number(raw));
    case "int":
      return Math.trunc(Number(raw));
    case "float":
      return Number(raw);
    case "str":
      return decodeStringElement(raw);
  }
}

// =============================================================================
// Format detection (port of is_analysis_h5_file)
// =============================================================================

/**
 * Check whether a file is a SLEAP Analysis HDF5 file.
 *
 * True iff the file opens as HDF5 and either carries root attribute
 * `format === "analysis"` (covering pose-free v3-bridge files) OR contains a
 * `track_occupancy` dataset (covering legacy Analysis HDF5 files).
 * Returns false on any error.
 */
export async function isAnalysisH5File(
  source: string | ArrayBuffer | Uint8Array,
): Promise<boolean> {
  try {
    // For string paths in Node, fail fast if the file does not exist. The
    // h5wasm node provider opens a File handle lazily and may NOT throw
    // synchronously for a missing path (it can resolve to a stale in-memory
    // handle), which would otherwise yield a false positive.
    if (typeof source === "string") {
      const exists = await nodeFileExists(source);
      if (exists === false) return false;
    }

    const { file, close } = await openH5File(source);
    try {
      // Call `file.keys()` first: the h5wasm node provider opens a File handle
      // lazily and does NOT throw synchronously for a missing or non-HDF5
      // (garbage) path; `file.keys()` forces the root group to be read and
      // THROWS for broken / missing files, while returning the real member list
      // for valid ones.
      const f = file as unknown as {
        keys?: () => string[];
        get(name: string): unknown;
        attrs?: Record<string, unknown>;
      };
      let keys: string[] | null = null;
      if (typeof f.keys === "function") {
        keys = f.keys();
      }
      if (readStringAttr(f.attrs, "format") === "analysis") {
        return true;
      }
      if (Array.isArray(keys)) {
        return keys.includes("track_occupancy");
      }
      const item = f.get("track_occupancy");
      return typeof item === "object" && item !== null;
    } finally {
      close();
    }
  } catch {
    return false;
  }
}

// =============================================================================
// Read helpers for 2D/3D/4D arrays, metadata, modalities, 3D, embeddings
// =============================================================================

/** Read a 2D dataset and transpose it to canonical `(frame, track)` order. */
function read2dCanonical<T extends NumericTypedArray>(
  ds: H5ReadDataset,
  fallbackOrder2d: AxisOrder,
  Ctor: new (len: number) => T,
): { data: T; shape: number[] } {
  const dims = readDimsAttr(ds.attrs);
  const storedOrder = dims
    ? renumberOrder(orderFromDims(dims), ["frame", "track"])
    : fallbackOrder2d;
  const axes = getTransposeAxes(storedOrder, { frame: 0, track: 1 }, 2);
  return transposeTyped(
    ds.value as ArrayLike<number | bigint>,
    dsShape(ds),
    axes,
    Ctor,
  );
}

/** Read a 3D dataset and transpose it to canonical `(frame, track, node)` order. */
function read3dCanonical<T extends NumericTypedArray>(
  ds: H5ReadDataset,
  fallbackOrder3d: AxisOrder,
  Ctor: new (len: number) => T,
): { data: T; shape: number[] } {
  const dims = readDimsAttr(ds.attrs);
  const storedOrder = dims
    ? renumberOrder(orderFromDims(dims), ["frame", "track", "node"])
    : fallbackOrder3d;
  const axes = getTransposeAxes(
    storedOrder,
    { frame: 0, track: 1, node: 2 },
    3,
  );
  return transposeTyped(
    ds.value as ArrayLike<number | bigint>,
    dsShape(ds),
    axes,
    Ctor,
  );
}

/** Read a 1D metadata group (e.g. `/frame_metadata` or `/bboxes/metadata`). */
function read1dMetadataGroup(
  file: H5ReadFile,
  groupPath: string,
): Map<number, RecordMetadata> {
  const result = new Map<number, RecordMetadata>();
  const grp = safeGetGroup(file, groupPath);
  if (!grp) return result;
  for (const key of groupKeys(grp)) {
    const valDs = safeGetDs(file, `${groupPath}/${key}/values`);
    if (!valDs) continue;
    const kind = readMetadataKind(valDs);
    const presentDs = safeGetDs(file, `${groupPath}/${key}/present`);
    const present = presentDs ? toNumberArray(presentDs.value) : null;
    if (kind === "str") {
      const strs = decodeFlatStringArray(valDs.value);
      for (let i = 0; i < strs.length; i++) {
        if (present && !present[i]) continue;
        let rec = result.get(i);
        if (!rec) {
          rec = {};
          result.set(i, rec);
        }
        rec[key] = strs[i];
      }
    } else {
      const nums = toNumberArray(valDs.value);
      for (let i = 0; i < nums.length; i++) {
        if (present && !present[i]) continue;
        let rec = result.get(i);
        if (!rec) {
          rec = {};
          result.set(i, rec);
        }
        rec[key] = decodeMetadataValue(kind, nums[i]);
      }
    }
  }
  return result;
}

/** Read `/instance_metadata` (2D per-key datasets aligned with `instance_scores`). */
function read2dInstanceMetadataGroup(
  file: H5ReadFile,
  groupPath: string,
  fallbackOrder2d: AxisOrder,
): Map<number, RecordMetadata> {
  const result = new Map<number, RecordMetadata>();
  const grp = safeGetGroup(file, groupPath);
  if (!grp) return result;
  for (const key of groupKeys(grp)) {
    const valDs = safeGetDs(file, `${groupPath}/${key}/values`);
    if (!valDs) continue;
    const kind = readMetadataKind(valDs);
    const dims = readDimsAttr(valDs.attrs);
    const storedOrder = dims
      ? renumberOrder(orderFromDims(dims), ["frame", "track"])
      : fallbackOrder2d;
    const axes = getTransposeAxes(storedOrder, { frame: 0, track: 1 }, 2);

    const presentDs = safeGetDs(file, `${groupPath}/${key}/present`);
    const present = presentDs
      ? read2dCanonical(presentDs, storedOrder, Uint8Array).data
      : null;

    if (kind === "str") {
      const flat = decodeFlatStringArray(valDs.value);
      const transposed = transposeStrings(flat, dsShape(valDs), axes).data;
      for (let i = 0; i < transposed.length; i++) {
        if (present && !present[i]) continue;
        let rec = result.get(i);
        if (!rec) {
          rec = {};
          result.set(i, rec);
        }
        rec[key] = transposed[i];
      }
    } else {
      const transposed = transposeTyped(
        valDs.value as ArrayLike<number | bigint>,
        dsShape(valDs),
        axes,
        Float64Array,
      ).data;
      for (let i = 0; i < transposed.length; i++) {
        if (present && !present[i]) continue;
        let rec = result.get(i);
        if (!rec) {
          rec = {};
          result.set(i, rec);
        }
        rec[key] = decodeMetadataValue(kind, transposed[i]);
      }
    }
  }
  return result;
}

/** Read a stack of 2D arrays stored either as a 3D dataset `<path>` or group `<path>/0, 1, ...`. */
function read2dStack<T extends Uint8Array | Int32Array | Float32Array>(
  file: H5ReadFile,
  dataPath: string,
  count: number,
  heights: number[],
  widths: number[],
  Ctor: new (length: number) => T,
): T[] {
  const out: T[] = new Array(count);
  const stackDs = safeGetDs(file, dataPath);
  if (stackDs) {
    const shape = dsShape(stackDs);
    const h = shape[1] ?? heights[0] ?? 0;
    const w = shape[2] ?? widths[0] ?? 0;
    const stride = h * w;
    const raw = stackDs.value as ArrayLike<number | bigint>;
    for (let i = 0; i < count; i++) {
      const slice = new Ctor(stride);
      const base = i * stride;
      for (let j = 0; j < stride; j++) {
        slice[j] = Number(raw[base + j]);
      }
      out[i] = slice;
    }
    return out;
  }

  for (let i = 0; i < count; i++) {
    const itemDs = safeGetDs(file, `${dataPath}/${i}`);
    const len = (heights[i] ?? 0) * (widths[i] ?? 0);
    const slice = new Ctor(len);
    if (itemDs && itemDs.value != null && len > 0) {
      const raw = itemDs.value as ArrayLike<number | bigint>;
      for (let j = 0; j < len; j++) {
        slice[j] = Number(raw[j]);
      }
    }
    out[i] = slice;
  }
  return out;
}

/** Read optional `/.../score_maps/` group into a Map keyed by parent index. */
function readScoreMapsGroup(
  file: H5ReadFile,
  groupPath: string,
  indexColName: string,
): Map<
  number,
  {
    scoreMap: Float32Array;
    scale: [number, number];
    offset: [number, number];
  }
> {
  const result = new Map<
    number,
    {
      scoreMap: Float32Array;
      scale: [number, number];
      offset: [number, number];
    }
  >();
  if (!safeGetGroup(file, groupPath)) return result;
  const idxDs = safeGetDs(file, `${groupPath}/${indexColName}`);
  if (!idxDs) return result;
  const idxs = toNumberArray(idxDs.value);
  const m = idxs.length;
  if (m === 0) return result;

  const heights = toNumberArray(safeGetDs(file, `${groupPath}/height`)?.value);
  const widths = toNumberArray(safeGetDs(file, `${groupPath}/width`)?.value);
  const scaleX = toNumberArray(safeGetDs(file, `${groupPath}/scale_x`)?.value);
  const scaleY = toNumberArray(safeGetDs(file, `${groupPath}/scale_y`)?.value);
  const offsetX = toNumberArray(
    safeGetDs(file, `${groupPath}/offset_x`)?.value,
  );
  const offsetY = toNumberArray(
    safeGetDs(file, `${groupPath}/offset_y`)?.value,
  );
  const arrays = read2dStack(
    file,
    `${groupPath}/data`,
    m,
    heights,
    widths,
    Float32Array,
  );

  for (let j = 0; j < m; j++) {
    result.set(idxs[j], {
      scoreMap: arrays[j],
      scale: [scaleX[j] ?? 1, scaleY[j] ?? 1],
      offset: [offsetX[j] ?? 0, offsetY[j] ?? 0],
    });
  }
  return result;
}

/** Attach per-detection identity & category attributes from optional group columns. */
function readGroupIdentityCategory(
  file: H5ReadFile,
  groupPath: string,
): {
  identityIdx: number[] | null;
  identityScore: number[] | null;
  categoryIdx: number[] | null;
  categoryScore: number[] | null;
} {
  const idIdxDs = safeGetDs(file, `${groupPath}/identity_idx`);
  const idScoreDs = safeGetDs(file, `${groupPath}/identity_score`);
  const catIdxDs = safeGetDs(file, `${groupPath}/category_idx`);
  const catScoreDs = safeGetDs(file, `${groupPath}/category_score`);
  return {
    identityIdx: idIdxDs ? toNumberArray(idIdxDs.value) : null,
    identityScore: idScoreDs ? toNumberArray(idScoreDs.value) : null,
    categoryIdx: catIdxDs ? toNumberArray(catIdxDs.value) : null,
    categoryScore: catScoreDs ? toNumberArray(catScoreDs.value) : null,
  };
}

function applyIdentityCategory(
  det: {
    identity?: Identity | null;
    identityScore?: number | null;
    category?: string | null;
    categoryScore?: number | null;
  },
  rowIdx: number,
  links: ReturnType<typeof readGroupIdentityCategory>,
  identities: Identity[],
  categoryNames: string[],
): void {
  if (links.identityIdx) {
    const idx = links.identityIdx[rowIdx];
    if (idx >= 0 && idx < identities.length) {
      det.identity = identities[idx];
      if (links.identityScore) {
        const s = links.identityScore[rowIdx];
        if (!Number.isNaN(s)) det.identityScore = s;
      }
    }
  }
  if (links.categoryIdx) {
    const idx = links.categoryIdx[rowIdx];
    if (idx >= 0 && idx < categoryNames.length) {
      det.category = categoryNames[idx];
      if (links.categoryScore) {
        const s = links.categoryScore[rowIdx];
        if (!Number.isNaN(s)) det.categoryScore = s;
      }
    }
  } else if (links.categoryScore) {
    const s = links.categoryScore[rowIdx];
    if (!Number.isNaN(s)) det.categoryScore = s;
  }
}

// =============================================================================
// Read (port of read_labels)
// =============================================================================

/** Options for {@link readLabels}. */
export interface ReadLabelsOptions {
  /** Video to associate with the data. Video object or path string. */
  video?: Video | string;
}

/**
 * Load a SLEAP Analysis HDF5 file into a {@link Labels} object.
 *
 * Supports both legacy Analysis HDF5 files and full SLP 3.0 v3-bridge files
 * (point states, occluded coordinates, user vs predicted instances, `first_frame`,
 * negative frames, record metadata, identities, categories, standalone
 * modalities, 3D / `RecordingSession`, embeddings, and pose-free files).
 *
 * @param filename - Path/URL/bytes accepted by `openH5File`.
 * @param options - Optional `video` override.
 */
export async function readLabels(
  filename: string | ArrayBuffer | Uint8Array,
  options?: ReadLabelsOptions,
): Promise<Labels> {
  const { file: rawFile, close } = await openH5File(filename);
  const file = rawFile as unknown as H5ReadFile;
  try {
    const fileAttrs = (file.attrs ?? {}) as Record<string, unknown>;

    // --- Scalar metadata. ---
    let videoPath = "";
    const videoPathDs = safeGetDs(file, "video_path");
    if (videoPathDs) videoPath = decodeScalarString(videoPathDs.value);

    const firstFrameDs = safeGetDs(file, "first_frame");
    const firstFrame = firstFrameDs
      ? decodeScalarInt(firstFrameDs.value, 0)
      : 0;

    let provenance: Record<string, unknown> = {};
    const provenanceDs = safeGetDs(file, "provenance");
    if (provenanceDs) {
      const raw = decodeScalarString(provenanceDs.value);
      if (raw) {
        try {
          provenance = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          provenance = {};
        }
      }
    }

    // --- Extended metadata from root attributes. ---
    const skeletonName = readStringAttr(fileAttrs, "skeleton_name") ?? "";

    let skeletonSymmetries: Array<[string, string]> = [];
    const symRaw = readStringAttr(fileAttrs, "skeleton_symmetries");
    if (symRaw) {
      try {
        skeletonSymmetries = JSON.parse(symRaw) as Array<[string, string]>;
      } catch {
        skeletonSymmetries = [];
      }
    }

    let videoBackendMetadata: Record<string, unknown> = {};
    const vbmRaw = readStringAttr(fileAttrs, "video_backend_metadata");
    if (vbmRaw) {
      try {
        videoBackendMetadata = JSON.parse(vbmRaw) as Record<string, unknown>;
      } catch {
        videoBackendMetadata = {};
      }
    }

    // --- Build video. ---
    let video: Video;
    if (options?.video !== undefined) {
      if (typeof options.video === "string") {
        video = new Video({ filename: options.video });
      } else {
        video = options.video;
      }
    } else {
      video = new Video({ filename: videoPath });
      video.backendMetadata = videoBackendMetadata;
    }

    // --- Build skeleton (omitted on pose-free projects without node_names). ---
    const nodeNamesDs = safeGetDs(file, "node_names");
    const nodeNames = nodeNamesDs ? decodeStringArray(nodeNamesDs.value) : [];

    const edgeNames: Array<[string, string]> = [];
    const edgeNamesDs = safeGetDs(file, "edge_names");
    if (edgeNamesDs && edgeNamesDs.value != null) {
      const raw = edgeNamesDs.value;
      if (Array.isArray(raw) && raw.length > 0 && Array.isArray(raw[0])) {
        for (const pair of raw as unknown[][]) {
          if (pair.length >= 2) {
            edgeNames.push([
              decodeStringElement(pair[0]),
              decodeStringElement(pair[1]),
            ]);
          }
        }
      } else {
        const flat = decodeStringArray(raw);
        for (let i = 0; i + 1 < flat.length; i += 2) {
          edgeNames.push([flat[i], flat[i + 1]]);
        }
      }
    }

    let skeleton: Skeleton | null = null;
    if (nodeNamesDs != null) {
      const nodeNameSet = new Set(nodeNames);
      const validEdges = edgeNames.filter(
        ([s, d]) => nodeNameSet.has(s) && nodeNameSet.has(d),
      );
      skeleton = new Skeleton({
        nodes: nodeNames,
        edges: validEdges,
        name: skeletonName ? skeletonName : undefined,
      });
      for (const pair of skeletonSymmetries) {
        try {
          skeleton.addSymmetry(pair[0], pair[1]);
        } catch {
          // Skip invalid symmetries.
        }
      }
    }

    // --- Build tracks catalog. ---
    const trackNamesDs = safeGetDs(file, "track_names");
    const trackNames = trackNamesDs
      ? decodeStringArray(trackNamesDs.value)
      : [];
    const tracks: Array<Track | null> = trackNames.length
      ? trackNames.map((name) => new Track(name))
      : [null];
    const resolveTrack = (idx: number): Track | null =>
      idx >= 0 && idx < tracks.length ? tracks[idx] : null;

    // --- Build identities & categories catalogs. ---
    const identityNamesDs = safeGetDs(file, "identity_names");
    const identityNames = identityNamesDs
      ? decodeStringArray(identityNamesDs.value)
      : [];
    const identityMetaDs = safeGetDs(file, "identity_metadata");
    const identityMetaRaw = identityMetaDs
      ? decodeStringArray(identityMetaDs.value)
      : [];
    const identities: Identity[] = identityNames.map((name, i) => {
      let meta: Record<string, unknown> = {};
      if (identityMetaRaw[i]) {
        try {
          const parsed = JSON.parse(identityMetaRaw[i]);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            meta = parsed as Record<string, unknown>;
          }
        } catch {
          meta = {};
        }
      }
      const color = typeof meta.color === "string" ? meta.color : undefined;
      const { color: _color, ...rest } = meta;
      return new Identity({ name, color, metadata: rest });
    });

    const categoryNamesDs = safeGetDs(file, "category_names");
    const categoryNames = categoryNamesDs
      ? decodeStringArray(categoryNamesDs.value)
      : [];
    // The catalog with each category's metadata (`category_metadata`: one
    // JSON object per category, as Python writes it), as `Labels.categories`.
    const categoryMetaDs = safeGetDs(file, "category_metadata");
    const categoryMetaRaw = categoryMetaDs
      ? decodeStringArray(categoryMetaDs.value)
      : [];
    const categories: Category[] = categoryNames.map((name, i) => {
      const metadata: Record<string, string> = {};
      if (categoryMetaRaw[i]) {
        try {
          const parsed = JSON.parse(categoryMetaRaw[i]);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const [k, v] of Object.entries(parsed)) {
              metadata[k] = typeof v === "string" ? v : JSON.stringify(v);
            }
          }
        } catch {
          // Unreadable metadata reads as none, as for identities.
        }
      }
      return new Category({ name, metadata });
    });

    // --- Frame map (by original 0-based video frameIdx). ---
    const frameMap = new Map<number, LabeledFrame>();
    const getOrCreateFrame = (frameIdx: number): LabeledFrame => {
      let lf = frameMap.get(frameIdx);
      if (!lf) {
        lf = new LabeledFrame({ video, frameIdx });
        frameMap.set(frameIdx, lf);
      }
      return lf;
    };

    // Map (frameIdx -> Map(trackSlot -> reconstructed Instance)) for links & embeddings.
    const slotInstanceMap = new Map<
      number,
      Map<number, Instance | PredictedInstance>
    >();
    const resolveInstanceSlot = (
      frameIdx: number,
      slot: number,
    ): Instance | null => {
      if (slot < 0) return null;
      return slotInstanceMap.get(frameIdx)?.get(slot) ?? null;
    };

    // --- Pose arrays (optional: omitted on pose-free projects). ---
    const tracksDs = safeGetDs(file, "tracks");
    let storedOrder2dDefault: AxisOrder = { frame: 0, track: 1 };

    if (tracksDs != null) {
      const tracksAttrs = (tracksDs.attrs ?? {}) as Record<string, unknown>;
      const hasIncludeOccludedAttr = "include_occluded" in tracksAttrs;
      const includeOccludedAttr = readBoolAttr(
        tracksAttrs,
        "include_occluded",
        true,
      );
      let storedOrder: AxisOrder;
      const tracksDims = readDimsAttr(tracksAttrs);
      if (tracksDims) {
        storedOrder = orderFromDims(tracksDims);
      } else {
        const transposeRaw = unwrapAttr(fileAttrs["transpose"]);
        const wasTransposed =
          transposeRaw === undefined ? true : Boolean(transposeRaw);
        storedOrder = wasTransposed
          ? PRESETS["matlab"]
          : { frame: 0, node: 1, xy: 2, track: 3 };
      }

      const canonicalOrder4d: AxisOrder = {
        frame: 0,
        track: 1,
        node: 2,
        xy: 3,
      };
      const storedOrder3d = renumberOrder(storedOrder, [
        "frame",
        "track",
        "node",
      ]);
      const storedOrder2d = renumberOrder(storedOrder, ["frame", "track"]);
      storedOrder2dDefault = storedOrder2d;

      const axes4d = getTransposeAxes(storedOrder, canonicalOrder4d, 4);
      const tracksT = transposeFlat(
        tracksDs.value as ArrayLike<number | bigint>,
        dsShape(tracksDs),
        axes4d,
      );
      const [nFrames, nTracks, nNodes] = tracksT.shape;
      const tracksData = tracksT.data;

      // Fallback skeleton if `tracks` exists without `node_names`.
      if (!skeleton) {
        skeleton = new Skeleton({
          nodes: Array.from({ length: nNodes }, (_, i) => `node_${i}`),
        });
      }

      const occDs = safeGetDs(file, "track_occupancy");
      const occData = occDs
        ? read2dCanonical(occDs, { frame: 0, track: 1 }, Uint8Array).data
        : null;

      const pointScoresDs = safeGetDs(file, "point_scores");
      const pointScoresData = pointScoresDs
        ? read3dCanonical(pointScoresDs, storedOrder3d, Float64Array).data
        : new Float64Array(nFrames * nTracks * nNodes).fill(Number.NaN);

      const pointStatesDs = safeGetDs(file, "point_states");
      const pointStatesData = pointStatesDs
        ? read3dCanonical(pointStatesDs, storedOrder3d, Int8Array).data
        : null;

      const pointLabeledDs = safeGetDs(file, "point_labeled");
      const pointLabeledData = pointLabeledDs
        ? read3dCanonical(pointLabeledDs, storedOrder3d, Uint8Array).data
        : null;

      const pointVerifiedDs = safeGetDs(file, "point_verified");
      const pointVerifiedData = pointVerifiedDs
        ? read3dCanonical(pointVerifiedDs, storedOrder3d, Uint8Array).data
        : null;

      const instanceScoresDs = safeGetDs(file, "instance_scores");
      const instanceScoresData = instanceScoresDs
        ? read2dCanonical(instanceScoresDs, storedOrder2d, Float64Array).data
        : new Float64Array(nFrames * nTracks).fill(Number.NaN);

      const trackingScoresDs = safeGetDs(file, "tracking_scores");
      const trackingScoresData = trackingScoresDs
        ? read2dCanonical(trackingScoresDs, storedOrder2d, Float64Array).data
        : new Float64Array(nFrames * nTracks).fill(Number.NaN);

      const isPredDs = safeGetDs(file, "instance_is_predicted");
      const isPredData = isPredDs
        ? read2dCanonical(isPredDs, storedOrder2d, Uint8Array).data
        : null;

      const instIdIndsDs = safeGetDs(file, "instance_identity_inds");
      const instIdIndsData = instIdIndsDs
        ? read2dCanonical(instIdIndsDs, storedOrder2d, Int32Array).data
        : null;
      const instIdScoresDs = safeGetDs(file, "instance_identity_scores");
      const instIdScoresData = instIdScoresDs
        ? read2dCanonical(instIdScoresDs, storedOrder2d, Float64Array).data
        : null;

      const instCatIndsDs = safeGetDs(file, "instance_category_inds");
      const instCatIndsData = instCatIndsDs
        ? read2dCanonical(instCatIndsDs, storedOrder2d, Int32Array).data
        : null;
      const instCatScoresDs = safeGetDs(file, "instance_category_scores");
      const instCatScoresData = instCatScoresDs
        ? read2dCanonical(instCatScoresDs, storedOrder2d, Float64Array).data
        : null;

      const instanceMetaMap = read2dInstanceMetadataGroup(
        file,
        "instance_metadata",
        storedOrder2d,
      );

      // Keep empty/all-NaN instances when track_occupancy == 1 and v3 state datasets exist.
      const hasRichStateInfo =
        pointStatesData != null ||
        pointLabeledData != null ||
        isPredData != null;

      const skelNodeNames = skeleton.nodeNames;
      for (let frameI = 0; frameI < nFrames; frameI++) {
        const frameIdx = firstFrame + frameI;
        const instances: Array<Instance | PredictedInstance> = [];
        let frameSlots: Map<number, Instance | PredictedInstance> | null = null;

        for (let trackI = 0; trackI < nTracks; trackI++) {
          const base4d = (frameI * nTracks + trackI) * nNodes * 2;
          const base3d = (frameI * nTracks + trackI) * nNodes;
          const base2d = frameI * nTracks + trackI;

          let allNaN = true;
          for (let k = 0; k < nNodes * 2; k++) {
            if (!Number.isNaN(tracksData[base4d + k])) {
              allNaN = false;
              break;
            }
          }

          const occupied = occData != null ? occData[base2d] !== 0 : !allNaN;

          if (hasRichStateInfo && occData != null) {
            if (!occupied && allNaN) continue;
          } else {
            if (allNaN) continue;
          }

          // Default legacy files without `instance_is_predicted` to PredictedInstance.
          const isPredicted =
            isPredData != null ? isPredData[base2d] !== 0 : true;

          const instanceScore = instanceScoresData[base2d];
          const trackingScore = trackingScoresData[base2d];
          const track = trackI < tracks.length ? tracks[trackI] : null;
          const metadata = instanceMetaMap.get(base2d);

          const pts: Point[] = new Array(nNodes);
          for (let n = 0; n < nNodes; n++) {
            let x = tracksData[base4d + n * 2];
            let y = tracksData[base4d + n * 2 + 1];
            const located = Number.isFinite(x) && Number.isFinite(y);
            const complete =
              pointVerifiedData != null
                ? pointVerifiedData[base3d + n] !== 0
                : false;

            let visible: boolean;
            let labeled: boolean;
            if (pointStatesData != null) {
              const st = pointStatesData[base3d + n];
              if (st === POINT_STATE_VISIBLE) {
                visible = true;
                labeled = true;
              } else if (st === POINT_STATE_OCCLUDED) {
                visible = false;
                labeled = true;
                // Keep estimated (x, y) if include_occluded wrote them; mask if explicitly false.
                if (hasIncludeOccludedAttr && !includeOccludedAttr) {
                  x = Number.NaN;
                  y = Number.NaN;
                }
              } else if (st === POINT_STATE_ABSENT) {
                visible = false;
                labeled = true;
                x = Number.NaN;
                y = Number.NaN;
              } else {
                // POINT_STATE_UNLABELED (0)
                visible = false;
                labeled = false;
                x = Number.NaN;
                y = Number.NaN;
              }
            } else if (pointLabeledData != null) {
              if (located) {
                visible = true;
                labeled = true;
              } else {
                visible = false;
                labeled = pointLabeledData[base3d + n] !== 0;
              }
            } else {
              visible = located;
              labeled = true;
            }

            const pt: Point = {
              xy: [x, y],
              visible,
              complete,
              name: skelNodeNames[n],
            };
            if (!labeled) pt.labeled = false;
            if (isPredicted) {
              (pt as PredictedPoint).score = pointScoresData[base3d + n];
            }
            pts[n] = pt;
          }

          const inst = isPredicted
            ? new PredictedInstance({
                points: pts as PredictedPoint[],
                skeleton,
                score: Number.isNaN(instanceScore) ? 0.0 : instanceScore,
                track: track ?? undefined,
                trackingScore: Number.isNaN(trackingScore)
                  ? undefined
                  : trackingScore,
                metadata,
              })
            : new Instance({
                points: pts,
                skeleton,
                track: track ?? undefined,
                trackingScore: Number.isNaN(trackingScore)
                  ? undefined
                  : trackingScore,
                metadata,
              });

          if (instIdIndsData != null) {
            const idIdx = instIdIndsData[base2d];
            if (idIdx >= 0 && idIdx < identities.length) {
              inst.identity = identities[idIdx];
              if (instIdScoresData != null) {
                const s = instIdScoresData[base2d];
                if (!Number.isNaN(s)) inst.identityScore = s;
              }
            }
          }

          if (instCatIndsData != null) {
            const catIdx = instCatIndsData[base2d];
            if (catIdx >= 0 && catIdx < categoryNames.length) {
              inst.category = categoryNames[catIdx];
              if (instCatScoresData != null) {
                const s = instCatScoresData[base2d];
                if (!Number.isNaN(s)) inst.categoryScore = s;
              }
            }
          }

          instances.push(inst);
          if (!frameSlots) {
            frameSlots = new Map();
            slotInstanceMap.set(frameIdx, frameSlots);
          }
          frameSlots.set(trackI, inst);
        }

        if (instances.length > 0) {
          const lf = getOrCreateFrame(frameIdx);
          lf.instances.push(...instances);
        }
      }
    }

    // --- Negative frames (`frame_is_negative`). ---
    const frameNegDs = safeGetDs(file, "frame_is_negative");
    if (frameNegDs) {
      const negs = toNumberArray(frameNegDs.value);
      for (let i = 0; i < negs.length; i++) {
        if (negs[i]) {
          const lf = getOrCreateFrame(firstFrame + i);
          lf.isNegative = true;
        }
      }
    }

    // --- Frame metadata (`/frame_metadata/<key>/{values,present}`). ---
    const frameMetaMap = read1dMetadataGroup(file, "frame_metadata");
    for (const [frameI, meta] of frameMetaMap) {
      const lf = getOrCreateFrame(firstFrame + frameI);
      Object.assign(lf.metadata, meta);
    }

    // --- Standalone modalities (all presence-guarded). ---

    // 1. Centroids (`/centroids/`)
    const readCentroidsList: Centroid[] = [];
    if (safeGetGroup(file, "centroids")) {
      const xs = toNumberArray(safeGetDs(file, "centroids/x")?.value);
      const ys = toNumberArray(safeGetDs(file, "centroids/y")?.value);
      const zs = toNumberArray(safeGetDs(file, "centroids/z")?.value);
      const frameIdxs = toNumberArray(
        safeGetDs(file, "centroids/frame_idx")?.value,
      );
      const trackIdxs = toNumberArray(
        safeGetDs(file, "centroids/track_idx")?.value,
      );
      const instSlots = toNumberArray(
        safeGetDs(file, "centroids/instance_slot")?.value,
      );
      const isPreds = toNumberArray(
        safeGetDs(file, "centroids/is_predicted")?.value,
      );
      const scores = toNumberArray(safeGetDs(file, "centroids/score")?.value);
      const tScores = toNumberArray(
        safeGetDs(file, "centroids/tracking_score")?.value,
      );
      const cats = decodeStringArray(
        safeGetDs(file, "centroids/category")?.value,
      );
      const names = decodeStringArray(safeGetDs(file, "centroids/name")?.value);
      const sources = decodeStringArray(
        safeGetDs(file, "centroids/source")?.value,
      );
      const links = readGroupIdentityCategory(file, "centroids");

      for (let i = 0; i < xs.length; i++) {
        const fIdx = frameIdxs[i] ?? 0;
        const zVal = zs[i];
        const tsVal = tScores[i];
        const baseOpts = {
          x: xs[i],
          y: ys[i],
          z: zVal === undefined || Number.isNaN(zVal) ? null : zVal,
          track: resolveTrack(trackIdxs[i] ?? -1),
          trackingScore:
            tsVal === undefined || Number.isNaN(tsVal) ? null : tsVal,
          instance: resolveInstanceSlot(fIdx, instSlots[i] ?? -1),
          category: cats[i] ?? "",
          name: names[i] ?? "",
          source: sources[i] ?? "",
        };
        const sc = scores[i];
        const c = isPreds[i]
          ? new PredictedCentroid({
              ...baseOpts,
              score: sc === undefined || Number.isNaN(sc) ? 0.0 : sc,
            })
          : new UserCentroid(baseOpts);
        applyIdentityCategory(c, i, links, identities, categoryNames);
        readCentroidsList.push(c);
        if (fIdx >= 0) {
          getOrCreateFrame(fIdx).centroids.push(c);
        }
      }
    }

    // 2. Bounding boxes (`/bboxes/`)
    const readBboxesList: BoundingBox[] = [];
    if (safeGetGroup(file, "bboxes")) {
      const x1s = toNumberArray(safeGetDs(file, "bboxes/x1")?.value);
      const y1s = toNumberArray(safeGetDs(file, "bboxes/y1")?.value);
      const x2s = toNumberArray(safeGetDs(file, "bboxes/x2")?.value);
      const y2s = toNumberArray(safeGetDs(file, "bboxes/y2")?.value);
      const angles = toNumberArray(safeGetDs(file, "bboxes/angle")?.value);
      const frameIdxs = toNumberArray(
        safeGetDs(file, "bboxes/frame_idx")?.value,
      );
      const trackIdxs = toNumberArray(
        safeGetDs(file, "bboxes/track_idx")?.value,
      );
      const instSlots = toNumberArray(
        safeGetDs(file, "bboxes/instance_slot")?.value,
      );
      const isPreds = toNumberArray(
        safeGetDs(file, "bboxes/is_predicted")?.value,
      );
      const scores = toNumberArray(safeGetDs(file, "bboxes/score")?.value);
      const tScores = toNumberArray(
        safeGetDs(file, "bboxes/tracking_score")?.value,
      );
      const cats = decodeStringArray(safeGetDs(file, "bboxes/category")?.value);
      const names = decodeStringArray(safeGetDs(file, "bboxes/name")?.value);
      const sources = decodeStringArray(
        safeGetDs(file, "bboxes/source")?.value,
      );
      const links = readGroupIdentityCategory(file, "bboxes");
      const bboxMetaMap = read1dMetadataGroup(file, "bboxes/metadata");

      for (let i = 0; i < x1s.length; i++) {
        const fIdx = frameIdxs[i] ?? 0;
        const tsVal = tScores[i];
        const baseOpts = {
          x1: x1s[i],
          y1: y1s[i],
          x2: x2s[i],
          y2: y2s[i],
          angle: angles[i] ?? 0,
          track: resolveTrack(trackIdxs[i] ?? -1),
          trackingScore:
            tsVal === undefined || Number.isNaN(tsVal) ? null : tsVal,
          instance: resolveInstanceSlot(fIdx, instSlots[i] ?? -1),
          category: cats[i] ?? "",
          name: names[i] ?? "",
          source: sources[i] ?? "",
          metadata: bboxMetaMap.get(i),
        };
        const sc = scores[i];
        const b = isPreds[i]
          ? new PredictedBoundingBox({
              ...baseOpts,
              score: sc === undefined || Number.isNaN(sc) ? 0.0 : sc,
            })
          : new UserBoundingBox(baseOpts);
        applyIdentityCategory(b, i, links, identities, categoryNames);
        readBboxesList.push(b);
        if (fIdx >= 0) {
          getOrCreateFrame(fIdx).bboxes.push(b);
        }
      }
    }

    // 3. ROIs (`/rois/`)
    const readRoisList: ROI[] = [];
    const staticRois: ROI[] = [];
    if (safeGetGroup(file, "rois")) {
      const geojsons = decodeStringArray(
        safeGetDs(file, "rois/geojson")?.value,
      );
      const frameIdxs = toNumberArray(safeGetDs(file, "rois/frame_idx")?.value);
      const trackIdxs = toNumberArray(safeGetDs(file, "rois/track_idx")?.value);
      const instSlots = toNumberArray(
        safeGetDs(file, "rois/instance_slot")?.value,
      );
      const isPreds = toNumberArray(
        safeGetDs(file, "rois/is_predicted")?.value,
      );
      const scores = toNumberArray(safeGetDs(file, "rois/score")?.value);
      const tScores = toNumberArray(
        safeGetDs(file, "rois/tracking_score")?.value,
      );
      const cats = decodeStringArray(safeGetDs(file, "rois/category")?.value);
      const names = decodeStringArray(safeGetDs(file, "rois/name")?.value);
      const sources = decodeStringArray(safeGetDs(file, "rois/source")?.value);
      const links = readGroupIdentityCategory(file, "rois");

      for (let i = 0; i < geojsons.length; i++) {
        const fIdx = frameIdxs[i] ?? -1;
        const tsVal = tScores[i];
        const geometry = JSON.parse(geojsons[i]) as Geometry;
        const baseOpts = {
          geometry,
          name: names[i] ?? "",
          category: cats[i] ?? "",
          source: sources[i] ?? "",
          video: videoPath || options?.video !== undefined ? video : null,
          track: resolveTrack(trackIdxs[i] ?? -1),
          trackingScore:
            tsVal === undefined || Number.isNaN(tsVal) ? null : tsVal,
          instance: resolveInstanceSlot(fIdx, instSlots[i] ?? -1),
        };
        const sc = scores[i];
        const roi = isPreds[i]
          ? new PredictedROI({
              ...baseOpts,
              score: sc === undefined || Number.isNaN(sc) ? 0.0 : sc,
            })
          : new UserROI(baseOpts);
        applyIdentityCategory(roi, i, links, identities, categoryNames);
        readRoisList.push(roi);
        if (fIdx < 0) {
          staticRois.push(roi);
        } else {
          getOrCreateFrame(fIdx).rois.push(roi);
        }
      }
    }

    // 4. Segmentation masks (`/masks/`)
    const readMasksList: SegmentationMask[] = [];
    if (safeGetGroup(file, "masks")) {
      const heights = toNumberArray(safeGetDs(file, "masks/height")?.value);
      const widths = toNumberArray(safeGetDs(file, "masks/width")?.value);
      const nMasks = heights.length;
      const frameIdxs = toNumberArray(
        safeGetDs(file, "masks/frame_idx")?.value,
      );
      const trackIdxs = toNumberArray(
        safeGetDs(file, "masks/track_idx")?.value,
      );
      const instSlots = toNumberArray(
        safeGetDs(file, "masks/instance_slot")?.value,
      );
      const fromPreds = toNumberArray(
        safeGetDs(file, "masks/from_predicted")?.value,
      );
      const isPreds = toNumberArray(
        safeGetDs(file, "masks/is_predicted")?.value,
      );
      const scores = toNumberArray(safeGetDs(file, "masks/score")?.value);
      const tScores = toNumberArray(
        safeGetDs(file, "masks/tracking_score")?.value,
      );
      const scaleXs = toNumberArray(safeGetDs(file, "masks/scale_x")?.value);
      const scaleYs = toNumberArray(safeGetDs(file, "masks/scale_y")?.value);
      const offsetXs = toNumberArray(safeGetDs(file, "masks/offset_x")?.value);
      const offsetYs = toNumberArray(safeGetDs(file, "masks/offset_y")?.value);
      const cats = decodeStringArray(safeGetDs(file, "masks/category")?.value);
      const names = decodeStringArray(safeGetDs(file, "masks/name")?.value);
      const sources = decodeStringArray(safeGetDs(file, "masks/source")?.value);
      const links = readGroupIdentityCategory(file, "masks");
      const scoreMaps = readScoreMapsGroup(
        file,
        "masks/score_maps",
        "mask_idx",
      );
      const rasters = read2dStack(
        file,
        "masks/data",
        nMasks,
        heights,
        widths,
        Uint8Array,
      );

      for (let i = 0; i < nMasks; i++) {
        const fIdx = frameIdxs[i] ?? 0;
        const h = heights[i];
        const w = widths[i];
        const tsVal = tScores[i];
        const rleCounts = encodeRle(rasters[i], h, w);
        const baseOpts = {
          rleCounts,
          height: h,
          width: w,
          name: names[i] ?? "",
          category: cats[i] ?? "",
          source: sources[i] ?? "",
          track: resolveTrack(trackIdxs[i] ?? -1),
          trackingScore:
            tsVal === undefined || Number.isNaN(tsVal) ? null : tsVal,
          instance: resolveInstanceSlot(fIdx, instSlots[i] ?? -1),
          scale: [scaleXs[i] ?? 1, scaleYs[i] ?? 1] as [number, number],
          offset: [offsetXs[i] ?? 0, offsetYs[i] ?? 0] as [number, number],
        };
        const sc = scores[i];
        const sm = scoreMaps.get(i);
        const mask = isPreds[i]
          ? new PredictedSegmentationMask({
              ...baseOpts,
              score: sc === undefined || Number.isNaN(sc) ? 0.0 : sc,
              scoreMap: sm?.scoreMap ?? null,
              scoreMapScale: sm?.scale ?? [1, 1],
              scoreMapOffset: sm?.offset ?? [0, 0],
            })
          : new UserSegmentationMask(baseOpts);
        applyIdentityCategory(mask, i, links, identities, categoryNames);
        readMasksList.push(mask);
        if (fIdx >= 0) {
          getOrCreateFrame(fIdx).masks.push(mask);
        }
      }

      // Resolve `from_predicted` links across masks.
      for (let i = 0; i < nMasks; i++) {
        const fpIdx = fromPreds[i];
        if (
          fpIdx !== undefined &&
          fpIdx >= 0 &&
          fpIdx < nMasks &&
          readMasksList[i] instanceof UserSegmentationMask &&
          readMasksList[fpIdx] instanceof PredictedSegmentationMask
        ) {
          (readMasksList[i] as UserSegmentationMask).fromPredicted =
            readMasksList[fpIdx] as PredictedSegmentationMask;
        }
      }
    }

    // 5. Label images (`/label_images/`)
    if (safeGetGroup(file, "label_images")) {
      const heights = toNumberArray(
        safeGetDs(file, "label_images/height")?.value,
      );
      const widths = toNumberArray(
        safeGetDs(file, "label_images/width")?.value,
      );
      const nLis = heights.length;
      const frameIdxs = toNumberArray(
        safeGetDs(file, "label_images/frame_idx")?.value,
      );
      const nObjsArr = toNumberArray(
        safeGetDs(file, "label_images/n_objects")?.value,
      );
      const objStarts = toNumberArray(
        safeGetDs(file, "label_images/objects_start")?.value,
      );
      const isPreds = toNumberArray(
        safeGetDs(file, "label_images/is_predicted")?.value,
      );
      const scores = toNumberArray(
        safeGetDs(file, "label_images/score")?.value,
      );
      const scaleXs = toNumberArray(
        safeGetDs(file, "label_images/scale_x")?.value,
      );
      const scaleYs = toNumberArray(
        safeGetDs(file, "label_images/scale_y")?.value,
      );
      const offsetXs = toNumberArray(
        safeGetDs(file, "label_images/offset_x")?.value,
      );
      const offsetYs = toNumberArray(
        safeGetDs(file, "label_images/offset_y")?.value,
      );
      const sources = decodeStringArray(
        safeGetDs(file, "label_images/source")?.value,
      );

      // Object table
      const objLabelIds = toNumberArray(
        safeGetDs(file, "label_images/objects/label_id")?.value,
      );
      const objTrackIdxs = toNumberArray(
        safeGetDs(file, "label_images/objects/track_idx")?.value,
      );
      const objInstSlots = toNumberArray(
        safeGetDs(file, "label_images/objects/instance_slot")?.value,
      );
      const objScores = toNumberArray(
        safeGetDs(file, "label_images/objects/score")?.value,
      );
      const objTScores = toNumberArray(
        safeGetDs(file, "label_images/objects/tracking_score")?.value,
      );
      const objNames = decodeStringArray(
        safeGetDs(file, "label_images/objects/name")?.value,
      );
      const objCats = decodeStringArray(
        safeGetDs(file, "label_images/objects/category")?.value,
      );

      const scoreMaps = readScoreMapsGroup(
        file,
        "label_images/score_maps",
        "li_idx",
      );
      const rasters = read2dStack(
        file,
        "label_images/data",
        nLis,
        heights,
        widths,
        Int32Array,
      );

      for (let i = 0; i < nLis; i++) {
        const fIdx = frameIdxs[i] ?? 0;
        const h = heights[i];
        const w = widths[i];
        const nObj = nObjsArr[i] ?? 0;
        const objStart = objStarts[i] ?? 0;
        const objects = new Map<number, LabelImageObjectInfo>();
        for (let k = 0; k < nObj; k++) {
          const row = objStart + k;
          const lid = objLabelIds[row];
          if (lid === undefined) continue;
          const oScore = objScores[row];
          const oTScore = objTScores[row];
          objects.set(lid, {
            track: resolveTrack(objTrackIdxs[row] ?? -1),
            instance: resolveInstanceSlot(fIdx, objInstSlots[row] ?? -1),
            name: objNames[row] ?? "",
            category: objCats[row] ?? "",
            score: oScore === undefined || Number.isNaN(oScore) ? null : oScore,
            trackingScore:
              oTScore === undefined || Number.isNaN(oTScore) ? null : oTScore,
          });
        }

        const baseOpts = {
          data: rasters[i],
          height: h,
          width: w,
          objects,
          source: sources[i] ?? "",
          scale: [scaleXs[i] ?? 1, scaleYs[i] ?? 1] as [number, number],
          offset: [offsetXs[i] ?? 0, offsetYs[i] ?? 0] as [number, number],
        };
        const sc = scores[i];
        const sm = scoreMaps.get(i);
        const li = isPreds[i]
          ? new PredictedLabelImage({
              ...baseOpts,
              score: sc === undefined || Number.isNaN(sc) ? 0.0 : sc,
              scoreMap: sm?.scoreMap ?? null,
              scoreMapScale: sm?.scale ?? [1, 1],
              scoreMapOffset: sm?.offset ?? [0, 0],
            })
          : new UserLabelImage(baseOpts);
        if (fIdx >= 0) {
          getOrCreateFrame(fIdx).labelImages.push(li);
        }
      }
    }

    // Note: `/events` and `/event_types` (Python-only) are ignored cleanly.

    // --- 3D / RecordingSession (`/cameras` + `tracks_3d`). ---
    const sessions: RecordingSession[] = [];
    const extraSessionVideos: Video[] = [];
    const camerasGrp = safeGetGroup(file, "cameras");
    if (camerasGrp) {
      const camNames = decodeStringArray(
        safeGetDs(file, "cameras/camera_names")?.value,
      );
      const camVideoPaths = decodeStringArray(
        safeGetDs(file, "cameras/video_paths")?.value,
      );
      const camSizeDs = safeGetDs(file, "cameras/size");
      const camSizes = camSizeDs ? toNumberArray(camSizeDs.value) : [];
      const camMatrixDs = safeGetDs(file, "cameras/matrix");
      const camMatrices = camMatrixDs ? toNumberArray(camMatrixDs.value) : [];
      const camDistDs = safeGetDs(file, "cameras/distortions");
      const camDistShape = camDistDs ? dsShape(camDistDs) : [0, 0];
      const camDistK = camDistShape[1] ?? 0;
      const camDists = camDistDs ? toNumberArray(camDistDs.value) : [];
      const camRotDs = safeGetDs(file, "cameras/rotation");
      const camRots = camRotDs ? toNumberArray(camRotDs.value) : [];
      const camTransDs = safeGetDs(file, "cameras/translation");
      const camTrans = camTransDs ? toNumberArray(camTransDs.value) : [];

      const camIndexAttr = readNumberAttr(camerasGrp.attrs, "camera_index");
      const cameraIndex = camIndexAttr !== undefined ? camIndexAttr : 0;

      let sessionMetaObj: {
        session?: Record<string, unknown>;
        calibration?: Record<string, unknown>;
      } = {};
      const smRaw = readStringAttr(camerasGrp.attrs, "session_metadata");
      if (smRaw) {
        try {
          sessionMetaObj = JSON.parse(smRaw) as typeof sessionMetaObj;
        } catch {
          sessionMetaObj = {};
        }
      }

      const nCams = camNames.length;
      const cameras: Camera[] = [];
      for (let c = 0; c < nCams; c++) {
        const rvec =
          camRots.length >= (c + 1) * 3
            ? [camRots[c * 3], camRots[c * 3 + 1], camRots[c * 3 + 2]]
            : [0, 0, 0];
        const tvec =
          camTrans.length >= (c + 1) * 3
            ? [camTrans[c * 3], camTrans[c * 3 + 1], camTrans[c * 3 + 2]]
            : [0, 0, 0];
        let matrix: number[][] | undefined;
        if (camMatrices.length >= (c + 1) * 9) {
          const mBase = c * 9;
          matrix = [
            [
              camMatrices[mBase],
              camMatrices[mBase + 1],
              camMatrices[mBase + 2],
            ],
            [
              camMatrices[mBase + 3],
              camMatrices[mBase + 4],
              camMatrices[mBase + 5],
            ],
            [
              camMatrices[mBase + 6],
              camMatrices[mBase + 7],
              camMatrices[mBase + 8],
            ],
          ];
        }
        let distortions: number[] | undefined;
        if (camDistK > 0 && camDists.length >= (c + 1) * camDistK) {
          distortions = camDists.slice(c * camDistK, (c + 1) * camDistK);
        }
        let size: [number, number] | undefined;
        if (camSizes.length >= (c + 1) * 2) {
          const s0 = camSizes[c * 2];
          const s1 = camSizes[c * 2 + 1];
          if (s0 > 0 || s1 > 0) size = [s0, s1];
        }
        cameras.push(
          new Camera({
            name: camNames[c],
            rvec,
            tvec,
            matrix,
            distortions,
            size,
          }),
        );
      }

      const cameraGroup = new CameraGroup({
        cameras,
        metadata: sessionMetaObj.calibration ?? {},
      });
      const session = new RecordingSession({
        cameraGroup,
        metadata: sessionMetaObj.session ?? {},
      });
      for (let c = 0; c < nCams; c++) {
        if (c === cameraIndex) {
          session.addVideo(video, cameras[c]);
        } else if (camVideoPaths[c]) {
          const otherVid = new Video({ filename: camVideoPaths[c] });
          extraSessionVideos.push(otherVid);
          session.addVideo(otherVid, cameras[c]);
        }
      }

      // Read 3D poses if present.
      const tracks3dDs = safeGetDs(file, "tracks_3d");
      if (tracks3dDs != null) {
        const dims3dRaw = readDimsAttr(tracks3dDs.attrs);
        const storedOrder3dFull: AxisOrder = dims3dRaw
          ? orderFromDims(dims3dRaw)
          : PRESETS["standard"];
        const axes4d3d = getTransposeAxes(
          storedOrder3dFull,
          { frame: 0, track: 1, node: 2, xy: 3 },
          4,
        );
        const tracks3dT = transposeFlat(
          tracks3dDs.value as ArrayLike<number | bigint>,
          dsShape(tracks3dDs),
          axes4d3d,
        );
        const [nFrames3d, nTracks3d, nNodes3d] = tracks3dT.shape;
        const tracks3dData = tracks3dT.data;

        const order3d3 = renumberOrder(storedOrder3dFull, [
          "frame",
          "track",
          "node",
        ]);
        const order3d2 = renumberOrder(storedOrder3dFull, ["frame", "track"]);

        const occ3dDs = safeGetDs(file, "track_occupancy_3d");
        const occ3dData = occ3dDs
          ? read2dCanonical(occ3dDs, { frame: 0, track: 1 }, Uint8Array).data
          : null;
        const ps3dDs = safeGetDs(file, "point_scores_3d");
        const ps3dData = ps3dDs
          ? read3dCanonical(ps3dDs, order3d3, Float64Array).data
          : null;
        const is3dDs = safeGetDs(file, "instance_scores_3d");
        const is3dData = is3dDs
          ? read2dCanonical(is3dDs, order3d2, Float64Array).data
          : null;
        const pred3dDs = safeGetDs(file, "instance_3d_is_predicted");
        const pred3dData = pred3dDs
          ? read2dCanonical(pred3dDs, order3d2, Uint8Array).data
          : null;
        const idInds3dDs = safeGetDs(file, "identity_inds_3d");
        const idInds3d = idInds3dDs ? toNumberArray(idInds3dDs.value) : [];

        if (!skeleton) {
          skeleton = new Skeleton({
            nodes: Array.from({ length: nNodes3d }, (_, i) => `node_${i}`),
          });
        }

        const primaryCam =
          cameraIndex >= 0 && cameraIndex < cameras.length
            ? cameras[cameraIndex]
            : undefined;

        for (let frameI = 0; frameI < nFrames3d; frameI++) {
          const frameIdx = firstFrame + frameI;
          const instanceGroups: InstanceGroup[] = [];
          for (let trackI = 0; trackI < nTracks3d; trackI++) {
            const base4d = (frameI * nTracks3d + trackI) * nNodes3d * 3;
            const base3d = (frameI * nTracks3d + trackI) * nNodes3d;
            const base2d = frameI * nTracks3d + trackI;

            let allNaN = true;
            for (let k = 0; k < nNodes3d * 3; k++) {
              if (!Number.isNaN(tracks3dData[base4d + k])) {
                allNaN = false;
                break;
              }
            }
            const occ = occ3dData != null ? occ3dData[base2d] !== 0 : !allNaN;
            if (!occ && allNaN) continue;

            const pts3d: number[][] = new Array(nNodes3d);
            for (let n = 0; n < nNodes3d; n++) {
              pts3d[n] = [
                tracks3dData[base4d + n * 3],
                tracks3dData[base4d + n * 3 + 1],
                tracks3dData[base4d + n * 3 + 2],
              ];
            }

            const rawScore = is3dData ? is3dData[base2d] : Number.NaN;
            const score = Number.isNaN(rawScore) ? undefined : rawScore;
            const isPred =
              pred3dData != null ? pred3dData[base2d] !== 0 : false;

            let inst3d: Instance3D;
            if (isPred) {
              let ptScores: number[] | undefined;
              if (ps3dData != null) {
                ptScores = new Array(nNodes3d);
                for (let n = 0; n < nNodes3d; n++) {
                  ptScores[n] = ps3dData[base3d + n];
                }
              }
              inst3d = new PredictedInstance3D({
                points: pts3d,
                skeleton,
                score,
                pointScores: ptScores,
              });
            } else {
              inst3d = new Instance3D({
                points: pts3d,
                skeleton,
                score,
              });
            }

            const idIdx = idInds3d[trackI];
            const identity =
              idIdx !== undefined && idIdx >= 0 && idIdx < identities.length
                ? identities[idIdx]
                : undefined;

            instanceGroups.push(
              new InstanceGroup({
                instance3d: inst3d,
                score,
                identity,
              }),
            );
          }

          if (instanceGroups.length > 0) {
            const lfByCam = new Map<Camera, LabeledFrame>();
            const lf = frameMap.get(frameIdx);
            if (primaryCam && lf) {
              lfByCam.set(primaryCam, lf);
            }
            session.frameGroupByFrameIdx.set(
              frameIdx,
              new FrameGroup({
                frameIdx,
                instanceGroups,
                labeledFrameByCamera: lfByCam,
              }),
            );
          }
        }
      }

      sessions.push(session);
    }

    // --- Embeddings (`/embeddings/`). ---
    if (safeGetGroup(file, "embeddings")) {
      const attachEmbeddings = (
        prefix: "identity" | "category",
        assign: (
          target: {
            identityEmbedding?: Embedding | null;
            categoryEmbedding?: Embedding | null;
          },
          emb: Embedding,
        ) => void,
      ): void => {
        const vecDs = safeGetDs(file, `embeddings/${prefix}_vectors`);
        if (!vecDs) return;
        const shape = dsShape(vecDs);
        const m = shape[0] ?? 0;
        const d = shape[1] ?? 0;
        if (m === 0 || d === 0) return;
        const vecs = toNumberArray(vecDs.value);
        const ownerTypes = toNumberArray(
          safeGetDs(file, `embeddings/${prefix}_owner_type`)?.value,
        );
        const ownerFrames = toNumberArray(
          safeGetDs(file, `embeddings/${prefix}_owner_frame`)?.value,
        );
        const ownerIdxs = toNumberArray(
          safeGetDs(file, `embeddings/${prefix}_owner_idx`)?.value,
        );

        for (let i = 0; i < m; i++) {
          const row = vecs.slice(i * d, (i + 1) * d);
          const emb = new Embedding(row);
          const oType = ownerTypes[i];
          const oFrame = ownerFrames[i];
          const oIdx = ownerIdxs[i];

          if (oType === OWNER_INSTANCE) {
            const inst = resolveInstanceSlot(oFrame, oIdx);
            if (inst) assign(inst, emb);
          } else if (oType === OWNER_CENTROID) {
            const det = readCentroidsList[oIdx];
            if (det) assign(det, emb);
          } else if (oType === OWNER_MASK) {
            const det = readMasksList[oIdx];
            if (det) assign(det, emb);
          } else if (oType === OWNER_BBOX) {
            const det = readBboxesList[oIdx];
            if (det) assign(det, emb);
          } else if (oType === OWNER_ROI) {
            const det = readRoisList[oIdx];
            if (det) assign(det, emb);
          }
        }
      };

      attachEmbeddings("identity", (t, e) => {
        t.identityEmbedding = e;
      });
      attachEmbeddings("category", (t, e) => {
        t.categoryEmbedding = e;
      });
    }

    // Silence unused variable warning when pose is absent.
    void storedOrder2dDefault;

    // --- Assemble Labels. ---
    const labeledFrames = [...frameMap.values()].sort(
      (a, b) => a.frameIdx - b.frameIdx,
    );
    const realTracks = tracks.filter((t): t is Track => t != null);
    const includePrimaryVideo =
      videoPath !== "" ||
      options?.video !== undefined ||
      labeledFrames.length > 0 ||
      sessions.length > 0;
    const videos: Video[] = includePrimaryVideo
      ? [video, ...extraSessionVideos]
      : [...extraSessionVideos];

    const labels = new Labels({
      labeledFrames,
      videos,
      skeletons: skeleton ? [skeleton] : [],
      tracks: realTracks,
      identities,
      categories,
      rois: staticRois,
      sessions,
      provenance,
    });
    if (typeof filename === "string") {
      labels.provenance["filename"] = filename;
    }

    return labels;
  } finally {
    close();
  }
}

// =============================================================================
// to_analysis_arrays port (canonical-shape array builder)
// =============================================================================

/** Result of {@link toAnalysisArrays}, all arrays in canonical frame-first order. */
export interface AnalysisArrays {
  /** (frame, track) occupancy as Float64 0/1, flat row-major. */
  occupancy: Float64Array;
  /** (frame, track, node, 2) locations, NaN-filled, flat row-major. */
  locations: Float64Array;
  /** (frame, track, node) point scores, NaN-filled, flat row-major. */
  pointScores: Float64Array;
  /** (frame, track) instance scores, NaN-filled, flat row-major. */
  instanceScores: Float64Array;
  /** (frame, track) tracking scores, NaN-filled, flat row-major. */
  trackingScores: Float64Array;
  trackNames: string[];
  firstFrame: number;
  nFrames: number;
  nTracks: number;
  nNodes: number;
}

/** Extended pose arrays built for v3-bridge Analysis HDF5 export. */
interface ExtendedPoseArrays {
  occupancy: Uint8Array;
  locations: Float64Array;
  pointScores: Float64Array;
  pointStates: Int8Array;
  pointLabeled: Uint8Array;
  pointVerified: Uint8Array;
  hasAnyVerified: boolean;
  instanceScores: Float64Array;
  trackingScores: Float64Array;
  instanceIsPredicted: Uint8Array;
  slottedInstances: Array<Instance | PredictedInstance | null>;
  survivingTracks: Array<Track | null>;
  trackNames: string[];
  firstFrame: number;
  nFrames: number;
  nTracks: number;
  nNodes: number;
}

/** One instance per track (port of `_tracked_frame_instances`). */
function trackedFrameInstances(
  lf: LabeledFrame,
): Map<Track, Instance | PredictedInstance> {
  const trackToInstance = new Map<Track, Instance | PredictedInstance>();
  for (const inst of lf.predictedInstances ?? []) {
    if (inst.track != null) trackToInstance.set(inst.track, inst);
  }
  for (const inst of lf.userInstances ?? []) {
    if (inst.track != null) trackToInstance.set(inst.track, inst);
  }
  return trackToInstance;
}

/** Best-effort video frame count (matches Python `len(video)`; 0 if unknown). */
function videoFrameCount(video: Video | undefined): number {
  if (!video) return 0;
  const shape = video.shape;
  if (shape && shape.length > 0 && typeof shape[0] === "number") {
    return shape[0];
  }
  return 0;
}

/** Compute the PointState value (0..3) and effective labeled flag of point `n` on `inst`. */
function pointStateOf(
  inst: Instance,
  n: number,
): {
  x: number;
  y: number;
  state: number;
  labeled: boolean;
  verified: boolean;
} {
  const xy = inst._xy;
  const x = n * 2 < xy.length ? xy[n * 2] : Number.NaN;
  const y = n * 2 + 1 < xy.length ? xy[n * 2 + 1] : Number.NaN;
  const visible = n < inst._visible.length ? inst._visible[n] !== 0 : false;
  const verified = n < inst._complete.length ? inst._complete[n] !== 0 : false;
  const rawLabeled =
    inst._labeled != null && n < inst._labeled.length
      ? inst._labeled[n] !== 0
      : true;
  const effLabeled = rawLabeled || visible;
  const located = Number.isFinite(x) && Number.isFinite(y);

  let state: number;
  if (!effLabeled) {
    state = POINT_STATE_UNLABELED;
  } else if (located && visible) {
    state = POINT_STATE_VISIBLE;
  } else if (located) {
    state = POINT_STATE_OCCLUDED;
  } else {
    state = POINT_STATE_ABSENT;
  }

  return { x, y, state, labeled: effLabeled, verified };
}

/** Build the full extended pose arrays over `[firstFrame, lastFrame]`. */
function buildExtendedPoseArrays(
  labels: Labels,
  rangeLfs: LabeledFrame[],
  skeleton: Skeleton,
  firstFrame: number,
  nFrames: number,
  minOccupancy: number,
  includeOccluded: boolean,
): ExtendedPoseArrays {
  const nodeCount = skeleton.nodeNames.length;
  const poseLfs = rangeLfs.filter((lf) => lf.instances.length > 0);

  // Size the track axis. With no tracks on `labels` (or no tracked pose instances),
  // fall back to untracked slotting.
  const anyTrackedPose =
    labels.tracks.length > 0 &&
    poseLfs.some((lf) => lf.instances.some((inst) => inst.track != null));
  const untracked = !anyTrackedPose;

  let nTracks: number;
  let isSingleInstance = false;
  let trackToSlot: Map<Track, number> | null = null;
  let initialTracks: Array<Track | null> = [];
  if (untracked) {
    const nInstances = maxInstancesPerFrame(poseLfs);
    isSingleInstance = nInstances === 1;
    nTracks = nInstances;
    initialTracks = new Array(nTracks).fill(null);
  } else {
    nTracks = labels.tracks.length;
    trackToSlot = new Map<Track, number>();
    labels.tracks.forEach((track, i) => {
      trackToSlot!.set(track, i);
    });
    initialTracks = [...labels.tracks];
  }

  const occupancy = new Uint8Array(nFrames * nTracks);
  const locations = new Float64Array(nFrames * nTracks * nodeCount * 2).fill(
    Number.NaN,
  );
  const pointScores = new Float64Array(nFrames * nTracks * nodeCount).fill(
    Number.NaN,
  );
  const pointStates = new Int8Array(nFrames * nTracks * nodeCount); // 0 = UNLABELED
  const pointLabeled = new Uint8Array(nFrames * nTracks * nodeCount);
  const pointVerified = new Uint8Array(nFrames * nTracks * nodeCount);
  const instanceScores = new Float64Array(nFrames * nTracks).fill(Number.NaN);
  const trackingScores = new Float64Array(nFrames * nTracks).fill(Number.NaN);
  const instanceIsPredicted = new Uint8Array(nFrames * nTracks);
  const slottedInstances = new Array<Instance | PredictedInstance | null>(
    nFrames * nTracks,
  ).fill(null);

  const lfMap = new Map<number, LabeledFrame>();
  for (const lf of poseLfs) lfMap.set(lf.frameIdx, lf);

  let hasAnyVerified = false;
  for (let frameI = 0; frameI < nFrames; frameI++) {
    const frameIdx = firstFrame + frameI;
    const lf = lfMap.get(frameIdx);
    if (!lf) continue;

    const slotted: Array<[number, Instance | PredictedInstance]> = [];
    if (untracked) {
      const insts = untrackedFrameInstances(lf, isSingleInstance);
      insts.forEach((inst, i) => {
        slotted.push([i, inst]);
      });
    } else {
      for (const [track, inst] of trackedFrameInstances(lf)) {
        const slot = trackToSlot!.get(track);
        if (slot !== undefined) slotted.push([slot, inst]);
      }
    }

    for (const [trackI, inst] of slotted) {
      if (trackI >= nTracks) continue;
      const base2d = frameI * nTracks + trackI;
      const base3d = base2d * nodeCount;
      const base4d = base3d * 2;

      occupancy[base2d] = 1;
      slottedInstances[base2d] = inst;

      for (let n = 0; n < nodeCount; n++) {
        const { x, y, state, labeled, verified } = pointStateOf(inst, n);
        pointStates[base3d + n] = state;
        pointLabeled[base3d + n] = labeled ? 1 : 0;
        if (verified) {
          pointVerified[base3d + n] = 1;
          hasAnyVerified = true;
        }
        if (
          state === POINT_STATE_VISIBLE ||
          (includeOccluded && state === POINT_STATE_OCCLUDED)
        ) {
          locations[base4d + n * 2] = x;
          locations[base4d + n * 2 + 1] = y;
        }
      }

      const ts = inst.trackingScore;
      if (ts !== undefined && ts !== null) {
        trackingScores[base2d] = ts;
      }

      if (inst instanceof PredictedInstance) {
        instanceIsPredicted[base2d] = 1;
        const sc = inst._score;
        for (let n = 0; n < nodeCount; n++) {
          pointScores[base3d + n] = sc && n < sc.length ? sc[n] : Number.NaN;
        }
        if (inst.score !== undefined && inst.score !== null) {
          instanceScores[base2d] = inst.score;
        }
      }
    }
  }

  // Filter empty / low-occupancy tracks.
  const occupiedFrames = new Array<number>(nTracks).fill(0);
  for (let f = 0; f < nFrames; f++) {
    for (let t = 0; t < nTracks; t++) {
      occupiedFrames[t] += occupancy[f * nTracks + t];
    }
  }
  const keepMask: boolean[] = occupiedFrames.map(
    (count) => count > 0 && nFrames > 0 && count / nFrames >= minOccupancy,
  );
  const keepIdxs: number[] = [];
  keepMask.forEach((keep, i) => {
    if (keep) keepIdxs.push(i);
  });

  let finalNTracks = nTracks;
  let finalOccupancy = occupancy;
  let finalLocations = locations;
  let finalPointScores = pointScores;
  let finalPointStates = pointStates;
  let finalPointLabeled = pointLabeled;
  let finalPointVerified = pointVerified;
  let finalInstanceScores = instanceScores;
  let finalTrackingScores = trackingScores;
  let finalInstanceIsPredicted = instanceIsPredicted;
  let finalSlotted = slottedInstances;
  let finalSurvivingTracks = initialTracks;

  if (keepIdxs.length !== nTracks) {
    finalNTracks = keepIdxs.length;
    finalOccupancy = new Uint8Array(nFrames * finalNTracks);
    finalLocations = new Float64Array(
      nFrames * finalNTracks * nodeCount * 2,
    ).fill(Number.NaN);
    finalPointScores = new Float64Array(
      nFrames * finalNTracks * nodeCount,
    ).fill(Number.NaN);
    finalPointStates = new Int8Array(nFrames * finalNTracks * nodeCount);
    finalPointLabeled = new Uint8Array(nFrames * finalNTracks * nodeCount);
    finalPointVerified = new Uint8Array(nFrames * finalNTracks * nodeCount);
    finalInstanceScores = new Float64Array(nFrames * finalNTracks).fill(
      Number.NaN,
    );
    finalTrackingScores = new Float64Array(nFrames * finalNTracks).fill(
      Number.NaN,
    );
    finalInstanceIsPredicted = new Uint8Array(nFrames * finalNTracks);
    finalSlotted = new Array<Instance | PredictedInstance | null>(
      nFrames * finalNTracks,
    ).fill(null);
    finalSurvivingTracks = keepIdxs.map((oldT) => initialTracks[oldT]);

    hasAnyVerified = false;
    for (let f = 0; f < nFrames; f++) {
      for (let newT = 0; newT < finalNTracks; newT++) {
        const oldT = keepIdxs[newT];
        const new2d = f * finalNTracks + newT;
        const old2d = f * nTracks + oldT;
        finalOccupancy[new2d] = occupancy[old2d];
        finalInstanceScores[new2d] = instanceScores[old2d];
        finalTrackingScores[new2d] = trackingScores[old2d];
        finalInstanceIsPredicted[new2d] = instanceIsPredicted[old2d];
        finalSlotted[new2d] = slottedInstances[old2d];
        for (let n = 0; n < nodeCount; n++) {
          const new3d = new2d * nodeCount + n;
          const old3d = old2d * nodeCount + n;
          finalPointScores[new3d] = pointScores[old3d];
          finalPointStates[new3d] = pointStates[old3d];
          finalPointLabeled[new3d] = pointLabeled[old3d];
          finalPointVerified[new3d] = pointVerified[old3d];
          if (finalPointVerified[new3d]) hasAnyVerified = true;
          finalLocations[new3d * 2] = locations[old3d * 2];
          finalLocations[new3d * 2 + 1] = locations[old3d * 2 + 1];
        }
      }
    }
  }

  let trackNames: string[];
  if (untracked) {
    trackNames = Array.from({ length: finalNTracks }, (_, i) => `track_${i}`);
  } else {
    trackNames = finalSurvivingTracks.map((t, i) => t?.name ?? `track_${i}`);
  }

  return {
    occupancy: finalOccupancy,
    locations: finalLocations,
    pointScores: finalPointScores,
    pointStates: finalPointStates,
    pointLabeled: finalPointLabeled,
    pointVerified: finalPointVerified,
    hasAnyVerified,
    instanceScores: finalInstanceScores,
    trackingScores: finalTrackingScores,
    instanceIsPredicted: finalInstanceIsPredicted,
    slottedInstances: finalSlotted,
    survivingTracks: finalSurvivingTracks,
    trackNames,
    firstFrame,
    nFrames,
    nTracks: finalNTracks,
    nNodes: nodeCount,
  };
}

/**
 * Build occupancy and point-data matrices for an analysis HDF5 export.
 *
 * Port of `to_analysis_arrays`. All returned arrays are in canonical
 * frame-first order. Throws if there are no labeled frames for the video.
 *
 * @internal Exported for unit testing; it is the canonical array builder.
 */
export function toAnalysisArrays(
  labels: Labels,
  video: Video,
  allFrames: boolean,
  minOccupancy: number,
): AnalysisArrays {
  const lfs = labels.find({ video });
  if (!lfs.length) {
    throw new Error(`No labeled frames in video: ${video.filename}`);
  }

  const frameIdxs = lfs.map((lf) => lf.frameIdx).sort((a, b) => a - b);
  const firstFrame = allFrames ? 0 : frameIdxs[0];

  let lastFrame = frameIdxs[frameIdxs.length - 1];
  const videoLength = videoFrameCount(video);
  if (videoLength > 0) {
    lastFrame = Math.max(lastFrame, videoLength - 1);
  }
  const nFrames = lastFrame - firstFrame + 1;
  const skeleton = labels.skeletons[0];

  const ext = buildExtendedPoseArrays(
    labels,
    lfs,
    skeleton,
    firstFrame,
    nFrames,
    minOccupancy,
    false,
  );

  return {
    occupancy: Float64Array.from(ext.occupancy),
    locations: ext.locations,
    pointScores: ext.pointScores,
    instanceScores: ext.instanceScores,
    trackingScores: ext.trackingScores,
    trackNames: ext.trackNames,
    firstFrame: ext.firstFrame,
    nFrames: ext.nFrames,
    nTracks: ext.nTracks,
    nNodes: ext.nNodes,
  };
}

// =============================================================================
// Write (port of write_labels)
// =============================================================================

/** Options for {@link writeLabels} and {@link writeLabelsToBytes}. */
export interface WriteLabelsOptions {
  /** Video to export. Video object or integer index. Defaults to videos[0]. */
  video?: Video | number;
  /** Source labels path (stored as metadata). */
  labelsPath?: string;
  /** Include all frames from 0 to the last labeled frame. Default true. */
  allFrames?: boolean;
  /** Minimum track occupancy ratio (0-1) to keep. Default 0. */
  minOccupancy?: number;
  /** Axis ordering preset ("matlab" default, "standard"). */
  preset?: string;
  /** Explicit frame dimension position (mutually exclusive with preset). */
  frameDim?: number;
  /** Explicit track dimension position (mutually exclusive with preset). */
  trackDim?: number;
  /** Explicit node dimension position (mutually exclusive with preset). */
  nodeDim?: number;
  /** Explicit xy dimension position (mutually exclusive with preset). */
  xyDim?: number;
  /** Store extended metadata for full round-trip. Default true. */
  saveMetadata?: boolean;
  /**
   * Include estimated (x, y) coordinates of OCCLUDED points in `tracks`.
   * When false (default), `tracks` holds NaN for all non-visible points.
   * When true, OCCLUDED points (`!visible && labeled && finite(xy)`) keep their
   * coordinates in `tracks`.
   */
  includeOccluded?: boolean;
  /** Opt-in: write `/embeddings` group when any exported detections carry embeddings. Default false. */
  saveEmbeddingVectors?: boolean;
  /** Inclusive start frame index (overrides `allFrames` start if specified). */
  startFrame?: number;
  /** Exclusive end frame index (restricts exported range to `< endFrame`). */
  endFrame?: number;
  /** Include score datasets (`point_scores`, `instance_scores`, `tracking_scores`, 3D scores). Default true. */
  includeScores?: boolean;
}

/** Minimal h5wasm write-file type surface used here. */
interface H5WriteEntity {
  create_attribute(
    name: string,
    value: unknown,
    shape?: number[] | null,
    dtype?: string | null,
  ): void;
}

interface H5WriteFile {
  create_dataset(opts: {
    name: string;
    data: unknown;
    shape?: number[];
    dtype?: string;
    chunks?: number[];
    compression?: string | number;
    compression_opts?: number | number[];
  }): void;
  create_group(name: string): H5WriteEntity;
  create_attribute(
    name: string,
    value: unknown,
    shape?: number[] | null,
    dtype?: string | null,
  ): void;
  get(name: string): H5WriteEntity | null;
  close(): void;
}

/** Read the JS package version (not hardcoded), via the Node provider. */
async function readPackageVersion(): Promise<string> {
  try {
    const version = await nodeReadPackageVersion();
    if (version) return version;
  } catch {
    // ignore — fall back to the sentinel below.
  }
  return "0.0.0";
}

/** Create group `groupPath` and any missing parent groups. */
function ensureGroup(f: H5WriteFile, groupPath: string): void {
  let prefix = "";
  for (const part of groupPath.split("/")) {
    if (!part) continue;
    prefix = prefix ? `${prefix}/${part}` : part;
    let exists = false;
    try {
      exists = f.get(prefix) != null;
    } catch {
      exists = false;
    }
    if (!exists) {
      f.create_group(prefix);
    }
  }
}

/** Set a root file-level string attribute, falling back to get("/"). */
function setRootAttr(f: H5WriteFile, name: string, value: string): void {
  try {
    f.create_attribute(name, value);
    return;
  } catch {
    // fall through
  }
  const root = f.get("/");
  if (root) {
    root.create_attribute(name, value);
  }
}

/** Stringify a video filename (first element when it's a list). */
function videoFilenameString(video: Video | undefined): string {
  if (!video) return "";
  const fn = video.filename;
  if (Array.isArray(fn)) return fn.length ? fn[0] : "";
  return fn ?? "";
}

/**
 * Write a typed numeric dataset with optional gzip-9 compression (only when
 * every axis has length > 0) and optional `@dims` JSON string attribute.
 *
 * IMPORTANT h5wasm dtype strings (single-char struct format codes):
 * - `"<d"` = float64 (`Float64Array`)
 * - `"<f"` = float32 (`Float32Array`)
 * - `"<i"` = int32   (`Int32Array`)
 * - `"<b"` = int8    (`Int8Array`)
 * - `"<B"` = uint8   (`Uint8Array`)
 * Note: `"<f8"` would be parsed as float32 (`f`) and `"<u1"` fails in h5wasm;
 * and `"<q"` (BigInt int64) cannot follow vlen string datasets in the same file.
 */
function writeTypedDataset(
  f: H5WriteFile,
  name: string,
  data: NumericTypedArray,
  shape: number[],
  dtype: "<d" | "<f" | "<i" | "<b" | "<B",
  opts?: {
    dims?: string[];
    compress?: boolean;
    chunks?: number[];
  },
): H5WriteEntity | null {
  const canCompress =
    (opts?.compress ?? true) && shape.length > 0 && shape.every((d) => d > 0);
  if (canCompress) {
    f.create_dataset({
      name,
      data,
      shape,
      dtype,
      chunks: opts?.chunks ?? shape,
      compression: "gzip",
      compression_opts: 9,
    });
  } else {
    f.create_dataset({ name, data, shape, dtype });
  }
  const ds = f.get(name);
  if (ds && opts?.dims) {
    ds.create_attribute("dims", JSON.stringify(opts.dims));
  }
  return ds;
}

/** Write a variable-length UTF-8 string dataset (handles 0-length safely). */
function writeStringDataset(
  f: H5WriteFile,
  name: string,
  data: readonly string[],
  shape?: number[],
  dims?: string[],
): H5WriteEntity | null {
  const targetShape = shape ?? [data.length];
  if (data.length === 0) {
    f.create_dataset({ name, data: [], shape: targetShape, dtype: "S" });
  } else {
    f.create_dataset({ name, data: [...data], shape: targetShape });
  }
  const ds = f.get(name);
  if (ds && dims) {
    ds.create_attribute("dims", JSON.stringify(dims));
  }
  return ds;
}

/** Write a 1D record metadata group (`<groupPath>/<key>/{values,present}`). */
function write1dMetadataGroup(
  f: H5WriteFile,
  groupPath: string,
  records: ReadonlyArray<RecordMetadata | null | undefined>,
  dimName: string | null,
): void {
  const cols = prepareMetadataColumns(records, groupPath);
  if (cols.length === 0) return;
  const n = records.length;
  const dims = dimName ? [dimName] : undefined;
  ensureGroup(f, groupPath);

  for (const col of cols) {
    const base = `${groupPath}/${col.key}`;
    ensureGroup(f, base);
    let valDs: H5WriteEntity | null;
    if (col.kind === "str") {
      valDs = writeStringDataset(
        f,
        `${base}/values`,
        col.values as string[],
        [n],
        dims,
      );
    } else if (col.kind === "bool") {
      valDs = writeTypedDataset(
        f,
        `${base}/values`,
        col.values as Uint8Array,
        [n],
        "<B",
        { dims },
      );
    } else if (col.kind === "int") {
      valDs = col.intOverflow
        ? writeTypedDataset(
            f,
            `${base}/values`,
            col.values as Float64Array,
            [n],
            "<d",
            { dims },
          )
        : writeTypedDataset(
            f,
            `${base}/values`,
            col.values as Int32Array,
            [n],
            "<i",
            { dims },
          );
    } else {
      valDs = writeTypedDataset(
        f,
        `${base}/values`,
        col.values as Float64Array,
        [n],
        "<d",
        { dims },
      );
    }
    if (valDs) {
      valDs.create_attribute("kind", col.kind);
    }
    if (col.present) {
      writeTypedDataset(f, `${base}/present`, col.present, [n], "<B", { dims });
    }
  }
}

/** Write 2D instance metadata group (`/instance_metadata/<key>/{values,present}`). */
function write2dInstanceMetadataGroup(
  f: H5WriteFile,
  groupPath: string,
  records: ReadonlyArray<RecordMetadata | null | undefined>,
  canonicalShape: [number, number],
  axes2d: number[],
  dims2d: string[],
): void {
  const cols = prepareMetadataColumns(records, groupPath);
  if (cols.length === 0) return;
  ensureGroup(f, groupPath);

  for (const col of cols) {
    const base = `${groupPath}/${col.key}`;
    ensureGroup(f, base);
    let valDs: H5WriteEntity | null;
    if (col.kind === "str") {
      const t = transposeStrings(
        col.values as string[],
        canonicalShape,
        axes2d,
      );
      valDs = writeStringDataset(f, `${base}/values`, t.data, t.shape, dims2d);
    } else if (col.kind === "bool") {
      const t = transposeTyped(
        col.values as Uint8Array,
        canonicalShape,
        axes2d,
        Uint8Array,
      );
      valDs = writeTypedDataset(f, `${base}/values`, t.data, t.shape, "<B", {
        dims: dims2d,
      });
    } else if (col.kind === "int") {
      if (col.intOverflow) {
        const t = transposeTyped(
          col.values as Float64Array,
          canonicalShape,
          axes2d,
          Float64Array,
        );
        valDs = writeTypedDataset(f, `${base}/values`, t.data, t.shape, "<d", {
          dims: dims2d,
        });
      } else {
        const t = transposeTyped(
          col.values as Int32Array,
          canonicalShape,
          axes2d,
          Int32Array,
        );
        valDs = writeTypedDataset(f, `${base}/values`, t.data, t.shape, "<i", {
          dims: dims2d,
        });
      }
    } else {
      const t = transposeTyped(
        col.values as Float64Array,
        canonicalShape,
        axes2d,
        Float64Array,
      );
      valDs = writeTypedDataset(f, `${base}/values`, t.data, t.shape, "<d", {
        dims: dims2d,
      });
    }
    if (valDs) {
      valDs.create_attribute("kind", col.kind);
    }
    if (col.present) {
      const tp = transposeTyped(
        col.present,
        canonicalShape,
        axes2d,
        Uint8Array,
      );
      writeTypedDataset(f, `${base}/present`, tp.data, tp.shape, "<B", {
        dims: dims2d,
      });
    }
  }
}

/** Infer `(height, width)` of a flat Float32Array scoreMap. */
function inferScoreMapShape(
  length: number,
  parentH: number,
  parentW: number,
  parentScale: [number, number],
  smScale: [number, number],
): [number, number] {
  if (length === 0) return [0, 0];
  if (length === parentH * parentW) return [parentH, parentW];
  if (parentScale[0] > 0 && parentScale[1] > 0) {
    const scaledH = Math.round((parentH * smScale[1]) / parentScale[1]);
    const scaledW = Math.round((parentW * smScale[0]) / parentScale[0]);
    if (scaledH > 0 && scaledW > 0 && scaledH * scaledW === length) {
      return [scaledH, scaledW];
    }
  }
  if (parentW > 0 && length % parentW === 0) {
    return [length / parentW, parentW];
  }
  return [1, length];
}

/** Write a stack of 2D rasters: uniform 3D dataset if uniform H>0,W>0 else group `data/0, 1, ...`. */
function write2dStack<T extends Uint8Array | Int32Array | Float32Array>(
  f: H5WriteFile,
  dataPath: string,
  items: ReadonlyArray<{ data: T; height: number; width: number }>,
  dtype: "<B" | "<i" | "<f",
  Ctor: new (length: number) => T,
  batchDimName: string,
): void {
  const n = items.length;
  if (n === 0) return;
  const h0 = items[0].height;
  const w0 = items[0].width;
  const uniform =
    h0 > 0 &&
    w0 > 0 &&
    items.every((item) => item.height === h0 && item.width === w0);

  if (uniform) {
    const stride = h0 * w0;
    const flat = new Ctor(n * stride);
    for (let i = 0; i < n; i++) {
      const src = items[i].data;
      const base = i * stride;
      for (let j = 0; j < stride; j++) {
        flat[base + j] = src[j];
      }
    }
    writeTypedDataset(f, dataPath, flat, [n, h0, w0], dtype, {
      dims: [batchDimName, "height", "width"],
      chunks: [1, h0, w0],
      compress: true,
    });
  } else {
    ensureGroup(f, dataPath);
    for (let i = 0; i < n; i++) {
      const item = items[i];
      writeTypedDataset(
        f,
        `${dataPath}/${i}`,
        item.data,
        [item.height, item.width],
        dtype,
        {
          dims: ["height", "width"],
          compress: true,
        },
      );
    }
  }
}

/** Write optional `/.../score_maps/` group for predicted masks or label images. */
function writeScoreMapsGroup(
  f: H5WriteFile,
  groupPath: string,
  indexColName: string,
  entries: ReadonlyArray<{
    parentIdx: number;
    data: Float32Array;
    height: number;
    width: number;
    scale: [number, number];
    offset: [number, number];
  }>,
): void {
  const m = entries.length;
  if (m === 0) return;
  ensureGroup(f, groupPath);
  const parentIdxs = new Int32Array(m);
  const heights = new Int32Array(m);
  const widths = new Int32Array(m);
  const scaleX = new Float64Array(m);
  const scaleY = new Float64Array(m);
  const offsetX = new Float64Array(m);
  const offsetY = new Float64Array(m);

  for (let i = 0; i < m; i++) {
    const e = entries[i];
    parentIdxs[i] = e.parentIdx;
    heights[i] = e.height;
    widths[i] = e.width;
    scaleX[i] = e.scale[0];
    scaleY[i] = e.scale[1];
    offsetX[i] = e.offset[0];
    offsetY[i] = e.offset[1];
  }

  writeTypedDataset(f, `${groupPath}/${indexColName}`, parentIdxs, [m], "<i");
  writeTypedDataset(f, `${groupPath}/height`, heights, [m], "<i");
  writeTypedDataset(f, `${groupPath}/width`, widths, [m], "<i");
  writeTypedDataset(f, `${groupPath}/scale_x`, scaleX, [m], "<d");
  writeTypedDataset(f, `${groupPath}/scale_y`, scaleY, [m], "<d");
  writeTypedDataset(f, `${groupPath}/offset_x`, offsetX, [m], "<d");
  writeTypedDataset(f, `${groupPath}/offset_y`, offsetY, [m], "<d");

  write2dStack(
    f,
    `${groupPath}/data`,
    entries,
    "<f",
    Float32Array,
    "score_map",
  );
}

/** Write per-group presence-guarded identity & category columns. */
function writeGroupIdentityCategory(
  f: H5WriteFile,
  groupPath: string,
  items: ReadonlyArray<{
    identity?: Identity | null;
    identityScore?: number | null;
    category?: string | null;
    categoryScore?: number | null;
  }>,
  identityToIdx: Map<Identity, number>,
  categoryToIdx: Map<string, number>,
): void {
  const n = items.length;
  let anyId = false;
  let anyCat = false;
  for (const item of items) {
    if (item.identity != null) anyId = true;
    if (item.category || item.categoryScore != null) anyCat = true;
  }

  if (anyId) {
    const idIdxs = new Int32Array(n).fill(-1);
    const idScores = new Float64Array(n).fill(Number.NaN);
    for (let i = 0; i < n; i++) {
      const it = items[i];
      if (it.identity != null) {
        idIdxs[i] = identityToIdx.get(it.identity) ?? -1;
        if (it.identityScore != null) idScores[i] = it.identityScore;
      }
    }
    writeTypedDataset(f, `${groupPath}/identity_idx`, idIdxs, [n], "<i");
    writeTypedDataset(f, `${groupPath}/identity_score`, idScores, [n], "<d");
  }

  if (anyCat) {
    const catIdxs = new Int32Array(n).fill(-1);
    const catScores = new Float64Array(n).fill(Number.NaN);
    for (let i = 0; i < n; i++) {
      const it = items[i];
      if (it.category) {
        catIdxs[i] = categoryToIdx.get(it.category) ?? -1;
      }
      if (it.categoryScore != null) catScores[i] = it.categoryScore;
    }
    writeTypedDataset(f, `${groupPath}/category_idx`, catIdxs, [n], "<i");
    writeTypedDataset(f, `${groupPath}/category_score`, catScores, [n], "<d");
  }
}

/**
 * Build the SLEAP Analysis HDF5 bytes for a {@link Labels} object.
 *
 * Browser-safe: the file is assembled entirely in an h5wasm in-memory virtual FS
 * and returned as bytes — no Node filesystem access — so it works in the browser
 * (and the Tauri WebView) as well as Node. {@link writeLabels} wraps this to
 * write the bytes to disk. Mirrors the `saveSlpToBytes` / `writeLabels` split.
 *
 * @param labels - Labels to export.
 * @param options - Export options (see {@link WriteLabelsOptions}).
 * @returns The `.h5` file contents.
 */
export async function writeLabelsToBytes(
  labels: Labels,
  options?: WriteLabelsOptions,
): Promise<Uint8Array> {
  const allFrames = options?.allFrames ?? true;
  const minOccupancy = options?.minOccupancy ?? 0.0;
  const saveMetadata = options?.saveMetadata ?? true;
  const includeOccluded = options?.includeOccluded ?? false;
  const saveEmbeddingVectors = options?.saveEmbeddingVectors ?? false;
  const startFrame = options?.startFrame;
  const endFrame = options?.endFrame;
  const includeScores = options?.includeScores ?? true;

  // Validate explicit frame-range bounds (parity with Python analysis_h5.py).
  if (startFrame !== undefined && startFrame < 0) {
    throw new Error(`startFrame must be >= 0, got ${startFrame}.`);
  }
  if (
    startFrame !== undefined &&
    endFrame !== undefined &&
    endFrame <= startFrame
  ) {
    throw new Error(
      `Empty frame range: startFrame=${startFrame}, endFrame=${endFrame}.`,
    );
  }
  if (endFrame !== undefined && endFrame <= 0) {
    throw new Error(
      `Empty frame range: startFrame=${startFrame ?? 0}, endFrame=${endFrame}.`,
    );
  }

  // Resolve axis ordering.
  const { axisOrder, presetName } = getAxisOrder(
    options?.preset,
    options?.frameDim,
    options?.trackDim,
    options?.nodeDim,
    options?.xyDim,
  );

  // Resolve video.
  let video: Video | undefined;
  if (options?.video === undefined) {
    video = labels.videos[0];
  } else if (typeof options.video === "number") {
    video = labels.videos[options.video];
  } else {
    video = options.video;
  }

  // Filter labeled frames for this video + optional [startFrame, endFrame).
  const allVideoLfs = video ? labels.find({ video }) : [];
  const inFrameRange = (frameIdx: number): boolean => {
    if (startFrame !== undefined && frameIdx < startFrame) return false;
    if (endFrame !== undefined && frameIdx >= endFrame) return false;
    return true;
  };
  const rangeLfs = allVideoLfs
    .filter((lf) => inFrameRange(lf.frameIdx))
    .sort((a, b) => a.frameIdx - b.frameIdx);

  // Static ROIs belonging to the exported video (or video == null).
  const exportedStaticRois = labels.staticRois.filter(
    (roi) => roi.video == null || (video != null && roi.video === video),
  );

  // RecordingSession belonging to the exported video (if any).
  const session = video
    ? labels.sessions.find(
        (s) => s.cameraByVideo.has(video) || s.videos.includes(video),
      )
    : undefined;

  // 3D frame groups in range.
  const sessionFrameGroups: FrameGroup[] = [];
  if (session) {
    for (const fg of session.frameGroupByFrameIdx.values()) {
      if (!inFrameRange(fg.frameIdx)) continue;
      if (
        fg.instanceGroups.some(
          (ig) => ig.instance3d?.points != null || ig.points != null,
        )
      ) {
        sessionFrameGroups.push(fg);
      }
    }
    sessionFrameGroups.sort((a, b) => a.frameIdx - b.frameIdx);
  }

  // Empty check: throw when there is nothing at all to export for this video.
  if (
    rangeLfs.length === 0 &&
    exportedStaticRois.length === 0 &&
    sessionFrameGroups.length === 0 &&
    !session
  ) {
    throw new Error(
      `No labeled frames in video: ${videoFilenameString(video)}`,
    );
  }

  // Compute frame axis range `[firstFrame, lastFrame]`.
  const allFrameIdxs: number[] = [];
  for (const lf of rangeLfs) allFrameIdxs.push(lf.frameIdx);
  for (const fg of sessionFrameGroups) allFrameIdxs.push(fg.frameIdx);
  allFrameIdxs.sort((a, b) => a - b);

  let firstFrame: number;
  let lastFrame: number;
  let nFrames: number;
  const videoLength = videoFrameCount(video);

  if (allFrameIdxs.length > 0) {
    firstFrame =
      startFrame !== undefined ? startFrame : allFrames ? 0 : allFrameIdxs[0];
    if (endFrame !== undefined) {
      lastFrame = endFrame - 1;
    } else {
      lastFrame = allFrameIdxs[allFrameIdxs.length - 1];
      if (videoLength > 0) {
        lastFrame = Math.max(lastFrame, videoLength - 1);
      }
    }
    if (lastFrame < firstFrame) {
      throw new Error(
        `Empty frame range: startFrame=${firstFrame}, endFrame=${lastFrame + 1}.`,
      );
    }
    nFrames = lastFrame - firstFrame + 1;
  } else {
    firstFrame = startFrame ?? 0;
    if (endFrame !== undefined) {
      lastFrame = endFrame - 1;
      if (lastFrame < firstFrame) {
        throw new Error(
          `Empty frame range: startFrame=${firstFrame}, endFrame=${lastFrame + 1}.`,
        );
      }
      nFrames = lastFrame - firstFrame + 1;
    } else {
      lastFrame = firstFrame - 1;
      nFrames = 0;
    }
  }

  // Resolve skeleton (may be null on pose-free projects).
  let skeleton: Skeleton | null = labels.skeletons[0] ?? null;
  if (!skeleton) {
    for (const lf of rangeLfs) {
      if (lf.instances.length > 0) {
        skeleton = lf.instances[0].skeleton;
        break;
      }
    }
  }
  if (!skeleton) {
    for (const fg of sessionFrameGroups) {
      for (const ig of fg.instanceGroups) {
        if (ig.instance3d?.skeleton) {
          skeleton = ig.instance3d.skeleton;
          break;
        }
      }
      if (skeleton) break;
    }
  }

  // Does exported range contain any pose instances?
  const hasPose =
    skeleton != null &&
    nFrames > 0 &&
    rangeLfs.some((lf) => lf.instances.length > 0);

  // Build canonical pose arrays if pose is present.
  const pose = hasPose
    ? buildExtendedPoseArrays(
        labels,
        rangeLfs,
        skeleton!,
        firstFrame,
        nFrames,
        minOccupancy,
        includeOccluded,
      )
    : null;

  // Map exported pose instances -> slot index per frame for standalone links.
  const frameInstanceSlots = new Map<number, Map<Instance, number>>();
  if (pose) {
    for (let f = 0; f < pose.nFrames; f++) {
      const fIdx = pose.firstFrame + f;
      for (let t = 0; t < pose.nTracks; t++) {
        const inst = pose.slottedInstances[f * pose.nTracks + t];
        if (!inst) continue;
        let m = frameInstanceSlots.get(fIdx);
        if (!m) {
          m = new Map();
          frameInstanceSlots.set(fIdx, m);
        }
        m.set(inst, t);
      }
    }
  }
  const slotOfInstance = (frameIdx: number, inst: Instance | null): number => {
    if (!inst || frameIdx < 0) return -1;
    return frameInstanceSlots.get(frameIdx)?.get(inst) ?? -1;
  };

  // Collect standalone detections in range.
  const centroids: Array<{ frameIdx: number; det: Centroid }> = [];
  const bboxes: Array<{ frameIdx: number; det: BoundingBox }> = [];
  const rois: Array<{ frameIdx: number; det: ROI }> = [];
  const masks: Array<{ frameIdx: number; det: SegmentationMask }> = [];
  const labelImages: Array<{ frameIdx: number; det: LabelImage }> = [];

  for (const roi of exportedStaticRois) {
    rois.push({ frameIdx: -1, det: roi });
  }
  for (const lf of rangeLfs) {
    for (const c of lf.centroids)
      centroids.push({ frameIdx: lf.frameIdx, det: c });
    for (const b of lf.bboxes) bboxes.push({ frameIdx: lf.frameIdx, det: b });
    for (const r of lf.rois) rois.push({ frameIdx: lf.frameIdx, det: r });
    for (const m of lf.masks) masks.push({ frameIdx: lf.frameIdx, det: m });
    for (const li of lf.labelImages) {
      labelImages.push({ frameIdx: lf.frameIdx, det: li });
    }
  }

  // Build unified track catalog (`track_names`).
  const trackNames: string[] = [];
  const trackToIdx = new Map<Track, number>();
  if (pose) {
    pose.trackNames.forEach((name, idx) => {
      trackNames.push(name);
      const t = pose.survivingTracks[idx];
      if (t) trackToIdx.set(t, idx);
    });
  }
  const registerTrack = (track: Track | null | undefined): number => {
    if (!track) return -1;
    const existing = trackToIdx.get(track);
    if (existing !== undefined) return existing;
    const idx = trackNames.length;
    trackNames.push(track.name);
    trackToIdx.set(track, idx);
    return idx;
  };
  // Pre-scan standalone modalities so `track_names` includes any track they reference.
  for (const { det } of centroids) registerTrack(det.track);
  for (const { det } of bboxes) registerTrack(det.track);
  for (const { det } of rois) registerTrack(det.track);
  for (const { det } of masks) registerTrack(det.track);
  for (const { det } of labelImages) {
    for (const lid of [...det.objects.keys()].sort((a, b) => a - b)) {
      registerTrack(det.objects.get(lid)!.track);
    }
  }

  // Build unified identity catalog.
  const identities: Identity[] = [];
  const identityToIdx = new Map<Identity, number>();
  const registerIdentity = (id: Identity | null | undefined): void => {
    if (!id || identityToIdx.has(id)) return;
    identityToIdx.set(id, identities.length);
    identities.push(id);
  };
  for (const id of labels.identities) registerIdentity(id);
  if (pose) {
    for (const inst of pose.slottedInstances) {
      if (inst) registerIdentity(inst.identity);
    }
  }
  for (const { det } of centroids) registerIdentity(det.identity);
  for (const { det } of bboxes) registerIdentity(det.identity);
  for (const { det } of rois) registerIdentity(det.identity);
  for (const { det } of masks) registerIdentity(det.identity);
  for (const fg of sessionFrameGroups) {
    for (const ig of fg.instanceGroups) registerIdentity(ig.identity);
  }

  // Build unified category catalog: the labels' catalog (`Labels.categories`,
  // with its metadata), then the other non-empty strings in first-seen order,
  // as Python seeds it with `labels.categories`.
  const categoryNames: string[] = [];
  const categoryToIdx = new Map<string, number>();
  const categoryMetadata: Record<string, string>[] = [];
  for (const category of labels.categories) {
    if (!categoryToIdx.has(category.name)) {
      categoryToIdx.set(category.name, categoryNames.length);
    }
    categoryNames.push(category.name);
    categoryMetadata.push({ ...category.metadata });
  }
  const registerCategory = (cat: string | null | undefined): void => {
    if (!cat || categoryToIdx.has(cat)) return;
    categoryToIdx.set(cat, categoryNames.length);
    categoryNames.push(cat);
    categoryMetadata.push({});
  };
  if (pose) {
    for (const inst of pose.slottedInstances) {
      if (inst) registerCategory(inst.category);
    }
  }
  for (const { det } of centroids) registerCategory(det.category);
  for (const { det } of bboxes) registerCategory(det.category);
  for (const { det } of rois) registerCategory(det.category);
  for (const { det } of masks) registerCategory(det.category);

  // Canonical & target orders for 4D/3D/2D.
  const canonicalOrder4d: AxisOrder = { frame: 0, track: 1, node: 2, xy: 3 };
  const canonicalOrder3d: AxisOrder = { frame: 0, track: 1, node: 2 };
  const canonicalOrder2d: AxisOrder = { frame: 0, track: 1 };

  const targetOrder3d = renumberOrder(axisOrder, ["frame", "track", "node"]);
  const targetOrder2d = renumberOrder(axisOrder, ["frame", "track"]);
  const targetOrderOccupancy: AxisOrder =
    presetName === "matlab" ? { frame: 0, track: 1 } : targetOrder2d;

  const axes4d = getTransposeAxes(canonicalOrder4d, axisOrder, 4);
  const axes3d = getTransposeAxes(canonicalOrder3d, targetOrder3d, 3);
  const axes2d = getTransposeAxes(canonicalOrder2d, targetOrder2d, 2);
  const axesOccupancy = getTransposeAxes(
    canonicalOrder2d,
    targetOrderOccupancy,
    2,
  );

  const dims4d = getDimsTuple(axisOrder, 4);
  const dims3d = getDimsTuple(targetOrder3d, 3);
  const dims2d = getDimsTuple(targetOrder2d, 2);
  const dimsOccupancy = getDimsTuple(targetOrderOccupancy, 2);

  const version = await readPackageVersion();

  // Build the file in the h5wasm virtual FS.
  const module = await getH5Module();
  ensureH5StagingDir(module);
  const memPath = `/tmp/analysis_${Date.now()}_${Math.random().toString(16).slice(2)}.h5`;
  const f = new (
    module as unknown as { File: new (p: string, m: string) => H5WriteFile }
  ).File(memPath, "w");

  try {
    // --- Pose arrays (omitted cleanly for pose-free projects). ---
    if (pose) {
      const { nFrames: pf, nTracks: pt, nNodes: pn } = pose;

      const locationsT = transposeTyped(
        pose.locations,
        [pf, pt, pn, 2],
        axes4d,
        Float64Array,
      );
      const tracksDs = writeTypedDataset(
        f,
        "tracks",
        locationsT.data,
        locationsT.shape,
        "<d",
        { dims: dims4d },
      );
      if (tracksDs) {
        tracksDs.create_attribute(
          "include_occluded",
          new Uint8Array([includeOccluded ? 1 : 0]),
          [],
          "<B",
        );
      }

      const occT = transposeTyped(
        pose.occupancy,
        [pf, pt],
        axesOccupancy,
        Uint8Array,
      );
      writeTypedDataset(f, "track_occupancy", occT.data, occT.shape, "<B", {
        dims: dimsOccupancy,
      });

      if (includeScores) {
        const psT = transposeTyped(
          pose.pointScores,
          [pf, pt, pn],
          axes3d,
          Float64Array,
        );
        writeTypedDataset(f, "point_scores", psT.data, psT.shape, "<d", {
          dims: dims3d,
        });
      }

      const statesT = transposeTyped(
        pose.pointStates,
        [pf, pt, pn],
        axes3d,
        Int8Array,
      );
      const statesDs = writeTypedDataset(
        f,
        "point_states",
        statesT.data,
        statesT.shape,
        "<b",
        { dims: dims3d },
      );
      if (statesDs) {
        statesDs.create_attribute(
          "state_names",
          JSON.stringify(POINT_STATE_NAMES),
        );
      }

      const labeledT = transposeTyped(
        pose.pointLabeled,
        [pf, pt, pn],
        axes3d,
        Uint8Array,
      );
      writeTypedDataset(
        f,
        "point_labeled",
        labeledT.data,
        labeledT.shape,
        "<B",
        { dims: dims3d },
      );

      if (pose.hasAnyVerified) {
        const verifiedT = transposeTyped(
          pose.pointVerified,
          [pf, pt, pn],
          axes3d,
          Uint8Array,
        );
        writeTypedDataset(
          f,
          "point_verified",
          verifiedT.data,
          verifiedT.shape,
          "<B",
          { dims: dims3d },
        );
      }

      if (includeScores) {
        const isT = transposeTyped(
          pose.instanceScores,
          [pf, pt],
          axes2d,
          Float64Array,
        );
        writeTypedDataset(f, "instance_scores", isT.data, isT.shape, "<d", {
          dims: dims2d,
        });

        const tsT = transposeTyped(
          pose.trackingScores,
          [pf, pt],
          axes2d,
          Float64Array,
        );
        writeTypedDataset(f, "tracking_scores", tsT.data, tsT.shape, "<d", {
          dims: dims2d,
        });
      }

      const predT = transposeTyped(
        pose.instanceIsPredicted,
        [pf, pt],
        axes2d,
        Uint8Array,
      );
      writeTypedDataset(
        f,
        "instance_is_predicted",
        predT.data,
        predT.shape,
        "<B",
        { dims: dims2d },
      );

      // Pose-aligned dense 2D identity & category links (presence-guarded).
      let anyInstId = false;
      let anyInstCat = false;
      const instIdInds = new Int32Array(pf * pt).fill(-1);
      const instIdScores = new Float64Array(pf * pt).fill(Number.NaN);
      const instCatInds = new Int32Array(pf * pt).fill(-1);
      const instCatScores = new Float64Array(pf * pt).fill(Number.NaN);

      for (let i = 0; i < pose.slottedInstances.length; i++) {
        const inst = pose.slottedInstances[i];
        if (!inst) continue;
        if (inst.identity != null) {
          anyInstId = true;
          instIdInds[i] = identityToIdx.get(inst.identity) ?? -1;
          if (inst.identityScore != null) instIdScores[i] = inst.identityScore;
        }
        if (inst.category) {
          anyInstCat = true;
          instCatInds[i] = categoryToIdx.get(inst.category) ?? -1;
          if (inst.categoryScore != null) {
            instCatScores[i] = inst.categoryScore;
          }
        }
      }

      if (anyInstId) {
        const idIndsT = transposeTyped(
          instIdInds,
          [pf, pt],
          axes2d,
          Int32Array,
        );
        const idScoresT = transposeTyped(
          instIdScores,
          [pf, pt],
          axes2d,
          Float64Array,
        );
        writeTypedDataset(
          f,
          "instance_identity_inds",
          idIndsT.data,
          idIndsT.shape,
          "<i",
          { dims: dims2d },
        );
        writeTypedDataset(
          f,
          "instance_identity_scores",
          idScoresT.data,
          idScoresT.shape,
          "<d",
          { dims: dims2d },
        );
      }

      if (anyInstCat) {
        const catIndsT = transposeTyped(
          instCatInds,
          [pf, pt],
          axes2d,
          Int32Array,
        );
        const catScoresT = transposeTyped(
          instCatScores,
          [pf, pt],
          axes2d,
          Float64Array,
        );
        writeTypedDataset(
          f,
          "instance_category_inds",
          catIndsT.data,
          catIndsT.shape,
          "<i",
          { dims: dims2d },
        );
        writeTypedDataset(
          f,
          "instance_category_scores",
          catScoresT.data,
          catScoresT.shape,
          "<d",
          { dims: dims2d },
        );
      }

      // Instance record metadata (`/instance_metadata/<key>/{values,present}`).
      const instMetas = pose.slottedInstances.map((inst) => inst?.metadata);
      write2dInstanceMetadataGroup(
        f,
        "instance_metadata",
        instMetas,
        [pf, pt],
        axes2d,
        dims2d,
      );
    }

    // --- Track names & skeleton datasets. ---
    if (pose || trackNames.length > 0) {
      writeStringDataset(f, "track_names", trackNames);
    }

    if (skeleton) {
      const nodeNames = skeleton.nodeNames;
      const edgeNames = skeleton.edges.map(
        (e) => [e.source.name, e.destination.name] as [string, string],
      );
      const edgeInds = skeleton.edgeIndices;

      writeStringDataset(f, "node_names", nodeNames);
      const edgeFlat: string[] = [];
      for (const [s, d] of edgeNames) {
        edgeFlat.push(s, d);
      }
      writeStringDataset(f, "edge_names", edgeFlat, [edgeNames.length, 2]);
      f.create_dataset({
        name: "edge_inds",
        data: Int32Array.from(edgeInds.flat()),
        shape: [edgeInds.length, 2],
        dtype: "<i",
      });
    }

    // --- Negative frames & frame metadata (presence-guarded). ---
    if (nFrames > 0) {
      const lfByIdx = new Map<number, LabeledFrame>();
      for (const lf of rangeLfs) lfByIdx.set(lf.frameIdx, lf);

      const negArr = new Uint8Array(nFrames);
      let anyNegative = false;
      const frameMetas: Array<RecordMetadata | null> = new Array(nFrames).fill(
        null,
      );
      for (let i = 0; i < nFrames; i++) {
        const lf = lfByIdx.get(firstFrame + i);
        if (!lf) continue;
        if (lf.isNegative) {
          negArr[i] = 1;
          anyNegative = true;
        }
        if (lf.metadata && Object.keys(lf.metadata).length > 0) {
          frameMetas[i] = lf.metadata;
        }
      }
      if (anyNegative) {
        writeTypedDataset(f, "frame_is_negative", negArr, [nFrames], "<B", {
          dims: ["frame"],
        });
      }
      write1dMetadataGroup(f, "frame_metadata", frameMetas, "frame");
    }

    // --- Identity & category catalogs (presence-guarded). ---
    if (identities.length > 0) {
      writeStringDataset(
        f,
        "identity_names",
        identities.map((id) => id.name),
      );
      const hasAnyIdMeta = identities.some(
        (id) =>
          id.color != null ||
          (id.metadata != null && Object.keys(id.metadata).length > 0),
      );
      if (hasAnyIdMeta) {
        const metaStrs = identities.map((id) => {
          const obj: Record<string, unknown> = { ...(id.metadata ?? {}) };
          if (id.color != null && obj.color == null) obj.color = id.color;
          return JSON.stringify(obj);
        });
        writeStringDataset(f, "identity_metadata", metaStrs);
      }
    }

    if (categoryNames.length > 0) {
      writeStringDataset(f, "category_names", categoryNames);
      // One JSON object per category, only when any category has metadata,
      // as Python writes `category_metadata`.
      if (categoryMetadata.some((m) => Object.keys(m).length > 0)) {
        writeStringDataset(
          f,
          "category_metadata",
          categoryMetadata.map((m) => JSON.stringify(m)),
        );
      }
    }

    // --- Standalone Detection Groups (presence-guarded). ---

    // 1. `/centroids/`
    if (centroids.length > 0) {
      const n = centroids.length;
      ensureGroup(f, "centroids");
      const xs = new Float64Array(n);
      const ys = new Float64Array(n);
      const zs = new Float64Array(n).fill(Number.NaN);
      const frameIdxs = new Int32Array(n);
      const trackIdxs = new Int32Array(n).fill(-1);
      const instSlots = new Int32Array(n).fill(-1);
      const isPreds = new Uint8Array(n);
      const scores = new Float64Array(n).fill(Number.NaN);
      const tScores = new Float64Array(n).fill(Number.NaN);
      const cats: string[] = new Array(n);
      const names: string[] = new Array(n);
      const sources: string[] = new Array(n);

      for (let i = 0; i < n; i++) {
        const { frameIdx, det } = centroids[i];
        xs[i] = det.x;
        ys[i] = det.y;
        if (det.z != null) zs[i] = det.z;
        frameIdxs[i] = frameIdx;
        trackIdxs[i] = det.track ? (trackToIdx.get(det.track) ?? -1) : -1;
        instSlots[i] = slotOfInstance(frameIdx, det.instance);
        if (det instanceof PredictedCentroid) {
          isPreds[i] = 1;
          scores[i] = det.score;
        }
        if (det.trackingScore != null) tScores[i] = det.trackingScore;
        cats[i] = det.category ?? "";
        names[i] = det.name ?? "";
        sources[i] = det.source ?? "";
      }

      writeTypedDataset(f, "centroids/x", xs, [n], "<d");
      writeTypedDataset(f, "centroids/y", ys, [n], "<d");
      writeTypedDataset(f, "centroids/z", zs, [n], "<d");
      writeTypedDataset(f, "centroids/frame_idx", frameIdxs, [n], "<i");
      writeTypedDataset(f, "centroids/track_idx", trackIdxs, [n], "<i");
      writeTypedDataset(f, "centroids/instance_slot", instSlots, [n], "<i");
      writeTypedDataset(f, "centroids/is_predicted", isPreds, [n], "<B");
      writeTypedDataset(f, "centroids/score", scores, [n], "<d");
      writeTypedDataset(f, "centroids/tracking_score", tScores, [n], "<d");
      writeStringDataset(f, "centroids/category", cats);
      writeStringDataset(f, "centroids/name", names);
      writeStringDataset(f, "centroids/source", sources);
      writeGroupIdentityCategory(
        f,
        "centroids",
        centroids.map((c) => c.det),
        identityToIdx,
        categoryToIdx,
      );
    }

    // 2. `/bboxes/`
    if (bboxes.length > 0) {
      const n = bboxes.length;
      ensureGroup(f, "bboxes");
      const x1s = new Float64Array(n);
      const y1s = new Float64Array(n);
      const x2s = new Float64Array(n);
      const y2s = new Float64Array(n);
      const angles = new Float64Array(n);
      const frameIdxs = new Int32Array(n);
      const trackIdxs = new Int32Array(n).fill(-1);
      const instSlots = new Int32Array(n).fill(-1);
      const isPreds = new Uint8Array(n);
      const scores = new Float64Array(n).fill(Number.NaN);
      const tScores = new Float64Array(n).fill(Number.NaN);
      const cats: string[] = new Array(n);
      const names: string[] = new Array(n);
      const sources: string[] = new Array(n);
      const metas: Array<RecordMetadata | null> = new Array(n).fill(null);

      for (let i = 0; i < n; i++) {
        const { frameIdx, det } = bboxes[i];
        x1s[i] = det.x1;
        y1s[i] = det.y1;
        x2s[i] = det.x2;
        y2s[i] = det.y2;
        angles[i] = det.angle;
        frameIdxs[i] = frameIdx;
        trackIdxs[i] = det.track ? (trackToIdx.get(det.track) ?? -1) : -1;
        instSlots[i] = slotOfInstance(frameIdx, det.instance);
        if (det instanceof PredictedBoundingBox) {
          isPreds[i] = 1;
          scores[i] = det.score;
        }
        if (det.trackingScore != null) tScores[i] = det.trackingScore;
        cats[i] = det.category ?? "";
        names[i] = det.name ?? "";
        sources[i] = det.source ?? "";
        if (det.metadata && Object.keys(det.metadata).length > 0) {
          metas[i] = det.metadata;
        }
      }

      writeTypedDataset(f, "bboxes/x1", x1s, [n], "<d");
      writeTypedDataset(f, "bboxes/y1", y1s, [n], "<d");
      writeTypedDataset(f, "bboxes/x2", x2s, [n], "<d");
      writeTypedDataset(f, "bboxes/y2", y2s, [n], "<d");
      writeTypedDataset(f, "bboxes/angle", angles, [n], "<d");
      writeTypedDataset(f, "bboxes/frame_idx", frameIdxs, [n], "<i");
      writeTypedDataset(f, "bboxes/track_idx", trackIdxs, [n], "<i");
      writeTypedDataset(f, "bboxes/instance_slot", instSlots, [n], "<i");
      writeTypedDataset(f, "bboxes/is_predicted", isPreds, [n], "<B");
      writeTypedDataset(f, "bboxes/score", scores, [n], "<d");
      writeTypedDataset(f, "bboxes/tracking_score", tScores, [n], "<d");
      writeStringDataset(f, "bboxes/category", cats);
      writeStringDataset(f, "bboxes/name", names);
      writeStringDataset(f, "bboxes/source", sources);
      writeGroupIdentityCategory(
        f,
        "bboxes",
        bboxes.map((b) => b.det),
        identityToIdx,
        categoryToIdx,
      );
      write1dMetadataGroup(f, "bboxes/metadata", metas, null);
    }

    // 3. `/rois/`
    if (rois.length > 0) {
      const n = rois.length;
      ensureGroup(f, "rois");
      const geojsons: string[] = new Array(n);
      const frameIdxs = new Int32Array(n);
      const trackIdxs = new Int32Array(n).fill(-1);
      const instSlots = new Int32Array(n).fill(-1);
      const isPreds = new Uint8Array(n);
      const scores = new Float64Array(n).fill(Number.NaN);
      const tScores = new Float64Array(n).fill(Number.NaN);
      const cats: string[] = new Array(n);
      const names: string[] = new Array(n);
      const sources: string[] = new Array(n);

      for (let i = 0; i < n; i++) {
        const { frameIdx, det } = rois[i];
        geojsons[i] = JSON.stringify(det.geometry);
        frameIdxs[i] = frameIdx;
        trackIdxs[i] = det.track ? (trackToIdx.get(det.track) ?? -1) : -1;
        instSlots[i] = slotOfInstance(frameIdx, det.instance);
        if (det instanceof PredictedROI) {
          isPreds[i] = 1;
          scores[i] = det.score;
        }
        if (det.trackingScore != null) tScores[i] = det.trackingScore;
        cats[i] = det.category ?? "";
        names[i] = det.name ?? "";
        sources[i] = det.source ?? "";
      }

      writeStringDataset(f, "rois/geojson", geojsons);
      writeTypedDataset(f, "rois/frame_idx", frameIdxs, [n], "<i");
      writeTypedDataset(f, "rois/track_idx", trackIdxs, [n], "<i");
      writeTypedDataset(f, "rois/instance_slot", instSlots, [n], "<i");
      writeTypedDataset(f, "rois/is_predicted", isPreds, [n], "<B");
      writeTypedDataset(f, "rois/score", scores, [n], "<d");
      writeTypedDataset(f, "rois/tracking_score", tScores, [n], "<d");
      writeStringDataset(f, "rois/category", cats);
      writeStringDataset(f, "rois/name", names);
      writeStringDataset(f, "rois/source", sources);
      writeGroupIdentityCategory(
        f,
        "rois",
        rois.map((r) => r.det),
        identityToIdx,
        categoryToIdx,
      );
    }

    // 4. `/masks/`
    if (masks.length > 0) {
      const n = masks.length;
      ensureGroup(f, "masks");
      const maskToIdx = new Map<SegmentationMask, number>();
      for (let i = 0; i < masks.length; i++) {
        maskToIdx.set(masks[i].det, i);
      }

      const heights = new Int32Array(n);
      const widths = new Int32Array(n);
      const frameIdxs = new Int32Array(n);
      const trackIdxs = new Int32Array(n).fill(-1);
      const instSlots = new Int32Array(n).fill(-1);
      const fromPreds = new Int32Array(n).fill(-1);
      const isPreds = new Uint8Array(n);
      const scores = new Float64Array(n).fill(Number.NaN);
      const tScores = new Float64Array(n).fill(Number.NaN);
      const scaleXs = new Float64Array(n);
      const scaleYs = new Float64Array(n);
      const offsetXs = new Float64Array(n);
      const offsetYs = new Float64Array(n);
      const cats: string[] = new Array(n);
      const names: string[] = new Array(n);
      const sources: string[] = new Array(n);
      const rasterItems: Array<{
        data: Uint8Array;
        height: number;
        width: number;
      }> = [];
      const scoreMapEntries: Array<{
        parentIdx: number;
        data: Float32Array;
        height: number;
        width: number;
        scale: [number, number];
        offset: [number, number];
      }> = [];

      for (let i = 0; i < n; i++) {
        const { frameIdx, det } = masks[i];
        heights[i] = det.height;
        widths[i] = det.width;
        frameIdxs[i] = frameIdx;
        trackIdxs[i] = det.track ? (trackToIdx.get(det.track) ?? -1) : -1;
        instSlots[i] = slotOfInstance(frameIdx, det.instance);
        if (det instanceof UserSegmentationMask && det.fromPredicted != null) {
          fromPreds[i] = maskToIdx.get(det.fromPredicted) ?? -1;
        }
        if (det instanceof PredictedSegmentationMask) {
          isPreds[i] = 1;
          scores[i] = det.score;
          if (det.scoreMap) {
            const [smH, smW] = inferScoreMapShape(
              det.scoreMap.length,
              det.height,
              det.width,
              det.scale,
              det.scoreMapScale,
            );
            scoreMapEntries.push({
              parentIdx: i,
              data: det.scoreMap,
              height: smH,
              width: smW,
              scale: det.scoreMapScale,
              offset: det.scoreMapOffset,
            });
          }
        }
        if (det.trackingScore != null) tScores[i] = det.trackingScore;
        scaleXs[i] = det.scale[0];
        scaleYs[i] = det.scale[1];
        offsetXs[i] = det.offset[0];
        offsetYs[i] = det.offset[1];
        cats[i] = det.category ?? "";
        names[i] = det.name ?? "";
        sources[i] = det.source ?? "";
        rasterItems.push({
          data: det.data,
          height: det.height,
          width: det.width,
        });
      }

      write2dStack(f, "masks/data", rasterItems, "<B", Uint8Array, "mask");
      writeTypedDataset(f, "masks/height", heights, [n], "<i");
      writeTypedDataset(f, "masks/width", widths, [n], "<i");
      writeTypedDataset(f, "masks/frame_idx", frameIdxs, [n], "<i");
      writeTypedDataset(f, "masks/track_idx", trackIdxs, [n], "<i");
      writeTypedDataset(f, "masks/instance_slot", instSlots, [n], "<i");
      writeTypedDataset(f, "masks/from_predicted", fromPreds, [n], "<i");
      writeTypedDataset(f, "masks/is_predicted", isPreds, [n], "<B");
      writeTypedDataset(f, "masks/score", scores, [n], "<d");
      writeTypedDataset(f, "masks/tracking_score", tScores, [n], "<d");
      writeTypedDataset(f, "masks/scale_x", scaleXs, [n], "<d");
      writeTypedDataset(f, "masks/scale_y", scaleYs, [n], "<d");
      writeTypedDataset(f, "masks/offset_x", offsetXs, [n], "<d");
      writeTypedDataset(f, "masks/offset_y", offsetYs, [n], "<d");
      writeStringDataset(f, "masks/category", cats);
      writeStringDataset(f, "masks/name", names);
      writeStringDataset(f, "masks/source", sources);
      writeGroupIdentityCategory(
        f,
        "masks",
        masks.map((m) => m.det),
        identityToIdx,
        categoryToIdx,
      );
      writeScoreMapsGroup(f, "masks/score_maps", "mask_idx", scoreMapEntries);
    }

    // 5. `/label_images/`
    if (labelImages.length > 0) {
      const n = labelImages.length;
      ensureGroup(f, "label_images");
      const frameIdxs = new Int32Array(n);
      const heights = new Int32Array(n);
      const widths = new Int32Array(n);
      const nObjsArr = new Int32Array(n);
      const objStarts = new Int32Array(n);
      const isPreds = new Uint8Array(n);
      const scores = new Float64Array(n).fill(Number.NaN);
      const scaleXs = new Float64Array(n);
      const scaleYs = new Float64Array(n);
      const offsetXs = new Float64Array(n);
      const offsetYs = new Float64Array(n);
      const sources: string[] = new Array(n);

      const objLabelIds: number[] = [];
      const objTrackIdxs: number[] = [];
      const objInstSlots: number[] = [];
      const objScores: number[] = [];
      const objTScores: number[] = [];
      const objNames: string[] = [];
      const objCats: string[] = [];

      const rasterItems: Array<{
        data: Int32Array;
        height: number;
        width: number;
      }> = [];
      const scoreMapEntries: Array<{
        parentIdx: number;
        data: Float32Array;
        height: number;
        width: number;
        scale: [number, number];
        offset: [number, number];
      }> = [];

      let objOffset = 0;
      for (let i = 0; i < n; i++) {
        const { frameIdx, det } = labelImages[i];
        frameIdxs[i] = frameIdx;
        heights[i] = det.height;
        widths[i] = det.width;
        objStarts[i] = objOffset;
        const sortedIds = [...det.objects.keys()].sort((a, b) => a - b);
        nObjsArr[i] = sortedIds.length;
        for (const lid of sortedIds) {
          const info = det.objects.get(lid)!;
          objLabelIds.push(lid);
          objTrackIdxs.push(
            info.track ? (trackToIdx.get(info.track) ?? -1) : -1,
          );
          objInstSlots.push(slotOfInstance(frameIdx, info.instance));
          objScores.push(info.score != null ? info.score : Number.NaN);
          objTScores.push(
            info.trackingScore != null ? info.trackingScore : Number.NaN,
          );
          objNames.push(info.name ?? "");
          objCats.push(info.category ?? "");
          objOffset++;
        }

        if (det instanceof PredictedLabelImage) {
          isPreds[i] = 1;
          scores[i] = det.score;
          if (det.scoreMap) {
            const [smH, smW] = inferScoreMapShape(
              det.scoreMap.length,
              det.height,
              det.width,
              det.scale,
              det.scoreMapScale,
            );
            scoreMapEntries.push({
              parentIdx: i,
              data: det.scoreMap,
              height: smH,
              width: smW,
              scale: det.scoreMapScale,
              offset: det.scoreMapOffset,
            });
          }
        }
        scaleXs[i] = det.scale[0];
        scaleYs[i] = det.scale[1];
        offsetXs[i] = det.offset[0];
        offsetYs[i] = det.offset[1];
        sources[i] = det.source ?? "";
        rasterItems.push({
          data: det.data,
          height: det.height,
          width: det.width,
        });
      }

      write2dStack(
        f,
        "label_images/data",
        rasterItems,
        "<i",
        Int32Array,
        "label_image",
      );
      writeTypedDataset(f, "label_images/frame_idx", frameIdxs, [n], "<i");
      writeTypedDataset(f, "label_images/height", heights, [n], "<i");
      writeTypedDataset(f, "label_images/width", widths, [n], "<i");
      writeTypedDataset(f, "label_images/n_objects", nObjsArr, [n], "<i");
      writeTypedDataset(f, "label_images/objects_start", objStarts, [n], "<i");
      writeTypedDataset(f, "label_images/is_predicted", isPreds, [n], "<B");
      writeTypedDataset(f, "label_images/score", scores, [n], "<d");
      writeTypedDataset(f, "label_images/scale_x", scaleXs, [n], "<d");
      writeTypedDataset(f, "label_images/scale_y", scaleYs, [n], "<d");
      writeTypedDataset(f, "label_images/offset_x", offsetXs, [n], "<d");
      writeTypedDataset(f, "label_images/offset_y", offsetYs, [n], "<d");
      writeStringDataset(f, "label_images/source", sources);

      const nObjTotal = objLabelIds.length;
      ensureGroup(f, "label_images/objects");
      writeTypedDataset(
        f,
        "label_images/objects/label_id",
        Int32Array.from(objLabelIds),
        [nObjTotal],
        "<i",
      );
      writeTypedDataset(
        f,
        "label_images/objects/track_idx",
        Int32Array.from(objTrackIdxs),
        [nObjTotal],
        "<i",
      );
      writeTypedDataset(
        f,
        "label_images/objects/instance_slot",
        Int32Array.from(objInstSlots),
        [nObjTotal],
        "<i",
      );
      writeTypedDataset(
        f,
        "label_images/objects/score",
        Float64Array.from(objScores),
        [nObjTotal],
        "<d",
      );
      writeTypedDataset(
        f,
        "label_images/objects/tracking_score",
        Float64Array.from(objTScores),
        [nObjTotal],
        "<d",
      );
      writeStringDataset(f, "label_images/objects/name", objNames);
      writeStringDataset(f, "label_images/objects/category", objCats);

      writeScoreMapsGroup(
        f,
        "label_images/score_maps",
        "li_idx",
        scoreMapEntries,
      );
    }

    // --- 3D / RecordingSession (`/cameras/` + `*_3d`). ---
    if (session) {
      const cameras = session.cameraGroup.cameras;
      const nCams = cameras.length;
      ensureGroup(f, "cameras");

      const camNames: string[] = new Array(nCams);
      const camVideoPaths: string[] = new Array(nCams);
      const camVideoInds = new Int32Array(nCams).fill(-1);
      const camSizes = new Int32Array(nCams * 2);
      const camMatrices = new Float64Array(nCams * 9);
      let maxDistK = 5;
      for (const cam of cameras) {
        if (cam.distortions && cam.distortions.length > maxDistK) {
          maxDistK = cam.distortions.length;
        }
      }
      const camDists = new Float64Array(nCams * maxDistK);
      const camRots = new Float64Array(nCams * 3);
      const camTrans = new Float64Array(nCams * 3);

      let exportedCamIdx = -1;
      for (let c = 0; c < nCams; c++) {
        const cam = cameras[c];
        camNames[c] = cam.name ?? `cam_${c}`;
        const camVid = session.videoByCamera.get(cam);
        if (camVid === video) exportedCamIdx = c;
        camVideoPaths[c] = camVid
          ? maskCredentialsDeep(videoFilenameString(camVid))
          : "";
        camVideoInds[c] = camVid ? labels.videos.indexOf(camVid) : -1;

        if (cam.size && cam.size.length === 2) {
          camSizes[c * 2] = cam.size[0];
          camSizes[c * 2 + 1] = cam.size[1];
        }
        const m = cam.matrix ?? [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ];
        const mBase = c * 9;
        for (let r = 0; r < 3; r++) {
          for (let col = 0; col < 3; col++) {
            camMatrices[mBase + r * 3 + col] =
              m[r]?.[col] ?? (r === col ? 1 : 0);
          }
        }
        if (cam.distortions) {
          for (let k = 0; k < cam.distortions.length; k++) {
            camDists[c * maxDistK + k] = cam.distortions[k];
          }
        }
        for (let k = 0; k < 3; k++) {
          camRots[c * 3 + k] = cam.rvec?.[k] ?? 0;
          camTrans[c * 3 + k] = cam.tvec?.[k] ?? 0;
        }
      }

      writeStringDataset(f, "cameras/camera_names", camNames);
      writeStringDataset(f, "cameras/video_paths", camVideoPaths);
      writeTypedDataset(f, "cameras/video_inds", camVideoInds, [nCams], "<i", {
        compress: false,
      });
      writeTypedDataset(f, "cameras/size", camSizes, [nCams, 2], "<i", {
        compress: false,
      });
      writeTypedDataset(f, "cameras/matrix", camMatrices, [nCams, 3, 3], "<d", {
        compress: false,
      });
      writeTypedDataset(
        f,
        "cameras/distortions",
        camDists,
        [nCams, maxDistK],
        "<d",
        { compress: false },
      );
      writeTypedDataset(f, "cameras/rotation", camRots, [nCams, 3], "<d", {
        compress: false,
      });
      writeTypedDataset(f, "cameras/translation", camTrans, [nCams, 3], "<d", {
        compress: false,
      });

      const camGrp = f.get("cameras");
      if (camGrp) {
        camGrp.create_attribute(
          "camera_index",
          new Int32Array([exportedCamIdx]),
          [],
          "<i",
        );
        camGrp.create_attribute(
          "session_metadata",
          JSON.stringify(
            maskCredentialsDeep({
              session: session.metadata ?? {},
              calibration: session.cameraGroup.metadata ?? {},
            }),
          ),
        );
      }

      // 3D poses when frame groups carry 3D points.
      if (sessionFrameGroups.length > 0 && nFrames > 0) {
        // Assign 3D track slots: first one per distinct identity, then positional slots
        // for unidentified InstanceGroups.
        const id3dList: Identity[] = [];
        const id3dToSlot = new Map<Identity, number>();
        let maxUnidentified = 0;
        let nNodes3d = skeleton ? skeleton.nodeNames.length : 0;

        for (const fg of sessionFrameGroups) {
          let unidCount = 0;
          for (const ig of fg.instanceGroups) {
            const pts = ig.instance3d?.points ?? ig.points;
            if (!pts) continue;
            if (nNodes3d === 0) nNodes3d = pts.length;
            if (ig.identity) {
              if (!id3dToSlot.has(ig.identity)) {
                id3dToSlot.set(ig.identity, id3dList.length);
                id3dList.push(ig.identity);
              }
            } else {
              unidCount++;
            }
          }
          if (unidCount > maxUnidentified) maxUnidentified = unidCount;
        }

        const nTracks3d = id3dList.length + maxUnidentified;
        if (nTracks3d > 0 && nNodes3d > 0) {
          const tracks3d = new Float64Array(
            nFrames * nTracks3d * nNodes3d * 3,
          ).fill(Number.NaN);
          const occ3d = new Uint8Array(nFrames * nTracks3d);
          const ps3d = new Float64Array(nFrames * nTracks3d * nNodes3d).fill(
            Number.NaN,
          );
          const is3d = new Float64Array(nFrames * nTracks3d).fill(Number.NaN);
          const pred3d = new Uint8Array(nFrames * nTracks3d);

          for (const fg of sessionFrameGroups) {
            const frameI = fg.frameIdx - firstFrame;
            if (frameI < 0 || frameI >= nFrames) continue;
            let nextUnid = id3dList.length;
            for (const ig of fg.instanceGroups) {
              const pts = ig.instance3d?.points ?? ig.points;
              if (!pts) continue;
              const slot = ig.identity
                ? id3dToSlot.get(ig.identity)!
                : nextUnid++;
              if (slot >= nTracks3d) continue;

              const base2d = frameI * nTracks3d + slot;
              const base3d = base2d * nNodes3d;
              const base4d = base3d * 3;
              occ3d[base2d] = 1;

              for (let n = 0; n < nNodes3d; n++) {
                const p = pts[n];
                if (p) {
                  tracks3d[base4d + n * 3] = p[0] ?? Number.NaN;
                  tracks3d[base4d + n * 3 + 1] = p[1] ?? Number.NaN;
                  tracks3d[base4d + n * 3 + 2] = p[2] ?? Number.NaN;
                }
              }

              const sc = ig.instance3d?.score ?? ig.score;
              if (sc !== undefined && sc !== null) is3d[base2d] = sc;

              if (ig.instance3d instanceof PredictedInstance3D) {
                pred3d[base2d] = 1;
                if (ig.instance3d.pointScores) {
                  for (let n = 0; n < nNodes3d; n++) {
                    ps3d[base3d + n] =
                      ig.instance3d.pointScores[n] ?? Number.NaN;
                  }
                }
              }
            }
          }

          const dims4d3d = dims4d.map((d) => (d === "xy" ? "xyz" : d));
          const tracks3dT = transposeTyped(
            tracks3d,
            [nFrames, nTracks3d, nNodes3d, 3],
            axes4d,
            Float64Array,
          );
          writeTypedDataset(
            f,
            "tracks_3d",
            tracks3dT.data,
            tracks3dT.shape,
            "<d",
            { dims: dims4d3d },
          );

          const occ3dT = transposeTyped(
            occ3d,
            [nFrames, nTracks3d],
            axesOccupancy,
            Uint8Array,
          );
          writeTypedDataset(
            f,
            "track_occupancy_3d",
            occ3dT.data,
            occ3dT.shape,
            "<B",
            { dims: dimsOccupancy },
          );

          if (includeScores) {
            const ps3dT = transposeTyped(
              ps3d,
              [nFrames, nTracks3d, nNodes3d],
              axes3d,
              Float64Array,
            );
            writeTypedDataset(
              f,
              "point_scores_3d",
              ps3dT.data,
              ps3dT.shape,
              "<d",
              { dims: dims3d },
            );

            const is3dT = transposeTyped(
              is3d,
              [nFrames, nTracks3d],
              axes2d,
              Float64Array,
            );
            writeTypedDataset(
              f,
              "instance_scores_3d",
              is3dT.data,
              is3dT.shape,
              "<d",
              { dims: dims2d },
            );
          }

          const pred3dT = transposeTyped(
            pred3d,
            [nFrames, nTracks3d],
            axes2d,
            Uint8Array,
          );
          writeTypedDataset(
            f,
            "instance_3d_is_predicted",
            pred3dT.data,
            pred3dT.shape,
            "<B",
            { dims: dims2d },
          );

          const trackNames3d: string[] = [
            ...id3dList.map((id) => id.name),
            ...Array.from(
              { length: maxUnidentified },
              (_, i) => `track_3d_${i}`,
            ),
          ];
          const identityInds3d = new Int32Array(nTracks3d).fill(-1);
          id3dList.forEach((id, i) => {
            identityInds3d[i] = identityToIdx.get(id) ?? -1;
          });
          writeStringDataset(f, "track_names_3d", trackNames3d);
          writeTypedDataset(
            f,
            "identity_inds_3d",
            identityInds3d,
            [nTracks3d],
            "<i",
            { compress: false },
          );
        }
      }
    }

    // --- Embeddings (`/embeddings/`, opt-in via `saveEmbeddingVectors: true`). ---
    if (saveEmbeddingVectors) {
      const collectEmbeddings = (
        getter: (det: {
          identityEmbedding?: Embedding | null;
          categoryEmbedding?: Embedding | null;
        }) => Embedding | null | undefined,
        label: string,
      ) => {
        const vectors: number[][] = [];
        const ownerTypes: number[] = [];
        const ownerFrames: number[] = [];
        const ownerIdxs: number[] = [];
        let dim = -1;

        const add = (
          ownerType: number,
          ownerFrame: number,
          ownerIdx: number,
          emb: Embedding | null | undefined,
        ): void => {
          if (!emb) return;
          if (dim === -1) dim = emb.vector.length;
          if (emb.vector.length !== dim) {
            throw new Error(
              `All ${label} embedding vectors must share one dimension; ` +
                `got ${emb.vector.length} and ${dim}.`,
            );
          }
          vectors.push(emb.vector);
          ownerTypes.push(ownerType);
          ownerFrames.push(ownerFrame);
          ownerIdxs.push(ownerIdx);
        };

        if (pose) {
          for (let frameI = 0; frameI < pose.nFrames; frameI++) {
            const fIdx = pose.firstFrame + frameI;
            for (let t = 0; t < pose.nTracks; t++) {
              const inst = pose.slottedInstances[frameI * pose.nTracks + t];
              if (inst) add(OWNER_INSTANCE, fIdx, t, getter(inst));
            }
          }
        }
        for (let i = 0; i < centroids.length; i++) {
          add(OWNER_CENTROID, -1, i, getter(centroids[i].det));
        }
        for (let i = 0; i < masks.length; i++) {
          add(OWNER_MASK, -1, i, getter(masks[i].det));
        }
        for (let i = 0; i < bboxes.length; i++) {
          add(OWNER_BBOX, -1, i, getter(bboxes[i].det));
        }
        for (let i = 0; i < rois.length; i++) {
          add(OWNER_ROI, -1, i, getter(rois[i].det));
        }

        return { vectors, ownerTypes, ownerFrames, ownerIdxs, dim };
      };

      const idEmb = collectEmbeddings((d) => d.identityEmbedding, "identity");
      const catEmb = collectEmbeddings((d) => d.categoryEmbedding, "category");

      const writeEmbSet = (
        prefix: "identity" | "category",
        data: ReturnType<typeof collectEmbeddings>,
      ): void => {
        const m = data.vectors.length;
        if (m === 0) return;
        ensureGroup(f, "embeddings");
        const flat = new Float64Array(m * data.dim);
        for (let i = 0; i < m; i++) {
          const row = data.vectors[i];
          const base = i * data.dim;
          for (let j = 0; j < data.dim; j++) flat[base + j] = row[j];
        }
        writeTypedDataset(
          f,
          `embeddings/${prefix}_vectors`,
          flat,
          [m, data.dim],
          "<d",
        );
        writeTypedDataset(
          f,
          `embeddings/${prefix}_owner_type`,
          Uint8Array.from(data.ownerTypes),
          [m],
          "<B",
          { compress: false },
        );
        writeTypedDataset(
          f,
          `embeddings/${prefix}_owner_frame`,
          Int32Array.from(data.ownerFrames),
          [m],
          "<i",
          { compress: false },
        );
        writeTypedDataset(
          f,
          `embeddings/${prefix}_owner_idx`,
          Int32Array.from(data.ownerIdxs),
          [m],
          "<i",
          { compress: false },
        );
      };

      writeEmbSet("identity", idEmb);
      writeEmbSet("category", catEmb);
    }

    // --- Scalar metadata datasets (always written). ---
    f.create_dataset({
      name: "labels_path",
      data: options?.labelsPath
        ? maskCredentialsDeep(String(options.labelsPath))
        : "",
    });
    f.create_dataset({
      name: "video_path",
      data: maskCredentialsDeep(videoFilenameString(video)),
    });
    f.create_dataset({
      name: "video_ind",
      data: Int32Array.from([video ? labels.videos.indexOf(video) : -1]),
      shape: [],
      dtype: "<i",
    });
    f.create_dataset({
      name: "provenance",
      data: JSON.stringify(maskCredentialsDeep(labels.provenance ?? {})),
    });
    f.create_dataset({
      name: "first_frame",
      data: Int32Array.from([firstFrame]),
      shape: [],
      dtype: "<i",
    });

    // --- File-level attributes (root). Always written for format identification. ---
    setRootAttr(f, "preset", presetName);
    setRootAttr(f, "format", "analysis");
    setRootAttr(f, "sleap_io_version", version);

    if (saveMetadata) {
      if (skeleton) {
        const symmetries = skeleton.symmetryNames;
        setRootAttr(f, "skeleton_name", skeleton.name ?? "");
        setRootAttr(f, "skeleton_symmetries", JSON.stringify(symmetries));
      }
      setRootAttr(
        f,
        "video_backend_metadata",
        JSON.stringify(maskCredentialsDeep(video?.backendMetadata ?? {})),
      );
    }
  } finally {
    f.close();
  }

  const fsModule = getH5FileSystem(module);
  const bytes = fsModule.readFile!(memPath);
  fsModule.unlink!(memPath);
  return bytes;
}

/**
 * Save a {@link Labels} object to a SLEAP Analysis HDF5 file.
 *
 * Node-only: builds the bytes via {@link writeLabelsToBytes} (an h5wasm in-memory
 * virtual FS) and writes them to disk through the Node filesystem ops registered
 * by `h5-node.ts`.
 *
 * @param labels - Labels to export.
 * @param filename - Output file path.
 * @param options - Export options (see {@link WriteLabelsOptions}).
 */
export async function writeLabels(
  labels: Labels,
  filename: string,
  options?: WriteLabelsOptions,
): Promise<void> {
  const bytes = await writeLabelsToBytes(labels, options);
  // Write to disk via the registered Node file writer (Node-only). Routing
  // through the provider keeps this module free of Node-only imports.
  await nodeWriteFile(filename, bytes);
}
