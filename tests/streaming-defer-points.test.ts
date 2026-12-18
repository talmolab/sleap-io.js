/**
 * The streaming reader's `deferPoints`: a format 3.0 file opens from its small
 * tables, every frame and instance is built at once with empty points, and
 * `labels.pointsLoader` reads the point tables afterwards (the rows asked for
 * first). Driven through `readFromStreamingFile` over real fixtures, as the
 * other streaming tests are (`readSlpStreaming` needs a Web Worker).
 *
 * Also here: the streaming reader attaches the identity and category links of
 * centroids and bounding boxes, which it used to leave out (so that a file
 * holding any was read by the in-memory reader instead, whole).
 */
import { describe, it, expect } from "./bun-test";
import {
  type Instance,
  PredictedInstance,
  Skeleton,
  SlpPointsPendingError,
  saveSlpToBytes,
  type Labels,
} from "../src/index.js";
import { readSlp } from "../src/codecs/slp/read.js";
import { readFromStreamingFile } from "../src/codecs/slp/read-streaming.js";
import type { StreamingH5File } from "../src/codecs/slp/h5-streaming.js";
import {
  DeferredPointLoader,
  DeferredPointTable,
  POINT_BLOCK_ROWS,
} from "../src/codecs/slp/deferred-points.js";
import { streamingUnreadMembers } from "../src/codecs/slp/streaming-coverage.js";
import { slpPath, streamingFile } from "./slp-format3-files";

const POSE = "format3_pose.slp";
const UNLABELED = "format3_unlabeled.slp";
const TABLES = "format3_tables.slp";

/** A slice read of a point column that has been asked for. */
interface SliceRead {
  path: string;
  start: number;
  end: number;
}

/**
 * Open a fixture with the streaming reader. `gate`, when given, holds every
 * slice read of a point column until it resolves; `reads` collects them.
 */
async function open(
  name: string,
  options: {
    deferPoints?: boolean | { minRows?: number };
    gate?: Promise<void>;
    reads?: SliceRead[];
    lazy?: boolean;
  } = {},
): Promise<{ labels: Labels; close: () => void }> {
  const { file, close } = await streamingFile(name);
  const inner = file.getDatasetValue.bind(file);
  const wrapped = {
    ...file,
    getDatasetValue: async (
      path: string,
      slice?: Array<[number, number] | []>,
    ) => {
      if (slice && /^(points|pred_points)\//.test(path)) {
        const [start, end] = slice[0] as [number, number];
        options.reads?.push({ path, start, end });
        if (options.gate) await options.gate;
      }
      return inner(path, slice);
    },
  } as unknown as StreamingH5File;
  const labels = await readFromStreamingFile(
    wrapped,
    `https://example.com/${name}`,
    undefined,
    false,
    undefined,
    false,
    options.lazy ?? false,
    false,
    false,
    false,
    "keep",
    false,
    undefined,
    options.deferPoints ?? false,
  );
  return { labels, close };
}

/** Everything the points of a project hold, for comparing two reads. */
function pointsOf(labels: Labels) {
  return labels.labeledFrames.map((frame) =>
    frame.instances.map((inst) => ({
      predicted: inst instanceof PredictedInstance,
      n: inst._n,
      xy: Array.from(inst._xy),
      visible: Array.from(inst._visible),
      complete: Array.from(inst._complete),
      labeled: inst._labeled ? Array.from(inst._labeled) : null,
      score: inst._score ? Array.from(inst._score) : null,
    })),
  );
}

const instancesOf = (labels: Labels): Instance[] =>
  labels.labeledFrames.flatMap((f) => f.instances);

describe("readSlpStreaming deferPoints", () => {
  it("reads nothing of the point tables until the loader does", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const reads: SliceRead[] = [];
    const { labels, close } = await open(POSE, {
      deferPoints: { minRows: 0 },
      gate,
      reads,
    });
    try {
      const loader = labels.pointsLoader;
      expect(loader).toBeInstanceOf(DeferredPointLoader);
      if (!loader) throw new Error("no loader");
      expect(loader.isDone).toBe(false);
      expect(loader.totalRows).toBe(15); // 6 points + 9 pred_points
      expect(loader.loadedRows).toBe(0);

      // Every frame and instance exists, with its node count and no point.
      const eager = await open(POSE);
      expect(labels.labeledFrames.length).toBe(
        eager.labels.labeledFrames.length,
      );
      const all = instancesOf(labels);
      expect(all.length).toBe(instancesOf(eager.labels).length);
      for (const inst of all) {
        expect(inst._n).toBe(inst.skeleton.nodes.length);
        expect(loader.isLoaded(inst)).toBe(false);
        expect(inst._visible.every((v) => v === 0)).toBe(true);
        expect(inst._xy.every((v) => Number.isNaN(v))).toBe(true);
        expect(inst.numpy().every((p) => Number.isNaN(p[0]))).toBe(true);
      }
      eager.close();

      release();
      await loader.done;
      expect(loader.isDone).toBe(true);
      expect(loader.loadedRows).toBe(15);
      for (const inst of all) expect(loader.isLoaded(inst)).toBe(true);
      // Only slices were read, never a whole point column.
      expect(reads.length).toBeGreaterThan(0);
    } finally {
      close();
    }
  });

  for (const name of [POSE, UNLABELED, TABLES]) {
    it(`gives the same points as a full read (${name})`, async () => {
      const eager = await open(name);
      const deferred = await open(name, { deferPoints: { minRows: 0 } });
      try {
        expect(deferred.labels.pointsLoader).not.toBeNull();
        await deferred.labels.pointsLoader?.done;
        expect(pointsOf(deferred.labels)).toEqual(pointsOf(eager.labels));
      } finally {
        eager.close();
        deferred.close();
      }
    });
  }

  it("leaves small tables, and tables it can't defer, to the full read", async () => {
    // Under the default minimum (500,000 rows): read in full.
    const small = await open(POSE, { deferPoints: true });
    expect(small.labels.pointsLoader).toBeNull();
    small.close();
    // Per-point metadata, or a column this version does not know, is read
    // with the rows.
    for (const name of ["format3_point_metadata.slp", "format3_metadata.slp"]) {
      const { labels, close } = await open(name, {
        deferPoints: { minRows: 0 },
      });
      expect(labels.pointsLoader).toBeNull();
      const eager = await open(name);
      expect(pointsOf(labels)).toEqual(pointsOf(eager.labels));
      eager.close();
      close();
    }
  });

  it("can't be combined with lazy", async () => {
    await expect(
      open(POSE, { deferPoints: { minRows: 0 }, lazy: true }),
    ).rejects.toThrow(/deferPoints can't be combined/);
  });

  it("refuses to save until every point is read", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { labels, close } = await open(POSE, {
      deferPoints: { minRows: 0 },
      gate,
    });
    try {
      await expect(saveSlpToBytes(labels)).rejects.toBeInstanceOf(
        SlpPointsPendingError,
      );
      release();
      await labels.pointsLoader?.done;
      const bytes = await saveSlpToBytes(labels);
      const back = await readSlp(bytes, { openVideos: false });
      const eager = await readSlp(slpPath(POSE), { openVideos: false });
      expect(pointsOf(back)).toEqual(pointsOf(eager));
    } finally {
      close();
    }
  });
});

describe("DeferredPointLoader", () => {
  /** A table of `rows` predicted points whose x is its row number. */
  function harness(rows: number) {
    const table = new DeferredPointTable("pred_points", rows, [
      "x",
      "y",
      "visible",
      "score",
    ]);
    const order: Array<[number, number]> = [];
    const waiting: Array<() => void> = [];
    let hold = true;
    const loader = new DeferredPointLoader(
      [table],
      async (_t, column, a, b) => {
        if (column === "x") {
          order.push([a, b]);
          if (hold) await new Promise<void>((r) => waiting.push(r));
        }
        const out = new Float64Array(b - a);
        for (let i = 0; i < out.length; i += 1) {
          out[i] = column === "visible" ? 1 : a + i;
        }
        return out;
      },
    );
    const instance = (start: number, end: number): PredictedInstance => {
      const inst = Object.create(
        PredictedInstance.prototype,
      ) as PredictedInstance;
      inst.skeleton = new Skeleton({ nodes: ["a", "b"] });
      table.adopt(inst, start, end);
      return inst;
    };
    return {
      table,
      loader,
      order,
      instance,
      /** Let the read in flight finish, and every later one run freely. */
      releaseAll: () => {
        hold = false;
        for (const r of waiting.splice(0)) r();
      },
      /** Let only the read in flight finish. */
      releaseOne: () => waiting.shift()?.(),
      waiting,
    };
  }

  it("reads what is asked for before the rest of the file", async () => {
    const rows = POINT_BLOCK_ROWS * 400;
    const h = harness(rows);
    const far = h.instance(rows - 100, rows - 50);
    const near = h.instance(0, 50);
    h.loader.start();
    // The first read (from the start of the file) is in flight.
    await Promise.resolve();
    expect(h.order.length).toBe(1);
    expect(h.order[0][0]).toBe(0);

    h.loader.prioritize([far]);
    h.releaseOne();
    const wait = h.loader.whenLoaded([far]);
    // The next read is the far block, not the one after the first.
    while (h.order.length < 2) await new Promise((r) => setTimeout(r, 0));
    expect(h.order[1][0]).toBe(
      Math.floor((rows - 100) / POINT_BLOCK_ROWS) * POINT_BLOCK_ROWS,
    );
    h.releaseOne();
    await wait;
    expect(h.loader.isLoaded(far)).toBe(true);
    expect(h.loader.isLoaded(near)).toBe(true); // the first read held it
    expect(far._xy[0]).toBe(rows - 100);
    expect(far._visible[0]).toBe(1);
    expect(far._score?.[0]).toBe(rows - 100);
    expect(h.loader.isDone).toBe(false);

    h.releaseAll();
    await h.loader.done;
    expect(h.loader.loadedRows).toBe(rows);
    expect(h.table.allRead).toBe(true);
    // No block was read twice.
    const blocks = h.order.reduce((n, [a, b]) => n + (b - a), 0);
    expect(blocks).toBe(rows);
  });

  it("reports progress, and ends with done", async () => {
    const h = harness(POINT_BLOCK_ROWS * 40);
    const seen: number[] = [];
    let sawDone = false;
    h.loader.onProgress((p) => {
      seen.push(p.loadedRows);
      if (p.done) sawDone = true;
    });
    h.releaseAll();
    h.loader.start();
    await h.loader.done;
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(seen[seen.length - 1]).toBe(POINT_BLOCK_ROWS * 40);
    expect(sawDone).toBe(true);
  });

  it("cancel stops reading and rejects done", async () => {
    const h = harness(POINT_BLOCK_ROWS * 100);
    const inst = h.instance(POINT_BLOCK_ROWS * 90, POINT_BLOCK_ROWS * 90 + 10);
    h.loader.start();
    await Promise.resolve();
    const pending = h.loader.whenLoaded([inst]);
    h.loader.cancel();
    await expect(h.loader.done).rejects.toThrow(/cancelled/);
    await expect(pending).rejects.toThrow(/cancelled/);
    expect(h.loader.isDone).toBe(false);
    expect(h.loader.isSettled).toBe(true);
    h.releaseAll();
    await new Promise((r) => setTimeout(r, 0));
    // The read that was in flight is not applied after the cancel.
    expect(h.table.loadedRows).toBe(0);
  });

  it("a failed read rejects done with its error", async () => {
    const table = new DeferredPointTable("points", POINT_BLOCK_ROWS, [
      "x",
      "y",
    ]);
    const loader = new DeferredPointLoader([table], async () => {
      throw new Error("link down");
    });
    loader.start();
    await expect(loader.done).rejects.toThrow(/link down/);
    expect(loader.isDone).toBe(false);
    expect(loader.error).toBeInstanceOf(Error);
  });

  it("release frees the buffers of labels being discarded", async () => {
    const h = harness(POINT_BLOCK_ROWS * 4);
    const viewing = h.instance(0, 2);
    const edited = h.instance(POINT_BLOCK_ROWS, POINT_BLOCK_ROWS + 2);
    h.releaseAll();
    h.loader.start();
    await h.loader.done;
    expect(h.loader.isDone).toBe(true);
    expect(viewing._xy[0]).toBe(0);
    // An instance the caller gave points of its own keeps them.
    edited.points = [
      { xy: [1, 2], visible: true, complete: false, score: 0.5 },
      { xy: [3, 4], visible: true, complete: false, score: 0.5 },
    ];

    const buffer = h.table.xy.buffer;
    h.loader.release();
    // Nothing reaches the table's buffers any more: not the table, and not
    // the instances that viewed it (which now have no points).
    expect(h.table.xy.length).toBe(0);
    expect(h.table.score?.length).toBe(0);
    expect(viewing._xy.buffer).not.toBe(buffer);
    expect(viewing._n).toBe(0);
    expect(viewing._score?.length).toBe(0);
    expect(Array.from(edited._xy)).toEqual([1, 2, 3, 4]);
    // Released labels are no longer complete: writers refuse them.
    expect(h.loader.isDone).toBe(false);
    expect(h.loader.isLoaded(viewing)).toBe(true); // nothing left to wait for
  });

  it("release while reading stops the read", async () => {
    const h = harness(POINT_BLOCK_ROWS * 100);
    const inst = h.instance(0, 2);
    h.loader.start();
    await Promise.resolve();
    h.loader.release();
    await expect(h.loader.done).rejects.toThrow(/cancelled/);
    h.releaseAll();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.table.xy.length).toBe(0);
    expect(inst._n).toBe(0);
  });

  it("an instance whose points were replaced is no longer waited for", async () => {
    const h = harness(POINT_BLOCK_ROWS * 4);
    const inst = h.instance(POINT_BLOCK_ROWS * 3, POINT_BLOCK_ROWS * 3 + 2);
    expect(h.loader.isLoaded(inst)).toBe(false);
    // An edit gives the instance arrays of its own.
    inst.points = [
      { xy: [1, 2], visible: true, complete: false, score: 0.5 },
      { xy: [3, 4], visible: true, complete: false, score: 0.5 },
    ];
    expect(h.loader.isLoaded(inst)).toBe(true);
    h.releaseAll();
    h.loader.start();
    await h.loader.done;
    // The background read did not overwrite the edit.
    expect(Array.from(inst._xy)).toEqual([1, 2, 3, 4]);
  });
});

describe("streaming reader: links of centroids and bounding boxes", () => {
  it("counts them as read", () => {
    const owners = { "identity/links": [0, 2, 4], "categories/links": [4] };
    expect(streamingUnreadMembers({ root: ["bboxes"], owners })).toEqual([]);
    // Masks (3) and ROIs (5) are still not read by the streaming reader.
    expect(
      streamingUnreadMembers({
        root: [],
        owners: { "identity/links": [0, 3], "categories/links": [5] },
      }),
    ).toEqual(["categories/links", "identity/links"]);
  });

  it("attaches them as the in-memory reader does", async () => {
    const eager = await readSlp(slpPath(TABLES), {
      openVideos: false,
      format3: "edit",
    });
    const { labels, close } = await open(TABLES);
    try {
      const summarize = (l: Labels) =>
        l.labeledFrames.map((f) => ({
          frameIdx: f.frameIdx,
          bboxes: f.bboxes.map((b) => ({
            category: b.category ?? null,
            categoryScore: b.categoryScore ?? null,
            identity: b.identity?.name ?? null,
            identityScore: b.identityScore ?? null,
          })),
          centroids: f.centroids.map((c) => ({
            category: c.category ?? null,
            categoryScore: c.categoryScore ?? null,
            identity: c.identity?.name ?? null,
            identityScore: c.identityScore ?? null,
          })),
        }));
      const streamed = summarize(labels);
      expect(streamed).toEqual(summarize(eager));
      // The fixture links a centroid and a box: the comparison is not vacuous.
      const linked = streamed.flatMap((f) => [...f.bboxes, ...f.centroids]);
      expect(linked.some((d) => d.identity !== null)).toBe(true);
      expect(linked.some((d) => d.categoryScore !== null)).toBe(true);
    } finally {
      close();
    }
  });
});
