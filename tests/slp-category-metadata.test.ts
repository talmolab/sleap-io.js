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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "./bun-test";
import { readSlp, readSlpLazy } from "../src/codecs/slp/read.js";
import { readFromStreamingFile } from "../src/codecs/slp/read-streaming.js";
import {
  buildExpectedSidecars,
  buildLabelTableUpdate,
  checkInPlaceWritable,
  onDiskTablesFromFile,
  openSlpWriter,
  resolveSlpVersion,
  saveSlpMergedFromStores,
  markSavedToSource,
  saveSlpStructureToBytes,
  saveSlpToBytes,
  writeLabelTablesInPlace,
} from "../src/codecs/slp/write.js";
import { ready, File as H5File } from "h5wasm/node";
import { Category } from "../src/model/category.js";
import { Identity } from "../src/model/identity.js";
import {
  categoriesFromCatalog,
  categoryCatalogForWrite,
} from "../src/codecs/slp/category-catalog.js";
import {
  Instance,
  LabeledFrame,
  Labels,
  loadAnalysisH5,
  LabelsSet,
  loadSlp,
  saveAnalysisH5ToBytes,
  saveSlp,
  saveSlpSet,
  Skeleton,
  UserBoundingBox,
  Video,
} from "../src/index.js";
import type { SlpVersion } from "../src/codecs/slp/slp-version.js";
import { slpBytes, streamingFile } from "./slp-format3-files";
import {
  logSleapIoVersion,
  SLEAP_IO_REQUIREMENT,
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

  it("keep the catalog through the 2.x streaming writer, as Python reads it", async () => {
    const labels = labelsWithCatalog();
    const writer = await openSlpWriter(
      {
        skeletons: labels.skeletons,
        videos: labels.videos,
        tracks: labels.tracks,
        categories: labels.categories,
      },
      { slpVersion: "v2" },
    );
    let bytes: Uint8Array;
    try {
      writer.appendFrames(labels.labeledFrames);
    } finally {
      bytes = writer.close();
    }
    const back = await loadSlp(bytes, { openVideos: false });
    // The header's catalog; the 2.x streaming writer writes no links, so the
    // category a detection names outside the catalog is not added.
    expect(catalog(back)).toEqual(WRITTEN.slice(0, 3));
  });

  it("keep the catalog through saveSlpMergedFromStores (auto, 2.x stores)", async () => {
    const stored = await loadSlp(slpBytes(PY_FIXTURE), {
      openVideos: false,
      lazy: true,
    });
    const store = stored._lazyDataStore;
    if (!store) throw new Error("no lazy store");
    const bytes = await saveSlpMergedFromStores([store], {
      categories: stored.categories,
    });
    const back = await loadSlp(bytes, { openVideos: false });
    expect(back.sourceFormat).toBeNull(); // the 2.x layout
    expect(catalog(back)).toEqual(catalog(stored));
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

describe("copies, extracts and merges keep instance categories", () => {
  /** Instances only (no annotation names a category). */
  async function instanceOnly(): Promise<Labels> {
    return loadSlp(slpBytes(PY_FIXTURE), { openVideos: false });
  }

  it("copy() keeps each instance's category, score and identity", async () => {
    const labels = await instanceOnly();
    const copied = labels.copy();
    expect(instanceCategories(copied)).toEqual(instanceCategories(labels));
    expect(catalog(copied)).toEqual(catalog(labels));
  });

  for (const copy of [true, false]) {
    it(`extract(copy: ${copy}) keeps instance categories and their catalog entries`, async () => {
      const labels = await instanceOnly();
      const extracted = labels.extract([0], copy);
      expect(instanceCategories(extracted)).toEqual([
        instanceCategories(labels)[0],
      ]);
      // Frame 0 holds "female" and "male".
      expect(catalog(extracted).map((c) => c.name)).toEqual(["female", "male"]);
      expect(catalog(extracted)[0].metadata).toEqual({
        color: "#e6194b",
        group: "x",
      });
    });
  }

  it("merge() keeps instance categories and unions the catalogs by name", async () => {
    const target = new Labels({
      categories: [new Category({ name: "female", metadata: { mine: "1" } })],
    });
    const source = await instanceOnly();
    await target.merge(source);
    const merged = target.labeledFrames
      .flatMap((f) => f.instances)
      .map((i) => i.category ?? null)
      .sort();
    expect(merged).toEqual(["female", "male", "plain"]);
    // The target's entry wins; the others come from the source.
    expect(catalog(target)).toEqual([
      { name: "female", metadata: { mine: "1" } },
      { name: "male", metadata: { color: "#3cb44b" } },
      { name: "plain", metadata: {} },
      { name: "unused", metadata: { note: "kept in the catalog" } },
    ]);
  });
});

describe("identities in copies and extracts", () => {
  const FILE = "py_written_25_identity.slp";
  const names = (labels: Labels) =>
    labels.labeledFrames.map((f) =>
      f.instances.map((i) => i.identity?.name ?? null),
    );

  it("extract() keeps the used identities as its own copies, and saves them", async () => {
    const labels = await loadSlp(slpBytes(FILE), { openVideos: false });
    const extracted = labels.extract([0]);
    expect(extracted.identities.map((i) => i.name)).toEqual(["A"]);
    expect(extracted.identities[0]).toBeInstanceOf(Identity);
    const inst = extracted.labeledFrames[0].instances[0];
    expect(inst.identity).toBe(extracted.identities[0]);
    // A copy: renaming it leaves the original alone.
    extracted.identities[0].name = "renamed";
    expect(labels.identities.map((i) => i.name)).toEqual(["A", "B"]);
    // Saved, the identity reads back.
    extracted.identities[0].name = "A";
    const back = await loadSlp(await saveSlpToBytes(extracted), {
      openVideos: false,
    });
    expect(names(back)).toEqual([["A"]]);
  });

  for (const lazy of [false, true]) {
    it(`copy() gives the copy its own Identity objects (${lazy ? "lazy" : "eager"})`, async () => {
      const labels = await loadSlp(slpBytes(FILE), {
        openVideos: false,
        lazy,
      });
      const copied = labels.copy();
      if (lazy) {
        copied.materialize();
        labels.materialize();
      }
      expect(copied.identities.every((i) => i instanceof Identity)).toBe(true);
      expect(copied.identities[0]).not.toBe(labels.identities[0]);
      expect(names(copied)).toEqual(names(labels));
      for (const inst of copied.labeledFrames.flatMap((f) => f.instances)) {
        if (inst.identity) expect(copied.identities).toContain(inst.identity);
      }
      copied.identities[0].name = "renamed";
      expect(labels.identities[0].name).toBe("A");
    });
  }
});

describe("in-place saves without the catalog on the on-disk side", () => {
  /** On-disk sidecars as a caller builds them without `categories`. */
  function withoutCatalog(sidecars: ReturnType<typeof buildExpectedSidecars>) {
    const { categories: _c, loadedCategories: _l, ...rest } = sidecars;
    return rest;
  }

  async function gate(edit: (labels: Labels) => void) {
    await ready;
    const bytes = await saveSlpToBytes(labelsWithCatalog(), {
      slpVersion: "v2",
    });
    const dir = mkdtempSync(join(tmpdir(), "category-inplace-"));
    const file = join(dir, "cats.slp");
    writeFileSync(file, bytes);
    try {
      const labels = await loadSlp(bytes, { openVideos: false });
      const onDisk = withoutCatalog(buildExpectedSidecars(labels));
      edit(labels);
      const h5 = new H5File(file, "r");
      try {
        return checkInPlaceWritable(
          buildLabelTableUpdate(labels),
          onDiskTablesFromFile(h5),
          { onDisk, expected: buildExpectedSidecars(labels) },
        );
      } finally {
        h5.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("keep the fast path when the catalog did not change", async () => {
    expect(
      await gate((labels) => {
        labels.labeledFrames[0].instances[0].points[0].xy = [9, 9];
      }),
    ).toEqual({ ok: true });
  });

  it("refuse an edit of the catalog, so it is not dropped", async () => {
    const result = await gate((labels) => {
      labels.categories[0].metadata.color = "#00ff00";
    });
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toContain(
      "category catalog changed",
    );
  });

  it("track the catalog only for a save marked as the source", async () => {
    const labels = labelsWithCatalog();
    expect(labels._loadedCategories).toBeUndefined();
    // A copy records nothing.
    await saveSlpToBytes(labels);
    expect(labels._loadedCategories).toBeUndefined();
    await saveSlpToBytes(labels, { savedToSource: true });
    expect(labels._loadedCategories).toBe(
      buildExpectedSidecars(labels).categories,
    );
  });
});

describe("in-place saves after a full save, and instance links", () => {
  const first = (labels: Labels) =>
    (labels.frameAt(0) as LabeledFrame).instances;

  /** On-disk sidecars as a caller builds them without `categories`. */
  function sleapAppOnDisk(labels: Labels) {
    const {
      categories: _c,
      loadedCategories: _l,
      linksChanged: _k,
      ...rest
    } = buildExpectedSidecars(labels);
    return rest;
  }

  /** The in-place check of `labels` against the file `bytes`. */
  async function check(bytes: Uint8Array, labels: Labels) {
    await ready;
    const dir = mkdtempSync(join(tmpdir(), "category-inplace2-"));
    const file = join(dir, "cats.slp");
    writeFileSync(file, bytes);
    try {
      const h5 = new H5File(file, "r");
      try {
        return checkInPlaceWritable(
          buildLabelTableUpdate(labels),
          onDiskTablesFromFile(h5),
          {
            onDisk: sleapAppOnDisk(labels),
            expected: buildExpectedSidecars(labels),
          },
        );
      } finally {
        h5.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Every full save of a `Labels`, each returning the bytes it wrote. */
  /** Every full save of a `Labels`, each returning the bytes it wrote. */
  const FULL_SAVES: Record<
    string,
    (l: Labels, savedToSource: boolean) => Promise<Uint8Array>
  > = {
    saveSlpToBytes: (l, savedToSource) =>
      saveSlpToBytes(l, { slpVersion: "v2", savedToSource }),
    saveSlpStructureToBytes: (l, savedToSource) =>
      saveSlpStructureToBytes(l, { slpVersion: "v2", savedToSource }),
    saveSlp: async (l, savedToSource) => {
      const dir = mkdtempSync(join(tmpdir(), "category-save-"));
      try {
        const path = join(dir, "cats.slp");
        await saveSlp(l, path, { slpVersion: "v2", savedToSource });
        return new Uint8Array(readFileSync(path));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    saveSlpSet: async (l, savedToSource) => {
      const dir = mkdtempSync(join(tmpdir(), "category-set-"));
      try {
        const path = join(dir, "cats.slp");
        const set = new LabelsSet();
        set.set(path, l);
        await saveSlpSet(set, { slpVersion: "v2", savedToSource });
        return new Uint8Array(readFileSync(path));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    "openSlpWriter(labels).close": async (l, savedToSource) => {
      const writer = await openSlpWriter(l, {
        slpVersion: "v3",
        savedToSource,
      });
      writer.appendFrames(l.labeledFrames);
      return writer.close();
    },
    "openSlpWriter(labels).writeToSink": async (l, savedToSource) => {
      const writer = await openSlpWriter(l, {
        slpVersion: "v3",
        savedToSource,
      });
      writer.appendFrames(l.labeledFrames);
      const chunks: Uint8Array[] = [];
      await writer.writeToSink({ write: (c) => chunks.push(c.slice()) });
      const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const c of chunks) {
        out.set(c, at);
        at += c.length;
      }
      return out;
    },
    "saveSlpToBytes + markSavedToSource": async (l, savedToSource) => {
      const bytes = await saveSlpToBytes(l, { slpVersion: "v2" });
      if (savedToSource) markSavedToSource(l);
      return bytes;
    },
  };

  for (const [name, save] of Object.entries(FULL_SAVES)) {
    it(`${name} marked as the source records the catalog it wrote`, async () => {
      const labels = await loadSlp(
        await saveSlpToBytes(labelsWithCatalog(), { slpVersion: "v2" }),
        { openVideos: false },
      );
      labels.categories[0].metadata.color = "#00ff00";
      const bytes = await save(labels, true);
      // Nothing changed since that save: the fast path.
      expect(await check(bytes, labels)).toEqual({ ok: true });
      // The colour back as it was before: the file holds the new one, so the
      // in-place save must refuse rather than leave it.
      labels.categories[0].metadata.color = "#ff0000";
      expect((await check(bytes, labels)).ok).toBe(false);
    });

    it(`${name} as a copy leaves an edit refused in the original`, async () => {
      const original = await saveSlpToBytes(labelsWithCatalog(), {
        slpVersion: "v2",
      });
      const labels = await loadSlp(original, { openVideos: false });
      labels.categories[0].metadata.color = "#00ff00";
      first(labels)[0].category = "plain";
      await save(labels, false);
      expect((await check(original, labels)).ok).toBe(false);
    });
  }

  for (const lazy of [false, true]) {
    const kind = lazy ? "lazy" : "eager";
    async function loaded(): Promise<{ bytes: Uint8Array; labels: Labels }> {
      const bytes = await saveSlpToBytes(labelsWithCatalog(), {
        slpVersion: "v2",
      });
      const labels = await loadSlp(bytes, { openVideos: false, lazy });
      // Read the frame (lazy labels: only frames read can be changed).
      labels.frameAt(0);
      return { bytes, labels };
    }

    it(`unchanged links keep the fast path (${kind})`, async () => {
      const { bytes, labels } = await loaded();
      expect(await check(bytes, labels)).toEqual({ ok: true });
    });

    for (const [what, edit] of [
      [
        "a new category string",
        (l: Labels) => {
          first(l)[0].category = "brandnew";
        },
      ],
      [
        "a category changed to another in the catalog",
        (l: Labels) => {
          first(l)[0].category = "plain";
        },
      ],
      [
        "a category set on an instance that had none",
        (l: Labels) => {
          first(l)[1].category = "adult";
        },
      ],
      [
        "a category removed",
        (l: Labels) => {
          first(l)[0].category = null;
        },
      ],
      [
        "a category score changed",
        (l: Labels) => {
          first(l)[0].categoryScore = 0.25;
        },
      ],
      [
        "an identity set",
        (l: Labels) => {
          first(l)[1].identity = new Identity({ name: "x" });
        },
      ],
    ] as Array<[string, (l: Labels) => void]>) {
      it(`refuse ${what} (${kind})`, async () => {
        const { bytes, labels } = await loaded();
        edit(labels);
        const result = await check(bytes, labels);
        expect(result.ok).toBe(false);
        expect((result as { reason: string }).reason).toContain(
          "category or identity changed",
        );
      });
    }

    it(`a full save marked as the source records the links it wrote (${kind})`, async () => {
      const { labels } = await loaded();
      first(labels)[0].category = "brandnew";
      const bytes = await saveSlpToBytes(labels, {
        slpVersion: "v2",
        savedToSource: true,
      });
      const result = await check(bytes, labels);
      if (lazy) {
        // A lazy save copies the links of the file read, not the edit: what
        // the file holds is unknown, so the check refuses.
        expect(result.ok).toBe(false);
        expect((result as { reason: string }).reason).toContain(
          "last saved from lazy labels",
        );
      } else {
        expect(result).toEqual({ ok: true });
      }
    });
  }

  for (const lazy of [false, true]) {
    const kind = lazy ? "lazy" : "eager";
    it(`refuse removing an instance before a linked one (${kind})`, async () => {
      const bytes = await saveSlpToBytes(labelsWithCatalog(), {
        slpVersion: "v2",
      });
      const labels = await loadSlp(bytes, { openVideos: false, lazy });
      const frame = labels.frameAt(0) as LabeledFrame;
      // Keep only the second instance (the first is linked to "adult").
      frame.instances.splice(0, 1);
      const result = await check(bytes, labels);
      expect(result.ok).toBe(false);
    });
  }

  it("refuse reordering linked instances (eager)", async () => {
    const bytes = await saveSlpToBytes(labelsWithCatalog(), {
      slpVersion: "v2",
    });
    const labels = await loadSlp(bytes, { openVideos: false });
    labels.labeledFrames[0].instances.reverse();
    expect((await check(bytes, labels)).ok).toBe(false);
  });

  it("keep the fast path for structural edits when nothing is linked", async () => {
    const video = new Video({ filename: "plain.mp4" });
    const plain = new Labels({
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
            Instance.fromArray(
              [
                [5, 6],
                [7, 8],
              ],
              SKELETON,
            ),
          ],
        }),
      ],
      videos: [video],
      skeletons: [SKELETON],
    });
    const bytes = await saveSlpToBytes(plain, { slpVersion: "v2" });
    const labels = await loadSlp(bytes, { openVideos: false });
    labels.labeledFrames[0].instances.reverse();
    expect((await check(bytes, labels)).ok).toBe(true);
  });

  it("a 2.x in-place save of lazy labels writes every row", async () => {
    await ready;
    const bytes = await saveSlpToBytes(labelsWithCatalog(), {
      slpVersion: "v2",
    });
    const dir = mkdtempSync(join(tmpdir(), "lazy-inplace-"));
    const file = join(dir, "cats.slp");
    writeFileSync(file, bytes);
    try {
      const labels = await loadSlp(bytes, { openVideos: false, lazy: true });
      const update = buildLabelTableUpdate(labels);
      expect(update.instances.rows).toHaveLength(2);
      const sidecars = buildExpectedSidecars(labels);
      const h5 = new H5File(file, "a");
      try {
        expect(
          checkInPlaceWritable(update, onDiskTablesFromFile(h5), {
            onDisk: sidecars,
            expected: sidecars,
          }),
        ).toEqual({ ok: true });
        writeLabelTablesInPlace(h5, update);
      } finally {
        h5.close();
      }
      const back = await loadSlp(new Uint8Array(readFileSync(file)), {
        openVideos: false,
      });
      expect(back.labeledFrames).toHaveLength(1);
      expect(instanceCategories(back)).toEqual([
        [
          ["adult", 0.5],
          ["juvenile", null],
        ],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the link check costs little on 200k instances", () => {
    const video = new Video({ filename: "big.mp4" });
    const frames = Array.from(
      { length: 50_000 },
      (_, f) =>
        new LabeledFrame({
          video,
          frameIdx: f,
          instances: Array.from({ length: 4 }, () =>
            Instance.fromArray(
              [
                [1, 2],
                [3, 4],
              ],
              SKELETON,
            ),
          ),
        }),
    );
    const labels = new Labels({
      labeledFrames: frames,
      videos: [video],
      skeletons: [SKELETON],
    });
    const start = performance.now();
    const sidecars = buildExpectedSidecars(labels);
    const ms = performance.now() - start;
    expect(sidecars.linksChanged).toBe(false);
    console.log(
      `[slp-category-metadata] buildExpectedSidecars on 200k instances: ${ms.toFixed(1)} ms`,
    );
  });
});

describe("in-place saves after a copy was saved elsewhere", () => {
  /** On-disk sidecars as a caller builds them without `categories`. */
  function consumerOnDisk(labels: Labels) {
    const {
      categories: _c,
      loadedCategories: _l,
      linksChanged: _k,
      hasInstanceLinks: _h,
      ...rest
    } = buildExpectedSidecars(labels);
    return rest;
  }

  /** The in-place check of `labels` against the file `bytes`. */
  async function check(
    bytes: Uint8Array,
    labels: Labels,
    order: "update first" | "sidecars first" = "update first",
  ) {
    await ready;
    const dir = mkdtempSync(join(tmpdir(), "copy-inplace-"));
    const file = join(dir, "source.slp");
    writeFileSync(file, bytes);
    try {
      const h5 = new H5File(file, "r");
      try {
        const tables = onDiskTablesFromFile(h5);
        let expected: ReturnType<typeof buildExpectedSidecars>;
        let update: ReturnType<typeof buildLabelTableUpdate>;
        if (order === "sidecars first") {
          expected = buildExpectedSidecars(labels);
          update = buildLabelTableUpdate(labels);
        } else {
          update = buildLabelTableUpdate(labels);
          expected = buildExpectedSidecars(labels);
        }
        return checkInPlaceWritable(update, tables, {
          onDisk: consumerOnDisk(labels),
          expected,
        });
      } finally {
        h5.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Linked files: written here and by Python, 2.x and 3.0. */
  const LINKED: Record<string, () => Promise<Uint8Array>> = {
    "JS 2.x": () => saveSlpToBytes(labelsWithCatalog(), { slpVersion: "v2" }),
    "JS 3.0": () => saveSlpToBytes(labelsWithCatalog(), { slpVersion: "v3" }),
    "Python 2.x (categories)": async () => slpBytes(PY_FIXTURE),
    "Python 3.0 (categories)": async () =>
      slpBytes("py_category_metadata.v3.slp"),
    "Python 2.x (identities)": async () =>
      slpBytes("py_written_25_identity.slp"),
  };

  /** A frame of the labels holding at least two instances. */
  function pairFrame(labels: Labels): LabeledFrame {
    for (let i = 0; i < labels.length; i += 1) {
      const frame = labels.frameAt(i) as LabeledFrame;
      if (frame.instances.length >= 2) return frame;
    }
    throw new Error("no frame with two instances");
  }

  const EDITS: Record<string, (l: Labels) => void> = {
    "a category change": (l) => {
      const inst = (l.frameAt(0) as LabeledFrame).instances[0];
      inst.category = inst.category === "plain" ? "male" : "plain";
    },
    "an identity change": (l) => {
      const inst = (l.frameAt(0) as LabeledFrame).instances[0];
      inst.identity =
        l.identities.find((id) => id !== inst.identity) ??
        new Identity({ name: "z" });
    },
    "a catalog colour change": (l) => {
      if (l.categories.length === 0) {
        l.categories.push(new Category({ name: "new" }));
      } else {
        l.categories[0].metadata.color = "#123456";
      }
    },
    "a reorder within a frame": (l) => {
      pairFrame(l).instances.reverse();
    },
  };

  for (const [file, bytesOf] of Object.entries(LINKED)) {
    for (const lazy of [false, true]) {
      for (const [edit, apply] of Object.entries(EDITS)) {
        it(`${file}, ${lazy ? "lazy" : "eager"}: ${edit} then a copy refuses`, async () => {
          const original = await bytesOf();
          const labels = await loadSlp(original, { openVideos: false, lazy });
          apply(labels);
          // A draft saved elsewhere, as an app's autosave does.
          await saveSlpStructureToBytes(labels, {
            embed: false,
            preview: false,
          });
          expect((await check(original, labels)).ok).toBe(false);
        });
      }
    }
  }

  it("the save marked as the source brings the fast path back", async () => {
    const original = await saveSlpToBytes(labelsWithCatalog(), {
      slpVersion: "v2",
    });
    const labels = await loadSlp(original, { openVideos: false });
    EDITS["a category change"](labels);
    await saveSlpStructureToBytes(labels, { embed: false, preview: false });
    expect((await check(original, labels)).ok).toBe(false);
    const source = await saveSlpToBytes(labels, {
      slpVersion: "v2",
      savedToSource: true,
    });
    expect(await check(source, labels)).toEqual({ ok: true });
  });

  for (const lazy of [false, true]) {
    it(`plain files keep the fast path throughout (${lazy ? "lazy" : "eager"})`, async () => {
      const video = new Video({ filename: "plain.mp4" });
      const plain = new Labels({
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
              Instance.fromArray(
                [
                  [5, 6],
                  [7, 8],
                ],
                SKELETON,
              ),
            ],
          }),
        ],
        videos: [video],
        skeletons: [SKELETON],
      });
      const original = await saveSlpToBytes(plain, { slpVersion: "v2" });
      const labels = await loadSlp(original, { openVideos: false, lazy });
      const frame = labels.frameAt(0) as LabeledFrame;
      frame.instances[0].points[0].xy = [9, 9];
      await saveSlpStructureToBytes(labels, { embed: false, preview: false });
      frame.instances.reverse();
      expect(await check(original, labels)).toEqual({ ok: true });
    });
  }

  it("an instance appended after the last linked one refuses (count check)", async () => {
    const original = await saveSlpToBytes(labelsWithCatalog(), {
      slpVersion: "v2",
    });
    const labels = await loadSlp(original, { openVideos: false });
    // The linked instances keep their rows; only the count changes.
    labels.labeledFrames[0].instances.push(
      Instance.fromArray(
        [
          [9, 9],
          [8, 8],
        ],
        labels.skeletons[0],
      ),
    );
    const result = await check(original, labels);
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toContain("added or removed");
  });

  it("lazy labels with links refuse whatever the call order", async () => {
    const original = await saveSlpToBytes(labelsWithCatalog(), {
      slpVersion: "v2",
    });
    for (const order of ["sidecars first", "update first"] as const) {
      const labels = await loadSlp(original, { openVideos: false, lazy: true });
      // A reorder keeps the count; only rows tell it.
      (labels.frameAt(0) as LabeledFrame).instances.reverse();
      expect([order, (await check(original, labels, order)).ok]).toEqual([
        order,
        false,
      ]);
    }
  });
});

describe("in-place saves: failed saves, lazy saves to the source, replaced instances", () => {
  function consumerOnDisk(labels: Labels) {
    const {
      categories: _c,
      loadedCategories: _l,
      linksChanged: _k,
      hasInstanceLinks: _h,
      linksUnknown: _u,
      ...rest
    } = buildExpectedSidecars(labels);
    return rest;
  }

  /** The consumer-order in-place check (update first) against `bytes`. */
  async function check(bytes: Uint8Array, labels: Labels) {
    await ready;
    const dir = mkdtempSync(join(tmpdir(), "inplace3-"));
    const file = join(dir, "source.slp");
    writeFileSync(file, bytes);
    try {
      const h5 = new H5File(file, "r");
      try {
        const update = buildLabelTableUpdate(labels);
        return checkInPlaceWritable(update, onDiskTablesFromFile(h5), {
          onDisk: consumerOnDisk(labels),
          expected: buildExpectedSidecars(labels),
        });
      } finally {
        h5.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const linkedFile = () =>
    saveSlpToBytes(labelsWithCatalog(), { slpVersion: "v2" });
  const frame0 = (l: Labels) => l.frameAt(0) as LabeledFrame;
  const missing = join(tmpdir(), "no-such-dir-sleap-io-js", "x.slp");

  const FAILING_SAVES: Record<string, (l: Labels) => Promise<unknown>> = {
    saveSlp: (l) => saveSlp(l, missing, { savedToSource: true }),
    saveSlpSet: (l) => {
      const set = new LabelsSet();
      set.set(missing, l);
      return saveSlpSet(set, { savedToSource: true });
    },
  };

  for (const [name, save] of Object.entries(FAILING_SAVES)) {
    for (const lazy of [false, true]) {
      it(`a ${name} to the source that fails records nothing (${lazy ? "lazy" : "eager"})`, async () => {
        const original = await linkedFile();
        const labels = await loadSlp(original, { openVideos: false, lazy });
        frame0(labels).instances[0].category = "plain";
        await expect(save(labels)).rejects.toThrow();
        frame0(labels).instances[1].points[0].xy = [9, 9];
        expect((await check(original, labels)).ok).toBe(false);
      });
    }
  }

  const LAZY_SOURCE_SAVES: Record<string, (l: Labels) => Promise<Uint8Array>> =
    {
      saveSlpToBytes: (l) =>
        saveSlpToBytes(l, { slpVersion: "v2", savedToSource: true }),
      saveSlpStructureToBytes: (l) =>
        saveSlpStructureToBytes(l, { slpVersion: "v2", savedToSource: true }),
      saveSlp: async (l) => {
        const dir = mkdtempSync(join(tmpdir(), "lazy-source-"));
        try {
          const path = join(dir, "s.slp");
          await saveSlp(l, path, { slpVersion: "v2", savedToSource: true });
          return new Uint8Array(readFileSync(path));
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
      saveSlpSet: async (l) => {
        const dir = mkdtempSync(join(tmpdir(), "lazy-source-set-"));
        try {
          const path = join(dir, "s.slp");
          const set = new LabelsSet();
          set.set(path, l);
          await saveSlpSet(set, { slpVersion: "v2", savedToSource: true });
          return new Uint8Array(readFileSync(path));
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
      markSavedToSource: async (l) => {
        const bytes = await saveSlpToBytes(l, { slpVersion: "v2" });
        markSavedToSource(l);
        return bytes;
      },
    };

  for (const [name, save] of Object.entries(LAZY_SOURCE_SAVES)) {
    it(`lazy labels with links saved to the source by ${name} stay refused`, async () => {
      const labels = await loadSlp(await linkedFile(), {
        openVideos: false,
        lazy: true,
      });
      frame0(labels).instances[0].category = "plain";
      frame0(labels).instances[1].identity = new Identity({ name: "x" });
      const bytes = await save(labels);
      frame0(labels).instances[0].points[0].xy = [9, 9];
      expect((await check(bytes, labels)).ok).toBe(false);
    });
  }

  it("lazy labels with links marked, then two instances swapped, stay refused", async () => {
    const labels = await loadSlp(await linkedFile(), {
      openVideos: false,
      lazy: true,
    });
    const bytes = await saveSlpToBytes(labels, { slpVersion: "v2" });
    markSavedToSource(labels);
    frame0(labels).instances.reverse();
    expect((await check(bytes, labels)).ok).toBe(false);
  });

  it("plain lazy labels saved to the source keep the fast path", async () => {
    const video = new Video({ filename: "plain.mp4" });
    const plain = new Labels({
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
    const labels = await loadSlp(
      await saveSlpToBytes(plain, { slpVersion: "v2" }),
      { openVideos: false, lazy: true },
    );
    const bytes = await saveSlpToBytes(labels, {
      slpVersion: "v2",
      savedToSource: true,
    });
    expect(await check(bytes, labels)).toEqual({ ok: true });
  });

  for (const lazy of [false, true]) {
    it(`replacing a linked instance refuses (${lazy ? "lazy" : "eager"})`, async () => {
      const original = await linkedFile();
      const labels = await loadSlp(original, { openVideos: false, lazy });
      const frame = frame0(labels);
      // Instance 1 has the category "juvenile"; the new one has none.
      frame.instances[1] = Instance.fromArray(
        [
          [5, 6],
          [7, 8],
        ],
        labels.skeletons[0],
      );
      expect((await check(original, labels)).ok).toBe(false);
    });
  }

  it("removing a linked instance and adding one elsewhere refuses (same count)", async () => {
    const labels = labelsWithCatalog();
    labels.labeledFrames.push(
      new LabeledFrame({
        video: labels.videos[0],
        frameIdx: 5,
        instances: [
          Instance.fromArray(
            [
              [1, 1],
              [2, 2],
            ],
            SKELETON,
          ),
        ],
      }),
    );
    const original = await saveSlpToBytes(labels, { slpVersion: "v2" });
    const back = await loadSlp(original, { openVideos: false });
    // Remove the linked "juvenile" instance (the last of frame 0) and add a
    // plain one to the last frame: the count is unchanged.
    back.labeledFrames[0].instances.pop();
    back.labeledFrames[1].instances.push(
      Instance.fromArray(
        [
          [3, 3],
          [4, 4],
        ],
        back.skeletons[0],
      ),
    );
    expect((await check(original, back)).ok).toBe(false);
  });

  it("savedToSource and markSavedToSource update both links/catalog and remembered layout together", async () => {
    const original = await linkedFile();
    const labels = await loadSlp(original, { openVideos: false });
    expect(labels._slpLayout).toBeNull();
    expect(labels.sourceFormatId).toBeLessThan(3);

    // Edit category metadata, instance category link, and hide a point (occluded).
    labels.categories[0].metadata.color = "#123456";
    frame0(labels).instances[0].category = "plain";
    const pt = frame0(labels).instances[0].points[0];
    pt.visible = false;

    // Background autosave (saveSlpStructureToBytes without savedToSource)
    // leaves BOTH layout and catalog/links state untouched.
    await saveSlpStructureToBytes(labels, { embed: false, preview: false });
    expect(labels._slpLayout).toBeNull();
    expect(labels.sourceFormatId).toBeLessThan(3);
    expect((await check(original, labels)).ok).toBe(false);

    // Full save to bytes (writes format 3.0) + markSavedToSource updates BOTH
    // remembered layout and catalog/links snapshot.
    const savedV3 = await saveSlpToBytes(labels);
    expect(labels._slpLayout).toBeNull();
    markSavedToSource(labels);
    expect(labels._slpLayout).toBe("v3");
    expect(labels.sourceFormatId).toBe(3);
    expect(await check(savedV3, labels)).toEqual({ ok: true });

    // Even after unhiding the point (no occluded estimates left), layout sticks
    // to format 3.0 and in-place save against the newly written 3.0 file works.
    pt.visible = true;
    expect(resolveSlpVersion(labels, "auto", { warn: false })).toBe("v3");
    expect(await check(savedV3, labels)).toEqual({ ok: true });

    // A non-source 2.x copy leaves layout at "v3" and catalog/links intact.
    await saveSlpToBytes(labels, { slpVersion: "v2", unlabeledAs: "absent" });
    expect(labels._slpLayout).toBe("v3");
    expect(labels.sourceFormatId).toBe(3);
    expect(await check(savedV3, labels)).toEqual({ ok: true });

    // Explicit source downgrade with savedToSource: true updates BOTH layout
    // and catalog/links together.
    labels.categories[0].metadata.color = "#654321";
    const savedV2 = await saveSlpToBytes(labels, {
      slpVersion: "v2",
      savedToSource: true,
    });
    expect(labels._slpLayout).toBe("v2");
    expect(labels.sourceFormatId).toBeNull();
    expect(await check(savedV2, labels)).toEqual({ ok: true });
  });
});

describe("a /categories/name dataset of numbers", () => {
  it("reads as the numbers' text in every reader, as Python's str()", async () => {
    await ready;
    const video = new Video({ filename: "n.mp4" });
    const plain = new Labels({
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
    const dir = mkdtempSync(join(tmpdir(), "category-numbers-"));
    const file = join(dir, "numbers.slp");
    writeFileSync(file, await saveSlpToBytes(plain));
    try {
      const h5 = new H5File(file, "a");
      try {
        h5.create_group("categories");
        h5.create_dataset({
          name: "categories/name",
          data: new Int32Array([7, 8]),
          shape: [2],
          dtype: "<i",
        });
      } finally {
        h5.close();
      }
      const want = ["7", "8"];
      const eager = await readSlp(file, { openVideos: false });
      expect(eager.categories.map((c) => c.name)).toEqual(want);
      const lazy = await readSlpLazy(file, { openVideos: false });
      expect(lazy.categories.map((c) => c.name)).toEqual(want);
      const { file: sf, close } = await streamingFile(file);
      try {
        const streamed = await readFromStreamingFile(
          sf,
          "https://example.com/numbers.slp",
        );
        expect(streamed.categories.map((c) => c.name)).toEqual(want);
      } finally {
        close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("in-place saves", () => {
  it("refuse when the category catalog changed, so the whole file is saved", async () => {
    await ready;
    const bytes = await saveSlpToBytes(labelsWithCatalog(), {
      slpVersion: "v2",
    });
    const dir = mkdtempSync(join(tmpdir(), "category-inplace-"));
    const file = join(dir, "cats.slp");
    writeFileSync(file, bytes);
    try {
      const labels = await loadSlp(bytes, { openVideos: false });
      const onDisk = buildExpectedSidecars(labels);
      const h5 = new H5File(file, "r");
      try {
        const tables = onDiskTablesFromFile(h5);
        const unchanged = checkInPlaceWritable(
          buildLabelTableUpdate(labels),
          tables,
          { onDisk, expected: buildExpectedSidecars(labels) },
        );
        expect(unchanged).toEqual({ ok: true });
        labels.categories[0].metadata.color = "#00ff00";
        const changed = checkInPlaceWritable(
          buildLabelTableUpdate(labels),
          tables,
          { onDisk, expected: buildExpectedSidecars(labels) },
        );
        expect(changed.ok).toBe(false);
        expect((changed as { reason: string }).reason).toContain(
          "category catalog changed",
        );
      } finally {
        h5.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

// Live cross-check: Python sleap-io reads the catalog this library writes. It
// is skipped for a sleap-io without categories with metadata, and fails
// instead when the requirement names the 0.10 line (the CI job "sleap-io
// main") but Python can't run or lacks them, so that job can't pass silently.
const LIVE_REQUIRED = /@(?:main|release\/0\.10)\b|[=~<>]=?\s*0\.10/.test(
  SLEAP_IO_REQUIREMENT,
);
/**
 * What the sleap-io under test supports: `category` when it has categories
 * with metadata, `v3` when it is sleap-io 0.10 (it opens SLP format 3.0).
 * `ran` is false when Python could not be run at all.
 */
const SUPPORT = ((): {
  ran: boolean;
  category: boolean;
  v3: boolean;
  error?: string;
} => {
  if (process.env.SLEAP_IO_SKIP_PYTHON_TESTS === "1" && !LIVE_REQUIRED) {
    return { ran: false, category: false, v3: false };
  }
  try {
    const out = execFileSync(
      UV_SLEAP_IO_PYTHON.cmd,
      [
        ...UV_SLEAP_IO_PYTHON.args,
        "-c",
        "import inspect, json, sleap_io\n" +
          "try:\n" +
          "    from sleap_io.model.category import Category\n" +
          "    Category(name='a', metadata={'k': 'v'})\n" +
          "    category = True\n" +
          "except Exception:\n" +
          "    category = False\n" +
          "v3 = 'slp_version' in inspect.signature(sleap_io.save_slp).parameters\n" +
          "print(json.dumps({'category': category, 'v3': v3}))",
      ],
      { timeout: 300000, stdio: "pipe" },
    );
    return { ran: true, ...JSON.parse(out.toString()) };
  } catch (e) {
    return {
      ran: false,
      category: false,
      v3: false,
      error: String(e).slice(0, 500),
    };
  }
})();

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
  it.skipIf(!LIVE_REQUIRED && !SUPPORT.category)(
    "in SLP 2.x, format 3.0 and analysis HDF5",
    async () => {
      if (!SUPPORT.ran) {
        throw new Error(
          `could not run ${UV_SLEAP_IO_PYTHON.label}, which the ${SLEAP_IO_REQUIREMENT} job needs: ${SUPPORT.error}`,
        );
      }
      expect([SLEAP_IO_REQUIREMENT, SUPPORT]).toEqual([
        SLEAP_IO_REQUIREMENT,
        expect.objectContaining({
          category: true,
          ...(LIVE_REQUIRED ? { v3: true } : {}),
        }),
      ]);
      const support = SUPPORT;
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
          files["analysis.h5"] = await saveAnalysisH5ToBytes(
            labelsWithCatalog(),
          );
        }
        // The 2.x streaming writer writes the header's catalog (no links).
        const streamed = labelsWithCatalog();
        const writer = await openSlpWriter(
          {
            skeletons: streamed.skeletons,
            videos: streamed.videos,
            tracks: streamed.tracks,
            categories: streamed.categories,
          },
          { slpVersion: "v2" },
        );
        try {
          writer.appendFrames(streamed.labeledFrames);
        } finally {
          files["stream_v2.slp"] = writer.close();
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
          if (path.endsWith("stream_v2.slp")) {
            // The header's catalog comes first, with its metadata. The 2.x
            // streaming writer writes no category links, so Python adds its own
            // entry for the box's "adult" string after it.
            expect([path, python[path].slice(0, 3)]).toEqual([
              path,
              WRITTEN.slice(0, 3),
            ]);
            continue;
          }
          expect([path, python[path]]).toEqual([path, WRITTEN]);
        }
        // An extract of a Python-written file with identities, saved here:
        // Python reads the identity of its instance.
        const source = await loadSlp(slpBytes("py_written_25_identity.slp"), {
          openVideos: false,
        });
        const extractPath = join(dir, "extract.slp");
        writeFileSync(extractPath, await saveSlpToBytes(source.extract([0])));
        const identities = JSON.parse(
          execFileSync(
            UV_SLEAP_IO_PYTHON.cmd,
            [
              ...UV_SLEAP_IO_PYTHON.args,
              "-c",
              "import json, sys, sleap_io as sio\n" +
                "labels = sio.load_slp(sys.argv[1], open_videos=False)\n" +
                "print(json.dumps([[i.identity.name if i.identity else None " +
                "for i in lf.instances] for lf in labels.labeled_frames]))",
              extractPath,
            ],
            { timeout: 120000, stdio: ["ignore", "pipe", "pipe"] },
          ).toString(),
        );
        expect(identities).toEqual([["A"]]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    240000,
  );
});
