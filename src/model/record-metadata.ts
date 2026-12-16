/**
 * Per-record metadata: a dictionary of scalar values on an instance, a labeled
 * frame or a bounding box.
 *
 * SLP format 3.0 (Python sleap-io 0.10) stores each key as a column of its
 * table (`/instances/metadata/<key>`, `/frames/metadata/<key>`,
 * `/bboxes/metadata/<key>`). The 2.x layout has no place for it, so a save
 * with `slpVersion: "auto"` writes format 3.0 when there is any.
 */

/** A metadata value: one of the kinds format 3.0 can store. */
export type RecordMetadataValue = boolean | number | string;

/** The metadata of one record. */
export type RecordMetadata = Record<string, RecordMetadataValue>;

/** The kind of a metadata column on disk. */
export type MetadataKind = "bool" | "int" | "float" | "str";

/**
 * One metadata key of a table, as read: one value per record, and which
 * records hold the key (`null` when every record does).
 */
export interface MetadataColumn {
  kind: MetadataKind;
  values: ArrayLike<unknown>;
  present: ArrayLike<unknown> | null;
}

/** The metadata keys of one table, by key. */
export type MetadataColumns = Record<string, MetadataColumn>;

/** One value of a column as the model holds it. */
function metadataValue(kind: MetadataKind, raw: unknown): RecordMetadataValue {
  switch (kind) {
    case "bool":
      return Boolean(Number(raw));
    case "int":
    case "float":
      return Number(raw);
    default:
      return raw instanceof Uint8Array
        ? new TextDecoder().decode(raw).replace(/\0+$/, "")
        : String(raw ?? "");
  }
}

/**
 * The metadata of record `row` of a table: the keys that record holds.
 * Returns a fresh object each call.
 */
export function metadataRecord(
  columns: MetadataColumns | null | undefined,
  row: number,
): RecordMetadata {
  const out: RecordMetadata = {};
  if (!columns) return out;
  for (const key of Object.keys(columns)) {
    const { kind, values, present } = columns[key];
    if (present && !Number(present[row])) continue;
    out[key] = metadataValue(kind, values[row]);
  }
  return out;
}

/** The keys of `columns`, sorted. */
export function metadataKeys(
  columns: MetadataColumns | null | undefined,
): string[] {
  return columns ? Object.keys(columns).sort() : [];
}

/** The keys held by any of `records`, sorted. */
export function metadataKeysOf(
  records: Iterable<{ metadata?: RecordMetadata | null }>,
): string[] {
  const keys = new Set<string>();
  for (const record of records) {
    for (const key of Object.keys(record.metadata ?? {})) keys.add(key);
  }
  return [...keys].sort();
}

// ---- Per-point metadata ------------------------------------------------------

/**
 * One per-point metadata column of an instance: one value per point, in the
 * order of the instance's points (its skeleton's nodes).
 *
 * - A `Float64Array` holds a `float` column; NaN marks a point without a value.
 * - An array holds `boolean`, `number` or `string` values, with `null` (or
 *   `undefined`, or NaN) for points without a value. Whole numbers are `int`
 *   and other numbers `float`; `int` and `float` mix as `float`.
 *
 * The readers give a `float` column as a `Float64Array`, so it is written back
 * as `float` even when its values are whole numbers.
 */
export type PointMetadataValues =
  | Float64Array
  | ReadonlyArray<boolean | number | string | null | undefined>;

/**
 * The per-point metadata of an instance, by key (Python sleap-io's
 * `Instance.point_metadata`). SLP format 3.0 stores each key as a column of
 * `/points/metadata/<key>` (user instances) or `/pred_points/metadata/<key>`
 * (predicted instances). The 2.x layout has no place for it, so a save with
 * `slpVersion: "auto"` writes format 3.0 when there is any.
 *
 * Keys follow the rules of {@link RecordMetadata}. Each column has one value
 * per point.
 */
export type PointMetadata = Record<string, PointMetadataValues>;

/** The point tables that hold per-point metadata. */
export const POINT_METADATA_TABLES = ["points", "pred_points"] as const;

/** A point table that holds per-point metadata. */
export type PointMetadataTable = (typeof POINT_METADATA_TABLES)[number];

/** Whether a per-point value is missing: null, undefined or NaN. */
export function isMissingPointValue(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (typeof value === "number" && Number.isNaN(value))
  );
}

/** The kind of a present metadata value, or `null` for an unsupported one. */
function presentValueKind(value: unknown): MetadataKind | null {
  switch (typeof value) {
    case "boolean":
      return "bool";
    case "string":
      return "str";
    case "bigint":
      return "int";
    case "number":
      return Number.isInteger(value) ? "int" : "float";
    default:
      return null;
  }
}

/** Combine two kinds of one key, or `null` when they do not mix. */
export function mixMetadataKinds(
  a: MetadataKind | undefined,
  b: MetadataKind,
): MetadataKind | null {
  if (a === undefined || a === b) return b;
  if ((a === "int" || a === "float") && (b === "int" || b === "float")) {
    return "float";
  }
  return null;
}

/**
 * The kind of one per-point column: `"float"` for a `Float64Array` holding a
 * value, otherwise the kind of its present values. `null` when no point has a
 * value.
 *
 * @throws {TypeError} If the column is not an array, holds an unsupported
 *   value or mixes kinds (other than `int` with `float`).
 */
export function pointMetadataKind(
  values: PointMetadataValues,
  key: string,
): MetadataKind | null {
  if (values instanceof Float64Array) {
    return values.some((v) => !Number.isNaN(v)) ? "float" : null;
  }
  if (!Array.isArray(values)) {
    throw new TypeError(
      `The point metadata "${key}" must be an array or Float64Array with one ` +
        "value per point.",
    );
  }
  let kind: MetadataKind | undefined;
  for (const value of values) {
    if (isMissingPointValue(value)) continue;
    const k = presentValueKind(value);
    if (k === null) {
      throw new TypeError(
        `The point metadata "${key}" holds a ${typeof value}; values must be ` +
          "boolean, number, string or null.",
      );
    }
    const mixed = mixMetadataKinds(kind, k);
    if (mixed === null) {
      throw new TypeError(
        `The point metadata "${key}" holds values of different kinds ` +
          `(${kind} and ${k}); every point must hold one kind ` +
          "(bool, int, float or str) per key.",
      );
    }
    kind = mixed;
  }
  return kind ?? null;
}

/**
 * Check per-point metadata against an instance's point count and kinds.
 *
 * @throws {RangeError} If a column does not have one value per point.
 * @throws {TypeError} See {@link pointMetadataKind}.
 */
export function checkPointMetadata(
  metadata: PointMetadata,
  nPoints: number,
): void {
  for (const [key, values] of Object.entries(metadata)) {
    pointMetadataKind(values, key);
    if (values.length !== nPoints) {
      throw new RangeError(
        `The point metadata "${key}" has ${values.length} value(s), but the ` +
          `instance has ${nPoints} point(s).`,
      );
    }
  }
}

/** A copy of per-point metadata whose columns are new arrays. */
export function copyPointMetadata(
  metadata: PointMetadata | null | undefined,
): PointMetadata {
  const out: PointMetadata = {};
  for (const [key, values] of Object.entries(metadata ?? {})) {
    out[key] = values instanceof Float64Array ? values.slice() : [...values];
  }
  return out;
}

/**
 * The per-point metadata of the point rows `[start, end)` of a table's
 * metadata columns (one instance's points), as Python sleap-io reads it: a
 * key no point of the range holds is left out; a `float` key is a
 * `Float64Array` with NaN where a point lacks it; other keys are arrays, with
 * `null` where a point lacks the key.
 */
export function pointMetadataOf(
  columns: MetadataColumns | null | undefined,
  start: number,
  end: number,
): PointMetadata {
  const out: PointMetadata = {};
  const n = end - start;
  if (!columns || n <= 0) return out;
  for (const key of Object.keys(columns)) {
    const { kind, values, present } = columns[key];
    const has = (i: number): boolean =>
      present === null || Boolean(Number(present[start + i]));
    if (kind === "float") {
      const column = new Float64Array(n);
      let any = false;
      for (let i = 0; i < n; i++) {
        column[i] = has(i) ? Number(values[start + i]) : Number.NaN;
        if (!Number.isNaN(column[i])) any = true;
      }
      if (any) out[key] = column;
      continue;
    }
    const column = new Array<boolean | number | string | null>(n);
    let any = false;
    for (let i = 0; i < n; i++) {
      if (has(i)) {
        column[i] = metadataValue(kind, values[start + i]);
        any = true;
      } else {
        column[i] = null;
      }
    }
    if (any) out[key] = column;
  }
  return out;
}

/**
 * Per-point metadata moved to another order of points: point `i` of the
 * result takes the value of point `sourceIndex[i]`, or none for `-1`. A key
 * with no value left is dropped (Python sleap-io's `remap_point_metadata`).
 */
export function remapPointMetadata(
  metadata: PointMetadata | null | undefined,
  sourceIndex: readonly number[],
): PointMetadata {
  const out: PointMetadata = {};
  for (const [key, values] of Object.entries(metadata ?? {})) {
    if (values instanceof Float64Array) {
      const column = Float64Array.from(sourceIndex, (j) =>
        j >= 0 && j < values.length ? values[j] : Number.NaN,
      );
      if (column.some((v) => !Number.isNaN(v))) out[key] = column;
      continue;
    }
    const column = sourceIndex.map((j) =>
      j >= 0 && j < values.length && !isMissingPointValue(values[j])
        ? (values[j] as boolean | number | string)
        : null,
    );
    if (column.some((v) => v !== null)) out[key] = column;
  }
  return out;
}

/** The point metadata keys held by any of `instances`, sorted. */
export function pointMetadataKeysOf(
  instances: Iterable<{ pointMetadata?: PointMetadata | null }>,
): string[] {
  const keys = new Set<string>();
  for (const instance of instances) {
    for (const [key, values] of Object.entries(instance.pointMetadata ?? {})) {
      if (pointMetadataKind(values, key) !== null) keys.add(key);
    }
  }
  return [...keys].sort();
}
