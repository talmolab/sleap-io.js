/**
 * How the SLP readers clean up the points of files older than format 3.0, as
 * Python sleap-io does (`clean_legacy_points` and `legacy_hidden` of
 * `load_slp`).
 *
 * SLEAP hides a node by clearing its `visible` flag and keeping its last
 * position, so in a file older than 3.0 a hidden point's coordinates are
 * stale, not an estimate. By default (`cleanLegacyPoints: true`) a point table
 * in the 2.x layout is read with:
 *
 * - visible points without coordinates made hidden;
 * - hidden points given NaN coordinates, and kept labelled (Python's
 *   `PointState.ABSENT`), or, with `legacyHidden: "unlabeled"`, marked as not
 *   labelled (`PointState.UNLABELED`).
 *
 * `cleanLegacyPoints: false` keeps the stored points as they are.
 * Point tables in the format 3.0 layout are never changed.
 *
 * This module has no HDF5 dependency.
 */

import { isColumnarTable } from "./columnar.js";
import type { Instance, PredictedInstance } from "../../model/instance.js";

/** How hidden points in SLP files older than 3.0 are read. */
export type LegacyHidden = "absent" | "unlabeled";

/** The values of {@link LegacyHidden}. */
export const LEGACY_HIDDEN_MODES: readonly LegacyHidden[] = [
  "absent",
  "unlabeled",
];

/** The legacy point options of every SLP reader. */
export interface LegacyPointsOptions {
  /**
   * Whether to clean up the points of a file older than format 3.0 (default
   * `true`): hidden points lose their stale coordinates and stay labelled
   * (absent), and visible points without coordinates become hidden. `false`
   * keeps the stored points as they are. Files in format 3.0 are never
   * changed.
   */
  cleanLegacyPoints?: boolean;
  /**
   * How hidden points in a file older than 3.0 are read: `"absent"` (the
   * default: labelled, not visible, NaN coordinates) or `"unlabeled"` (not
   * labelled, not visible, NaN coordinates). `"unlabeled"` can't be combined
   * with `cleanLegacyPoints: false`.
   */
  legacyHidden?: LegacyHidden;
}

/** {@link LegacyPointsOptions} once checked, with the defaults filled in. */
export interface LegacyPointsChoice {
  clean: boolean;
  hidden: LegacyHidden;
}

/**
 * Check the legacy point options before anything is read, as Python sleap-io
 * does when a load starts.
 *
 * @returns The choice, with the defaults (`true`, `"absent"`) for unset
 *   options. A `null` `cleanLegacyPoints` counts as unset, as Python's
 *   `None`; `legacyHidden` must be one of the two modes or unset.
 * @throws {TypeError} If `cleanLegacyPoints` is not a boolean, if
 *   `legacyHidden` is not `"absent"` or `"unlabeled"`, or if
 *   `cleanLegacyPoints: false` is combined with `legacyHidden: "unlabeled"`.
 */
export function checkLegacyPointsOptions(
  options?: LegacyPointsOptions | null,
): LegacyPointsChoice {
  const clean: unknown = options?.cleanLegacyPoints;
  const hidden: unknown = options?.legacyHidden;
  if (clean !== undefined && clean !== null && typeof clean !== "boolean") {
    throw new TypeError(
      `cleanLegacyPoints must be a boolean, got ${JSON.stringify(clean)}.`,
    );
  }
  if (
    hidden !== undefined &&
    !LEGACY_HIDDEN_MODES.includes(hidden as LegacyHidden)
  ) {
    throw new TypeError(
      `legacyHidden must be "absent" or "unlabeled", got ${JSON.stringify(hidden)}.`,
    );
  }
  if (clean === false && hidden === "unlabeled") {
    throw new TypeError(
      'cleanLegacyPoints: false can\'t be combined with legacyHidden: "unlabeled".',
    );
  }
  return {
    clean: clean !== false,
    hidden: (hidden as LegacyHidden | undefined) ?? "absent",
  };
}

/**
 * Whether a point table was read from a file older than format 3.0: the only
 * test the readers make for the legacy cleanup. As in Python sleap-io, it is
 * the table's layout that decides (a compound dataset, or a flat dataset with
 * `field_names`, rather than a group of columns), not the `format_id`.
 * An absent table (no columns) is not legacy: there is nothing to clean.
 */
export function isLegacyPointTable(
  table: Record<string, unknown> | undefined,
): boolean {
  return !!table && !isColumnarTable(table) && Object.keys(table).includes("x");
}

type PointTable = Record<string, any>;

/**
 * Whether labels just read kept the points of a file older than format 3.0
 * as stored (`cleanLegacyPoints: false`): then their hidden points with
 * coordinates are the file's stale positions, not occluded estimates, and a
 * save with `slpVersion: "auto"` keeps the 2.x layout for them (see
 * `Labels._rawLegacyPoints`), as Python sleap-io's `_loaded_raw_legacy_points`.
 * Like Python, it is the file's `format_id` that decides here.
 *
 * @param formatId The file's `format_id`.
 * @param choice The checked options of the read.
 */
export function loadedRawLegacyPoints(
  formatId: number,
  choice: LegacyPointsChoice,
): boolean {
  return formatId < 3.0 && !choice.clean;
}

/**
 * Whether a point table has anything to clean up: a visible point without
 * coordinates, or a hidden point with coordinates (or, with `unlabeled`, any
 * hidden point). Most tables have none, so this scan runs on every read of a
 * 2.x file. Typed columns (what the streaming worker hands over) are scanned
 * without per-row conversions; the in-memory and lazy readers hand over
 * plain arrays (see h5-compound.ts), which take the general loop.
 */
function needsCleanup(
  x: ArrayLike<unknown>,
  y: ArrayLike<unknown>,
  visible: ArrayLike<unknown>,
  unlabeled: boolean,
  located: (i: number) => boolean,
): boolean {
  const n = x.length;
  if (
    ArrayBuffer.isView(x) &&
    ArrayBuffer.isView(y) &&
    ArrayBuffer.isView(visible) &&
    !(x instanceof BigInt64Array || x instanceof BigUint64Array) &&
    !(y instanceof BigInt64Array || y instanceof BigUint64Array) &&
    !(visible instanceof BigInt64Array || visible instanceof BigUint64Array)
  ) {
    const xs = x as unknown as ArrayLike<number>;
    const ys = y as unknown as ArrayLike<number>;
    const vs = visible as unknown as ArrayLike<number>;
    for (let i = 0; i < n; i += 1) {
      const xi = xs[i];
      const yi = ys[i];
      const here = !Number.isNaN(xi) && !Number.isNaN(yi);
      if (vs[i] !== 0 ? !here : unlabeled || here) return true;
    }
    return false;
  }
  for (let i = 0; i < n; i += 1) {
    const shown = !!Number(visible[i]);
    if (shown ? !located(i) : unlabeled || located(i)) return true;
  }
  return false;
}

/**
 * How many points of a 2.x point table a clean-up changes, as Python
 * sleap-io's `Labels.clean_legacy_points` counts them: points whose `visible`
 * flag changes, hidden points that lose coordinates, and (with `unlabeled`)
 * hidden points that stop being labelled. 0 for a format 3.0 table.
 */
export function countLegacyCleanup(
  table: Record<string, unknown>,
  unlabeled: boolean,
): number {
  if (!isLegacyPointTable(table)) return 0;
  const x = table.x as ArrayLike<unknown>;
  const y = (table.y ?? []) as ArrayLike<unknown>;
  const visible = (table.visible ?? []) as ArrayLike<unknown>;
  const labeled = table.labeled as ArrayLike<unknown> | undefined;
  let changed = 0;
  for (let i = 0; i < x.length; i += 1) {
    const located = !Number.isNaN(Number(x[i])) && !Number.isNaN(Number(y[i]));
    const stored = !!Number(visible[i]);
    const shown = stored && located;
    const stale = !shown && located;
    const unlabel =
      unlabeled && !shown && (labeled ? !!Number(labeled[i]) : true);
    if (shown !== stored || stale || unlabel) changed += 1;
  }
  return changed;
}

/** A copy of a column, of the same kind (array or typed array). */
function copyColumn(column: ArrayLike<unknown>): ArrayLike<unknown> {
  const sliceable = column as { slice?: () => ArrayLike<unknown> };
  return typeof sliceable.slice === "function"
    ? sliceable.slice()
    : Array.from(column);
}

/**
 * Clean up a point table (`/points` or `/pred_points`) of a file older than
 * format 3.0, as Python sleap-io's `_normalize_points` does (see the module
 * comment). Returns the table itself when there is nothing to change: a
 * format 3.0 table, `cleanLegacyPoints: false`, or no hidden point with
 * coordinates and no visible point without them (and, with
 * `legacyHidden: "unlabeled"`, no hidden point). Otherwise returns a new table
 * whose `x`, `y` and `visible` columns are copies, with a `labeled` column
 * added in the `"unlabeled"` mode; the other columns are shared.
 *
 * @param table The point table as a reader read it.
 * @param choice The checked options (see {@link checkLegacyPointsOptions}).
 */
export function cleanLegacyPointTable<T extends PointTable>(
  table: T,
  choice: LegacyPointsChoice,
): T {
  if (!choice.clean || !isLegacyPointTable(table)) return table;
  const x = table.x as ArrayLike<unknown>;
  const y = (table.y ?? []) as ArrayLike<unknown>;
  const visible = (table.visible ?? []) as ArrayLike<unknown>;
  const n = x.length;
  const unlabeled = choice.hidden === "unlabeled";
  const located = (i: number) =>
    !Number.isNaN(Number(x[i])) && !Number.isNaN(Number(y[i]));

  // As Python: visible &= ~(isnan(x) | isnan(y)); hidden = ~visible.
  if (!needsCleanup(x, y, visible, unlabeled, located)) return table;

  const outX = copyColumn(x) as { [i: number]: unknown; length: number };
  const outY = copyColumn(y) as { [i: number]: unknown; length: number };
  const outVisible = copyColumn(visible) as {
    [i: number]: unknown;
    length: number;
  };
  const labeled = unlabeled ? new Uint8Array(n).fill(1) : null;
  const typedVisible = ArrayBuffer.isView(outVisible);
  for (let i = 0; i < n; i += 1) {
    const shown = !!Number(visible[i]) && located(i);
    if (shown) continue;
    outVisible[i] = typedVisible
      ? 0
      : typeof visible[i] === "boolean"
        ? false
        : 0;
    outX[i] = Number.NaN;
    outY[i] = Number.NaN;
    if (labeled) labeled[i] = 0;
  }
  const out: PointTable = { ...table, x: outX, y: outY, visible: outVisible };
  if (labeled) out.labeled = labeled;
  return out as T;
}

/**
 * Clean up one instance's points as `Labels.cleanLegacyPoints` does,
 * in place, and return how many changed.
 */
export function cleanInstanceLegacyPoints(
  inst: Instance | PredictedInstance,
  unlabeled: boolean,
): number {
  const xy = inst._xy;
  const visible = inst._visible;
  let labeled = inst._labeled;
  let changed = 0;
  for (let i = 0; i < inst._n; i += 1) {
    const located = !Number.isNaN(xy[2 * i]) && !Number.isNaN(xy[2 * i + 1]);
    const shown = !!visible[i] && located;
    const stale = !shown && located;
    const unlabel = unlabeled && !shown && (labeled ? !!labeled[i] : true);
    if (shown !== !!visible[i] || stale || unlabel) changed += 1;
    visible[i] = shown ? 1 : 0;
    if (stale) {
      xy[2 * i] = Number.NaN;
      xy[2 * i + 1] = Number.NaN;
    }
    if (unlabel) {
      labeled ??= new Uint8Array(inst._n).fill(1);
      labeled[i] = 0;
    }
  }
  inst._labeled = labeled;
  return changed;
}
