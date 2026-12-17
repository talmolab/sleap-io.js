/**
 * Per-point metadata (`Instance.pointMetadata`), stored by SLP format 3.0 in
 * `/points/metadata/<key>` and `/pred_points/metadata/<key>` (Python
 * sleap-io PR 650).
 *
 * Fixture: `format3_point_metadata.slp`, written by Python sleap-io with
 * per-point metadata (see `tests/data/slp/gen_format3_pose_fixture.py`). Its
 * `metadata/` groups also hold members readers ignore, so it is opened with
 * `format3: "keep"`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "./bun-test";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ready, File as H5File } from "h5wasm/node";
import { readSlp, readSlpLazy } from "../src/codecs/slp/read.js";
import { readFromStreamingFile } from "../src/codecs/slp/read-streaming.js";
import {
  buildExpectedSidecars,
  buildLabelTableUpdate,
  checkInPlaceWritable,
  onDiskTablesFromFile,
  openSlpWriter,
  saveSlpToBytes,
  writeLabelTablesInPlace,
} from "../src/codecs/slp/write.js";
import { inPlacePayload } from "../src/codecs/slp/h5-streaming.js";
import { H5_WORKER_CODE } from "../src/codecs/slp/h5-worker.js";
import { loadSlpMetadata } from "../src/lite.js";
import { Instance, PredictedInstance } from "../src/model/instance.js";
import { Labels } from "../src/model/labels.js";
import { LabeledFrame } from "../src/model/labeled-frame.js";
import { Skeleton } from "../src/model/skeleton.js";
import { Video } from "../src/model/video.js";
import type { PointMetadata } from "../src/model/record-metadata.js";
import { slpPath, streamingFile } from "./slp-format3-files";

const FIXTURE = "format3_point_metadata.slp";
const KEEP = { openVideos: false, format3: "keep" } as const;

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());
const warnings = (): string[] => warn.mock.calls.map((c) => String(c[0]));

/** Per-point metadata as plain values: a `Float64Array` is tagged `f64`. */
function plain(metadata: PointMetadata) {
  return Object.fromEntries(
    Object.entries(metadata)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, values]) => [
        key,
        values instanceof Float64Array
          ? ["f64", ...Array.from(values, (v) => (Number.isNaN(v) ? "nan" : v))]
          : [...values],
      ]),
  );
}

/** The point metadata of every instance, frame by frame. */
const pointMetadataOf = (labels: Labels) =>
  labels.labeledFrames.map((f) =>
    f.instances.map((i) => plain(i.pointMetadata)),
  );

/** What Python wrote in the fixture, as every reader must read it. */
const EXPECTED = [
  // Video 0, frame 0: a user instance and a prediction.
  [
    {
      conf: ["f64", 0.5, 0.25, "nan"],
      in_crop: [true, true, false],
      source_id: [10, 20, 30],
      tag: ["a", null, "c"],
    },
    {
      note: ["clear", "occluded", "clear"],
      p_visible: ["f64", 0.875, "nan", 0.75],
      rank: [1, 2, 3],
    },
  ],
  // Video 0, frame 5: a prediction without any, and the user instance from
  // it (its whole-number `conf` was widened to float by the table).
  [{}, { conf: ["f64", 1, 2, 3], in_crop: [false, true, true] }],
  // Video 1, frame 2: a prediction.
  [{ p_visible: ["f64", 0.5, 0.5, 0.5] }],
  // Video 1, frame 7: negative.
  [],
];

async function readStreaming(name: string, lazy: boolean): Promise<Labels> {
  const { file, close } = await streamingFile(name);
  try {
    const labels = await readFromStreamingFile(
      file,
      `https://example.com/${path.basename(name)}`,
      undefined,
      false,
      undefined,
      false,
      lazy,
      false,
      false,
      false,
      "keep",
    );
    if (lazy) labels.materialize();
    return labels;
  } finally {
    close();
  }
}

const READERS: Array<[string, (file: string) => Promise<Labels>]> = [
  ["readSlp", (f) => readSlp(f, KEEP)],
  [
    "readSlpLazy",
    async (f) => {
      const labels = await readSlpLazy(f, KEEP);
      labels.materialize();
      return labels;
    },
  ],
  ["readFromStreamingFile", (f) => readStreaming(f, false)],
  ["readFromStreamingFile (lazy)", (f) => readStreaming(f, true)],
];

type DiskColumn = { kind: string; values: unknown[]; present: number[] | null };

/** The per-point metadata columns of a file, as stored. */
async function diskColumns(
  source: string | Uint8Array,
  table: "points" | "pred_points",
): Promise<Record<string, DiskColumn> | null> {
  await ready;
  let file = source as string;
  if (typeof source !== "string") {
    file = path.join(
      mkdtempSync(path.join(tmpdir(), "sleap-io-js-ptmd-")),
      "f.slp",
    );
    writeFileSync(file, source);
  }
  const h5 = new H5File(file, "r");
  try {
    // A 2.x table is a dataset, without a `metadata` group.
    if ((h5.get(table) as any)?.type !== "Group") return null;
    const md = h5.get(`${table}/metadata`) as any;
    if (!md) return null;
    const out: Record<string, DiskColumn> = {};
    for (const key of md.keys() as string[]) {
      const values = h5.get(`${table}/metadata/${key}/values`) as any;
      if (!values || values.type === "Group" || values.shape.length !== 1) {
        continue;
      }
      const present = h5.get(`${table}/metadata/${key}/present`) as any;
      const type = values.metadata.type;
      const kind =
        type === 3
          ? "str"
          : type === 1
            ? "float"
            : type === 8 || values.attrs?.kind?.value === "bool"
              ? "bool"
              : "int";
      out[key] = {
        kind,
        values: Array.from(values.value as ArrayLike<unknown>, (v) =>
          kind === "str"
            ? v instanceof Uint8Array
              ? new TextDecoder().decode(v)
              : String(v)
            : Number.isNaN(Number(v))
              ? "nan"
              : Number(v),
        ),
        present: present
          ? Array.from(present.value as ArrayLike<number>, Number)
          : null,
      };
    }
    return out;
  } finally {
    h5.close();
  }
}

/** The fixture's columns, which a save of what was read must write back. */
const fixtureColumns = async () => ({
  points: await diskColumns(slpPath(FIXTURE), "points"),
  pred_points: await diskColumns(slpPath(FIXTURE), "pred_points"),
});
const columnsOf = async (bytes: Uint8Array) => ({
  points: await diskColumns(bytes, "points"),
  pred_points: await diskColumns(bytes, "pred_points"),
});

describe("per-point metadata written by Python sleap-io", () => {
  for (const [label, read] of READERS) {
    it(`is read by ${label}`, async () => {
      const labels = await read(slpPath(FIXTURE));
      expect(pointMetadataOf(labels)).toEqual(EXPECTED);
      const summary = labels.sourceFormat!.summary;
      expect(summary.metadataKeys.points).toEqual([
        "conf",
        "in_crop",
        "source_id",
        "tag",
      ]);
      expect(summary.metadataKeys.pred_points).toEqual([
        "note",
        "p_visible",
        "rank",
      ]);
      // Members of `metadata/` that are not a key are not read.
      expect(summary.unreadTables).toEqual(
        expect.arrayContaining([
          "points/metadata/loose",
          "points/metadata/no_values",
          "pred_points/metadata/two_d",
        ]),
      );
      expect(labels.sourceFormat!.metadataKinds?.points).toEqual({
        conf: "float",
        in_crop: "bool",
        source_id: "int",
        tag: "str",
      });
    });
  }

  it("lists the predicted keys without fetching them when the streaming reader reads user instances only", async () => {
    const { file, close } = await streamingFile(FIXTURE);
    const fetched: string[] = [];
    const getDatasetValue = file.getDatasetValue.bind(file);
    file.getDatasetValue = (p: string, ...rest: unknown[]) => {
      fetched.push(p);
      // biome-ignore lint/suspicious/noExplicitAny: forwarding the stand-in
      return (getDatasetValue as any)(p, ...rest);
    };
    try {
      const labels = await readFromStreamingFile(
        file,
        "https://example.com/x.slp",
        undefined,
        false,
        undefined,
        false,
        false,
        false,
        true,
        false,
        "view",
      );
      const eager = await readSlp(slpPath(FIXTURE), KEEP);
      const userOnly = eager.labeledFrames
        .map((f) =>
          f.instances
            .filter((i) => !(i instanceof PredictedInstance))
            .map((i) => plain(i.pointMetadata)),
        )
        .filter((f) => f.length > 0);
      expect(userOnly.length).toBeGreaterThan(0);
      expect(pointMetadataOf(labels).filter((f) => f.length > 0)).toEqual(
        userOnly,
      );
      const summary = labels.sourceFormat!.summary;
      expect(summary.metadataKeys.pred_points).toEqual([
        "note",
        "p_visible",
        "rank",
      ]);
      expect(labels.sourceFormat!.metadataKinds?.pred_points).toEqual(
        eager.sourceFormat!.metadataKinds?.pred_points,
      );
      expect(summary.unreadTables).toContain("pred_points/metadata/two_d");
      expect(
        fetched.filter((p) => p.startsWith("pred_points/metadata/")),
      ).toEqual([]);
      expect(fetched).toContain("points/metadata/tag/values");
    } finally {
      close();
    }
  });

  it("is in the lite reader's summary", async () => {
    const meta = await loadSlpMetadata(
      new Uint8Array(readFileSync(slpPath(FIXTURE))),
    );
    expect(meta.format3?.metadataKeys.pred_points).toEqual([
      "note",
      "p_visible",
      "rank",
    ]);
    expect(meta.format3?.lossless).toBe(false);
  });

  it("asks without the format3 option, naming what is not read", async () => {
    const error = await readSlp(slpPath(FIXTURE), { openVideos: false }).catch(
      (e) => e,
    );
    expect(String(error.message)).toContain("points/metadata/loose");
  });

  it("is written back unchanged by an eager save", async () => {
    const bytes = await saveSlpToBytes(await readSlp(slpPath(FIXTURE), KEEP));
    const written = await columnsOf(bytes);
    const fixture = await fixtureColumns();
    // The ignored members are not written back.
    for (const t of ["points", "pred_points"] as const) {
      for (const key of ["loose", "no_values", "two_d"])
        delete fixture[t]?.[key];
    }
    expect(written).toEqual(fixture);
    const back = await readSlp(bytes, {
      ...KEEP,
      h5: { filenameHint: "x.slp" },
    });
    expect(pointMetadataOf(back)).toEqual(EXPECTED);
  });

  it("is written back by a lazy save without materializing", async () => {
    const lazy = await readSlpLazy(slpPath(FIXTURE), KEEP);
    const bytes = await saveSlpToBytes(lazy);
    expect(lazy.isLazy).toBe(true);
    expect(await columnsOf(bytes)).toEqual(
      await columnsOf(
        await saveSlpToBytes(await readSlp(slpPath(FIXTURE), KEEP)),
      ),
    );
  });

  it("is written back by the streaming writer, from a store and from frames", async () => {
    const expected = await columnsOf(
      await saveSlpToBytes(await readSlp(slpPath(FIXTURE), KEEP)),
    );
    const lazy = await readSlpLazy(slpPath(FIXTURE), KEEP);
    const fromStore = await openSlpWriter(lazy);
    fromStore.appendStore(lazy._lazyDataStore!);
    expect(await columnsOf(fromStore.close())).toEqual(expected);

    const eager = await readSlp(slpPath(FIXTURE), KEEP);
    const fromFrames = await openSlpWriter(eager);
    fromFrames.appendFrames(eager.labeledFrames);
    const bytes = fromFrames.close();
    expect(await columnsOf(bytes)).toEqual(expected);
    const back = await readSlp(bytes, {
      ...KEEP,
      h5: { filenameHint: "x.slp" },
    });
    expect(pointMetadataOf(back)).toEqual(EXPECTED);
  });

  it("is dropped without a word by a save of labels loaded for editing", async () => {
    const labels = await readSlp(slpPath(FIXTURE), {
      openVideos: false,
      format3: "edit",
    });
    expect(labels.sourceFormat!.summary.lossless).toBe(false);
    const bytes = await saveSlpToBytes(labels);
    expect(await diskColumns(bytes, "points")).toBeNull();
    expect(warnings().filter((m) => m.includes("metadata"))).toEqual([]);
  });
});

// ---- Labels built in memory -------------------------------------------------

const skeleton = new Skeleton({ nodes: ["a", "b", "c"], name: "s" });
const xy = [
  [1, 2],
  [3, 4],
  [5, 6],
];

function built(user: PointMetadata, pred: PointMetadata = {}): Labels {
  const video = new Video({ filename: "clip.mp4" });
  const frame = new LabeledFrame({
    video,
    frameIdx: 0,
    instances: [
      Instance.fromNumpy({ pointsData: xy, skeleton, pointMetadata: user }),
      PredictedInstance.fromNumpy({
        pointsData: xy,
        skeleton,
        score: 0.5,
        pointMetadata: pred,
      }),
    ],
  });
  return new Labels({
    labeledFrames: [frame],
    videos: [video],
    skeletons: [skeleton],
  });
}

describe("per-point metadata of labels built in memory", () => {
  it("makes an auto save write format 3.0, naming the keys", async () => {
    const bytes = await saveSlpToBytes(
      built({ k: [1, null, 3] }, { p: new Float64Array([0.5, Number.NaN, 1]) }),
    );
    expect(await diskColumns(bytes, "points")).toEqual({
      k: { kind: "int", values: [1, 0, 3], present: [1, 0, 1] },
    });
    expect(await diskColumns(bytes, "pred_points")).toEqual({
      p: { kind: "float", values: [0.5, "nan", 1], present: [1, 0, 1] },
    });
    expect(warnings().join("\n")).toContain(
      "metadata on points, instances, frames or bounding boxes (points: k; pred_points: p)",
    );
  });

  it('is dropped with a warning by slpVersion: "v2"', async () => {
    const bytes = await saveSlpToBytes(built({ k: ["x", "y", "z"] }), {
      slpVersion: "v2",
    });
    expect(await diskColumns(bytes, "points")).toBeNull();
    expect(warnings().join("\n")).toContain(
      "Point, instance, frame and bounding box metadata can't be stored",
    );
  });

  it("writes no metadata group without any, and keeps the tables apart", async () => {
    const none = await saveSlpToBytes(built({}), { slpVersion: "v3" });
    expect(await diskColumns(none, "points")).toBeNull();
    expect(await diskColumns(none, "pred_points")).toBeNull();
    const userOnly = await saveSlpToBytes(built({ k: [true, true, false] }));
    expect(await diskColumns(userOnly, "points")).toEqual({
      k: { kind: "bool", values: [1, 1, 0], present: null },
    });
    expect(await diskColumns(userOnly, "pred_points")).toBeNull();
  });

  it("counts a column holding no value as missing, whatever the key's kind", async () => {
    const labels = built({ tag: ["a", "b", "c"] });
    const other = Instance.fromNumpy({
      pointsData: xy,
      skeleton,
      pointMetadata: { tag: new Float64Array(3).fill(Number.NaN) },
    });
    labels.labeledFrames[0].instances.push(other);
    const bytes = await saveSlpToBytes(labels);
    expect(await diskColumns(bytes, "points")).toEqual({
      tag: {
        kind: "str",
        values: ["a", "b", "c", "", "", ""],
        present: [1, 1, 1, 0, 0, 0],
      },
    });
  });

  it("refuses mixed kinds and wrong lengths before anything is written", async () => {
    expect(() =>
      Instance.fromNumpy({
        pointsData: xy,
        skeleton,
        pointMetadata: { k: [1, "a", 2] },
      }),
    ).toThrow(TypeError);
    expect(() =>
      Instance.fromNumpy({
        pointsData: xy,
        skeleton,
        pointMetadata: { k: [1, 2] },
      }),
    ).toThrow(RangeError);
    const mixed = built({ k: [1, 2, 3] });
    mixed.labeledFrames[0].instances.push(
      Instance.fromNumpy({
        pointsData: xy,
        skeleton,
        pointMetadata: { k: ["a", "b", "c"] },
      }),
    );
    await expect(saveSlpToBytes(mixed)).rejects.toThrow(
      /points.*different kinds/,
    );
    const short = built({});
    short.labeledFrames[0].instances[0].pointMetadata = { k: [1] };
    await expect(saveSlpToBytes(short)).rejects.toThrow(RangeError);
  });

  it("is copied, not shared, by copy and extract", () => {
    const labels = built({ k: [1, 2, 3] });
    for (const copy of [labels.copy(), labels.extract([0])]) {
      const inst = copy.labeledFrames[0].instances[0];
      expect(plain(inst.pointMetadata)).toEqual({ k: [1, 2, 3] });
      (inst.pointMetadata.k as number[])[0] = 9;
    }
    expect(plain(labels.labeledFrames[0].instances[0].pointMetadata)).toEqual({
      k: [1, 2, 3],
    });
  });

  it("follows the points when a merge maps them to another node order", async () => {
    const base = new Labels({ skeletons: [skeleton] });
    const reordered = new Skeleton({ nodes: ["c", "a", "b"], name: "s" });
    const video = new Video({ filename: "clip.mp4" });
    base.videos.push(video);
    const other = new Labels({
      videos: [video],
      skeletons: [reordered],
      labeledFrames: [
        new LabeledFrame({
          video,
          frameIdx: 0,
          instances: [
            Instance.fromNumpy({
              pointsData: xy,
              skeleton: reordered,
              pointMetadata: {
                tag: ["for c", "for a", null],
                p: new Float64Array([3, 1, 2]),
              },
            }),
          ],
        }),
      ],
    });
    await base.merge(other);
    const inst = base.labeledFrames[0].instances[0];
    expect(inst.skeleton).toBe(skeleton);
    expect(plain(inst.pointMetadata)).toEqual({
      p: ["f64", 1, 2, 3],
      tag: ["for a", null, "for c"],
    });
  });
});

// ---- Instances whose point count differs from their skeleton --------------

/** `n` points named after `skeleton`'s nodes, then `extra-<i>`. */
function pointsOf(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    xy: [i, i] as [number, number],
    visible: true,
    complete: false,
    name: skeleton.nodeNames[i] ?? `extra-${i}`,
  }));
}

/** Labels of one user instance per frame, `n` points each, tagged `<n>:<i>`. */
function uneven(...counts: number[]): Labels {
  const video = new Video({ filename: "clip.mp4" });
  return new Labels({
    videos: [video],
    skeletons: [skeleton],
    labeledFrames: counts.map(
      (n, f) =>
        new LabeledFrame({
          video,
          frameIdx: f,
          instances: [
            new Instance({
              points: pointsOf(n),
              skeleton,
              pointMetadata: {
                tag: Array.from({ length: n }, (_, i) => `${f}:${i}`),
                p: Float64Array.from({ length: n }, (_, i) => f + i / 10),
              },
            }),
          ],
        }),
    ),
  });
}

/** What reads back: one row per node, cut or padded with "no value". */
function expectedUneven(...counts: number[]) {
  return counts.map((n, f) => [
    plain({
      tag: [0, 1, 2].map((i) => (i < n ? `${f}:${i}` : null)),
      p: Float64Array.from([0, 1, 2], (i) => (i < n ? f + i / 10 : Number.NaN)),
    }),
  ]);
}

describe("per-point metadata of instances whose point count differs from the skeleton", () => {
  // The point writers write one row per node, padding a short instance and
  // truncating a long one; the metadata columns follow those rows.
  for (const [what, counts] of [
    ["too few points", [2, 3]],
    ["too many points", [4, 3]],
    ["counts whose totals cancel out", [4, 2, 3]],
  ] as Array<[string, number[]]>) {
    it(`keeps the values on their points with ${what}`, async () => {
      const bytes = await saveSlpToBytes(uneven(...counts));
      const back = await readSlp(bytes, {
        ...KEEP,
        h5: { filenameHint: "x.slp" },
      });
      expect(pointMetadataOf(back)).toEqual(expectedUneven(...counts));

      const labels = uneven(...counts);
      const writer = await openSlpWriter(labels, { slpVersion: "v3" });
      writer.appendFrames(labels.labeledFrames.slice(0, 1));
      writer.appendFrames(labels.labeledFrames.slice(1));
      const streamed = await readSlp(writer.close(), {
        ...KEEP,
        h5: { filenameHint: "x.slp" },
      });
      expect(pointMetadataOf(streamed)).toEqual(expectedUneven(...counts));
    });
  }

  it("refuses a column without one value per point before the stream writer writes the batch", async () => {
    const labels = uneven(2, 3);
    labels.labeledFrames[1].instances[0].pointMetadata.tag = ["x"];
    const writer = await openSlpWriter(labels, { slpVersion: "v3" });
    writer.appendFrames(labels.labeledFrames.slice(0, 1));
    expect(() => writer.appendFrames(labels.labeledFrames.slice(1))).toThrow(
      RangeError,
    );
    const back = await readSlp(writer.close(), {
      ...KEEP,
      h5: { filenameHint: "x.slp" },
    });
    expect(pointMetadataOf(back)).toEqual(expectedUneven(2));
  });
});

// ---- In-place saves ---------------------------------------------------------

function tempCopy(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "sleap-io-js-ptmd-"));
  const file = path.join(dir, path.basename(name));
  copyFileSync(slpPath(name), file);
  return file;
}

describe("in-place saves", () => {
  it("send a file holding per-point metadata to a full save", async () => {
    await ready;
    const file = tempCopy(FIXTURE);
    const labels = await readSlp(file, KEEP);
    const update = buildLabelTableUpdate(labels);
    const sidecars = buildExpectedSidecars(labels);
    const h5 = new H5File(file, "r");
    const gate = checkInPlaceWritable(update, onDiskTablesFromFile(h5), {
      onDisk: sidecars,
      expected: sidecars,
    });
    h5.close();
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.reason).toContain("per-point metadata");
  });

  it("are refused by both writers when the file holds per-point metadata", async () => {
    await ready;
    const file = tempCopy(FIXTURE);
    const before = readFileSync(file);
    const labels = await readSlp(file, KEEP);
    for (const inst of labels.labeledFrames.flatMap((f) => f.instances)) {
      inst.pointMetadata = {};
    }
    const update = buildLabelTableUpdate(labels);
    const h5 = new H5File(file, "a");
    expect(() => writeLabelTablesInPlace(h5, update)).toThrow(
      /per-point metadata/,
    );
    h5.close();
    const dest = new H5File(file, "a");
    const run = new Function(
      "self",
      `${H5_WORKER_CODE}\nreturn function(d, p) { currentDestFile = d; return updateLabelsInPlace(p); };`,
    )({ postMessage() {} });
    expect(() => run(dest, inPlacePayload(update).payload)).toThrow(
      /per-point metadata/,
    );
    dest.close();
    expect(Buffer.compare(readFileSync(file), before)).toBe(0);
  });

  it("refuse labels holding per-point metadata before building a payload", () => {
    const update = buildLabelTableUpdate(built({ k: [1, 2, 3] }));
    expect(update.layout).toBe("v3");
    expect(() => inPlacePayload(update)).toThrow(/per-point metadata/);
  });
});
