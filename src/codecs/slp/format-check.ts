/**
 * Refuse SLP files this version of sleap-io.js cannot read.
 *
 * Every reader (in memory, lazy, streaming, lite) calls {@link checkSlpFormat}
 * right after it has the `/metadata` attributes and before it reads anything
 * else. Without the check, a file in a newer layout loads with no error and no
 * poses (issue #278), because the readers get nothing back when they ask a
 * group of column datasets for a compound table.
 *
 * Mirrors `_check_format_id` in Python sleap-io (`sleap_io/io/slp.py`). This
 * module has no HDF5 dependency, so the lite (jsfive) reader shares it.
 */

import { isUrl, redactUrl } from "../../io/remote.js";

/**
 * The first `format_id` this version of sleap-io.js cannot read. Formats 1.x
 * and 2.x store the pose tables as compound datasets. Format 3.0 (Python
 * sleap-io 0.10) stores them as groups with one dataset per column, which the
 * readers handle through `columnar.ts`.
 */
export const SLP_FORMAT_ID_LIMIT = 4.0;

/**
 * Features that a file may list in the `required_features` attribute of
 * `/metadata` and that this version of sleap-io.js understands. A file that
 * requires anything else is refused, because reading it without understanding
 * the feature could misread it without any sign.
 */
export const SLP_SUPPORTED_FEATURES: ReadonlySet<string> = new Set<string>([
  // The skeletons are stored in the `/skeletons_json` dataset, not in the
  // `/metadata` JSON.
  "skeletons_json",
]);

/**
 * Thrown when an SLP file is in a format this version of sleap-io.js cannot
 * read: its `format_id` is at or above {@link SLP_FORMAT_ID_LIMIT}, or its
 * `required_features` attribute lists a feature that is not in
 * {@link SLP_SUPPORTED_FEATURES}.
 *
 * The message names the file and its format and says which tool can read it.
 * `labelsPath` is the file's path or name, with URL credentials masked.
 * `formatId` is the file's `format_id` (`null` when the file has none);
 * `unsupportedFeatures` lists the required features this version doesn't know
 * (empty when the format number alone caused the refusal).
 */
export class SlpFormatError extends Error {
  readonly labelsPath: string;
  readonly formatId: number | null;
  readonly unsupportedFeatures: string[];

  constructor(options: {
    message: string;
    labelsPath: string;
    formatId: number | null;
    unsupportedFeatures?: string[];
  }) {
    super(options.message);
    this.name = "SlpFormatError";
    this.labelsPath = options.labelsPath;
    this.formatId = options.formatId;
    this.unsupportedFeatures = options.unsupportedFeatures ?? [];
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown when a file's tables are inconsistent: a format 3.0 table without a
 * required column, columns of different lengths, ranges that do not fit, or
 * metadata without one row per record. A subclass of {@link SlpFormatError}, so
 * callers that already handle unreadable files handle these too (and `loadSlp`
 * does not retry such a file on the main thread).
 */
export class SlpTableError extends SlpFormatError {
  constructor(labelsPath: string, detail: string, formatId: number | null) {
    const path = isUrl(labelsPath) ? redactUrl(labelsPath) : labelsPath;
    super({
      message: `The SLEAP labels file '${path}' ${detail}`,
      labelsPath: path,
      formatId,
    });
    this.name = "SlpTableError";
  }
}

/**
 * Unwrap an HDF5 attribute as the backends hand it over: h5wasm and the
 * streaming worker give `{ value }`, jsfive and some test doubles give the bare
 * value.
 */
function attrValue(attr: unknown): unknown {
  if (
    attr !== null &&
    typeof attr === "object" &&
    !Array.isArray(attr) &&
    !ArrayBuffer.isView(attr) &&
    "value" in (attr as Record<string, unknown>)
  ) {
    return (attr as { value: unknown }).value;
  }
  return attr;
}

/** One feature name as text, without the NUL padding of fixed-length strings. */
function featureName(entry: unknown): string {
  const text =
    entry instanceof Uint8Array
      ? new TextDecoder().decode(entry)
      : String(entry);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: HDF5 pads fixed-length strings with NUL
  return text.replace(/\u0000+$/, "").trim();
}

/**
 * The feature names in a `required_features` attribute. Python writes an array
 * of strings; a lone string is read as one feature.
 */
function requiredFeatures(attr: unknown): string[] {
  const value = attrValue(attr);
  if (value === undefined || value === null) return [];
  const entries =
    Array.isArray(value) ||
    (ArrayBuffer.isView(value) && !(value instanceof Uint8Array))
      ? Array.from(value as ArrayLike<unknown>)
      : [value];
  return entries.map(featureName).filter((name) => name.length > 0);
}

/** `3` → `"3.0"`, `2.8` → `"2.8"`, so the message matches how formats are named. */
function formatLabel(formatId: number): string {
  return Number.isInteger(formatId) ? formatId.toFixed(1) : String(formatId);
}

/**
 * Throw {@link SlpFormatError} if the file is in a format this version of
 * sleap-io.js cannot read. Files without a `format_id` attribute pass, as
 * before.
 *
 * @param source Path, URL or name of the SLP file. It goes into the message
 *   and the error's `labelsPath`; credentials in a URL (userinfo, token query
 *   parameters) are masked first.
 * @param metadataAttrs The attributes of the file's `/metadata` group, as any
 *   of the HDF5 backends returns them.
 */
export function checkSlpFormat(
  source: string,
  metadataAttrs: Record<string, unknown> | null | undefined,
): void {
  const attrs = metadataAttrs ?? {};
  const labelsPath = isUrl(source) ? redactUrl(source) : source;

  const rawFormatId = attrValue(attrs.format_id);
  const formatId =
    rawFormatId === undefined || rawFormatId === null
      ? null
      : Number(rawFormatId);
  if (formatId !== null && formatId >= SLP_FORMAT_ID_LIMIT) {
    const readers =
      "It was written by a newer tool than this version of sleap-io.js " +
      "knows. Open it with the tool that wrote it, or upgrade sleap-io.js.";
    throw new SlpFormatError({
      message:
        `The SLEAP labels file '${labelsPath}' is in SLP format ` +
        `${formatLabel(formatId)}, which this version of sleap-io.js cannot ` +
        `read (it reads formats below ${formatLabel(SLP_FORMAT_ID_LIMIT)}). ` +
        readers,
      labelsPath,
      formatId,
    });
  }

  const unsupported = [...new Set(requiredFeatures(attrs.required_features))]
    .filter((name) => !SLP_SUPPORTED_FEATURES.has(name))
    .sort();
  if (unsupported.length > 0) {
    throw new SlpFormatError({
      message:
        `The SLEAP labels file '${labelsPath}'` +
        (formatId !== null && !Number.isNaN(formatId)
          ? ` (SLP format ${formatLabel(formatId)})`
          : "") +
        " requires SLP features that this version of sleap-io.js does not " +
        `support (${unsupported.join(", ")}). Open it with the tool that ` +
        "wrote it, such as a recent Python sleap-io, or upgrade sleap-io.js.",
      labelsPath,
      formatId,
      unsupportedFeatures: unsupported,
    });
  }
}

/** A compression filter in an HDF5 dataset's filter pipeline. */
export interface HdfFilterInfo {
  /** The HDF5 filter id (e.g. 32000 for LZF, 32001 for Blosc). */
  id: number;
  /** A readable name for the filter. */
  name: string;
}

/** Names of registered HDF5 filters that files written with h5py may use. */
const FILTER_NAMES: Record<number, string> = {
  307: "bzip2",
  32000: "LZF",
  32001: "Blosc",
  32004: "LZ4",
  32008: "Bitshuffle",
  32013: "ZFP",
  32015: "Zstandard",
  32017: "SZ",
  32026: "Blosc2",
};

/** Filters every HDF5 build has: deflate (gzip), shuffle, fletcher32, szip, n-bit, scale-offset. */
export const BUILTIN_HDF5_FILTERS: ReadonlySet<number> = new Set([
  1, 2, 3, 4, 5, 6,
]);

/** A readable name for HDF5 filter `id`, falling back to the name stored in the file. */
export function hdfFilterName(id: number, stored?: string): string {
  return FILTER_NAMES[id] ?? (stored?.trim() || `HDF5 filter ${id}`);
}

const RESAVE_HINT =
  'Re-save the file with Python sleap-io using compression="gzip" (or no ' +
  "compression) to open it here.";

/**
 * Thrown when part of an SLP file cannot be read from disk: the HDF5 library
 * reported a failed read of a dataset or an attribute. The usual cause is a
 * compression filter this version of sleap-io.js does not have (`filter` is
 * set and `filterMissing` is true; re-saving the file with Python sleap-io
 * using `compression="gzip"` fixes it). Otherwise the file is damaged or
 * truncated, or a remote read failed.
 *
 * A subclass of {@link SlpFormatError}: the tables are not inconsistent (it is
 * not an `SlpTableError`), but the file cannot be read here.
 * `datasetPath` names the dataset (or the object holding `attribute`);
 * `filter` is the dataset's compression filter that is not built into HDF5,
 * when there is one. `variableLength` is true for a dataset of
 * variable-length values (strings, ragged arrays): with LZF those need h5wasm
 * 0.11 or newer, which gives the filter a big enough buffer. `labelsPath` is
 * empty when the read happened outside a labels file read (e.g. a video frame
 * read later).
 */
export class SlpReadError extends SlpFormatError {
  readonly datasetPath: string;
  readonly attribute: string | null;
  readonly filter: HdfFilterInfo | null;
  readonly filterMissing: boolean;
  readonly variableLength: boolean;

  constructor(options: {
    datasetPath: string;
    attribute?: string | null;
    filter?: HdfFilterInfo | null;
    filterMissing?: boolean;
    variableLength?: boolean;
    labelsPath?: string;
    formatId?: number | null;
  }) {
    const raw = options.labelsPath ?? "";
    const labelsPath = isUrl(raw) ? redactUrl(raw) : raw;
    const attribute = options.attribute ?? null;
    const filter = options.filter ?? null;
    const filterMissing = !!filter && options.filterMissing === true;
    const variableLength = options.variableLength === true;
    super({
      message: readErrorMessage(
        labelsPath,
        options.datasetPath,
        attribute,
        filter,
        filterMissing,
        variableLength,
      ),
      labelsPath,
      formatId: options.formatId ?? null,
    });
    this.name = "SlpReadError";
    this.datasetPath = options.datasetPath;
    this.attribute = attribute;
    this.filter = filter;
    this.filterMissing = filterMissing;
    this.variableLength = variableLength;
  }
}

function readErrorMessage(
  labelsPath: string,
  datasetPath: string,
  attribute: string | null,
  filter: HdfFilterInfo | null,
  filterMissing: boolean,
  variableLength: boolean,
): string {
  const where = attribute
    ? `the attribute '${attribute}' of '${datasetPath}'`
    : `'${datasetPath}'`;
  const prefix = labelsPath
    ? `The SLEAP labels file '${labelsPath}' can't be read: `
    : "Can't read an HDF5 file: ";
  if (filter && filterMissing) {
    return (
      `${prefix}${where} uses ${filter.name} compression (HDF5 filter ` +
      `${filter.id}), which sleap-io.js can't read. ${RESAVE_HINT}`
    );
  }
  if (filter && variableLength) {
    return (
      `${prefix}reading ${where} failed. It holds variable-length values ` +
      `compressed with ${filter.name}, which needs h5wasm 0.11 or newer ` +
      `(or the file is damaged). ${RESAVE_HINT}`
    );
  }
  if (filter) {
    return (
      `${prefix}reading ${where} failed. It uses ${filter.name} compression: ` +
      `the file may be damaged, or the ${filter.name} filter failed to load. ` +
      RESAVE_HINT
    );
  }
  return (
    `${prefix}reading ${where} failed. The file may be damaged or ` +
    "truncated, or a remote read failed."
  );
}

/** True for an {@link SlpReadError}, or a copy of one that kept only its name. */
export function isSlpReadError(err: unknown): err is SlpReadError {
  return (
    err instanceof SlpReadError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { name?: unknown }).name === "SlpReadError")
  );
}

/** Rethrow `err` when it is an {@link SlpReadError}; for fallbacks that must not hide one. */
export function rethrowReadError(err: unknown): void {
  if (isSlpReadError(err)) throw err;
}

/**
 * `err` with the labels file named, when it is an {@link SlpReadError} raised
 * below the reader (which doesn't know the file). Anything else is returned
 * unchanged.
 */
export function withLabelsPath(
  err: unknown,
  labelsPath: string,
  formatId: number | null = null,
): unknown {
  if (!(err instanceof SlpReadError) || err.labelsPath) return err;
  const named = new SlpReadError({
    datasetPath: err.datasetPath,
    attribute: err.attribute,
    filter: err.filter,
    filterMissing: err.filterMissing,
    variableLength: err.variableLength,
    labelsPath,
    formatId,
  });
  named.stack = err.stack;
  return named;
}
