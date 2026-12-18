/**
 * Deferred point tables: open a large SLP file from its small tables, and
 * read the points in the background.
 *
 * In a predictions file the `/pred_points` table is nearly all of the file
 * (a 747-node skeleton over 120,000 frames is 2.3 GB of points), while the
 * tables that say what the file holds (`/frames`, `/instances`, the videos,
 * the skeleton) are a few megabytes. With `deferPoints`, the streaming
 * reader reads only those, and builds every frame and instance right away.
 * Each instance's point arrays are views into one buffer per table
 * ({@link DeferredPointTable}), which starts out empty (coordinates and
 * scores `NaN`, nothing visible) and is filled, block by block, by a
 * {@link DeferredPointLoader}. An instance therefore shows its points as soon
 * as its block has been read, with no copy and no second object.
 *
 * The loader reads the blocks a caller asks for first ({@link
 * DeferredPointLoader.prioritize}, for the frames on screen) and the rest in
 * file order. Until it is done ({@link DeferredPointLoader.done}) the labels
 * are incomplete: the SLP writers refuse them.
 *
 * Only tables in the format 3.0 layout (one dataset per column) are
 * deferred. This module has no HDF5 dependency: it reads through a
 * {@link PointColumnReader}.
 */

import type { Instance } from "../../model/instance.js";

/** Reads rows `[start, end)` of one column of a point table. */
export type PointColumnReader = (
  table: "points" | "pred_points",
  column: string,
  start: number,
  end: number,
) => Promise<ArrayLike<unknown>>;

/** Rows per block: what the loader reads, and tracks as read, at once. */
export const POINT_BLOCK_ROWS = 8192;

/**
 * Marks the stand-in a reader passes around for a deferred point table, in
 * place of its columns (see {@link deferredTableOf}).
 */
export const DEFERRED_POINTS: unique symbol = Symbol.for(
  "sleap-io.slp.deferredPoints",
);

/**
 * The stand-in for a deferred table's columns: no columns, the table itself
 * under {@link DEFERRED_POINTS}, and `length` for the row count.
 */
export type DeferredPointColumns = Record<string, never> & {
  [DEFERRED_POINTS]: DeferredPointTable;
};

/** The deferred table behind `columns`, or `null` for columns read in full. */
export function deferredTableOf(columns: unknown): DeferredPointTable | null {
  if (!columns || typeof columns !== "object") return null;
  return (
    (columns as { [DEFERRED_POINTS]?: DeferredPointTable })[DEFERRED_POINTS] ??
    null
  );
}

/** Row count of a point table, deferred or read in full; `null` if neither. */
export function deferredRowCount(columns: unknown): number | null {
  return deferredTableOf(columns)?.rows ?? null;
}

/**
 * One point table (`/points` or `/pred_points`) whose rows are read on
 * demand. Holds the table's buffers; instances view their own rows of them.
 */
export class DeferredPointTable {
  readonly name: "points" | "pred_points";
  readonly rows: number;
  /** The known columns the file's table has. */
  readonly columns: ReadonlySet<string>;

  /** Interleaved `[x0, y0, x1, y1, ...]`, `NaN` until read. */
  xy: Float64Array;
  visible: Uint8Array;
  complete: Uint8Array;
  /** `labeled | visible`, allocated when the table has a `labeled` column. */
  labeled: Uint8Array | null;
  /** Point scores (`/pred_points` only), `NaN` until read. */
  score: Float64Array | null;

  readonly blockCount: number;
  /** Per block: 0 not read, 1 read. */
  private readonly blockRead: Uint8Array;
  private readBlocks = 0;
  /** Rows read so far. */
  loadedRows = 0;
  /** Unlabelled points (`labeled` and `visible` both false) read so far. */
  unlabeled = 0;

  // The instances viewing this table, by first row, for `labeled` fix-ups.
  private ownerStart: number[] = [];
  private ownerEnd: number[] = [];
  private owners: Instance[] = [];
  private ownersSorted = true;

  /**
   * @param empty Buffers already filled with `NaN` for `xy` (`2 * rows`
   *   values) and `score` (`rows` values), as {@link create} makes them off
   *   the main thread. Without them the constructor fills its own.
   */
  constructor(
    name: "points" | "pred_points",
    rows: number,
    columns: Iterable<string>,
    empty?: { xy: Float64Array; score: Float64Array | null },
  ) {
    this.name = name;
    this.rows = rows;
    this.columns = new Set(columns);
    const hasScore = name === "pred_points";
    this.xy =
      empty && empty.xy.length === rows * 2
        ? empty.xy
        : new Float64Array(rows * 2).fill(Number.NaN);
    this.visible = new Uint8Array(rows);
    this.complete = new Uint8Array(rows);
    this.labeled = this.columns.has("labeled")
      ? new Uint8Array(rows).fill(1)
      : null;
    this.score = !hasScore
      ? null
      : empty?.score && empty.score.length === rows
        ? empty.score
        : new Float64Array(rows).fill(Number.NaN);
    this.blockCount = Math.ceil(rows / POINT_BLOCK_ROWS);
    this.blockRead = new Uint8Array(this.blockCount);
  }

  /**
   * A table whose empty buffers were filled off the main thread when that is
   * possible and worth it (see {@link nanFilled}): filling 2.3 GB of them took
   * half a second of the thread everything else runs on.
   */
  static async create(
    name: "points" | "pred_points",
    rows: number,
    columns: Iterable<string>,
  ): Promise<DeferredPointTable> {
    const [xy, score] = await nanFilled(
      name === "pred_points" ? [rows * 2, rows] : [rows * 2],
    );
    return new DeferredPointTable(name, rows, columns, {
      xy,
      score: score ?? null,
    });
  }

  /** The stand-in the frame builders take in place of this table's columns. */
  asColumns(): DeferredPointColumns {
    const columns = {} as DeferredPointColumns;
    Object.defineProperty(columns, DEFERRED_POINTS, {
      value: this,
      enumerable: false,
    });
    return columns;
  }

  /**
   * Point `instance`'s arrays at rows `[start, end)` of this table. The rows
   * are clamped to the table, as a read of the columns would be.
   */
  adopt(instance: Instance, start: number, end: number): void {
    const s = Math.max(0, Math.min(start, this.rows));
    const e = Math.max(s, Math.min(end, this.rows));
    instance._xy = this.xy.subarray(s * 2, e * 2);
    instance._visible = this.visible.subarray(s, e);
    instance._complete = this.complete.subarray(s, e);
    instance._labeled = null;
    instance._score = this.score ? this.score.subarray(s, e) : null;
    instance._names = null;
    instance._n = e - s;
    if (
      this.ownerStart.length > 0 &&
      s < this.ownerStart[this.ownerStart.length - 1]
    ) {
      this.ownersSorted = false;
    }
    this.ownerStart.push(s);
    this.ownerEnd.push(e);
    this.owners.push(instance);
  }

  /**
   * Let go of the table's buffers, and of every instance's view of them (an
   * instance that still viewed the table is left with no points). For labels
   * that are being discarded: something else may keep the labels reachable for
   * a while (an event handler of the view that showed them), and without this
   * the buffers, which are nearly all of their memory, stay with them.
   */
  release(): void {
    const none64 = new Float64Array(0);
    const none8 = new Uint8Array(0);
    for (const instance of this.owners) {
      if (!this.views(instance)) continue;
      instance._xy = none64;
      instance._visible = none8;
      instance._complete = none8;
      instance._labeled = null;
      instance._score = this.score ? none64 : null;
      instance._n = 0;
    }
    this.owners = [];
    this.ownerStart = [];
    this.ownerEnd = [];
    this.xy = none64;
    this.visible = none8;
    this.complete = none8;
    this.labeled = this.labeled ? none8 : null;
    this.score = this.score ? none64 : null;
  }

  /** Whether `instance`'s arrays still view this table (not since replaced). */
  views(instance: Instance): boolean {
    return instance._xy.buffer === this.xy.buffer;
  }

  /** The rows `instance` views, or `null` when it does not view this table. */
  rowsOf(instance: Instance): [number, number] | null {
    if (!this.views(instance)) return null;
    const start = instance._xy.byteOffset / 16;
    return [start, start + instance._n];
  }

  /** Whether every row of `[start, end)` has been read. */
  isRead(start: number, end: number): boolean {
    if (end <= start) return true;
    const last = Math.floor((end - 1) / POINT_BLOCK_ROWS);
    for (let b = Math.floor(start / POINT_BLOCK_ROWS); b <= last; b += 1) {
      if (!this.blockRead[b]) return false;
    }
    return true;
  }

  /** Whether every block has been read. */
  get allRead(): boolean {
    return this.readBlocks >= this.blockCount;
  }

  /**
   * The first run of unread blocks at or after block `from`, at most
   * `maxBlocks` long and ending before block `limit`, as `[first, end)`
   * blocks; `null` when there is none.
   */
  nextUnread(
    from: number,
    maxBlocks: number,
    limit: number = this.blockCount,
  ): [number, number] | null {
    const stop = Math.min(limit, this.blockCount);
    let b = Math.max(0, from);
    while (b < stop && this.blockRead[b]) b += 1;
    if (b >= stop) return null;
    let e = b + 1;
    while (e < stop && e - b < maxBlocks && !this.blockRead[e]) e += 1;
    return [b, e];
  }

  /** The row range of blocks `[first, end)`. */
  blockRows(first: number, end: number): [number, number] {
    return [
      first * POINT_BLOCK_ROWS,
      Math.min(this.rows, end * POINT_BLOCK_ROWS),
    ];
  }

  /**
   * Store the columns read for blocks `[first, end)`. Missing optional
   * columns keep their defaults, as Python sleap-io reads them (`visible` and
   * `verified` false, `labeled` true, `score` NaN).
   */
  apply(
    first: number,
    end: number,
    columns: Record<string, ArrayLike<unknown> | undefined>,
  ): void {
    const [start, stop] = this.blockRows(first, end);
    const n = stop - start;
    const check = (name: string): ArrayLike<unknown> | undefined => {
      const values = columns[name];
      if (values && values.length !== n) {
        throw new Error(
          `/${this.name}/${name}: read ${values.length} values for rows ` +
            `${start} to ${stop}, expected ${n}.`,
        );
      }
      return values;
    };
    const x = check("x");
    const y = check("y");
    const visible = check("visible");
    const verified = check("verified");
    const labeled = check("labeled");
    const score = check("score");

    const xy = this.xy;
    if (x && y) {
      const fast = x instanceof Float64Array && y instanceof Float64Array;
      for (let i = 0, j = start * 2; i < n; i += 1, j += 2) {
        xy[j] = fast ? (x as Float64Array)[i] : Number(x[i]);
        xy[j + 1] = fast ? (y as Float64Array)[i] : Number(y[i]);
      }
    }
    if (visible) {
      const out = this.visible;
      for (let i = 0; i < n; i += 1) out[start + i] = visible[i] ? 1 : 0;
    }
    if (verified) {
      const out = this.complete;
      for (let i = 0; i < n; i += 1) out[start + i] = verified[i] ? 1 : 0;
    }
    if (score && this.score) {
      if (score instanceof Float64Array) this.score.set(score, start);
      else {
        for (let i = 0; i < n; i += 1) this.score[start + i] = Number(score[i]);
      }
    }
    let anyUnlabeled = false;
    if (labeled && this.labeled) {
      const out = this.labeled;
      const vis = this.visible;
      // A visible point is always labelled.
      for (let i = 0; i < n; i += 1) {
        const value = labeled[i] || vis[start + i] ? 1 : 0;
        out[start + i] = value;
        if (!value) {
          anyUnlabeled = true;
          this.unlabeled += 1;
        }
      }
    }
    if (anyUnlabeled) this.markUnlabeled(start, stop);

    for (let b = first; b < end; b += 1) {
      if (!this.blockRead[b]) {
        this.blockRead[b] = 1;
        this.readBlocks += 1;
      }
    }
    this.loadedRows = Math.min(this.rows, this.loadedRows + (stop - start));
  }

  /**
   * Give each instance in rows `[start, stop)` that has an unlabelled point
   * its `labeled` view. Instances keep `_labeled` null otherwise, which is how
   * the readers leave an instance whose points are all labelled.
   */
  private markUnlabeled(start: number, stop: number): void {
    const labeled = this.labeled;
    if (!labeled) return;
    this.sortOwners();
    const starts = this.ownerStart;
    // First owner whose rows may reach `start`.
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.ownerEnd[mid] <= start) lo = mid + 1;
      else hi = mid;
    }
    for (let k = lo; k < starts.length && starts[k] < stop; k += 1) {
      const instance = this.owners[k];
      if (!this.views(instance)) continue;
      const s = starts[k];
      const e = this.ownerEnd[k];
      let any = false;
      for (let i = Math.max(s, start); i < Math.min(e, stop); i += 1) {
        if (!labeled[i]) {
          any = true;
          break;
        }
      }
      if (any) instance._labeled = labeled.subarray(s, e);
    }
  }

  private sortOwners(): void {
    if (this.ownersSorted) return;
    const order = this.ownerStart.map((_, i) => i);
    order.sort((a, b) => this.ownerStart[a] - this.ownerStart[b]);
    this.ownerStart = order.map((i) => this.ownerStart[i]);
    this.ownerEnd = order.map((i) => this.ownerEnd[i]);
    this.owners = order.map((i) => this.owners[i]);
    this.ownersSorted = true;
  }
}

/** Reported by {@link DeferredPointLoader.onProgress} after each read. */
export interface DeferredPointsProgress {
  /** Point rows read so far, over all deferred tables. */
  loadedRows: number;
  totalRows: number;
  /** The table and rows just read. */
  table: "points" | "pred_points";
  startRow: number;
  endRow: number;
  /** Whether everything has now been read. */
  done: boolean;
}

/** Thrown by a writer given labels whose points are still being read. */
export class SlpPointsPendingError extends Error {
  constructor() {
    super(
      "The labels' points are still being read (deferPoints): await " +
        "labels.pointsLoader.done before saving or copying them.",
    );
    this.name = "SlpPointsPendingError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** The columns read for a block, in the order they are requested. */
const BLOCK_COLUMNS = ["x", "y", "visible", "verified", "labeled", "score"];

/** How long one background read should take, in ms (see `nextRun`). */
const TARGET_READ_MS = 150;
const MIN_RUN_BLOCKS = 4;
const MAX_RUN_BLOCKS = 256;
/** Blocks of a read someone is waiting for: the frames asked for come first. */
const PRIORITY_RUN_BLOCKS = 16;

/**
 * Reads the deferred point tables of one file: first what
 * {@link prioritize} asks for, then the rest in file order.
 */
export class DeferredPointLoader {
  readonly tables: readonly DeferredPointTable[];
  readonly totalRows: number;
  /** Resolves once every row is read; rejects when a read fails. */
  readonly done: Promise<void>;
  /** The error that stopped the loader, if a read failed. */
  error: unknown = null;

  private read: PointColumnReader;
  private resolveDone!: () => void;
  private rejectDone!: (error: unknown) => void;
  private finished = false;
  private cancelled = false;
  private released = false;
  private running = false;
  private listeners = new Set<(progress: DeferredPointsProgress) => void>();
  /** Requested rows, by table, most recent request first. */
  private wanted: Array<{
    table: DeferredPointTable;
    start: number;
    end: number;
  }> = [];
  private cursor: number[];
  private runBlocks = 32;

  constructor(tables: DeferredPointTable[], read: PointColumnReader) {
    this.tables = tables;
    this.read = read;
    this.totalRows = tables.reduce((sum, t) => sum + t.rows, 0);
    this.cursor = tables.map(() => 0);
    this.done = new Promise<void>((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    // A caller that never awaits `done` must not see an unhandled rejection.
    this.done.catch(() => {});
    if (tables.every((t) => t.allRead)) this.finish();
  }

  /** Whether every row has been read (and the points not since released). */
  get isDone(): boolean {
    return (
      this.finished && this.error === null && !this.cancelled && !this.released
    );
  }

  /** Whether the loader has stopped: done, failed or cancelled. */
  get isSettled(): boolean {
    return this.finished;
  }

  /** Point rows read so far, over all deferred tables. */
  get loadedRows(): number {
    let rows = 0;
    for (const table of this.tables) rows += table.loadedRows;
    return rows;
  }

  /** Call `listener` after each read. Returns a function that removes it. */
  onProgress(listener: (progress: DeferredPointsProgress) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Whether all of `instance`'s points have been read. */
  isLoaded(instance: Instance): boolean {
    for (const table of this.tables) {
      const rows = table.rowsOf(instance);
      if (rows) return table.isRead(rows[0], rows[1]);
    }
    return true;
  }

  /** Whether all the points of every instance in `instances` have been read. */
  areLoaded(instances: Iterable<Instance>): boolean {
    for (const instance of instances) {
      if (!this.isLoaded(instance)) return false;
    }
    return true;
  }

  /**
   * Read the points of `instances` next, before the rest of the file. A new
   * call replaces what an earlier one asked for and has not been read yet.
   * Give the instances in the order they are needed.
   */
  prioritize(instances: Iterable<Instance>): void {
    if (this.finished) return;
    const wanted: typeof this.wanted = [];
    for (const instance of instances) {
      for (const table of this.tables) {
        const rows = table.rowsOf(instance);
        if (!rows) continue;
        if (table.isRead(rows[0], rows[1])) break;
        const last = wanted[wanted.length - 1];
        if (last && last.table === table && last.end === rows[0]) {
          last.end = rows[1];
        } else {
          wanted.push({ table, start: rows[0], end: rows[1] });
        }
        break;
      }
    }
    this.wanted = wanted;
    this.start();
  }

  /**
   * Resolves once the points of `instances` have been read (they are read
   * next, see {@link prioritize}); rejects if the loader fails or is
   * cancelled first.
   */
  async whenLoaded(instances: Iterable<Instance>): Promise<void> {
    const list = [...instances];
    if (this.areLoaded(list)) return;
    this.prioritize(list);
    await new Promise<void>((resolve, reject) => {
      const settle = () => {
        if (this.areLoaded(list)) {
          off();
          resolve();
        } else if (this.finished) {
          off();
          reject(this.error ?? new Error("Reading the points was cancelled."));
        }
      };
      const off = this.onProgress(settle);
      this.done.then(settle, settle);
    });
  }

  /** Start reading. Called by the reader; safe to call again. */
  start(): void {
    if (this.running || this.finished) return;
    this.running = true;
    void this.run();
  }

  /**
   * Stop reading. The rows not read yet stay empty, `done` rejects, and the
   * labels stay incomplete: for labels that are being discarded.
   */
  cancel(): void {
    if (this.finished) return;
    this.cancelled = true;
    this.finish(new Error("Reading the points was cancelled."));
  }

  /**
   * Stop reading and free the point buffers, for labels that are being
   * discarded (see `DeferredPointTable.release`). The instances are left
   * with no points, and the labels can no longer be saved: `isDone` is false
   * from here on.
   */
  release(): void {
    this.released = true;
    this.cancel();
    for (const table of this.tables) table.release();
  }

  /** The next blocks to read: a requested run first, else the file's order. */
  private nextRun(): {
    table: DeferredPointTable;
    first: number;
    end: number;
  } | null {
    while (this.wanted.length > 0) {
      const want = this.wanted[0];
      const firstBlock = Math.floor(want.start / POINT_BLOCK_ROWS);
      const limit = Math.ceil(want.end / POINT_BLOCK_ROWS);
      const run = want.table.nextUnread(firstBlock, PRIORITY_RUN_BLOCKS, limit);
      if (run) return { table: want.table, first: run[0], end: run[1] };
      this.wanted.shift();
    }
    for (let t = 0; t < this.tables.length; t += 1) {
      const table = this.tables[t];
      let run = table.nextUnread(this.cursor[t], this.runBlocks);
      // Blocks before the cursor were skipped while it followed requests.
      if (!run && this.cursor[t] > 0) run = table.nextUnread(0, this.runBlocks);
      if (run) {
        this.cursor[t] = run[1];
        return { table, first: run[0], end: run[1] };
      }
    }
    return null;
  }

  private async run(): Promise<void> {
    try {
      for (;;) {
        if (this.finished) return;
        const next = this.nextRun();
        if (!next) break;
        const { table, first, end } = next;
        const [start, stop] = table.blockRows(first, end);
        const began = now();
        const names = BLOCK_COLUMNS.filter((c) => table.columns.has(c));
        const values = await Promise.all(
          names.map((column) => this.read(table.name, column, start, stop)),
        );
        if (this.finished) return;
        const columns: Record<string, ArrayLike<unknown>> = {};
        names.forEach((name, i) => {
          columns[name] = values[i];
        });
        table.apply(first, end, columns);
        // Size the background runs to the link: about TARGET_READ_MS each, so
        // a request made meanwhile never waits long.
        const elapsed = Math.max(1, now() - began);
        const blocks = end - first;
        const ideal = Math.round((blocks * TARGET_READ_MS) / elapsed);
        this.runBlocks = Math.max(
          MIN_RUN_BLOCKS,
          Math.min(MAX_RUN_BLOCKS, Math.round((this.runBlocks + ideal) / 2)),
        );
        const complete = this.tables.every((t) => t.allRead);
        this.emit({
          loadedRows: this.loadedRows,
          totalRows: this.totalRows,
          table: table.name,
          startRow: start,
          endRow: stop,
          done: complete,
        });
      }
      this.finish();
    } catch (error) {
      this.finish(error);
    }
  }

  private emit(progress: DeferredPointsProgress): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(progress);
      } catch (error) {
        console.error("[sleap-io] points progress listener failed", error);
      }
    }
  }

  private finish(error?: unknown): void {
    if (this.finished) return;
    this.finished = true;
    this.running = false;
    this.wanted = [];
    if (error !== undefined) {
      this.error = error;
      this.rejectDone(error);
    } else {
      this.resolveDone();
    }
    this.listeners.clear();
  }
}

/** Values past which {@link nanFilled} fills in a worker (32 MB). */
const WORKER_FILL_MIN_VALUES = 4_000_000;

/** The worker that allocates and fills: its buffers come back by transfer. */
const FILL_WORKER_SOURCE =
  "onmessage=function(e){var out=e.data.map(function(n){" +
  "var a=new Float64Array(n);a.fill(NaN);return a.buffer;});" +
  "postMessage(out,out);};";

/**
 * `Float64Array`s of the given lengths, filled with `NaN`. Large ones are
 * allocated and filled in a short-lived Web Worker and transferred back, so
 * the calling thread is not held for it; without Worker support (Node), or
 * if the worker fails, they are filled here.
 */
export async function nanFilled(lengths: number[]): Promise<Float64Array[]> {
  const here = () => lengths.map((n) => new Float64Array(n).fill(Number.NaN));
  const total = lengths.reduce((a, b) => a + b, 0);
  if (
    total < WORKER_FILL_MIN_VALUES ||
    typeof Worker === "undefined" ||
    typeof Blob === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return here();
  }
  let url: string | null = null;
  let worker: Worker | null = null;
  try {
    url = URL.createObjectURL(
      new Blob([FILL_WORKER_SOURCE], { type: "text/javascript" }),
    );
    const w = new Worker(url);
    worker = w;
    const buffers = await new Promise<ArrayBuffer[]>((resolve, reject) => {
      w.onmessage = (e: MessageEvent<ArrayBuffer[]>) => resolve(e.data);
      w.onerror = (e) => reject(new Error(e.message || "fill worker failed"));
      w.postMessage(lengths);
    });
    const arrays = buffers.map((b) => new Float64Array(b));
    if (
      arrays.length !== lengths.length ||
      arrays.some((a, i) => a.length !== lengths[i])
    ) {
      return here();
    }
    return arrays;
  } catch {
    return here();
  } finally {
    worker?.terminate();
    if (url) URL.revokeObjectURL(url);
  }
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}
