/**
 * Reading files written by Python sleap-io, compared with what Python reads
 * from the same files.
 *
 * The fixtures and `python_parity.json` come from
 * `tests/data/slp/gen_python_parity_fixtures.py`, run with Python sleap-io at
 * the commit recorded in the JSON (`_sleap_io`). The JSON holds Python's own
 * reading of each file, so nothing here is hand-typed:
 *
 * - `py_legacy_hidden.slp`: the 2.x layout with hidden points that keep stale
 *   coordinates and visible points without coordinates;
 * - `py_point_states.slp`: format 3.0 with every point state;
 * - `py_preview.slp`: a `/preview` group with one JPEG frame;
 * - `py_category_metadata.slp` / `.v3.slp` / `.analysis.h5`: categories with
 *   metadata on instances, and one no detection uses.
 *
 * Every SLP reader is checked, with each of the legacy point options
 * (`cleanLegacyPoints`, `legacyHidden`) where Python recorded a read with it: in memory (`readSlp`), lazy (`readSlpLazy`,
 * materialized), streaming (eager and lazy, through `readFromStreamingFile`),
 * and `loadSlp`.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it, expect } from "./bun-test";
import { readSlp, readSlpLazy } from "../src/codecs/slp/read.js";
import { readFromStreamingFile } from "../src/codecs/slp/read-streaming.js";
import type { Format3Option } from "../src/codecs/slp/format3.js";
import type { LegacyPointsOptions } from "../src/codecs/slp/legacy-points.js";
import { loadSlp } from "../src/index.js";
import { loadSlpMetadata, loadSlpPreview } from "../src/lite.js";
import { PredictedInstance } from "../src/model/instance.js";
import type { Instance } from "../src/model/instance.js";
import type { Labels } from "../src/model/labels.js";
import { loadAnalysisH5 } from "../src/io/main.js";
import { slpBytes, slpPath, streamingFile } from "./slp-format3-files";

type Json = any;

const PYTHON: Json = JSON.parse(
  readFileSync(slpPath("python_parity.json"), "utf8"),
);

/** Python's `PointState` values. */
const UNLABELED = 0;
const OCCLUDED = 1;
const VISIBLE = 2;
const ABSENT = 3;

/** A number for comparison with the JSON, with NaN as `null`. */
const num = (v: number): number | null => (Number.isNaN(v) ? null : v);

/**
 * The state of a point, as Python's `compute_point_states` derives it: a
 * visible point is labelled, and a visible point without a location is
 * absent.
 */
function pointState(
  x: number,
  y: number,
  visible: boolean,
  labeled: boolean,
): number {
  const located = Number.isFinite(x) && Number.isFinite(y);
  if (!(labeled || visible)) return UNLABELED;
  if (located && visible) return VISIBLE;
  if (located) return OCCLUDED;
  return ABSENT;
}

/** One instance, in the shape the generator records. */
function describeInstance(inst: Instance | PredictedInstance): Json {
  const points = inst.points;
  const xy = points.map((p) => [num(p.xy[0]), num(p.xy[1])]);
  const visible = points.map((p) => !!p.visible);
  const labeled = points.map((p) => p.labeled !== false || !!p.visible);
  const out: Json = {
    type: inst instanceof PredictedInstance ? "predicted" : "user",
    xy,
    visible,
    labeled,
    verified: points.map((p) => !!p.complete),
    states: points.map((p, i) =>
      pointState(p.xy[0], p.xy[1], visible[i], labeled[i]),
    ),
    track: inst.track ? inst.track.name : null,
    category: inst.category ?? null,
    category_score:
      inst.categoryScore === null || inst.categoryScore === undefined
        ? null
        : num(inst.categoryScore),
  };
  if (inst instanceof PredictedInstance) {
    out.score = num(inst.score);
    out.point_scores = inst.points.map((p) =>
      num((p as { score: number }).score),
    );
  }
  return out;
}

/** Every labelled frame, in the shape the generator records. */
function describeFrames(labels: Labels): Json[] {
  return labels.labeledFrames.map((lf) => ({
    video: labels.videos.indexOf(lf.video),
    frame_idx: lf.frameIdx,
    instances: lf.instances.map(describeInstance),
  }));
}

type Reader = (name: string) => Promise<Labels>;

/** Read a fixture through the streaming reader, eagerly or lazily. */
async function readStreaming(
  name: string,
  lazy: boolean,
  format3?: Format3Option,
  legacy?: LegacyPointsOptions,
): Promise<Labels> {
  // The stand-in worker file has no fast path for the compound pose tables of
  // a 2.x file: serve the columns the lazy reader holds for the same file,
  // as stored (the streaming reader cleans them up itself).
  let compound: Record<string, unknown> = {};
  if (PYTHON[name].format_id < 3) {
    const store = (
      await readSlpLazy(slpPath(name), {
        openVideos: false,
        cleanLegacyPoints: false,
      })
    )._lazyDataStore;
    if (!store) throw new Error("no lazy store");
    compound = {
      frames: store.framesData,
      instances: store.instancesData,
      points: store.pointsData,
      pred_points: store.predPointsData,
    };
  }
  const { file, close } = await streamingFile(name, compound);
  try {
    const labels = await readFromStreamingFile(
      file,
      `https://example.com/${name}`,
      undefined,
      false,
      undefined,
      false,
      lazy,
      false,
      false,
      false,
      format3,
      false,
      legacy,
    );
    if (lazy) labels.materialize();
    return labels;
  } finally {
    close();
  }
}

/** Every SLP reader, by name. */
function readers(
  format3?: Format3Option,
  legacy: LegacyPointsOptions = {},
): Record<string, Reader> {
  const opts = { openVideos: false, format3, ...legacy };
  return {
    readSlp: (name) => readSlp(slpPath(name), opts),
    readSlpLazy: async (name) => {
      const labels = await readSlpLazy(slpPath(name), opts);
      labels.materialize();
      return labels;
    },
    "streaming (eager)": (name) => readStreaming(name, false, format3, legacy),
    "streaming (lazy)": (name) => readStreaming(name, true, format3, legacy),
    loadSlp: (name) => loadSlp(slpBytes(name), { ...opts, h5: {} }),
  };
}

describe("Python-written fixtures", () => {
  it("were written by the sleap-io commit the generator names", () => {
    const source = readFileSync(
      slpPath("gen_python_parity_fixtures.py"),
      "utf8",
    );
    expect(source).toContain(PYTHON._sleap_io.commit);
    expect(PYTHON._sleap_io.commit).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("py_legacy_hidden.slp (2.x layout, stale hidden coordinates)", () => {
  const NAME = "py_legacy_hidden.slp";
  const fixture = PYTHON[NAME];

  it("is a 2.x file holding the rows the generator checked", () => {
    expect(fixture.format_id).toBeLessThan(3);
    // A hidden point with stale coordinates and a visible point without
    // coordinates, in user and predicted points.
    expect(fixture.stored_points[1]).toEqual([30, 40, 0, 0]);
    expect(fixture.stored_points[2]).toEqual([null, null, 1, 0]);
    expect(fixture.stored_pred_points[1]).toEqual([31, 41, 0, 0]);
    expect(fixture.stored_pred_points[2]).toEqual([null, null, 1, 0]);
  });

  it("reads differently with each of Python's options", () => {
    // Python's lazy read cleans up as its eager read does.
    expect(fixture.reads.lazy).toEqual(fixture.reads.default);
    expect(fixture.reads.raw).not.toEqual(fixture.reads.default);
    expect(fixture.reads.unlabeled).not.toEqual(fixture.reads.default);
  });

  // Each option against Python's read with the same option.
  for (const [mode, legacy] of [
    ["default", {}],
    ["default", { cleanLegacyPoints: true, legacyHidden: "absent" }],
    ["raw", { cleanLegacyPoints: false }],
    ["unlabeled", { legacyHidden: "unlabeled" }],
  ] as Array<[string, LegacyPointsOptions]>) {
    for (const [label, read] of Object.entries(readers(undefined, legacy))) {
      it(`${label} with ${JSON.stringify(legacy)} reads as Python's ${mode} read`, async () => {
        expect(describeFrames(await read(NAME))).toEqual(fixture.reads[mode]);
      });
    }
  }
});

describe("py_point_states.slp (format 3.0, every point state)", () => {
  const NAME = "py_point_states.slp";
  const fixture = PYTHON[NAME];

  it("holds each state in user and predicted points", () => {
    const states = fixture.reads.default[0].instances.map(
      (i: Json) => i.states,
    );
    expect(states).toEqual([
      [VISIBLE, OCCLUDED, ABSENT, UNLABELED],
      [UNLABELED, VISIBLE, OCCLUDED, ABSENT],
    ]);
    // Python's options for old files leave a 3.0 file as it is.
    expect(fixture.reads.raw).toEqual(fixture.reads.default);
    expect(fixture.reads.unlabeled).toEqual(fixture.reads.default);
    expect(fixture.reads.lazy).toEqual(fixture.reads.default);
  });

  // The legacy point options leave a 3.0 file as it is, as in Python.
  for (const legacy of [
    {},
    { cleanLegacyPoints: false },
    { legacyHidden: "unlabeled" },
  ] as LegacyPointsOptions[]) {
    for (const [label, read] of Object.entries(readers(undefined, legacy))) {
      it(`${label} with ${JSON.stringify(legacy)} reads each state as Python does`, async () => {
        expect(describeFrames(await read(NAME))).toEqual(fixture.reads.default);
      });
    }
  }
});

describe("py_preview.slp (/preview group)", () => {
  const NAME = "py_preview.slp";
  const fixture = PYTHON[NAME];
  const [want] = fixture.preview_frames;
  const sha256 = (data: Uint8Array) =>
    createHash("sha256").update(data).digest("hex");

  for (const [label, read] of Object.entries(readers())) {
    it(`${label} reads the preview frame and the poses as Python does`, async () => {
      const labels = await read(NAME);
      expect(describeFrames(labels)).toEqual(fixture.reads.default);
      expect(labels.previewFrames).toHaveLength(1);
      const pf = labels.previewFrames[0];
      expect(labels.videos.indexOf(pf.video)).toBe(want.video);
      expect(pf.frameIdx).toBe(want.frame_idx);
      expect([pf.origWidth, pf.origHeight]).toEqual([
        want.orig_width,
        want.orig_height,
      ]);
      expect([pf.width, pf.height]).toEqual([want.width, want.height]);
      expect(pf.data.length).toBe(want.data_length);
      expect(sha256(pf.data)).toBe(want.data_sha256);
    });
  }

  it("lite reads the preview frame as Python does", async () => {
    const meta = await loadSlpMetadata(slpBytes(NAME));
    expect(meta.hasPreview).toBe(true);
    const previews = await loadSlpPreview(slpBytes(NAME));
    expect(previews).toHaveLength(1);
    const pf = previews[0];
    expect(pf.videoIdx).toBe(want.video);
    expect(pf.frameIdx).toBe(want.frame_idx);
    expect([pf.origWidth, pf.origHeight]).toEqual([
      want.orig_width,
      want.orig_height,
    ]);
    expect([pf.width, pf.height]).toEqual([want.width, want.height]);
    expect(sha256(pf.data)).toBe(want.data_sha256);
  });
});

describe("py_category_metadata (categories with metadata)", () => {
  /** The catalog, in the shape the generator records. */
  const describeCategories = (labels: Labels) =>
    labels.categories.map((c) => ({ name: c.name, metadata: c.metadata }));

  for (const name of [
    "py_category_metadata.slp",
    "py_category_metadata.v3.slp",
  ]) {
    const fixture = PYTHON[name];
    for (const [label, read] of Object.entries(readers())) {
      it(`${label} reads the categories of ${name} as Python does`, async () => {
        const labels = await read(name);
        expect(describeFrames(labels)).toEqual(fixture.reads.default);
        // The catalog, with its metadata and a category no detection uses.
        expect(describeCategories(labels)).toEqual(fixture.categories);
        // Nothing in it is left unread, so a 3.0 file needs no choice.
        expect(labels.sourceFormat?.summary.unreadTables ?? []).toEqual([]);
      });
    }
  }

  it("the analysis HDF5 reader reads the catalog as Python does", async () => {
    const name = "py_category_metadata.analysis.h5";
    const labels = await loadAnalysisH5(slpBytes(name));
    expect(describeCategories(labels)).toEqual(PYTHON[name].categories);
  });
});
