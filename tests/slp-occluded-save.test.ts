/**
 * Occluded estimates (hidden points with coordinates) need SLP format 3.0, as
 * in Python sleap-io #628: readers clear the hidden coordinates of 2.x files
 * by default (`cleanLegacyPoints`), so only format 3.0 keeps them.
 *
 * - `slpVersion: "auto"` writes format 3.0 for labels holding one, with the
 *   "2.x layout can't store it" warning;
 * - except labels loaded from a file older than 3.0 with
 *   `cleanLegacyPoints: false` (kept by copy, extract and materialize; ended
 *   by a save in format 3.0): their hidden coordinates are the file's stale
 *   positions, and a save keeps the 2.x layout;
 * - an explicit `"v2"` writes the coordinates and warns; it doesn't refuse.
 *
 * Reading is unchanged (see slp-legacy-points.test.ts).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ready, File as H5File } from "h5wasm/node";
import { describe, it, expect, beforeEach, afterEach, vi } from "./bun-test";
import { readSlp, readSlpLazy } from "../src/codecs/slp/read.js";
import { readFromStreamingFile } from "../src/codecs/slp/read-streaming.js";
import {
  buildExpectedSidecars,
  buildLabelTableUpdate,
  checkInPlaceWritable,
  markSavedToSource,
  onDiskTablesFromFile,
  openSlpWriter,
  resolveSlpVersion,
  saveSlpStructureToBytes,
  saveSlpToBytes,
} from "../src/codecs/slp/write.js";
import type { SlpVersion } from "../src/codecs/slp/slp-version.js";
import {
  Instance,
  LabeledFrame,
  Labels,
  loadSlp,
  PredictedInstance,
  Skeleton,
  Video,
} from "../src/index.js";
import type { Point } from "../src/model/instance.js";
import { slpBytes, slpPath, streamingFile } from "./slp-format3-files";
import {
  logSleapIoVersion,
  SLEAP_IO_REQUIREMENT,
  UV_SLEAP_IO_PYTHON,
} from "./sleap-io-requirement.js";

const LEGACY = "py_legacy_hidden.slp";
const OCCLUDED_WARNING =
  "occluded point(s) (hidden, with estimated coordinates)";
const V2_WARNING =
  "occluded point(s) (hidden, with estimated coordinates) in the SLP 2.x layout";

const UNLABELED = 0;
const OCCLUDED = 1;
const VISIBLE = 2;
const ABSENT = 3;

function state(p: Point): number {
  const labeled = p.labeled !== false || p.visible;
  const located = Number.isFinite(p.xy[0]) && Number.isFinite(p.xy[1]);
  if (!labeled) return UNLABELED;
  if (located && p.visible) return VISIBLE;
  if (located) return OCCLUDED;
  return ABSENT;
}

const states = (labels: Labels) =>
  labels.labeledFrames.flatMap((lf) =>
    lf.instances.map((inst) => inst.points.map(state)),
  );

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});
const warnings = (): string[] => warn.mock.calls.map((c) => String(c[0]));

const SKELETON = new Skeleton({ nodes: ["a", "b", "c"], edges: [] });

/** A user and a predicted instance with a visible, an occluded and an absent point. */
function occludedLabels(): Labels {
  const points = (): Point[] => [
    { xy: [1, 2], visible: true, complete: false },
    { xy: [3, 4], visible: false, complete: false },
    { xy: [Number.NaN, Number.NaN], visible: false, complete: false },
  ];
  const video = new Video({ filename: "occluded.mp4" });
  return new Labels({
    labeledFrames: [
      new LabeledFrame({
        video,
        frameIdx: 0,
        instances: [
          new Instance({ points: points(), skeleton: SKELETON }),
          new PredictedInstance({
            points: points().map((p) => ({ ...p, score: 0.5 })),
            skeleton: SKELETON,
            score: 0.9,
          }),
        ],
      }),
    ],
    videos: [video],
    skeletons: [SKELETON],
  });
}

const OCCLUDED_STATES = [
  [VISIBLE, OCCLUDED, ABSENT],
  [VISIBLE, OCCLUDED, ABSENT],
];

/** The `format_id` attribute, read directly. */
async function storedFormatId(bytes: Uint8Array): Promise<number> {
  const { FS } = (await ready) as unknown as {
    FS: {
      writeFile: (p: string, d: Uint8Array) => void;
      unlink: (p: string) => void;
    };
  };
  const name = `occluded-${Math.random().toString(16).slice(2)}.slp`;
  FS.writeFile(name, bytes);
  const f = new H5File(name, "r");
  try {
    return Number((f.get("metadata") as any).attrs.format_id.value);
  } finally {
    f.close();
    FS.unlink(name);
  }
}

/** The stored rows of the point tables of a 2.x file. */
async function storedPoints(bytes: Uint8Array): Promise<unknown> {
  const { FS } = (await ready) as unknown as {
    FS: {
      writeFile: (p: string, d: Uint8Array) => void;
      unlink: (p: string) => void;
    };
  };
  const name = `occluded-${Math.random().toString(16).slice(2)}.slp`;
  FS.writeFile(name, bytes);
  const f = new H5File(name, "r");
  try {
    const rows = (table: string) =>
      ((f.get(table) as any).value as number[][]).map((r) =>
        r.slice(0, 3).map((v) => (Number.isNaN(Number(v)) ? null : Number(v))),
      );
    return { points: rows("points"), pred_points: rows("pred_points") };
  } finally {
    f.close();
    FS.unlink(name);
  }
}

describe("labels holding occluded estimates", () => {
  it('"auto" writes format 3.0 with the layout warning, and they read back', async () => {
    const bytes = await saveSlpToBytes(occludedLabels());
    expect(await storedFormatId(bytes)).toBe(3);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(`2 ${OCCLUDED_WARNING}`);
    for (const lazy of [false, true]) {
      const back = await loadSlp(bytes, { openVideos: false, lazy });
      if (lazy) back.materialize();
      expect(states(back)).toEqual(OCCLUDED_STATES);
    }
  });

  it("resolveSlpVersion names them", () => {
    expect(resolveSlpVersion(occludedLabels(), "auto", { warn: false })).toBe(
      "v3",
    );
    expect(warnings()).toEqual([]);
  });

  for (const lazy of [false, true]) {
    it(`an explicit "v2" writes the coordinates and warns (${lazy ? "lazy" : "eager"} save)`, async () => {
      let labels = occludedLabels();
      if (lazy) {
        // Lazy labels holding occluded estimates: from a 3.0 file.
        const v3 = await saveSlpToBytes(labels, { slpVersion: "v3" });
        labels = await loadSlp(v3, { openVideos: false, lazy: true });
        expect(labels.isLazy).toBe(true);
        warn.mockClear();
      }
      const bytes = await saveSlpToBytes(labels, { slpVersion: "v2" });
      expect(await storedFormatId(bytes)).toBeLessThan(3);
      expect(warnings().filter((w) => w.includes(V2_WARNING))).toHaveLength(1);
      // A raw read keeps them, a default read clears them.
      const raw = await loadSlp(bytes, {
        openVideos: false,
        cleanLegacyPoints: false,
      });
      expect(states(raw)).toEqual(OCCLUDED_STATES);
      const cleaned = await loadSlp(bytes, { openVideos: false });
      expect(states(cleaned)).toEqual([
        [VISIBLE, ABSENT, ABSENT],
        [VISIBLE, ABSENT, ABSENT],
      ]);
    });
  }

  it('an explicit "v2" refuses unlabelled points before warning about estimates', async () => {
    const labels = occludedLabels();
    labels.labeledFrames[0].instances[0].points[2].labeled = false;
    await expect(saveSlpToBytes(labels, { slpVersion: "v2" })).rejects.toThrow(
      /unlabelled/,
    );
    expect(warnings().some((w) => w.includes(V2_WARNING))).toBe(false);
  });

  it("a set is written in format 3.0 when any of them holds one", () => {
    const plain = occludedLabels();
    for (const inst of plain.labeledFrames[0].instances) {
      inst.points[1].xy = [Number.NaN, Number.NaN];
    }
    expect(resolveSlpVersion(plain, "auto", { warn: false })).toBe("v2");
    expect(
      resolveSlpVersion([plain, occludedLabels()], "auto", { warn: false }),
    ).toBe("v3");
  });
});

describe("labels loaded raw from a file older than 3.0", () => {
  const RAW = { openVideos: false, cleanLegacyPoints: false } as const;

  /** Read the legacy fixture raw through the streaming reader. */
  async function readStreamingRaw(lazy: boolean): Promise<Labels> {
    const store = (await readSlpLazy(slpPath(LEGACY), RAW))._lazyDataStore;
    if (!store) throw new Error("no lazy store");
    const { file, close } = await streamingFile(LEGACY, {
      frames: store.framesData,
      instances: store.instancesData,
      points: store.pointsData,
      pred_points: store.predPointsData,
    });
    try {
      return await readFromStreamingFile(
        file,
        `https://example.com/${LEGACY}`,
        undefined,
        false,
        undefined,
        false,
        lazy,
        false,
        false,
        false,
        undefined,
        false,
        { cleanLegacyPoints: false },
      );
    } finally {
      close();
    }
  }

  const loads: Record<string, () => Promise<Labels>> = {
    eager: () => readSlp(slpPath(LEGACY), RAW),
    lazy: () => readSlpLazy(slpPath(LEGACY), RAW),
    "lazy, materialized": async () => {
      const labels = await readSlpLazy(slpPath(LEGACY), RAW);
      labels.materialize();
      return labels;
    },
    "streaming (eager)": () => readStreamingRaw(false),
    "streaming (lazy)": () => readStreamingRaw(true),
    "eager, copied": async () => (await readSlp(slpPath(LEGACY), RAW)).copy(),
    "lazy, copied": async () =>
      (await readSlpLazy(slpPath(LEGACY), RAW)).copy(),
    "eager, extracted": async () =>
      (await readSlp(slpPath(LEGACY), RAW)).extract([0, 1]),
  };

  for (const [label, load] of Object.entries(loads)) {
    it(`keep the 2.x layout and their points (${label})`, async () => {
      const source = slpBytes(LEGACY);
      const labels = await load();
      // They hold hidden points with coordinates (the file's stale ones).
      expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v2");
      // Saved twice, without a warning, the points stay as stored.
      const once = await saveSlpToBytes(labels);
      const twice = await saveSlpToBytes(labels);
      expect(warnings()).toEqual([]);
      for (const bytes of [once, twice]) {
        expect(await storedFormatId(bytes)).toBeLessThan(3);
        expect(await storedPoints(bytes)).toEqual(await storedPoints(source));
      }
    });
  }

  it("a new occluded estimate on default-loaded legacy labels needs 3.0", async () => {
    const labels = await readSlp(slpPath(LEGACY), { openVideos: false });
    // Cleaned: no hidden coordinates, so the 2.x layout.
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v2");
    labels.labeledFrames[0].instances[0].points[1].xy = [5, 6];
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v3");
  });

  it("a format 3.0 copy keeps the exception; a source save ends it", async () => {
    const labels = await readSlp(slpPath(LEGACY), RAW);
    // A copy (savedToSource omitted) leaves the raw-legacy exception intact.
    const copy = await saveSlpToBytes(labels, { slpVersion: "v3" });
    expect(await storedFormatId(copy)).toBe(3);
    expect(labels._rawLegacyPoints).toBe(true);
    expect(labels._slpLayout).toBeNull();
    expect(labels.sourceFormatId).toBeCloseTo(1.4);
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v2");
    // And the copy itself reads back as occluded from the 3.0 file.
    const back = await loadSlp(copy, { openVideos: false });
    expect(states(back)[0][1]).toBe(OCCLUDED);

    // Marking the save as written to the source ends the exception.
    const v3 = await saveSlpToBytes(labels, {
      slpVersion: "v3",
      savedToSource: true,
    });
    expect(await storedFormatId(v3)).toBe(3);
    expect(labels._rawLegacyPoints).toBe(false);
    expect(labels._slpLayout).toBe("v3");
    expect(labels.sourceFormatId).toBe(3);
    // The stale positions are occluded estimates from now on (the limit
    // Python documents): an explicit 2.x save warns about them.
    await saveSlpToBytes(labels, { slpVersion: "v2" });
    expect(warnings().some((w) => w.includes(V2_WARNING))).toBe(true);

    // Lazy raw legacy labels: copy leaves both flags set; markSavedToSource
    // with explicit layout: "v3" clears both.
    const lazy = await readSlpLazy(slpPath(LEGACY), RAW);
    await saveSlpToBytes(lazy, { slpVersion: "v3" });
    expect(lazy._rawLegacyPoints).toBe(true);
    expect(lazy._lazyDataStore?.rawLegacyPoints).toBe(true);
    expect(lazy._slpLayout).toBeNull();
    markSavedToSource(lazy, { layout: "v3" });
    expect(lazy._rawLegacyPoints).toBe(false);
    expect(lazy._lazyDataStore?.rawLegacyPoints).toBe(false);
    expect(lazy._slpLayout).toBe("v3");
    expect(lazy.sourceFormatId).toBe(3);
  });

  it("background autosave (saveSlpStructureToBytes) of a 2.x project with an occluded point does not mutate layout or break undo", async () => {
    const labels = await readSlp(slpPath(LEGACY), { openVideos: false });
    expect(labels._slpLayout).toBeNull();
    expect(labels.sourceFormatId).toBeCloseTo(1.4);
    expect(labels._rawLegacyPoints).toBe(false);
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v2");

    // Hide a visible point while keeping its coordinates (occluded estimate).
    const pt = labels.labeledFrames[1].instances[0].points[0];
    expect(pt.visible).toBe(true);
    pt.visible = false;
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v3");

    // Background autosave writes a 3.0 draft without savedToSource: must NOT
    // mutate _slpLayout, _sourceFormatId, or _rawLegacyPoints.
    const draft = await saveSlpStructureToBytes(labels, {
      embed: false,
      preview: false,
    });
    expect(await storedFormatId(draft)).toBe(3);
    expect(labels._slpLayout).toBeNull();
    expect(labels.sourceFormatId).toBeCloseTo(1.4);
    expect(labels._rawLegacyPoints).toBe(false);

    // Undo (restore visibility): project cleanly reverts to 2.x layout!
    pt.visible = true;
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v2");
    expect(buildLabelTableUpdate(labels).layout).toBeUndefined();
  });

  it("count per set of labels", () => {
    return readSlp(slpPath(LEGACY), RAW).then((raw) => {
      expect(resolveSlpVersion([raw], "auto", { warn: false })).toBe("v2");
      expect(
        resolveSlpVersion([raw, occludedLabels()], "auto", { warn: false }),
      ).toBe("v3");
    });
  });

  it("treat every hidden coordinate as stale, also ones added after the load", async () => {
    const labels = await readSlp(slpPath(LEGACY), RAW);
    labels.labeledFrames[0].instances[0].points[3].xy = [9, 9];
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v2");
  });

  it("keep the flag of the labels merged into; fresh labels don't get it", async () => {
    const raw = await readSlp(slpPath(LEGACY), RAW);
    // Merging occluded estimates into raw legacy labels: still exempt.
    await raw.merge(occludedLabels());
    expect(raw._rawLegacyPoints).toBe(true);
    expect(resolveSlpVersion(raw, "auto", { warn: false })).toBe("v2");
    // Raw legacy labels merged into labels with no frames: the target takes
    // their flag and source, as in Python, so a save keeps the 2.x layout.
    const fresh = new Labels();
    await fresh.merge(await readSlp(slpPath(LEGACY), RAW));
    expect(fresh._rawLegacyPoints).toBe(true);
    expect(fresh.sourceFormatId).toBeCloseTo(1.4);
    expect(resolveSlpVersion(fresh, "auto", { warn: false })).toBe("v2");
    const saved = await saveSlpToBytes(fresh);
    expect(await storedFormatId(saved)).toBeLessThan(3);
    expect(warnings()).toEqual([]);
    // A target that already has frames keeps its own (no) flag.
    const busy = occludedLabels();
    await busy.merge(await readSlp(slpPath(LEGACY), RAW));
    expect(busy._rawLegacyPoints).toBe(false);
    expect(busy.sourceFormatId).toBeNull();
    // Labels built from the frames of raw legacy labels don't carry it.
    const rebuilt = new Labels({
      labeledFrames: (await readSlp(slpPath(LEGACY), RAW)).labeledFrames,
    });
    expect(resolveSlpVersion(rebuilt, "auto", { warn: false })).toBe("v3");
  });

  it("a lazy clean-up also cleans the frames already read", async () => {
    const labels = await readSlpLazy(slpPath(LEGACY), RAW);
    // A frame shown before the clean-up.
    const shown = labels.frameAt(0);
    if (!shown) throw new Error("no frame");
    expect(state(shown.instances[0].points[1])).toBe(OCCLUDED);
    expect(labels.cleanLegacyPoints()).toBe(5);
    expect(state(shown.instances[0].points[1])).toBe(ABSENT);
    labels.materialize();
    expect(labels.labeledFrames[0]).toBe(shown);
    // No stale position comes back as an estimate.
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v2");
    await saveSlpToBytes(labels);
    expect(warnings()).toEqual([]);
  });

  it("an adopted flag wins over estimates merged in later, as in Python", async () => {
    const labels = new Labels();
    await labels.merge(await readSlp(slpPath(LEGACY), RAW));
    await labels.merge(occludedLabels());
    expect(labels._rawLegacyPoints).toBe(true);
    const saved = await saveSlpToBytes(labels);
    expect(await storedFormatId(saved)).toBeLessThan(3);
    expect(warnings()).toEqual([]);
  });

  it("an emptied target read from a 3.0 file adopts the flag too, as in Python", async () => {
    // Python decides by having no frames, and the adopted source format id
    // then says the labels came from the old file.
    const labels = await readSlp(slpPath("py_point_states.slp"), {
      openVideos: false,
    });
    expect(labels.sourceFormatId).toBe(3);
    labels.labeledFrames = [];
    await labels.merge(await readSlp(slpPath(LEGACY), RAW));
    expect(labels._rawLegacyPoints).toBe(true);
    expect(labels.sourceFormatId).toBeCloseTo(1.4);
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v2");
  });

  it("a 2.x save keeps the flag", async () => {
    const labels = await readSlp(slpPath(LEGACY), RAW);
    await saveSlpToBytes(labels, { slpVersion: "v2" });
    expect(labels._rawLegacyPoints).toBe(true);
    expect(warnings()).toEqual([]);
  });

  it("an in-place save of default-loaded 2.x labels with a hidden point refuses, naming why", async () => {
    await ready;
    const {
      mkdtempSync: mk,
      rmSync: rm,
      writeFileSync: wr,
    } = await import("node:fs");
    const dir = mk(join(tmpdir(), "occluded-inplace-"));
    const file = join(dir, "legacy.slp");
    wr(file, slpBytes(LEGACY));
    try {
      const labels = await readSlp(file, { openVideos: false });
      // Hide a visible point: an occluded estimate.
      labels.labeledFrames[1].instances[0].points[0].visible = false;
      const update = buildLabelTableUpdate(labels);
      expect(update.layout).toBe("v3");
      const h5 = new H5File(file, "r");
      try {
        const sidecars = buildExpectedSidecars(labels);
        const gate = checkInPlaceWritable(update, onDiskTablesFromFile(h5), {
          onDisk: sidecars,
          expected: sidecars,
        });
        expect(gate.ok).toBe(false);
        expect((gate as { reason: string }).reason).toContain(
          "1 occluded point(s) (hidden, with estimated coordinates)",
        );
      } finally {
        h5.close();
      }
    } finally {
      rm(dir, { recursive: true, force: true });
    }
  });

  it("frames appended to a 2.x streaming writer warn about estimates", async () => {
    const labels = occludedLabels();
    const writer = await openSlpWriter(
      { skeletons: labels.skeletons, videos: labels.videos, tracks: [] },
      { slpVersion: "v2" },
    );
    try {
      writer.appendFrames(labels.labeledFrames);
    } finally {
      writer.close();
    }
    expect(warnings().filter((w) => w.includes(V2_WARNING))).toHaveLength(1);
  });

  it("keep the 2.x layout through the streaming writer's appendStore", async () => {
    const labels = await readSlpLazy(slpPath(LEGACY), RAW);
    const store = labels._lazyDataStore;
    if (!store) throw new Error("no lazy store");
    const writer = await openSlpWriter(
      {
        skeletons: store.skeletons,
        videos: store.videos,
        tracks: store.tracks,
      },
      { slpVersion: "v2" },
    );
    let bytes: Uint8Array;
    try {
      writer.appendStore(store);
    } finally {
      bytes = writer.close();
    }
    expect(warnings()).toEqual([]);
    const back = await loadSlp(bytes, RAW);
    expect(states(back)).toEqual(states(await readSlp(slpPath(LEGACY), RAW)));
  });
});

describe("hiding a point and saving with the defaults", () => {
  it("keeps its position: the save writes format 3.0", async () => {
    // Labels saved and read back with the defaults (the 2.x layout).
    const plain = occludedLabels();
    for (const inst of plain.labeledFrames[0].instances) {
      inst.points[1].visible = true;
    }
    const v2 = await saveSlpToBytes(plain);
    expect(await storedFormatId(v2)).toBeLessThan(3);
    const labels = await loadSlp(v2, { openVideos: false });
    // Hide a point: it keeps its coordinates, an occluded estimate.
    labels.labeledFrames[0].instances[0].points[1].visible = false;
    const saved = await saveSlpToBytes(labels);
    expect(await storedFormatId(saved)).toBe(3);
    expect(warnings().some((w) => w.includes(OCCLUDED_WARNING))).toBe(true);
    const back = await loadSlp(saved, { openVideos: false });
    const point = back.labeledFrames[0].instances[0].points[1];
    expect(point.xy).toEqual([3, 4]);
    expect(state(point)).toBe(OCCLUDED);
    // Showing it again gives its position back.
    point.visible = true;
    expect(point.xy).toEqual([3, 4]);
  });
});

describe("Labels.sourceFormatId", () => {
  const RAW = { openVideos: false, cleanLegacyPoints: false } as const;

  it("is the format_id of the file read, and follows copies", async () => {
    const legacy = await readSlp(slpPath(LEGACY), RAW);
    expect(legacy.sourceFormatId).toBeCloseTo(1.4);
    expect(legacy.copy().sourceFormatId).toBe(legacy.sourceFormatId);
    expect(legacy.extract([0]).sourceFormatId).toBe(legacy.sourceFormatId);
    const lazy = await readSlpLazy(slpPath(LEGACY), RAW);
    lazy.materialize();
    expect(lazy.sourceFormatId).toBe(legacy.sourceFormatId);
    const v3 = await readSlp(slpPath("py_point_states.slp"), {
      openVideos: false,
    });
    expect(v3.sourceFormatId).toBe(3);
    expect(occludedLabels().sourceFormatId).toBeNull();
    expect(
      new Labels({ labeledFrames: legacy.labeledFrames }).sourceFormatId,
    ).toBeNull();
  });

  it("follows source saves as Python's does, leaves copies unchanged, and merge keeps the target's", async () => {
    const legacy = await readSlp(slpPath(LEGACY), RAW);
    // Copies do not change sourceFormatId.
    await saveSlpToBytes(legacy, { slpVersion: "v3" });
    expect(legacy.sourceFormatId).toBeCloseTo(1.4);
    // Source saves update sourceFormatId.
    await saveSlpToBytes(legacy, { slpVersion: "v2", savedToSource: true });
    expect(legacy.sourceFormatId).toBeCloseTo(1.4);
    await saveSlpToBytes(legacy, { slpVersion: "v3", savedToSource: true });
    expect(legacy.sourceFormatId).toBe(3);
    // A 2.x copy of a 3.0-saved labels leaves sourceFormatId at 3; a 2.x
    // source save clears it to null.
    await saveSlpToBytes(legacy, { slpVersion: "v2" });
    expect(legacy.sourceFormatId).toBe(3);
    markSavedToSource(legacy, { layout: "v2" });
    expect(legacy.sourceFormatId).toBeNull();
    const built = occludedLabels();
    await saveSlpToBytes(built, { slpVersion: "v2", savedToSource: true });
    expect(built.sourceFormatId).toBeNull();
    const target = await readSlp(slpPath(LEGACY), RAW);
    await target.merge(occludedLabels());
    expect(target.sourceFormatId).toBeCloseTo(1.4);
  });
});

describe("Labels.cleanLegacyPoints", () => {
  const RAW = { openVideos: false, cleanLegacyPoints: false } as const;
  const PYTHON = JSON.parse(
    readFileSync(slpPath("python_parity.json"), "utf8"),
  )[LEGACY];
  const pythonStates = (mode: string) =>
    PYTHON.reads[mode].flatMap(
      (f: { instances: Array<{ states: number[] }> }) =>
        f.instances.map((i) => i.states),
    );

  for (const lazy of [false, true]) {
    for (const [mode, expected] of [
      ["absent", 5],
      ["unlabeled", 6],
    ] as const) {
      it(`cleans raw legacy labels as Python's ${mode} read (${lazy ? "lazy" : "eager"})`, async () => {
        const labels = lazy
          ? await readSlpLazy(slpPath(LEGACY), RAW)
          : await readSlp(slpPath(LEGACY), RAW);
        expect(labels._rawLegacyPoints).toBe(true);
        expect(labels.cleanLegacyPoints(mode)).toBe(expected);
        if (lazy) labels.materialize();
        expect(states(labels)).toEqual(
          pythonStates(mode === "absent" ? "default" : "unlabeled"),
        );
        // Nothing left to clean.
        expect(labels.cleanLegacyPoints(mode)).toBe(0);
        // The exception ends: a new estimate now needs format 3.0.
        expect(labels._rawLegacyPoints).toBe(false);
        if (mode === "absent") {
          expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v2");
          labels.labeledFrames[0].instances[0].points[1].xy = [5, 6];
          expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v3");
        }
      });
    }
  }

  it("leaves default-loaded, 3.0 and in-memory labels as they are", async () => {
    expect(
      (
        await readSlp(slpPath(LEGACY), { openVideos: false })
      ).cleanLegacyPoints(),
    ).toBe(0);
    const v3 = await readSlp(slpPath("py_point_states.slp"), {
      openVideos: false,
    });
    const before = states(v3);
    expect(v3.cleanLegacyPoints("unlabeled")).toBe(0);
    expect(states(v3)).toEqual(before);
    const built = occludedLabels();
    expect(built.cleanLegacyPoints()).toBe(0);
    expect(states(built)).toEqual(OCCLUDED_STATES);
  });

  it("refuses an unknown mode", async () => {
    const labels = await readSlp(slpPath(LEGACY), RAW);
    expect(() =>
      labels.cleanLegacyPoints("hidden" as unknown as "absent"),
    ).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// Live cross-check with Python sleap-io, both directions, when the version
// under test has the rule (sleap-io #628); skipped otherwise.
// ---------------------------------------------------------------------------

// Skipped while the sleap-io under test lacks the rule (the CI pins do until
// sleap-io #628 is merged); in the 0.10 CI job a Python that can't run at all
// fails the check instead of skipping it.
const LIVE_REQUIRED = /@(?:main|release\/0\.10)\b|[=~<>]=?\s*0\.10/.test(
  SLEAP_IO_REQUIREMENT,
);
/**
 * Whether the sleap-io under test has the rule, judged by what it does: a
 * default save of an occluded point writes format 3.0. Prints False when it
 * writes the 2.x layout, or can't build or save the labels.
 */
const PY_PROBE = `
import os, tempfile, warnings
try:
    import h5py
    import numpy as np
    import sleap_io as sio
    sk = sio.Skeleton(nodes=["a", "b"])
    inst = sio.Instance.from_numpy(np.array([[1, 2], [3, 4]], float), skeleton=sk)
    inst.points["visible"][1] = False
    video = sio.Video(filename="probe.mp4", open_backend=False)
    labels = sio.Labels([sio.LabeledFrame(video=video, frame_idx=0, instances=[inst])],
                        videos=[video], skeletons=[sk])
    path = os.path.join(tempfile.mkdtemp(), "probe.slp")
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        sio.save_slp(labels, path)
    with h5py.File(path, "r") as f:
        print(float(f["metadata"].attrs["format_id"]) >= 3.0)
except Exception:
    print(False)
`;

const PROBE = ((): { ran: boolean; has: boolean; error?: string } => {
  if (process.env.SLEAP_IO_SKIP_PYTHON_TESTS === "1" && !LIVE_REQUIRED) {
    return { ran: false, has: false };
  }
  try {
    const out = execFileSync(
      UV_SLEAP_IO_PYTHON.cmd,
      [...UV_SLEAP_IO_PYTHON.args, "-c", PY_PROBE],
      { timeout: 300000, stdio: "pipe" },
    );
    return { ran: true, has: out.toString().trim() === "True" };
  } catch (e) {
    return { ran: false, has: false, error: String(e).slice(0, 500) };
  }
})();

/**
 * Python's side: `read` prints the format_id and point states (default read)
 * of each file given; `write` writes, into the directory given, Python's
 * version of each scenario.
 */
const PY_SCRIPT = `
import json, sys, warnings
import h5py
import numpy as np
import sleap_io as sio

def states(path):
    labels = sio.load_slp(path, open_videos=False)
    return [[int(s) for s in inst.point_states]
            for lf in labels.labeled_frames for inst in lf.instances]

def format_id(path):
    with h5py.File(path, "r") as f:
        return float(f["metadata"].attrs["format_id"])

def occluded_labels():
    sk = sio.Skeleton(nodes=["a", "b", "c"])
    xy = np.array([[1, 2], [3, 4], [np.nan, np.nan]], float)
    vis = np.array([True, False, False])
    v = sio.Video(filename="occluded.mp4", open_backend=False)
    u = sio.Instance.from_numpy(xy, skeleton=sk, visible=vis)
    p = sio.PredictedInstance.from_numpy(xy, skeleton=sk, visible=vis, score=0.9)
    return sio.Labels([sio.LabeledFrame(video=v, frame_idx=0, instances=[u, p])],
                      videos=[v], skeletons=[sk])

mode = sys.argv[1]
if mode == "read":
    print(json.dumps({p: {"format_id": format_id(p), "states": states(p)}
                      for p in sys.argv[2:]}))
else:
    out, legacy = sys.argv[2], sys.argv[3]
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        sio.save_slp(occluded_labels(), f"{out}/auto.slp")
        sio.save_slp(occluded_labels(), f"{out}/v2.slp", slp_version="v2")
        raw = sio.load_slp(legacy, open_videos=False, clean_legacy_points=False)
        sio.save_slp(raw, f"{out}/raw_legacy.slp")
    print(json.dumps("ok"))
`;

function runPython(args: string[]): unknown {
  return JSON.parse(
    execFileSync(
      UV_SLEAP_IO_PYTHON.cmd,
      [...UV_SLEAP_IO_PYTHON.args, "-c", PY_SCRIPT, ...args],
      { timeout: 120000, stdio: ["ignore", "pipe", "pipe"] },
    ).toString(),
  );
}

describe("Python sleap-io and this library agree on occluded estimates", () => {
  it.skipIf(PROBE.ran ? !PROBE.has : !LIVE_REQUIRED)(
    "in both directions",
    async () => {
      if (!PROBE.ran) {
        throw new Error(
          `could not run ${UV_SLEAP_IO_PYTHON.label}, which the ${SLEAP_IO_REQUIREMENT} job needs: ${PROBE.error}`,
        );
      }
      logSleapIoVersion("slp-occluded-save", UV_SLEAP_IO_PYTHON);
      const dir = mkdtempSync(join(tmpdir(), "occluded-py-"));
      try {
        // This library writes, Python reads.
        const raw = await readSlp(slpPath(LEGACY), {
          openVideos: false,
          cleanLegacyPoints: false,
        });
        const jsFiles: Record<string, [Uint8Array, SlpVersion]> = {
          "js_auto.slp": [await saveSlpToBytes(occludedLabels()), "auto"],
          "js_v2.slp": [
            await saveSlpToBytes(occludedLabels(), { slpVersion: "v2" }),
            "v2",
          ],
          "js_raw_legacy.slp": [await saveSlpToBytes(raw), "auto"],
        };
        // Python writes the same scenarios.
        runPython(["write", dir, slpPath(LEGACY)]);
        const paths: string[] = [];
        for (const [name, [bytes]] of Object.entries(jsFiles)) {
          const path = join(dir, name);
          writeFileSync(path, bytes);
          paths.push(path);
        }
        for (const name of ["auto.slp", "v2.slp", "raw_legacy.slp"]) {
          paths.push(join(dir, name));
        }
        const python = runPython(["read", ...paths]) as Record<
          string,
          { format_id: number; states: number[][] }
        >;
        for (const path of paths) {
          // Read here, as Python reads it.
          const labels = await loadSlp(new Uint8Array(readFileSync(path)), {
            openVideos: false,
          });
          expect([path, states(labels)]).toEqual([path, python[path].states]);
        }
        // Both libraries choose the same layout for each scenario.
        for (const scenario of ["auto", "v2", "raw_legacy"]) {
          const js = python[join(dir, `js_${scenario}.slp`)].format_id;
          const py = python[join(dir, `${scenario}.slp`)].format_id;
          expect([scenario, js >= 3]).toEqual([scenario, py >= 3]);
        }
        expect(python[join(dir, "auto.slp")].format_id).toBe(3);
        expect(python[join(dir, "auto.slp")].states).toEqual(OCCLUDED_STATES);
        expect(python[join(dir, "raw_legacy.slp")].format_id).toBeLessThan(3);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    240000,
  );
});
