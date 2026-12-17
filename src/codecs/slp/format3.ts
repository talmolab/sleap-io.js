/**
 * Opening SLP format 3.0 files: what the caller wants a save to do with them.
 *
 * Format 3.0 (Python sleap-io 0.10) can store what the 2.x layout cannot:
 * points marked as not labelled, metadata on points, instances, frames and
 * bounding boxes, and columns added by newer writers. sleap-io.js reads and
 * writes both layouts, and a save writes the 2.x layout unless the labels
 * need format 3.0 (see `slpVersion` on the writers). Every reader takes a
 * `format3` option that says what a later save may do with a 3.0 file:
 *
 * - `format3: "keep"`, or no option: load it editable; a save keeps format
 *   3.0 (the labels and their records are marked `access: "keep"`). Without
 *   the option, a file holding what this version does not read (its
 *   summary's `unreadTables`) throws as `"ask"` does, since any save would
 *   drop that.
 * - `format3: "view"` loads everything and marks the labels view-only; every
 *   writer refuses them with {@link SlpViewOnlyError}.
 * - `format3: "edit"` loads the same and lets writers save the 2.x layout,
 *   dropping what it cannot store: unlabelled points become hidden points with
 *   no location, and metadata and unknown columns are not written.
 * - `format3: "ask"` throws {@link SlpFormat3ChoiceError}, whose `summary` says
 *   what an edit would drop, for applications that ask the user first. The
 *   lite reader's `loadSlpMetadata` returns the same summary without throwing.
 *
 * This module has no HDF5 dependency.
 */

import { isUrl, redactUrl } from "../../io/remote.js";
import {
  type MetadataColumn,
  type MetadataColumns,
  type MetadataKind,
  metadataKeys,
} from "../../model/record-metadata.js";
import { SlpFormatError, SlpTableError } from "./format-check.js";

/**
 * What a caller chose to do with a format 3.0 file (see the module docs), as
 * the labels and their records carry it: `"keep"` (saves keep format 3.0),
 * `"view"` (never saved) or `"edit"` (saved in the 2.x layout).
 */
export type Format3Access = "view" | "edit" | "keep";

/**
 * The `format3` option of every reader: a {@link Format3Access}, or `"ask"` to
 * throw {@link SlpFormat3ChoiceError} for a 3.0 file. Unset means `"keep"`,
 * or `"ask"` for a file holding what the reader does not read.
 */
export type Format3Option = Format3Access | "ask";

/**
 * Whether a 3.0 file that holds nothing the 2.x layout cannot store still asks
 * for the choice when opened with `format3: "ask"`. `true`: it does, since an
 * application asking wants to know about every 3.0 file. When `false`, such
 * files load as `"keep"` without asking.
 */
export const LOSSLESS_FORMAT3_ASKS = true;

/** What a format 3.0 file holds that the 2.x layout cannot store. */
export interface Format3Summary {
  /** The file's `format_id`. */
  formatId: number;
  /** Points with `labeled` and `visible` both false, user and predicted. */
  unlabeledPoints: number;
  /** Of {@link unlabeledPoints}, those of user instances. */
  unlabeledUserPoints: number;
  /** Of {@link unlabeledPoints}, those of predicted instances. */
  unlabeledPredictedPoints: number;
  /**
   * Metadata keys stored per table: record metadata of `instances`, `frames`
   * and `bboxes`, and per-point metadata of user points (`points`) and
   * predicted points (`pred_points`).
   */
  metadataKeys: Record<MetadataTableName, string[]>;
  /** Columns this version does not know, as paths like `points/foo`. */
  unknownColumns: string[];
  /**
   * Members of the file this version does not read at all, as paths: other
   * tables (for example `events` and `event_types`), and members of groups it
   * reads in part (for example `session_data/future_member`). See
   * {@link unreadMembers}.
   */
  unreadTables: string[];
  /** True when an edit would drop nothing (all of the above are empty). */
  lossless: boolean;
}

/** Where a set of labels came from, for files in format 3.0. */
export interface SlpSourceFormat {
  /** The file's `format_id`. */
  formatId: number;
  /** The caller's choice at open time. */
  access: Format3Access;
  /** What the file holds that the 2.x layout cannot store. */
  summary: Format3Summary;
  /** Path or name of the file, with URL credentials masked. */
  labelsPath: string;
  /**
   * The kind of each metadata key read, per table, so a save writes it back
   * as the kind it was read (a float key whose values are whole numbers stays
   * float). Absent for files without metadata.
   */
  metadataKinds?: MetadataKindsByTable;
}

/**
 * The tables of a format 3.0 file that hold metadata columns
 * (`<table>/metadata/<key>`): record metadata of instances, frames and
 * bounding boxes, and per-point metadata of user and predicted points.
 */
export const METADATA_TABLE_NAMES = [
  "instances",
  "frames",
  "bboxes",
  "points",
  "pred_points",
] as const;

/** A table that holds metadata columns (see {@link METADATA_TABLE_NAMES}). */
export type MetadataTableName = (typeof METADATA_TABLE_NAMES)[number];

/** The kind of each metadata key, per table. */
export type MetadataKindsByTable = Record<
  MetadataTableName,
  Record<string, MetadataKind>
>;

/** What a table's metadata is called in messages. */
const METADATA_TABLE_WORDS: Record<MetadataTableName, string> = {
  instances: "instance",
  frames: "frame",
  bboxes: "bounding box",
  points: "point",
  pred_points: "predicted point",
};

/** `3` → `"3.0"`, so messages name formats the usual way. */
function formatLabel(formatId: number): string {
  return Number.isInteger(formatId) ? formatId.toFixed(1) : String(formatId);
}

/** Mask URL credentials, as every SLP error does. */
function safePath(source: string): string {
  return isUrl(source) ? redactUrl(source) : source;
}

/** The list of what an edit would drop, as words; empty when lossless. */
export function describeDrops(summary: Format3Summary): string[] {
  const drops: string[] = [];
  if (summary.unlabeledPoints > 0) {
    drops.push(
      `${summary.unlabeledPoints} unlabelled point(s) (saved as hidden ` +
        "points with no location)",
    );
  }
  for (const table of METADATA_TABLE_NAMES) {
    const keys = summary.metadataKeys[table];
    if (keys.length > 0) {
      drops.push(
        `${METADATA_TABLE_WORDS[table]} metadata (${keys.join(", ")})`,
      );
    }
  }
  if (summary.unknownColumns.length > 0) {
    drops.push(`unknown columns (${summary.unknownColumns.join(", ")})`);
  }
  if (summary.unreadTables.length > 0) {
    drops.push(
      `what this version does not read (${summary.unreadTables.join(", ")})`,
    );
  }
  return drops;
}

/**
 * Thrown by every reader for a file in SLP format 3.0 opened with
 * `format3: "ask"`. `summary` says what the file holds that the 2.x layout
 * cannot store, so what a save with `format3: "edit"` would drop.
 */
export class SlpFormat3ChoiceError extends SlpFormatError {
  readonly summary: Format3Summary;

  constructor(labelsPath: string, summary: Format3Summary) {
    const path = safePath(labelsPath);
    const drops = describeDrops(summary);
    const unread = summary.unreadTables;
    super({
      message:
        `The SLEAP labels file '${path}' is in SLP format ` +
        `${formatLabel(summary.formatId)}, which SLEAP and sleap-io < 0.10 ` +
        "cannot open." +
        (unread.length > 0
          ? ` It holds what this version does not read (${unread.join(", ")}), ` +
            "which a save in either layout would drop, so it is not opened " +
            "without the format3 option."
          : "") +
        " Saving it in the 2.x layout would " +
        (drops.length > 0 ? `drop ${drops.join("; ")}.` : "drop nothing.") +
        ' Open it with the option format3: "keep" to save it in format ' +
        `${formatLabel(summary.formatId)}, format3: "view" to load it ` +
        'read-only, or format3: "edit" to save it in the 2.x layout.',
      labelsPath: path,
      formatId: summary.formatId,
    });
    this.name = "SlpFormat3ChoiceError";
    this.summary = summary;
  }
}

/**
 * Thrown by every SLP writer, before it touches its target, for labels loaded from
 * a format 3.0 file with `format3: "view"`.
 */
export class SlpViewOnlyError extends Error {
  readonly sourceFormat: SlpSourceFormat;

  constructor(sourceFormat: SlpSourceFormat) {
    super(
      `These labels were loaded from '${sourceFormat.labelsPath}' (SLP format ` +
        `${formatLabel(sourceFormat.formatId)}) for viewing only ` +
        '(format3: "view"), so they cannot be saved. Load the file without ' +
        'format3 (or with format3: "keep") to save it in format ' +
        `${formatLabel(sourceFormat.formatId)}, or with format3: "edit" to ` +
        "save it in the 2.x layout" +
        (() => {
          const drops = describeDrops(sourceFormat.summary);
          return drops.length > 0 ? `, which drops ${drops.join("; ")}` : "";
        })() +
        ".",
    );
    this.name = "SlpViewOnlyError";
    this.sourceFormat = sourceFormat;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** A deeply frozen copy of a summary. */
function freezeSummary(summary: Format3Summary): Format3Summary {
  return Object.freeze({
    ...summary,
    metadataKeys: Object.freeze(
      Object.fromEntries(
        METADATA_TABLE_NAMES.map((table) => [
          table,
          Object.freeze([...summary.metadataKeys[table]]),
        ]),
      ),
    ) as Format3Summary["metadataKeys"],
    unknownColumns: Object.freeze([
      ...summary.unknownColumns,
    ]) as unknown as string[],
    unreadTables: Object.freeze([
      ...summary.unreadTables,
    ]) as unknown as string[],
  });
}

/**
 * Top-level members of an SLP file that this version reads, in some layout
 * (Python sleap-io's `_KNOWN_TOPLEVEL_HDF5_NAMES` without the event tables,
 * plus sleap-io.js's own `identities_json`). Per-video groups (`video0`, ...)
 * are read too.
 */
const READ_TOP_LEVEL: ReadonlySet<string> = new Set([
  "metadata",
  "skeletons_json",
  "videos_json",
  "tracks_json",
  "suggestions_json",
  "sessions_json",
  "session_data",
  "identity",
  "identities_json",
  "embeddings",
  "categories",
  "frames",
  "instances",
  "points",
  "pred_points",
  "negative_frames",
  "video_crops",
  "bboxes",
  "centroids",
  "rois",
  "roi_wkb",
  "roi_categories",
  "roi_names",
  "roi_sources",
  "masks",
  "mask_rle",
  "mask_categories",
  "mask_names",
  "mask_sources",
  "mask_score_map_index",
  "mask_score_maps",
  "label_images",
  "label_image_objects",
  "label_image_data",
  "label_image_sources",
  "label_image_obj_categories",
  "label_image_obj_names",
  "label_image_score_map_index",
  "label_image_score_maps",
  "preview",
]);

/** The members of the groups this version reads that it reads. */
const READ_GROUP_MEMBERS: Readonly<Record<string, ReadonlySet<string>>> = {
  identity: new Set(["name", "meta_owner", "meta_key", "meta_val", "links"]),
  categories: new Set(["name", "meta_owner", "meta_key", "meta_val", "links"]),
  embeddings: new Set([
    "vectors",
    "owner_type",
    "owner_id",
    "category_vectors",
    "category_owner_type",
    "category_owner_id",
  ]),
  session_data: new Set([
    "frame_groups",
    "instance_groups",
    "instance_group_members",
    "points_3d",
    "pred_points_3d",
    "frame_group_meta",
    "instance_group_meta",
  ]),
};

/** The groups whose members {@link unreadMembers} checks. */
export const PARTLY_READ_GROUPS: readonly string[] =
  Object.keys(READ_GROUP_MEMBERS);

/**
 * What a file holds that this version does not read at all, as paths: its
 * top-level members other than those it reads (for example `events` and
 * `event_types`, or a table added by a newer writer), and members of the
 * groups in {@link PARTLY_READ_GROUPS} other than those it reads.
 * `provenance_json` counts only when `/metadata`'s `json` attribute holds no
 * copy of the provenance (Python mirrors it there when it fits).
 *
 * @param root The file's top-level member names.
 * @param groups The member names of each group in {@link PARTLY_READ_GROUPS}
 *   that the file has.
 * @param provenanceInMetadata Whether `/metadata`'s `json` holds provenance.
 */
export function unreadMembers(options: {
  root: readonly string[];
  groups: Readonly<Record<string, readonly string[]>>;
  provenanceInMetadata: boolean;
}): string[] {
  const out: string[] = [];
  for (const name of options.root) {
    if (READ_TOP_LEVEL.has(name) || /^video\d+$/.test(name)) continue;
    if (name === "provenance_json" && options.provenanceInMetadata) continue;
    out.push(name);
  }
  for (const [group, members] of Object.entries(options.groups)) {
    const read = READ_GROUP_MEMBERS[group];
    if (!read) continue;
    for (const name of members) {
      if (!read.has(name)) out.push(`${group}/${name}`);
    }
  }
  return out.sort();
}

/** Build the summary of a 3.0 file from what the readers gathered. */
export function buildFormat3Summary(options: {
  formatId: number;
  unlabeledUserPoints: number;
  unlabeledPredictedPoints: number;
  metadataKeys: Record<MetadataTableName, string[]>;
  unknownColumns: string[];
  unreadTables?: string[];
}): Format3Summary {
  const unlabeledPoints =
    options.unlabeledUserPoints + options.unlabeledPredictedPoints;
  const metadataKeys = Object.fromEntries(
    METADATA_TABLE_NAMES.map((table) => [
      table,
      [...options.metadataKeys[table]].sort(),
    ]),
  ) as Record<MetadataTableName, string[]>;
  return {
    formatId: options.formatId,
    unlabeledPoints,
    unlabeledUserPoints: options.unlabeledUserPoints,
    unlabeledPredictedPoints: options.unlabeledPredictedPoints,
    metadataKeys,
    unknownColumns: [...options.unknownColumns].sort(),
    unreadTables: [...(options.unreadTables ?? [])].sort(),
    lossless:
      unlabeledPoints === 0 &&
      METADATA_TABLE_NAMES.every((t) => metadataKeys[t].length === 0) &&
      options.unknownColumns.length === 0 &&
      (options.unreadTables ?? []).length === 0,
  };
}

/**
 * Apply the caller's `format3` option to a 3.0 file, once its summary is known
 * and before frames are built: `"keep"` loads it to be saved in format 3.0,
 * `"view"` and `"edit"` as chosen, and `"ask"` throws. Unset means `"keep"`
 * when the reader reads everything in the file, and `"ask"` when the summary
 * lists what it does not read (`unreadTables`), which any save would drop.
 *
 * @returns The labels' source format, to set on `labels.sourceFormat`.
 * @throws {SlpFormat3ChoiceError} For `"ask"` (unless the file is lossless and
 *   {@link LOSSLESS_FORMAT3_ASKS} is `false`), and for no option when the
 *   file holds what the reader does not read.
 */
export function chooseFormat3Access(
  labelsPath: string,
  summary: Format3Summary,
  choice: Format3Option | undefined,
  metadataKinds?: MetadataKindsByTable,
): SlpSourceFormat {
  checkFormat3Option(choice);
  let access: Format3Access;
  if (choice === undefined && summary.unreadTables.length > 0) {
    // A save would drop what is not read: the caller chooses.
    throw new SlpFormat3ChoiceError(labelsPath, summary);
  }
  if (choice === "ask") {
    if (!(summary.lossless && !LOSSLESS_FORMAT3_ASKS)) {
      throw new SlpFormat3ChoiceError(labelsPath, summary);
    }
    access = "keep";
  } else {
    access = choice ?? "keep";
  }
  // Shared by the labels and every record's mark, so frozen: the choice is
  // changed with setSourceAccess, never by mutating this object.
  const kinds =
    metadataKinds &&
    METADATA_TABLE_NAMES.some(
      (t) => Object.keys(metadataKinds[t] ?? {}).length > 0,
    )
      ? (Object.freeze(
          Object.fromEntries(
            METADATA_TABLE_NAMES.map((t) => [
              t,
              Object.freeze({ ...(metadataKinds[t] ?? {}) }),
            ]),
          ),
        ) as MetadataKindsByTable)
      : undefined;
  return Object.freeze({
    formatId: summary.formatId,
    access,
    summary: freezeSummary(summary),
    labelsPath: safePath(labelsPath),
    ...(kinds ? { metadataKinds: kinds } : {}),
  });
}

/**
 * Refuse a `format3` option that is not `"keep"`, `"view"`, `"edit"` or
 * `"ask"` (nor unset).
 *
 * @throws {TypeError}
 */
export function checkFormat3Option(choice: unknown): void {
  if (
    choice !== undefined &&
    choice !== "keep" &&
    choice !== "view" &&
    choice !== "edit" &&
    choice !== "ask"
  ) {
    throw new TypeError(
      'format3 must be "keep", "view", "edit" or "ask", got ' +
        `${JSON.stringify(choice)}.`,
    );
  }
}

/** Whether a file's `format_id` is in the 3.x range this version reads. */
export function isFormat3(formatId: number): boolean {
  return formatId >= 3.0;
}

/**
 * The kind of a metadata `values` dataset from its HDF5 type, as h5wasm (and
 * the streaming worker) describe it in `dataset.metadata`, or `null` for a
 * dataset readers ignore (not 1-D, or not bool, integer, float or string).
 * h5py stores bool as an enum of int8 with the members FALSE and TRUE; h5wasm
 * cannot write that type, so this library writes a boolean key as `uint8`
 * with the attribute `kind` set to `"bool"` (`kindAttr`).
 */
export function metadataKindFromH5(
  meta:
    | {
        type?: number;
        shape?: number[] | null;
        enum_type?: { members?: Record<string, unknown> } | null;
      }
    | null
    | undefined,
  kindAttr?: unknown,
): MetadataKind | null {
  if (!meta || !Array.isArray(meta.shape) || meta.shape.length !== 1) {
    return null;
  }
  switch (meta.type) {
    case 0:
      return kindAttrValue(kindAttr) === "bool" ? "bool" : "int";
    case 1:
      return "float";
    case 3:
      return "str";
    case 8: {
      // h5py's bool; any other enum has an integer base, which Python reads
      // as integers.
      const names = Object.keys(meta.enum_type?.members ?? {}).sort();
      return names.length === 2 && names[0] === "FALSE" && names[1] === "TRUE"
        ? "bool"
        : "int";
    }
    default:
      return null;
  }
}

/** The text of a `kind` attribute as h5wasm or the worker hand it over. */
function kindAttrValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.replace(/\0+$/, "");
  if (value instanceof Uint8Array) {
    return new TextDecoder().decode(value).replace(/\0+$/, "");
  }
  if (typeof value === "object" && "value" in (value as object)) {
    return kindAttrValue((value as { value: unknown }).value);
  }
  return null;
}

/**
 * Check a table's metadata columns have one row per record, as Python sleap-io
 * does.
 *
 * @throws {SlpTableError} Naming the table and key.
 */
export function checkMetadataColumns(
  table: string,
  columns: MetadataColumns,
  rows: number,
  labelsPath: string,
): void {
  for (const [key, column] of Object.entries(columns)) {
    if (
      column.values.length !== rows ||
      (column.present !== null && column.present.length !== rows)
    ) {
      throw new SlpTableError(
        labelsPath,
        `has /${table}/metadata/${key} without one row per record (${rows}).`,
        3,
      );
    }
  }
}

/**
 * Turn one metadata member as read into a column, or `null` when readers
 * ignore it.
 */
export function metadataColumn(
  kind: MetadataKind | null,
  values: unknown,
  present: unknown,
): MetadataColumn | null {
  if (kind === null || values === null || values === undefined) return null;
  if (typeof values !== "object" || !("length" in (values as object))) {
    return null;
  }
  return {
    kind,
    values: values as ArrayLike<unknown>,
    present:
      present === null || present === undefined
        ? null
        : (present as ArrayLike<unknown>),
  };
}

/** The kind of each key of `columns`. */
export function metadataKindsOf(
  columns: MetadataColumns | null | undefined,
): Record<string, MetadataKind> {
  const out: Record<string, MetadataKind> = {};
  for (const [key, column] of Object.entries(columns ?? {})) {
    out[key] = column.kind;
  }
  return out;
}

/** The metadata columns a reader read, by table (absent tables have none). */
export type MetadataColumnsByTable = Partial<
  Record<MetadataTableName, MetadataColumns | null>
>;

/** The keys of each table's metadata columns, for the summary. */
export function metadataKeysByTable(
  columns: MetadataColumnsByTable,
): Record<MetadataTableName, string[]> {
  return Object.fromEntries(
    METADATA_TABLE_NAMES.map((t) => [t, metadataKeys(columns[t])]),
  ) as Record<MetadataTableName, string[]>;
}

/** The kinds of each table's metadata columns (see `SlpSourceFormat`). */
export function metadataKindsByTable(
  columns: MetadataColumnsByTable,
): MetadataKindsByTable {
  return Object.fromEntries(
    METADATA_TABLE_NAMES.map((t) => [t, metadataKindsOf(columns[t])]),
  ) as MetadataKindsByTable;
}

export { metadataKeys };
