/**
 * Categories that are equal by name and metadata are one catalog entry: the
 * writers store them once, and the readers load a catalog that repeats its
 * entries with each category once.
 *
 * Python sleap-io used to store an entry per `Category` object, and a
 * detection given its category as a string has an object of its own, so a
 * file of N boxes of the category `"body"` held N entries named `"body"`. The
 * fixtures here were written that way (see
 * tests/data/slp/gen_repeated_categories_fixture.py): eight entries, where
 * three categories differ.
 */
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
  saveSlpToBytes,
  writeLabelTablesInPlace,
} from "../src/codecs/slp/write.js";
import { ready, File as H5File } from "h5wasm/node";
import { Category } from "../src/model/category.js";
import {
  categoriesFromCatalog,
  categoryCatalogForWrite,
  categoryCatalogSignature,
  categoryLinkKeysAsWritten,
  collapseCategories,
} from "../src/codecs/slp/category-catalog.js";
import {
  Instance,
  LabeledFrame,
  Labels,
  loadSlp,
  Skeleton,
  UserBoundingBox,
  Video,
} from "../src/index.js";
import type { SlpVersion } from "../src/codecs/slp/slp-version.js";
import { slpBytes, slpPath, streamingFile } from "./slp-format3-files";

/** The fixtures: the same labels in the 2.x layout and in format 3.0. */
const REPEATED: Record<string, string> = {
  "2.x": "py_repeated_categories.slp",
  "3.0": "py_repeated_categories.v3.slp",
};

/** The fixtures' catalog as stored: instances, then boxes, frame by frame. */
const STORED = ["body", "fly", "body", "body", "fly", "body", "fly", "body"];

/** The catalog every reader gives: each distinct name and metadata once. */
const CATALOG = [
  { name: "body", metadata: {} },
  { name: "fly", metadata: { color: "red" } },
  { name: "fly", metadata: { color: "blue" } },
];

/** Each instance's category and score, frame by frame. */
const INSTANCES = [
  [
    ["body", 0.5],
    ["fly", null],
  ],
  [
    ["body", null],
    ["fly", 0.75],
  ],
  [["fly", null]],
];

/** Each bounding box's category and score. */
const BOXES = [
  ["body", 0.25],
  ["body", 0.125],
  ["body", 0.0625],
];

const catalog = (labels: Labels) =>
  labels.categories.map((c) => ({ name: c.name, metadata: c.metadata }));

const instanceCategories = (labels: Labels) =>
  labels.labeledFrames.map((lf) =>
    lf.instances.map((i) => [i.category ?? null, i.categoryScore ?? null]),
  );

const boxCategories = (labels: Labels) =>
  labels.bboxes.map((b) => [b.category ?? null, b.categoryScore ?? null]);

/** What the tests compare of labels read from a fixture, or from a save of it. */
function described(labels: Labels) {
  if (labels.isLazy) labels.materialize();
  return {
    catalog: catalog(labels),
    instances: instanceCategories(labels),
    boxes: boxCategories(labels),
  };
}

const READ = { catalog: CATALOG, instances: INSTANCES, boxes: BOXES };

/** Read a file through the streaming reader's stand-in. */
async function readStreaming(file: string, lazy = false): Promise<Labels> {
  let compound: Record<string, unknown> = {};
  // The stand-in has no fast path for 2.x compound pose tables; hand them over.
  if (file.endsWith(REPEATED["2.x"])) {
    const store = (await readSlpLazy(file, { openVideos: false }))
      ._lazyDataStore;
    if (!store) throw new Error("no lazy store");
    compound = {
      frames: store.framesData,
      instances: store.instancesData,
      points: store.pointsData,
      pred_points: store.predPointsData,
    };
  }
  const { file: sf, close } = await streamingFile(file, compound);
  try {
    return await readFromStreamingFile(
      sf,
      "https://example.com/repeated.slp",
      undefined,
      false,
      undefined,
      false,
      lazy,
    );
  } finally {
    close();
  }
}

/** Every reader, on a file path. */
const READERS: Array<[string, (file: string) => Promise<Labels>]> = [
  ["readSlp", (f) => readSlp(f, { openVideos: false })],
  ["readSlpLazy", (f) => readSlpLazy(f, { openVideos: false })],
  [
    "loadSlp (bytes)",
    (f) => loadSlp(new Uint8Array(readFileSync(f)), { openVideos: false }),
  ],
  [
    "loadSlp (bytes, lazy)",
    (f) =>
      loadSlp(new Uint8Array(readFileSync(f)), {
        openVideos: false,
        lazy: true,
      }),
  ],
  ["readFromStreamingFile", (f) => readStreaming(f)],
  ["readFromStreamingFile (lazy)", (f) => readStreaming(f, true)],
];

/** Run `use` on a temporary file holding `bytes`. */
async function withFile<T>(
  bytes: Uint8Array,
  use: (file: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "category-repeated-"));
  const file = join(dir, "repeated.slp");
  writeFileSync(file, bytes);
  try {
    return await use(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The category catalog a file stores, and the catalog index of each of its
 * links: `/categories/links` is a group of columns in format 3.0, a compound
 * dataset as Python writes the 2.x layout and a flat table as this library
 * writes it.
 */
async function stored(
  file: string,
): Promise<{ names: string[]; linkIndices: number[] }> {
  await ready;
  const h5 = new H5File(file, "r");
  try {
    const get = (p: string) => h5.get(p) as any;
    const names = Array.from(get("categories/name").value as string[]);
    const links = get("categories/links");
    let linkIndices: number[];
    if (links.type === "Group") {
      linkIndices = Array.from(
        get("categories/links/category_idx").value,
        Number,
      );
    } else if (links.metadata?.compound_type) {
      const member = (
        links.metadata.compound_type.members as Array<{ name: string }>
      ).findIndex((m) => m.name === "category_idx");
      linkIndices = Array.from(links.value as unknown[][], (row) =>
        Number(row[member]),
      );
    } else {
      const [rows, width] = links.shape as number[];
      const flat = links.value as ArrayLike<number>;
      linkIndices = Array.from({ length: rows }, (_, i) =>
        Number(flat[i * width + 2]),
      );
    }
    return { names, linkIndices };
  } finally {
    h5.close();
  }
}

describe("the helpers", () => {
  it("collapseCategories keeps the first of each name and metadata", () => {
    const plain = new Category({ name: "fly" });
    const red = new Category({
      name: "fly",
      metadata: { color: "red", cohort: "1" },
    });
    const mouse = new Category({ name: "mouse" });
    const blue = new Category({
      name: "fly",
      metadata: { color: "blue", cohort: "1" },
    });
    const out = collapseCategories([
      plain,
      red,
      new Category({ name: "fly" }),
      mouse,
      // The same metadata in another key order.
      new Category({ name: "fly", metadata: { cohort: "1", color: "red" } }),
      blue,
    ]);
    expect(out).toHaveLength(4);
    expect(out[0]).toBe(plain);
    expect(out[1]).toBe(red);
    expect(out[2]).toBe(mouse);
    expect(out[3]).toBe(blue);
    expect(collapseCategories([])).toEqual([]);
  });

  it("categoriesFromCatalog leaves out entries that repeat an earlier one", () => {
    const cats = categoriesFromCatalog(["a", "a", "b", "a", "a", "a"], {
      owners: [3, 4, 4, 5, 5],
      keys: ["k", "k", "j", "j", "k"],
      values: ["v", "v", "w", "w", "v"],
    });
    expect(cats.map((c) => [c.name, c.metadata])).toEqual([
      ["a", {}],
      ["b", {}],
      ["a", { k: "v" }],
      ["a", { k: "v", j: "w" }],
    ]);
    expect(
      categoriesFromCatalog(Array.from({ length: 5 }, () => "body")).map(
        (c) => c.name,
      ),
    ).toEqual(["body"]);
  });

  it("categoryCatalogForWrite writes equal categories once", () => {
    const out = categoryCatalogForWrite(
      [
        new Category({ name: "a" }),
        new Category({ name: "a" }),
        new Category({ name: "a", metadata: { k: "v" } }),
        new Category({ name: "b" }),
        new Category({ name: "a", metadata: { k: "v" } }),
      ],
      ["c", "a"],
    );
    expect(out.names).toEqual(["a", "a", "b", "c"]);
    expect([...out.index]).toEqual([
      ["a", 0],
      ["b", 2],
      ["c", 3],
    ]);
    expect(out.metadata).toEqual({ owners: [1], keys: ["k"], values: ["v"] });
  });

  it("categoryCatalogSignature is that of the catalog as written", () => {
    const once = [
      new Category({ name: "a", metadata: { k: "v" } }),
      new Category({ name: "b" }),
    ];
    const repeated = [...once, new Category({ name: "b" }), once[0].copy()];
    expect(categoryCatalogSignature(repeated)).toBe(
      categoryCatalogSignature(once),
    );
    expect(
      categoryCatalogSignature([...once, new Category({ name: "c" })]),
    ).not.toBe(categoryCatalogSignature(once));
    expect(categoryCatalogSignature([])).toBeNull();
  });

  it("categoryLinkKeysAsWritten points keys at the entry a save links to", () => {
    const names = ["body", "fly", "body", "fly"];
    const categories = categoriesFromCatalog(names);
    expect(
      categoryLinkKeysAsWritten(
        [
          [0, 0, 0],
          [0, 1, 1],
          [4, 0, 2],
          [0, 2, 3],
          [0, 3, 9], // Outside the catalog: left as it is.
        ],
        names,
        categories,
      ),
    ).toEqual([
      [0, 0, 0],
      [0, 1, 1],
      [4, 0, 0],
      [0, 2, 1],
      [0, 3, 9],
    ]);
    // Nothing to re-point: the keys themselves.
    const keys = [[0, 0, 1]];
    expect(
      categoryLinkKeysAsWritten(
        keys,
        ["a", "b"],
        categoriesFromCatalog(["a", "b"]),
      ),
    ).toBe(keys);
    expect(categoryLinkKeysAsWritten(undefined, names, categories)).toBe(
      undefined,
    );
  });
});

describe("a file whose catalog repeats its entries", () => {
  for (const [layout, name] of Object.entries(REPEATED)) {
    it(`holds an entry per detection (${layout})`, async () => {
      const { names, linkIndices } = await stored(slpPath(name));
      expect(names).toEqual(STORED);
      expect([...linkIndices].sort((a, b) => a - b)).toEqual([
        0, 1, 2, 3, 4, 5, 6, 7,
      ]);
    });

    for (const [reader, read] of READERS) {
      it(`reads with each category once: ${reader} (${layout})`, async () => {
        expect(described(await read(slpPath(name)))).toEqual(READ);
      });
    }

    for (const lazy of [false, true]) {
      for (const slpVersion of ["v2", "v3"] as SlpVersion[]) {
        it(`is saved with each category once (${layout}, ${lazy ? "lazy" : "eager"}, to ${slpVersion})`, async () => {
          const labels = await loadSlp(slpBytes(name), {
            openVideos: false,
            lazy,
          });
          const bytes = await saveSlpToBytes(labels, { slpVersion });
          await withFile(bytes, async (file) => {
            const { names, linkIndices } = await stored(file);
            expect(names).toEqual(["body", "fly", "fly"]);
            // A detection names its category by a string, which a save links
            // to the first entry of that name: instances frame by frame, then
            // the boxes.
            expect(linkIndices).toEqual([0, 1, 0, 1, 1, 0, 0, 0]);
            for (const [reader, read] of READERS) {
              // The streaming stand-in reads this library's 2.x tables as
              // they are (they are not compound).
              expect([reader, described(await read(file))]).toEqual([
                reader,
                READ,
              ]);
            }
          });
        });
      }
    }
  }

  it("keeps an unknown column of its category links through a save", async () => {
    await ready;
    const dir = mkdtempSync(join(tmpdir(), "category-repeated-"));
    const file = join(dir, "unknown.slp");
    copyFileSync(slpPath(REPEATED["3.0"]), file);
    try {
      const h5 = new H5File(file, "a");
      let byRow: Map<string, number>;
      try {
        const col = (n: string): number[] =>
          Array.from((h5.get(`categories/links/${n}`) as any).value, Number);
        const type = col("owner_type");
        const owner = col("owner_id");
        const extra = type.map((_, i) => 10 + i);
        byRow = new Map(type.map((t, i) => [`${t}:${owner[i]}`, extra[i]]));
        h5.create_dataset({
          name: "categories/links/extra",
          data: new Float64Array(extra),
          shape: [extra.length],
          dtype: "<d",
        });
      } finally {
        h5.close();
      }
      for (const lazy of [false, true]) {
        const labels = lazy
          ? await readSlpLazy(file, { openVideos: false, format3: "keep" })
          : await readSlp(file, { openVideos: false, format3: "keep" });
        const bytes = await saveSlpToBytes(labels);
        await withFile(bytes, async (saved) => {
          const out = new H5File(saved, "r");
          try {
            const col = (n: string): number[] =>
              Array.from(
                (out.get(`categories/links/${n}`) as any).value,
                Number,
              );
            const type = col("owner_type");
            const owner = col("owner_id");
            const extra = col("extra");
            expect(col("category_idx")).toEqual([0, 1, 0, 1, 1, 0, 0, 0]);
            expect(
              new Map(type.map((t, i) => [`${t}:${owner[i]}`, extra[i]])),
            ).toEqual(byRow);
          } finally {
            out.close();
          }
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("in-place saves of a file whose catalog repeats its entries", () => {
  for (const [layout, name] of Object.entries(REPEATED)) {
    it(`leave its catalog and links as they are, and still read right (${layout})`, async () => {
      await ready;
      await withFile(slpBytes(name), async (file) => {
        const before = await stored(file);
        const labels = await loadSlp(slpBytes(name), { openVideos: false });
        // As a caller without the catalog on the on-disk side builds them.
        const {
          categories: _c,
          loadedCategories: _l,
          ...onDisk
        } = buildExpectedSidecars(labels);
        labels.labeledFrames[0].instances[1].points[0].xy = [40, 41];
        const update = buildLabelTableUpdate(labels);
        const h5 = new H5File(file, "a");
        let result: ReturnType<typeof checkInPlaceWritable>;
        try {
          result = checkInPlaceWritable(update, onDiskTablesFromFile(h5), {
            onDisk,
            expected: buildExpectedSidecars(labels),
          });
          if (result.ok) writeLabelTablesInPlace(h5, update);
        } finally {
          h5.close();
        }
        if (!result.ok) {
          // Python-written 2.x point tables hold a type an in-place save
          // can't write: the whole file is saved instead, for a reason that
          // has nothing to do with the catalog.
          expect(layout).toBe("2.x");
          expect(result.reason).not.toContain("categor");
          return;
        }
        // The in-place save writes neither /categories nor its links.
        expect(await stored(file)).toEqual(before);
        const back = await readSlp(file, { openVideos: false });
        expect(described(back)).toEqual(READ);
        expect(back.labeledFrames[0].instances[1].points[0].xy).toEqual([
          40, 41,
        ]);
      });
    });
  }

  it("refuse a change of the catalog, as for any other file", async () => {
    await ready;
    const name = REPEATED["3.0"];
    await withFile(slpBytes(name), async (file) => {
      const labels = await loadSlp(slpBytes(name), { openVideos: false });
      const {
        categories: _c,
        loadedCategories: _l,
        ...onDisk
      } = buildExpectedSidecars(labels);
      labels.categories[1].metadata.color = "green";
      const h5 = new H5File(file, "r");
      try {
        const result = checkInPlaceWritable(
          buildLabelTableUpdate(labels),
          onDiskTablesFromFile(h5),
          { onDisk, expected: buildExpectedSidecars(labels) },
        );
        expect(result.ok).toBe(false);
        expect((result as { reason: string }).reason).toContain(
          "category catalog changed",
        );
      } finally {
        h5.close();
      }
    });
  });
});

describe("labels built here with categories that are equal", () => {
  const SKELETON = new Skeleton({ nodes: ["a", "b"], edges: [] });

  /**
   * Labels whose catalog holds `body` three times and `fly` twice with
   * different metadata, with instances and a box naming them.
   */
  function labelsWithRepeats(): Labels {
    const video = new Video({ filename: "repeats.mp4" });
    const frames = ["body", "fly", "body"].map((category, frameIdx) => {
      const inst = Instance.fromArray(
        [
          [1 + frameIdx, 2],
          [3, 4],
        ],
        SKELETON,
      );
      inst.category = category;
      inst.categoryScore = 0.5;
      return new LabeledFrame({ video, frameIdx, instances: [inst] });
    });
    frames[0].bboxes.push(
      new UserBoundingBox({ x1: 0, y1: 0, x2: 4, y2: 4, category: "body" }),
    );
    return new Labels({
      labeledFrames: frames,
      videos: [video],
      skeletons: [SKELETON],
      categories: [
        new Category({ name: "body" }),
        new Category({ name: "fly", metadata: { color: "red" } }),
        new Category({ name: "body" }),
        new Category({ name: "fly", metadata: { color: "blue" } }),
        new Category({ name: "body" }),
      ],
    });
  }

  const WRITTEN = [
    { name: "body", metadata: {} },
    { name: "fly", metadata: { color: "red" } },
    { name: "fly", metadata: { color: "blue" } },
  ];

  for (const slpVersion of ["v2", "v3"] as SlpVersion[]) {
    it(`write each once, with every link to it (${slpVersion})`, async () => {
      const labels = labelsWithRepeats();
      const bytes = await saveSlpToBytes(labels, { slpVersion });
      // The labels' own catalog is left as it is.
      expect(labels.categories).toHaveLength(5);
      await withFile(bytes, async (file) => {
        const { names, linkIndices } = await stored(file);
        expect(names).toEqual(["body", "fly", "fly"]);
        expect(linkIndices).toEqual([0, 1, 0, 0]);
        const back = await readSlp(file, { openVideos: false });
        expect(catalog(back)).toEqual(WRITTEN);
        expect(instanceCategories(back)).toEqual([
          [["body", 0.5]],
          [["fly", 0.5]],
          [["body", 0.5]],
        ]);
        expect(boxCategories(back)).toEqual([["body", null]]);
      });
    });
  }

  it("write each once through the streaming writer", async () => {
    const labels = labelsWithRepeats();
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
    await withFile(bytes, async (file) => {
      const { names, linkIndices } = await stored(file);
      expect(names).toEqual(["body", "fly", "fly"]);
      expect(linkIndices).toEqual([0, 1, 0, 0]);
    });
  });
});
