/**
 * The legacy point cleanup of files older than SLP format 3.0
 * (`cleanLegacyPoints`, `legacyHidden`), as Python sleap-io's `load_slp`
 * does it. The comparison with Python's own reads of a Python-written file is
 * in slp-python-parity.test.ts; this file covers the options, the table
 * function, files this library writes, and what a save writes afterwards.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, expect, vi } from "./bun-test";
import { ready, File as H5File } from "h5wasm/node";
import { readSlp, readSlpLazy } from "../src/codecs/slp/read.js";
import {
  readFromStreamingFile,
  readSlpStreaming,
} from "../src/codecs/slp/read-streaming.js";
import { saveSlpToBytes } from "../src/codecs/slp/write.js";
import { poseTableFromColumns } from "../src/codecs/slp/columnar.js";
import {
  checkLegacyPointsOptions,
  cleanLegacyPointTable,
  isLegacyPointTable,
  type LegacyPointsOptions,
} from "../src/codecs/slp/legacy-points.js";
import {
  Instance,
  LabeledFrame,
  Labels,
  LEGACY_HIDDEN_MODES,
  loadSlp,
  loadSlpSet,
  PredictedInstance,
  Skeleton,
  Video,
} from "../src/index.js";
import type { Point } from "../src/model/instance.js";
import { slpPath, streamingFile } from "./slp-format3-files";
import { H5_WORKER_CODE } from "../src/codecs/slp/h5-worker.js";
import { reconstructValue } from "../src/codecs/slp/h5-streaming.js";
import {
  logSleapIoVersion,
  SLEAP_IO_REQUIREMENT,
  UV_SLEAP_IO_PYTHON,
} from "./sleap-io-requirement.js";

// The 2.x saves below hold hidden points with coordinates on purpose, which
// warn (see slp-occluded-save.test.ts): keep that out of the test output.
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

const UNLABELED = 0;
const OCCLUDED = 1;
const VISIBLE = 2;
const ABSENT = 3;

/** A point's state, as Python's `compute_point_states` derives it. */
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

/** The same states for the user and the predicted instance. */
const userAndPred = (s: number[]) => [s, s];

const SKELETON = new Skeleton({
  nodes: ["visible", "occluded", "absent", "shown_no_xy"],
  edges: [],
});

/**
 * Labels with, in a user and a predicted instance: a visible point, a hidden
 * point with coordinates (occluded), a hidden point without coordinates and a
 * visible point without coordinates.
 */
function labelsWithHiddenPoints(): Labels {
  const points = (): Point[] => [
    { xy: [1, 2], visible: true, complete: true },
    { xy: [3, 4], visible: false, complete: false },
    { xy: [Number.NaN, Number.NaN], visible: false, complete: false },
    { xy: [Number.NaN, Number.NaN], visible: true, complete: false },
  ];
  const video = new Video({ filename: "hidden.mp4" });
  const user = new Instance({ points: points(), skeleton: SKELETON });
  const pred = new PredictedInstance({
    points: points().map((p) => ({ ...p, score: 0.5 })),
    skeleton: SKELETON,
    score: 0.9,
  });
  return new Labels({
    labeledFrames: [
      new LabeledFrame({ video, frameIdx: 0, instances: [user, pred] }),
    ],
    videos: [video],
    skeletons: [SKELETON],
  });
}

/** The stored `(x, y, visible)` rows of a point table of a 2.x file. */
async function storedRows(
  bytes: Uint8Array,
  table: "points" | "pred_points",
): Promise<Array<[number | null, number | null, number]>> {
  await ready;
  const name = `legacy-points-${Math.random().toString(16).slice(2)}.slp`;
  const { FS } = (await ready) as unknown as {
    FS: {
      writeFile: (p: string, d: Uint8Array) => void;
      unlink: (p: string) => void;
    };
  };
  FS.writeFile(name, bytes);
  const f = new H5File(name, "r");
  try {
    const rows = (f.get(table) as any).value as any[][];
    const num = (v: number) => (Number.isNaN(v) ? null : v);
    return rows.map((r) => [num(r[0]), num(r[1]), Number(r[2])]);
  } finally {
    f.close();
    FS.unlink(name);
  }
}

async function saveV2(labels: Labels): Promise<Uint8Array> {
  return saveSlpToBytes(labels, { slpVersion: "v2" });
}

describe("checkLegacyPointsOptions", () => {
  it("fills in Python's defaults", () => {
    expect(checkLegacyPointsOptions()).toEqual({
      clean: true,
      hidden: "absent",
    });
    expect(checkLegacyPointsOptions({})).toEqual({
      clean: true,
      hidden: "absent",
    });
    expect(
      checkLegacyPointsOptions({
        cleanLegacyPoints: null as unknown as boolean,
      }),
    ).toEqual({ clean: true, hidden: "absent" });
    expect(checkLegacyPointsOptions({ cleanLegacyPoints: false })).toEqual({
      clean: false,
      hidden: "absent",
    });
    expect(checkLegacyPointsOptions({ legacyHidden: "unlabeled" })).toEqual({
      clean: true,
      hidden: "unlabeled",
    });
    expect(LEGACY_HIDDEN_MODES).toEqual(["absent", "unlabeled"]);
  });

  it("refuses what Python refuses", () => {
    expect(() =>
      checkLegacyPointsOptions({
        cleanLegacyPoints: "yes" as unknown as boolean,
      }),
    ).toThrow(/cleanLegacyPoints must be a boolean/);
    expect(() =>
      checkLegacyPointsOptions({
        legacyHidden: "gone" as unknown as "absent",
      }),
    ).toThrow(/legacyHidden must be "absent" or "unlabeled"/);
    expect(() =>
      checkLegacyPointsOptions({
        cleanLegacyPoints: false,
        legacyHidden: "unlabeled",
      }),
    ).toThrow(/can't be combined/);
  });
});

describe("every SLP reader refuses wrong options before reading", () => {
  const bad: Array<[string, LegacyPointsOptions]> = [
    ["a non-boolean", { cleanLegacyPoints: 1 as unknown as boolean }],
    ["an unknown mode", { legacyHidden: "hidden" as unknown as "absent" }],
    [
      "the forbidden pair",
      { cleanLegacyPoints: false, legacyHidden: "unlabeled" },
    ],
  ];
  // A path that does not exist: a reader that read before checking would
  // throw something other than a TypeError.
  const missing = slpPath("does-not-exist.slp");
  const readers: Record<string, (o: LegacyPointsOptions) => Promise<unknown>> =
    {
      readSlp: (o) => readSlp(missing, { openVideos: false, ...o }),
      readSlpLazy: (o) => readSlpLazy(missing, { openVideos: false, ...o }),
      readSlpStreaming: (o) => readSlpStreaming(missing, o),
      loadSlp: (o) => loadSlp(missing, { openVideos: false, ...o }),
      loadSlpSet: (o) => loadSlpSet([missing], { openVideos: false, ...o }),
      readFromStreamingFile: (o) =>
        readFromStreamingFile(
          {} as never,
          missing,
          undefined,
          false,
          undefined,
          false,
          false,
          false,
          false,
          false,
          undefined,
          false,
          o,
        ),
    };
  for (const [label, read] of Object.entries(readers)) {
    for (const [what, options] of bad) {
      it(`${label} refuses ${what}`, async () => {
        await expect(read(options)).rejects.toBeInstanceOf(TypeError);
      });
    }
  }
});

describe("cleanLegacyPointTable", () => {
  const CLEAN = { clean: true, hidden: "absent" } as const;
  const UNLABEL = { clean: true, hidden: "unlabeled" } as const;
  const RAW = { clean: false, hidden: "absent" } as const;

  const table = () => ({
    x: [1, 3, Number.NaN, Number.NaN, 5],
    y: [2, 4, Number.NaN, Number.NaN, 6],
    visible: [1, 0, 0, 1, 1],
    complete: [1, 0, 0, 0, 0],
  });

  it("clears hidden points and hides visible points without coordinates", () => {
    const input = table();
    const out = cleanLegacyPointTable(input, CLEAN);
    expect(out.x).toEqual([1, Number.NaN, Number.NaN, Number.NaN, 5]);
    expect(out.y).toEqual([2, Number.NaN, Number.NaN, Number.NaN, 6]);
    expect(out.visible).toEqual([1, 0, 0, 0, 1]);
    expect(out.complete).toBe(input.complete);
    expect("labeled" in out).toBe(false);
    // The table it was given is not changed.
    expect(input).toEqual(table());
  });

  it("marks hidden points as not labelled with legacyHidden 'unlabeled'", () => {
    const out = cleanLegacyPointTable(table(), UNLABEL);
    expect(Array.from(out.labeled as Uint8Array)).toEqual([1, 0, 0, 0, 1]);
    expect(out.visible).toEqual([1, 0, 0, 0, 1]);
  });

  it("keeps typed columns typed", () => {
    const out = cleanLegacyPointTable(
      {
        x: Float64Array.from([1, 3]),
        y: Float64Array.from([2, 4]),
        visible: Uint8Array.from([1, 0]),
      },
      CLEAN,
    );
    expect(out.x).toBeInstanceOf(Float64Array);
    expect(out.visible).toBeInstanceOf(Uint8Array);
    expect(Array.from(out.x)).toEqual([1, Number.NaN]);
  });

  it("returns the table itself when there is nothing to change", () => {
    const shown = { x: [1, 2], y: [3, 4], visible: [1, 1] };
    expect(cleanLegacyPointTable(shown, CLEAN)).toBe(shown);
    expect(cleanLegacyPointTable(shown, UNLABEL)).toBe(shown);
    const hiddenNoXy = { x: [Number.NaN], y: [Number.NaN], visible: [0] };
    expect(cleanLegacyPointTable(hiddenNoXy, CLEAN)).toBe(hiddenNoXy);
    // ...but in the "unlabeled" mode a hidden point changes.
    expect(cleanLegacyPointTable(hiddenNoXy, UNLABEL)).not.toBe(hiddenNoXy);
    const t = table();
    expect(cleanLegacyPointTable(t, RAW)).toBe(t);
    expect(cleanLegacyPointTable({}, CLEAN)).toEqual({});
  });

  it("decides the same for typed and plain columns, infinities included", () => {
    // Python's isnan: an infinite coordinate is a location.
    const rows = {
      x: [1, Number.POSITIVE_INFINITY, Number.NaN, 4, Number.NaN],
      y: [2, 3, 5, Number.NEGATIVE_INFINITY, Number.NaN],
      visible: [1, 1, 0, 0, 0],
    };
    const typed = {
      x: Float64Array.from(rows.x),
      y: Float64Array.from(rows.y),
      visible: Uint8Array.from(rows.visible),
    };
    for (const choice of [CLEAN, UNLABEL]) {
      const a = cleanLegacyPointTable(rows, choice);
      const b = cleanLegacyPointTable(typed, choice);
      expect(Array.from(b.x)).toEqual(a.x);
      expect(Array.from(b.y)).toEqual(a.y);
      expect(Array.from(b.visible)).toEqual(a.visible);
    }
    // Hidden with an infinite coordinate: cleared, as in Python.
    expect(cleanLegacyPointTable(rows, CLEAN).x[3]).toBeNaN();
    // Nothing to do on typed columns: the same table back.
    const shown = {
      x: Float64Array.from([1, 2]),
      y: Float64Array.from([3, Number.POSITIVE_INFINITY]),
      visible: Uint8Array.from([1, 1]),
    };
    expect(cleanLegacyPointTable(shown, CLEAN)).toBe(shown);
  });

  it("never changes a format 3.0 table", () => {
    const v3 = poseTableFromColumns(
      "points",
      {
        x: [1, 3],
        y: [2, 4],
        visible: [1, 0],
        verified: [0, 0],
        labeled: [1, 1],
      },
      "test.slp",
    );
    expect(isLegacyPointTable(v3)).toBe(false);
    expect(cleanLegacyPointTable(v3, CLEAN)).toBe(v3);
    expect(cleanLegacyPointTable(v3, UNLABEL)).toBe(v3);
    expect(isLegacyPointTable(table())).toBe(true);
  });
});

describe("files this library writes", () => {
  it("a 2.x file reads hidden points as absent by default", async () => {
    const bytes = await saveV2(labelsWithHiddenPoints());
    const stored = await storedRows(bytes, "points");
    // The 2.x layout keeps the coordinates of the hidden point, and the
    // visible flag of the visible point without coordinates.
    expect(stored[1]).toEqual([3, 4, 0]);
    expect(stored[3]).toEqual([null, null, 1]);

    for (const lazy of [false, true]) {
      const labels = await loadSlp(bytes, { openVideos: false, lazy });
      if (lazy) labels.materialize();
      expect(states(labels)).toEqual(
        userAndPred([VISIBLE, ABSENT, ABSENT, ABSENT]),
      );
      const [p0, p1, , p3] = labels.labeledFrames[0].instances[0].points;
      expect(p0.complete).toBe(true);
      expect(p1.xy.every(Number.isNaN)).toBe(true);
      expect(p1.labeled).not.toBe(false);
      expect(p3.visible).toBe(false);
    }
  });

  it("a 2.x file reads as stored with cleanLegacyPoints: false", async () => {
    const bytes = await saveV2(labelsWithHiddenPoints());
    const labels = await loadSlp(bytes, {
      openVideos: false,
      cleanLegacyPoints: false,
    });
    expect(states(labels)).toEqual(
      userAndPred([VISIBLE, OCCLUDED, ABSENT, ABSENT]),
    );
    const p = labels.labeledFrames[0].instances[0].points;
    expect(p[1].xy).toEqual([3, 4]);
    expect(p[3].visible).toBe(true);
  });

  it("a 2.x file reads hidden points as unlabelled with legacyHidden: 'unlabeled'", async () => {
    const bytes = await saveV2(labelsWithHiddenPoints());
    const labels = await loadSlp(bytes, {
      openVideos: false,
      legacyHidden: "unlabeled",
    });
    expect(states(labels)).toEqual(
      userAndPred([VISIBLE, UNLABELED, UNLABELED, UNLABELED]),
    );
  });

  it("a format 3.0 file is never changed", async () => {
    const bytes = await saveSlpToBytes(labelsWithHiddenPoints(), {
      slpVersion: "v3",
    });
    for (const options of [
      {},
      { cleanLegacyPoints: false },
      { legacyHidden: "unlabeled" },
    ] as LegacyPointsOptions[]) {
      for (const lazy of [false, true]) {
        const labels = await loadSlp(bytes, {
          openVideos: false,
          lazy,
          ...options,
        });
        if (lazy) labels.materialize();
        expect(states(labels)).toEqual(
          userAndPred([VISIBLE, OCCLUDED, ABSENT, ABSENT]),
        );
        const p = labels.labeledFrames[0].instances[0].points;
        expect(p[1].xy).toEqual([3, 4]);
      }
    }
  });

  it("the streaming reader cleans up as the others do", async () => {
    // The stand-in worker file serves the compound tables as stored.
    const bytes = await saveV2(labelsWithHiddenPoints());
    const dir = mkdtempSync(join(tmpdir(), "legacy-points-"));
    const path = join(dir, "hidden.slp");
    writeFileSync(path, bytes);
    try {
      const store = (
        await readSlpLazy(path, { openVideos: false, cleanLegacyPoints: false })
      )._lazyDataStore;
      if (!store) throw new Error("no lazy store");
      const compound = {
        frames: store.framesData,
        instances: store.instancesData,
        points: store.pointsData,
        pred_points: store.predPointsData,
      };
      for (const [options, want] of [
        [{}, [VISIBLE, ABSENT, ABSENT, ABSENT]],
        [{ cleanLegacyPoints: false }, [VISIBLE, OCCLUDED, ABSENT, ABSENT]],
        [
          { legacyHidden: "unlabeled" },
          [VISIBLE, UNLABELED, UNLABELED, UNLABELED],
        ],
      ] as Array<[LegacyPointsOptions, number[]]>) {
        for (const lazy of [false, true]) {
          const { file, close } = await streamingFile(path, compound);
          try {
            const labels = await readFromStreamingFile(
              file,
              "https://example.com/hidden.slp",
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
              options,
            );
            if (lazy) labels.materialize();
            expect(states(labels)).toEqual(userAndPred(want));
          } finally {
            close();
          }
        }
      }
      // userInstancesOnly reads (and cleans) the user points alone.
      const { file, close } = await streamingFile(path, compound);
      try {
        const labels = await readFromStreamingFile(
          file,
          "https://example.com/hidden.slp",
          undefined,
          false,
          undefined,
          false,
          false,
          false,
          true,
        );
        expect(states(labels)).toEqual([[VISIBLE, ABSENT, ABSENT, ABSENT]]);
      } finally {
        close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the streaming reader with the worker's own dataset reads", () => {
  // readSlpStreaming needs a Web Worker, which this suite has no harness for;
  // the worker's code runs here in-process instead (as the in-place tests do),
  // so the 2.x compound tables come in the worker's own column shape.
  async function workerFile(name: string) {
    await ready;
    const h5wasm = await import("h5wasm/node");
    const api = new Function(
      "self",
      `${H5_WORKER_CODE}\nreturn { open(f, m) { currentFile = f; h5wasmModule = m; }, value(p, s) { return getDatasetValue(p, s); }, meta(p) { return getDatasetMeta(p); } };`,
    )({ postMessage() {} });
    const { file, close } = await streamingFile(name);
    const h5 = new H5File(slpPath(name), "r");
    api.open(h5, h5wasm);
    const worker = {
      ...file,
      keys: file.keys,
      getKeys: file.getKeys,
      getAttrs: file.getAttrs,
      getDatasetMeta: async (p: string) => api.meta(p),
      // As the real client (h5-streaming.ts) does with each response.
      getDatasetValue: async (p: string, slice?: unknown) => {
        const data = api.value(p, slice);
        return { ...data, value: reconstructValue(data.value) };
      },
    } as typeof file;
    return {
      file: worker,
      close: () => {
        h5.close();
        close();
      },
    };
  }

  const PYTHON = JSON.parse(
    readFileSync(slpPath("python_parity.json"), "utf8"),
  )["py_legacy_hidden.slp"];
  for (const [mode, options] of [
    ["default", {}],
    ["raw", { cleanLegacyPoints: false }],
    ["unlabeled", { legacyHidden: "unlabeled" }],
  ] as Array<[string, LegacyPointsOptions]>) {
    for (const lazy of [false, true]) {
      it(`reads py_legacy_hidden.slp as Python's ${mode} read (${lazy ? "lazy" : "eager"})`, async () => {
        const { file, close } = await workerFile("py_legacy_hidden.slp");
        try {
          const labels = await readFromStreamingFile(
            file,
            "https://example.com/py_legacy_hidden.slp",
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
            options,
          );
          if (lazy) labels.materialize();
          expect(states(labels)).toEqual(
            PYTHON.reads[mode].flatMap(
              (f: { instances: Array<{ states: number[] }> }) =>
                f.instances.map((i) => i.states),
            ),
          );
        } finally {
          close();
        }
      });
    }
  }
});

describe("saving after a legacy load", () => {
  for (const lazy of [false, true]) {
    const kind = lazy ? "lazy" : "eager";

    it(`a ${kind} default load saves the cleaned points (as Python)`, async () => {
      const bytes = await saveV2(labelsWithHiddenPoints());
      const labels = await loadSlp(bytes, { openVideos: false, lazy });
      const resaved = await saveV2(labels);
      const stored = await storedRows(resaved, "points");
      expect(stored[1]).toEqual([null, null, 0]);
      expect(stored[3]).toEqual([null, null, 0]);
    });

    it(`a ${kind} raw load saves the stored points unchanged`, async () => {
      const bytes = await saveV2(labelsWithHiddenPoints());
      const labels = await loadSlp(bytes, {
        openVideos: false,
        lazy,
        cleanLegacyPoints: false,
      });
      const resaved = await saveV2(labels);
      for (const table of ["points", "pred_points"] as const) {
        expect(await storedRows(resaved, table)).toEqual(
          await storedRows(bytes, table),
        );
      }
    });

    it(`a ${kind} 'unlabeled' load needs format 3.0 to save, as in Python`, async () => {
      const bytes = await saveV2(labelsWithHiddenPoints());
      const labels = await loadSlp(bytes, {
        openVideos: false,
        lazy,
        legacyHidden: "unlabeled",
      });
      // The 2.x layout can't store unlabelled points.
      await expect(saveV2(labels)).rejects.toThrow(/unlabel/i);
      const v3 = await saveSlpToBytes(labels, { slpVersion: "v3" });
      const back = await loadSlp(v3, { openVideos: false });
      expect(states(back)).toEqual(
        userAndPred([VISIBLE, UNLABELED, UNLABELED, UNLABELED]),
      );
    });
  }
});

// Live cross-check with Python sleap-io, when the version under test has the
// cleanup (`clean_legacy_points`, sleap-io 0.10). It is skipped for an older
// sleap-io (the 0.9.5 CI job), and it fails rather than skips when the
// requirement names the 0.10 line (the "sleap-io main" CI job) but Python
// can't run or lacks the cleanup, so that job can't pass silently.
const LIVE_REQUIRED = /@(?:main|release\/0\.10)\b|[=~<>]=?\s*0\.10/.test(
  SLEAP_IO_REQUIREMENT,
);
const PROBE = ((): { ran: boolean; has: boolean; error?: string } => {
  if (process.env.SLEAP_IO_SKIP_PYTHON_TESTS === "1" && !LIVE_REQUIRED) {
    return { ran: false, has: false };
  }
  try {
    const out = execFileSync(
      UV_SLEAP_IO_PYTHON.cmd,
      [
        ...UV_SLEAP_IO_PYTHON.args,
        "-c",
        "import inspect, sleap_io; " +
          "print('clean_legacy_points' in " +
          "inspect.signature(sleap_io.load_slp).parameters)",
      ],
      { timeout: 300000, stdio: "pipe" },
    );
    return { ran: true, has: out.toString().trim() === "True" };
  } catch (e) {
    return { ran: false, has: false, error: String(e).slice(0, 500) };
  }
})();

const PY_STATES = `
import json, sys
import sleap_io as sio
path = sys.argv[1]
reads = {
    "default": {},
    "raw": {"clean_legacy_points": False},
    "unlabeled": {"legacy_hidden": "unlabeled"},
}
out = {}
for mode, kwargs in reads.items():
    labels = sio.load_slp(path, open_videos=False, **kwargs)
    out[mode] = [
        [int(s) for s in inst.point_states]
        for lf in labels.labeled_frames
        for inst in lf.instances
    ]
print(json.dumps(out))
`;

describe("Python sleap-io reads a 2.x file this library writes the same way", () => {
  it.skipIf(!LIVE_REQUIRED && !PROBE.has)(
    "for each option",
    async () => {
      if (!PROBE.ran) {
        throw new Error(
          `could not run ${UV_SLEAP_IO_PYTHON.label}, which the ${SLEAP_IO_REQUIREMENT} job needs: ${PROBE.error}`,
        );
      }
      expect([
        SLEAP_IO_REQUIREMENT,
        "has clean_legacy_points",
        PROBE.has,
      ]).toEqual([SLEAP_IO_REQUIREMENT, "has clean_legacy_points", true]);
      logSleapIoVersion("slp-legacy-points", UV_SLEAP_IO_PYTHON);
      const bytes = await saveV2(labelsWithHiddenPoints());
      const dir = mkdtempSync(join(tmpdir(), "legacy-points-py-"));
      const file = join(dir, "hidden.slp");
      writeFileSync(file, bytes);
      try {
        const python = JSON.parse(
          execFileSync(
            UV_SLEAP_IO_PYTHON.cmd,
            [...UV_SLEAP_IO_PYTHON.args, "-c", PY_STATES, file],
            { timeout: 120000, stdio: ["ignore", "pipe", "pipe"] },
          ).toString(),
        );
        for (const [mode, options] of [
          ["default", {}],
          ["raw", { cleanLegacyPoints: false }],
          ["unlabeled", { legacyHidden: "unlabeled" }],
        ] as Array<[string, LegacyPointsOptions]>) {
          const labels = await loadSlp(bytes, {
            openVideos: false,
            ...options,
          });
          expect([mode, states(labels)]).toEqual([mode, python[mode]]);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    240000,
  );
});
