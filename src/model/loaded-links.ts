/**
 * The per-instance identity and category links (`/identity/links`,
 * `/categories/links`) as an instance was read from a file (or as a full
 * save marked as written to that file recorded them, see
 * `markSavedToSource`), so an in-place save, which cannot rewrite those tables, can tell
 * whether one changed (see `buildExpectedSidecars` in codecs/slp/write.ts).
 *
 * Only instances that have a link are recorded, so reading costs nothing for
 * the others: an instance without a record had none.
 */

import type { Identity } from "./identity.js";

/** The linked fields of a detection. */
interface Linked {
  category?: string | null;
  categoryScore?: number | null;
  identity?: Identity | null;
  identityScore?: number | null;
}

/** What one instance's links were. */
interface LinkState {
  category: string | null;
  categoryScore: number | null;
  identity: Identity | null;
  identityScore: number | null;
  /** The instance's row in `/instances` as read or saved, when known. */
  row?: number;
}

const recorded = new WeakMap<object, LinkState>();

function stateOf(det: Linked): LinkState {
  return {
    category: det.category || null,
    categoryScore: det.categoryScore ?? null,
    identity: det.identity ?? null,
    identityScore: det.identityScore ?? null,
  };
}

const hasLink = (s: LinkState) => s.category !== null || s.identity !== null;

/**
 * Record a detection's links as they are on disk now (after a read or a
 * full save to the source). A detection without a link is not recorded.
 */
export function recordLinks(det: Linked & object, row?: number): void {
  const state = stateOf(det);
  if (row !== undefined) state.row = row;
  if (hasLink(state)) recorded.set(det, state);
  else recorded.delete(det);
}

/**
 * Whether a linked detection now sits at another `/instances` row than the
 * one recorded with its links (the links tables index rows). `false` when no
 * row was recorded.
 */
export function linkedRowMoved(det: object, row: number): boolean {
  const was = recorded.get(det)?.row;
  return was !== undefined && was !== row;
}

/**
 * Whether a detection's links differ from what was recorded (a detection
 * never recorded had none).
 */
export function linksChanged(det: Linked & object): boolean {
  const now = stateOf(det);
  const was = recorded.get(det);
  if (!was) return hasLink(now);
  const same = (a: number | null, b: number | null) =>
    a === b || (a !== null && b !== null && Number.isNaN(a) && Number.isNaN(b));
  return (
    now.category !== was.category ||
    now.identity !== was.identity ||
    !same(now.categoryScore, was.categoryScore) ||
    !same(now.identityScore, was.identityScore)
  );
}

/**
 * Forget a detection's recorded links: the file holds none for it (a save to
 * the source that wrote no links).
 */
export function forgetLinks(det: object): void {
  recorded.delete(det);
}

/** A detection's link state, as {@link recordLinks} would record it. */
export type LinkSnapshot = Readonly<LinkState> | null;

/**
 * A detection's links now (with its row), to record later with
 * {@link applyLinks}: `null` when it has none.
 */
export function snapshotLinks(
  det: Linked & object,
  row?: number,
): LinkSnapshot {
  const state = stateOf(det);
  if (row !== undefined) state.row = row;
  return hasLink(state) ? state : null;
}

/** Record a snapshot taken by {@link snapshotLinks} (`null` forgets). */
export function applyLinks(det: object, snapshot: LinkSnapshot): void {
  if (snapshot) recorded.set(det, { ...snapshot });
  else recorded.delete(det);
}

/**
 * The linked instances of `instances` by the `/instances` row recorded with
 * their links: which instance the file's links tables point at, row by row.
 */
export function linkedRowsOf(instances: Iterable<object>): Map<number, object> {
  const rows = new Map<number, object>();
  for (const inst of instances) {
    const row = recorded.get(inst)?.row;
    if (row !== undefined) rows.set(row, inst);
  }
  return rows;
}
