/**
 * The category catalog and its metadata (`Labels.categories`, Python
 * sleap-io's `Labels.categories` with `Category.metadata`) survive a round
 * trip through every SLP reader and writer and the analysis HDF5 format.
 *
 * Before, categories were plain strings here: the metadata of each category,
 * and categories no detection used, were dropped on read and on write. The
 * comparison with Python's reads of Python-written files is in
 * slp-python-parity.test.ts.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "./bun-test";
import { readSlp } from "../src/codecs/slp/read.js";
import { openSlpWriter, saveSlpToBytes } from "../src/codecs/slp/write.js";
import {
  Category,
  categoriesFromCatalog,
  categoryCatalogForWrite,
} from "../src/model/category.js";
import {
  Instance,
  LabeledFrame,
  Labels,
  loadAnalysisH5,
  loadSlp,
  saveAnalysisH5ToBytes,
  Skeleton,
  UserBoundingBox,
  Video,
} from "../src/index.js";
import type { SlpVersion } from "../src/codecs/slp/slp-version.js";
import { slpBytes } from "./slp-format3-files";
import {
  logSleapIoVersion,
  UV_SLEAP_IO_PYTHON,
} from "./sleap-io-requirement.js";

const PY_FIXTURE = "py_category_metadata.slp";

/** The catalog, as names and metadata. */
const catalog = (labels: Labels) =>
  labels.categories.map((c) => ({ name: c.name, metadata: c.metadata }));

/** Each instance's category and score, frame by frame. */
const instanceCategories = (labels: Labels) =>
  labels.labeledFrames.map((lf) =>
    lf.instances.map((i) => [i.category ?? null, i.categoryScore ?? null]),
  );

const SKELETON = new Skeleton({ nodes: ["a", "b"], edges: [] });

/**
 * Labels with a catalog of three categories (one with metadata, one unused),
 * an instance naming a catalog category, one naming a category the catalog
 * lacks, and a bounding box with a category.
 */
function labelsWithCatalog(): Labels {
  const video = new Video({ filename: "cats.mp4" });
  const inCatalog = Instance.fromArray(
    [
      [1, 2],
      [3, 4],
    ],
    SKELETON,
  );
  inCatalog.category = "adult";
  inCatalog.categoryScore = 0.5;
  const notInCatalog = Instance.fromArray(
    [
      [5, 6],
      [7, 8],
    ],
    SKELETON,
  );
  notInCatalog.category = "juvenile";
  const frame = new LabeledFrame({
    video,
    frameIdx: 0,
    instances: [inCatalog, notInCatalog],
  });
  frame.bboxes.push(
    new UserBoundingBox({ x1: 0, y1: 0, x2: 4, y2: 4, category: "adult" }),
  );
  return new Labels({
    labeledFrames: [frame],
    videos: [video],
    skeletons: [SKELETON],
    categories: [
      new Category({
        name: "adult",
        metadata: { color: "#ff0000", group: "g" },
      }),
      new Category({ name: "plain" }),
      new Category({ name: "unused", metadata: { note: "kept" } }),
    ],
  });
}

/** The catalog a save of {@link labelsWithCatalog} writes. */
const WRITTEN = [
  { name: "adult", metadata: { color: "#ff0000", group: "g" } },
  { name: "plain", metadata: {} },
  { name: "unused", metadata: { note: "kept" } },
  { name: "juvenile", metadata: {} },
];

describe("Category helpers", () => {
  it("categoriesFromCatalog attaches the metadata rows to their owners", () => {
    const cats = categoriesFromCatalog(["a", "b"], {
      owners: [1, 0, 1, 7],
      keys: ["k", "x", "j", "ignored"],
      values: ["v", "y", "w", "z"],
    });
    expect(cats.map((c) => [c.name, c.metadata])).toEqual([
      ["a", { x: "y" }],
      ["b", { k: "v", j: "w" }],
    ]);
    expect(categoriesFromCatalog(["a"]).map((c) => c.metadata)).toEqual([{}]);
  });

  it("categoryCatalogForWrite puts the catalog first, then other strings", () => {
    const out = categoryCatalogForWrite(
      [
        new Category({ name: "a", metadata: { k: "v" } }),
        new Category({ name: "b" }),
      ],
      ["c", "", null, "a", "c", undefined, "d"],
    );
    expect(out.names).toEqual(["a", "b", "c", "d"]);
    expect([...out.index]).toEqual([
      ["a", 0],
      ["b", 1],
      ["c", 2],
      ["d", 3],
    ]);
    expect(out.metadata).toEqual({ owners: [0], keys: ["k"], values: ["v"] });
    expect(categoryCatalogForWrite([], []).names).toEqual([]);
  });

  it("a copy has its own metadata", () => {
    const a = new Category({ name: "a", metadata: { k: "v" } });
    const b = a.copy();
    b.metadata.k = "changed";
    expect(a.metadata.k).toBe("v");
  });
});

describe("a Python-written file read and saved again", () => {
  for (const lazy of [false, true]) {
    for (const slpVersion of ["v2", "v3", "auto"] as SlpVersion[]) {
      it(`keeps the catalog (${lazy ? "lazy" : "eager"}, ${slpVersion})`, async () => {
        const labels = await loadSlp(slpBytes(PY_FIXTURE), {
          openVideos: false,
          lazy,
        });
        const want = catalog(labels);
        expect(want.map((c) => c.name)).toEqual([
          "female",
          "male",
          "plain",
          "unused",
        ]);
        const before = instanceCategories(
          await loadSlp(slpBytes(PY_FIXTURE), { openVideos: false }),
        );
        const bytes = await saveSlpToBytes(labels, { slpVersion });
        for (const lazyBack of [false, true]) {
          const back = await loadSlp(bytes, {
            openVideos: false,
            lazy: lazyBack,
          });
          expect(catalog(back)).toEqual(want);
          if (lazyBack) back.materialize();
          expect(instanceCategories(back)).toEqual(before);
        }
      });
    }
  }
});

describe("labels built here", () => {
  for (const slpVersion of ["v2", "v3"] as SlpVersion[]) {
    it(`write their catalog first, then other categories (${slpVersion})`, async () => {
      const bytes = await saveSlpToBytes(labelsWithCatalog(), { slpVersion });
      const back = await readSlp(bytes, {
        openVideos: false,
        h5: { filenameHint: "cats.slp" },
      });
      expect(catalog(back)).toEqual(WRITTEN);
      expect(instanceCategories(back)).toEqual([
        [
          ["adult", 0.5],
          ["juvenile", null],
        ],
      ]);
      expect(back.labeledFrames[0].bboxes[0].category).toBe("adult");
    });
  }

  it("write a catalog no detection uses, as Python does", async () => {
    const video = new Video({ filename: "none.mp4" });
    const labels = new Labels({
      labeledFrames: [
        new LabeledFrame({
          video,
          frameIdx: 0,
          instances: [
            Instance.fromArray(
              [
                [1, 2],
                [3, 4],
              ],
              SKELETON,
            ),
          ],
        }),
      ],
      videos: [video],
      skeletons: [SKELETON],
      categories: [new Category({ name: "only", metadata: { k: "v" } })],
    });
    const back = await loadSlp(await saveSlpToBytes(labels), {
      openVideos: false,
    });
    expect(catalog(back)).toEqual([{ name: "only", metadata: { k: "v" } }]);
  });

  it("without categories write no /categories group", async () => {
    const video = new Video({ filename: "plain.mp4" });
    const labels = new Labels({
      labeledFrames: [
        new LabeledFrame({
          video,
          frameIdx: 0,
          instances: [
            Instance.fromArray(
              [
                [1, 2],
                [3, 4],
              ],
              SKELETON,
            ),
          ],
        }),
      ],
      videos: [video],
      skeletons: [SKELETON],
    });
    const back = await loadSlp(await saveSlpToBytes(labels), {
      openVideos: false,
    });
    expect(back.categories).toEqual([]);
  });

  it("keep the catalog through the streaming writer (format 3.0)", async () => {
    const labels = labelsWithCatalog();
    const writer = await openSlpWriter(
      {
        skeletons: labels.skeletons,
        videos: labels.videos,
        tracks: labels.tracks,
        categories: labels.categories,
      },
      { slpVersion: "v3" },
    );
    let bytes: Uint8Array;
    try {
      writer.appendFrames(labels.labeledFrames);
    } finally {
      bytes = writer.close();
    }
    const back = await loadSlp(bytes, { openVideos: false });
    expect(catalog(back)).toEqual(WRITTEN);
  });

  it("copy the catalog with copy() and keep the used part with extract()", () => {
    const labels = labelsWithCatalog();
    const copied = labels.copy();
    expect(catalog(copied)).toEqual(catalog(labels));
    copied.categories[0].metadata.color = "changed";
    expect(labels.categories[0].metadata.color).toBe("#ff0000");
    // Only "adult" of the catalog is used by the extracted detections.
    const extracted = labels.extract([0]);
    expect(catalog(extracted)).toEqual([
      { name: "adult", metadata: { color: "#ff0000", group: "g" } },
    ]);
  });
});

describe("analysis HDF5", () => {
  it("keeps the catalog of a Python-written file through a save", async () => {
    const labels = await loadAnalysisH5(
      slpBytes("py_category_metadata.analysis.h5"),
    );
    const want = catalog(labels);
    expect(want).toHaveLength(4);
    const back = await loadAnalysisH5(await saveAnalysisH5ToBytes(labels));
    expect(catalog(back)).toEqual(want);
  });

  it("writes the catalog of labels built here", async () => {
    const back = await loadAnalysisH5(
      await saveAnalysisH5ToBytes(labelsWithCatalog()),
    );
    expect(catalog(back)).toEqual(WRITTEN);
  });

  it("carries the catalog from an SLP file to an analysis file", async () => {
    const labels = await loadSlp(slpBytes(PY_FIXTURE), { openVideos: false });
    const back = await loadAnalysisH5(await saveAnalysisH5ToBytes(labels));
    expect(catalog(back)).toEqual(catalog(labels));
  });
});

// Live cross-check: Python sleap-io reads the catalog this library writes.
/**
 * What the sleap-io under test supports: `category` when it has categories
 * with metadata, `v3` when it is sleap-io 0.10 (it opens SLP format 3.0).
 */
let pySupport: { category: boolean; v3: boolean } | undefined;
function pythonSupport(): { category: boolean; v3: boolean } {
  if (pySupport === undefined) {
    try {
      const out = execFileSync(
        UV_SLEAP_IO_PYTHON.cmd,
        [
          ...UV_SLEAP_IO_PYTHON.args,
          "-c",
          "import inspect, sleap_io\n" +
            "from sleap_io.model.category import Category\n" +
            "Category(name='a', metadata={'k': 'v'})\n" +
            "print('slp_version' in inspect.signature(sleap_io.save_slp).parameters)",
        ],
        { timeout: 120000, stdio: "pipe" },
      );
      pySupport = { category: true, v3: out.toString().trim() === "True" };
    } catch {
      pySupport = { category: false, v3: false };
    }
  }
  return pySupport;
}

const PY_CATEGORIES = `
import json, sys
import sleap_io as sio
out = {}
for path in sys.argv[1:]:
    if path.endswith(".h5"):
        labels = sio.load_analysis_h5(path)
    else:
        labels = sio.load_slp(path, open_videos=False)
    out[path] = [{"name": c.name, "metadata": dict(c.metadata)} for c in labels.categories]
print(json.dumps(out))
`;

describe("Python sleap-io reads the catalog this library writes", () => {
  it("in SLP 2.x, format 3.0 and analysis HDF5", async () => {
    const support = pythonSupport();
    if (!support.category) {
      console.log(
        "[slp-category-metadata] skipped: the sleap-io under test has no Category metadata",
      );
      return;
    }
    logSleapIoVersion("slp-category-metadata", UV_SLEAP_IO_PYTHON);
    const dir = mkdtempSync(join(tmpdir(), "category-metadata-py-"));
    try {
      const files: Record<string, Uint8Array> = {
        "v2.slp": await saveSlpToBytes(labelsWithCatalog(), {
          slpVersion: "v2",
        }),
      };
      // sleap-io < 0.10 opens neither format 3.0 nor the category catalog of
      // an analysis HDF5 file.
      if (support.v3) {
        files["v3.slp"] = await saveSlpToBytes(labelsWithCatalog(), {
          slpVersion: "v3",
        });
        files["analysis.h5"] = await saveAnalysisH5ToBytes(labelsWithCatalog());
      }
      const paths = Object.entries(files).map(([name, bytes]) => {
        const path = join(dir, name);
        writeFileSync(path, bytes);
        return path;
      });
      const python = JSON.parse(
        execFileSync(
          UV_SLEAP_IO_PYTHON.cmd,
          [...UV_SLEAP_IO_PYTHON.args, "-c", PY_CATEGORIES, ...paths],
          { timeout: 120000, stdio: ["ignore", "pipe", "pipe"] },
        ).toString(),
      );
      for (const path of paths) {
        expect([path, python[path]]).toEqual([path, WRITTEN]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240000);
});
