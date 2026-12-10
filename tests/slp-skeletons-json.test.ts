/**
 * The `/skeletons_json` dataset: format 3.0 files store their skeletons as
 * compact JSON in this top-level dataset instead of the legacy networkx JSON in
 * the `/metadata` `json` attribute, which HDF5 caps at 64 KiB.
 *
 * Covered here: what a 3.0 and a 2.x save write, that every reader (eager,
 * lazy, streaming, lite) reads the dataset and falls back to the legacy JSON,
 * the 2.x size guard, and in-place updates of the dataset (overwritten in
 * place, NUL-padded, since h5wasm cannot delete a dataset; refused when the
 * new JSON is longer than the dataset).
 */
import { describe, it, expect, setDefaultTimeout, vi } from "./bun-test";
import { ready, File as H5File } from "h5wasm/node";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readSlp, readSlpLazy } from "../src/codecs/slp/read.js";
import { readFromStreamingFile } from "../src/codecs/slp/read-streaming.js";
import { inPlacePayload } from "../src/codecs/slp/h5-streaming.js";
import { H5_WORKER_CODE } from "../src/codecs/slp/h5-worker.js";
import {
  parseSkeletonsJson,
  readSkeletonsDataset,
  recodeAsciiCharset,
  serializeSkeletonsJson,
} from "../src/codecs/slp/parsers.js";
import { SlpFormatError } from "../src/codecs/slp/format-check.js";
import {
  buildExpectedSidecars,
  buildLabelTableUpdate,
  buildMetadataJson,
  buildSkeletonsJson,
  checkInPlaceWritable,
  onDiskSkeletonsJson,
  onDiskTablesFromFile,
  saveSlpToBytes,
  writeLabelTablesInPlace,
  type LabelTableUpdate,
  type OnDiskSidecars,
} from "../src/io/main.js";
import { loadSlpMetadata } from "../src/lite.js";
import { Instance } from "../src/model/instance.js";
import { LabeledFrame } from "../src/model/labeled-frame.js";
import { Labels } from "../src/model/labels.js";
import { Skeleton } from "../src/model/skeleton.js";
import { Video } from "../src/model/video.js";
import { slpPath, streamingFile } from "./slp-format3-files.js";
import {
  logSleapIoVersion,
  UV_SLEAP_IO_PYTHON,
} from "./sleap-io-requirement.js";
import { execFileSync } from "node:child_process";

// The live Python checks shell out to `uv run`, which a cold cache or a
// loaded machine (the parallel suite) makes slower than bun's 5 s default.
setDefaultTimeout(120_000);

const OPEN = { openVideos: false } as const;
const KEEP = { openVideos: false, format3: "keep" } as const;

/** Node names a naive parser or a YAML-ish layer would turn into non-strings. */
const AWKWARD = [
  "1e3",
  "no",
  "null",
  "true",
  "0",
  "ünïcødé",
  "头",
  'quote "q"',
  "tab\there",
  " padded ",
  "",
];

/**
 * A skeleton like the one that could not be saved in the 2.x layout: 713
 * nodes, 678 edges and 197 symmetries, its first nodes awkwardly named.
 */
function bigSkeleton(): Skeleton {
  const nodes = Array.from({ length: 713 }, (_, i) =>
    i < AWKWARD.length ? AWKWARD[i] : `body_part_${i}_of_a_large_model`,
  );
  const edges: Array<[number, number]> = [];
  for (let i = 1; edges.length < 678; i++) edges.push([i - 1, i]);
  const symmetries: Array<[number, number]> = [];
  // Some pairs given with the larger index first: stored smaller first.
  for (let i = 0; symmetries.length < 197; i++) {
    const a = 300 + 2 * i;
    symmetries.push(i % 2 ? [a + 1, a] : [a, a + 1]);
  }
  return new Skeleton({ name: "big", nodes, edges, symmetries });
}

/** Skeletons with every awkward case, and one instance on the 3rd one. */
function awkwardLabels(): Labels {
  const big = bigSkeleton();
  const dupA = new Skeleton({
    name: "dup",
    nodes: ["a", "b"],
    edges: [[0, 1]],
  });
  const dupB = new Skeleton({
    name: "dup",
    nodes: ["c", "d", "e"],
    edges: [
      [2, 0],
      [0, 1],
    ],
    symmetries: [[1, 2]],
  });
  const unnamed = new Skeleton({ nodes: ["x"] });
  const empty = new Skeleton({ name: "empty", nodes: [] });
  const video = new Video({ filename: "vid.mp4" });
  const inst = new Instance({
    skeleton: dupB,
    points: [
      { xy: [1, 2], visible: true, complete: true },
      { xy: [3, 4], visible: true, complete: true },
      { xy: [5, 6], visible: true, complete: false },
    ],
  });
  return new Labels({
    skeletons: [big, dupA, dupB, unnamed, empty],
    videos: [video],
    labeledFrames: [
      new LabeledFrame({ video, frameIdx: 0, instances: [inst] }),
    ],
  });
}

/** A comparable description of skeletons. */
function describeSkeletons(skeletons: Skeleton[]) {
  return skeletons.map((s) => ({
    name: s.name ?? null,
    nodes: s.nodeNames,
    edges: s.edgeIndices,
    symmetries: s.symmetries.map((sym) =>
      Array.from(sym.nodes, (n) => s.index(n)).sort((a, b) => a - b),
    ),
  }));
}

/** Write `bytes` to a new temp file and return its path. */
function tempFile(bytes: Uint8Array, name = "skel.slp"): string {
  const dir = mkdtempSync(path.join(tmpdir(), "sleap-io-js-skeletons-"));
  const file = path.join(dir, name);
  writeFileSync(file, bytes);
  return file;
}

/** Read `file` through the streaming reader stand-in (3.0 files). */
async function readStreaming(file: string): Promise<Labels> {
  const { file: h5, close } = await streamingFile(file);
  try {
    return await readFromStreamingFile(
      h5,
      `https://example.com/${path.basename(file)}`,
      undefined,
      false,
      undefined,
      false,
      false,
      false,
      false,
      false,
      "keep",
    );
  } finally {
    close();
  }
}

/** The skeletons of `file` through every reader, by reader. */
async function skeletonsByReader(
  file: string,
  { streaming = true } = {},
): Promise<Array<[string, ReturnType<typeof describeSkeletons>]>> {
  const out: Array<[string, ReturnType<typeof describeSkeletons>]> = [];
  out.push([
    "readSlp",
    describeSkeletons((await readSlp(file, KEEP)).skeletons),
  ]);
  const lazy = await readSlpLazy(file, KEEP);
  out.push(["readSlpLazy", describeSkeletons(lazy.skeletons)]);
  if (streaming) {
    out.push([
      "readFromStreamingFile",
      describeSkeletons((await readStreaming(file)).skeletons),
    ]);
  }
  const lite = await loadSlpMetadata(new Uint8Array(readFileSync(file)));
  out.push(["loadSlpMetadata", describeSkeletons(lite.skeletons)]);
  return out;
}

/** The raw `/metadata` attributes and `/skeletons_json` of `file`. */
async function inspect(file: string) {
  await ready;
  const h5 = new H5File(file, "r");
  try {
    const attrs = (h5.get("metadata") as any).attrs;
    const ds = h5.get("skeletons_json") as any;
    return {
      metadata: JSON.parse(attrs.json.value as string),
      requiredFeatures: attrs.required_features
        ? Array.from(attrs.required_features.value as string[])
        : null,
      skeletons: ds
        ? {
            // h5wasm misdecodes the ASCII charset Python writes.
            value:
              ds.metadata.cset === 0
                ? recodeAsciiCharset(ds.value as string)
                : (ds.value as string),
            size: ds.metadata.size as number,
            shape: ds.shape as number[],
          }
        : null,
    };
  } finally {
    h5.close();
  }
}

async function save(labels: Labels, slpVersion: "v2" | "v3"): Promise<string> {
  return tempFile(await saveSlpToBytes(labels, { slpVersion }));
}

describe("serializeSkeletonsJson / parseSkeletonsJson", () => {
  it("writes the canonical form: key order, no whitespace, name left out when unset", () => {
    const skeletons = [
      new Skeleton({
        name: "fly",
        nodes: ["head", "thorax", "wingL", "wingR"],
        edges: [
          [1, 0],
          [1, 2],
          [1, 3],
        ],
        symmetries: [[3, 2]],
      }),
      new Skeleton({ nodes: [] }),
    ];
    expect(serializeSkeletonsJson(skeletons)).toBe(
      '[{"name":"fly","nodes":["head","thorax","wingL","wingR"],"edges":[[1,0],[1,2],[1,3]],"symmetries":[[2,3]]},' +
        '{"nodes":[],"edges":[],"symmetries":[]}]',
    );
  });

  it("round-trips every awkward case", () => {
    const labels = awkwardLabels();
    const back = parseSkeletonsJson(buildSkeletonsJson(labels));
    expect(describeSkeletons(back)).toEqual(
      describeSkeletons(labels.skeletons),
    );
  });

  it("reads a null name as no name and ignores keys it doesn't know", () => {
    const [s] = parseSkeletonsJson(
      '[{"name":null,"nodes":["a","b"],"edges":[[0,1]],"symmetries":[],"color":"red"}]',
    );
    expect(s.name).toBeUndefined();
    expect(s.nodeNames).toEqual(["a", "b"]);
    expect(s.edgeIndices).toEqual([[0, 1]]);
  });

  it("reads a value padded with any mix of NULs and whitespace", () => {
    const text = '[{"name":"s","nodes":["a"],"edges":[],"symmetries":[]}]';
    for (const pad of ["\u0000\u0000", "  ", "\u0000 \u0000\n", " \u0000 "]) {
      for (const value of [text + pad, new TextEncoder().encode(text + pad)]) {
        const [s] = readSkeletonsDataset(value, "a.slp", 3);
        expect([s.name, s.nodeNames]).toEqual(["s", ["a"]]);
      }
    }
    expect(() => readSkeletonsDataset("\u0000 \u0000", "a.slp", 3)).toThrow(
      /unreadable \/skeletons_json dataset: it is empty/,
    );
  });

  it("refuses what is not a list of skeletons indexing their own nodes", () => {
    for (const [text, why] of [
      ["{", /not valid JSON/],
      ['{"nodes":[]}', /not a JSON array/],
      ['[{"nodes":[1]}]', /nodes of skeleton 0/],
      ['[{"nodes":["a"],"edges":[[0,1]]}]', /edges of skeleton 0/],
      ['[{"nodes":["a","b"],"symmetries":[[1,1]]}]', /symmetries/],
      ['[{"nodes":["a"],"name":3}]', /name of skeleton 0/],
    ] as const) {
      expect(() => parseSkeletonsJson(text)).toThrow(why);
    }
  });
});

describe("saving skeletons", () => {
  it("format 3.0: /skeletons_json, required_features, no skeletons in /metadata", async () => {
    const labels = awkwardLabels();
    const file = await save(labels, "v3");
    const { metadata, requiredFeatures, skeletons } = await inspect(file);
    expect(Object.keys(metadata)).toEqual([
      "version",
      "videos",
      "tracks",
      "suggestions",
      "negative_anchors",
      "provenance",
    ]);
    expect(requiredFeatures).toEqual(["skeletons_json"]);
    // A scalar S<n> of exactly the canonical text: fresh writes are unpadded.
    const text = buildSkeletonsJson(labels);
    expect(skeletons?.shape).toEqual([]);
    expect(skeletons?.value).toBe(text);
    expect(skeletons?.size).toBe(new TextEncoder().encode(text).length);
    expect(buildMetadataJson(labels, { omitSkeletons: true })).toBe(
      JSON.stringify(metadata),
    );
  });

  it("format 3.0: every reader reads the skeletons and the instance's skeleton", async () => {
    const labels = awkwardLabels();
    const file = await save(labels, "v3");
    const want = describeSkeletons(labels.skeletons);
    for (const [reader, got] of await skeletonsByReader(file)) {
      expect([reader, got]).toEqual([reader, want]);
    }
    const back = await readSlp(file, KEEP);
    const inst = back.labeledFrames[0].instances[0];
    expect(back.skeletons.indexOf(inst.skeleton)).toBe(2);
  });

  it("a 3.0 file with the dataset opens by default with nothing unread", async () => {
    const file = await save(awkwardLabels(), "v3");
    const labels = await readSlp(file, OPEN);
    expect(labels.sourceFormat?.summary.unreadTables).toEqual([]);
    const lite = await loadSlpMetadata(new Uint8Array(readFileSync(file)));
    expect(lite.format3?.unreadTables).toEqual([]);
  });

  it("the 2.x layout is unchanged: legacy JSON, no dataset, no required_features", async () => {
    const labels = awkwardLabels();
    // The big one doesn't fit the 2.x layout. The legacy readers read a
    // skeleton with no nodes as one with every node of the file (a limit of
    // the legacy JSON that /skeletons_json doesn't have), so leave it out.
    labels.skeletons = labels.skeletons.filter(
      (s) => s.name !== "big" && s.nodes.length > 0,
    );
    const file = await save(labels, "v2");
    const { metadata, requiredFeatures, skeletons } = await inspect(file);
    expect(skeletons).toBeNull();
    expect(requiredFeatures).toBeNull();
    expect(JSON.stringify(metadata)).toBe(buildMetadataJson(labels));
    // Read back from the legacy JSON (streaming needs a 3.0 file here).
    const want = describeSkeletons(labels.skeletons).map((s) => ({
      ...s,
      // The legacy JSON stores no name as "".
      name: s.name ?? "",
    }));
    for (const [reader, got] of await skeletonsByReader(file, {
      streaming: false,
    })) {
      expect([reader, got]).toEqual([reader, want]);
    }
  });

  it("a 3.0 file without the dataset still reads the legacy JSON, in every reader", async () => {
    // Written by Python sleap-io 0.10 before /skeletons_json existed.
    const file = slpPath("format3_pose.slp");
    expect((await inspect(file)).skeletons).toBeNull();
    const all = await skeletonsByReader(file);
    expect(all[0][1].length).toBeGreaterThan(0);
    expect(all[0][1][0].nodes.length).toBeGreaterThan(0);
    for (const [reader, got] of all) {
      expect([reader, got]).toEqual([reader, all[0][1]]);
    }
  });

  it("skeletons too large for the 2.x attribute: v2 refuses, auto saves 3.0", async () => {
    const labels = awkwardLabels();
    expect(
      new TextEncoder().encode(buildMetadataJson(labels)).length,
    ).toBeGreaterThan(64000);
    await expect(saveSlpToBytes(labels, { slpVersion: "v2" })).rejects.toThrow(
      /skeletons take \d+ bytes.*SLP format 3\.0/,
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const file = tempFile(await saveSlpToBytes(labels));
      expect((await inspect(file)).skeletons).not.toBeNull();
      const warned = warn.mock.calls.map((c) => String(c[0])).join("\n");
      expect(warned).toMatch(
        /skeletons too large for the \/metadata attribute/,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("an unreadable dataset is an error, never a fallback to /metadata", async () => {
    const file = await save(awkwardLabels(), "v3");
    const h5 = new H5File(file, "a");
    try {
      (h5.get("skeletons_json") as any).write_slice([], '[{"nodes":7}]');
    } finally {
      h5.close();
    }
    await expect(readSlp(file, KEEP)).rejects.toThrow(SlpFormatError);
    await expect(readSlp(file, KEEP)).rejects.toThrow(
      /unreadable \/skeletons_json dataset: the nodes of skeleton 0/,
    );
    await expect(readStreaming(file)).rejects.toThrow(/skeletons_json/);
    await expect(
      loadSlpMetadata(new Uint8Array(readFileSync(file))),
    ).rejects.toThrow(/skeletons_json/);
  });
});

// ---- In-place updates -------------------------------------------------------

/** Run the worker's `updateLabelsInPlace` on `file` for `update`. */
function updateInWorker(file: string, update: LabelTableUpdate): void {
  const dest = new H5File(file, "a");
  try {
    const run = new Function(
      "self",
      `${H5_WORKER_CODE}\nreturn function(d, p) { currentDestFile = d; return updateLabelsInPlace(p); };`,
    )({ postMessage() {} });
    run(dest, inPlacePayload(update).payload);
  } finally {
    dest.close();
  }
}

/**
 * Gate and (when allowed) patch `file` in place from `labels`, as sleap-app
 * does: the on-disk skeletons and metadata are read from the file, the other
 * sidecars are taken as unchanged; skeletons and metadata are carried when
 * they differ from the file's.
 */
async function patch(
  file: string,
  labels: Labels,
  where: "main thread" | "worker",
  carry: { skeletons?: boolean; metadata?: boolean } = {},
) {
  await ready;
  const expected = buildExpectedSidecars(labels);
  const h5 = new H5File(file, "r");
  let onDisk: OnDiskSidecars;
  let tables: ReturnType<typeof onDiskTablesFromFile>;
  try {
    tables = onDiskTablesFromFile(h5);
    onDisk = {
      ...expected,
      metadataJson: (h5.get("metadata") as any).attrs.json.value as string,
      ...onDiskSkeletonsJson(h5),
    };
  } finally {
    h5.close();
  }
  const update = buildLabelTableUpdate(labels, {
    ...(carry.skeletons ? { skeletonsJson: buildSkeletonsJson(labels) } : {}),
    // The full legacy form, as callers pass it: the writer drops the keys.
    ...(carry.metadata ? { metadataJson: buildMetadataJson(labels) } : {}),
  });
  const gate = checkInPlaceWritable(update, tables, { onDisk, expected });
  if (!gate.ok) return { gate, update };
  if (where === "worker") {
    updateInWorker(file, update);
  } else {
    const h5a = new H5File(file, "a");
    try {
      writeLabelTablesInPlace(h5a, update);
    } finally {
      h5a.close();
    }
  }
  return { gate, update };
}

/** Rename the first node of the first skeleton. */
function renameFirstNode(labels: Labels, name: string): void {
  const skeleton = labels.skeletons[0];
  skeleton.nodes[0].name = name;
  skeleton.rebuildCache();
}

describe("in-place updates of /skeletons_json", () => {
  for (const where of ["main thread", "worker"] as const) {
    for (const [what, name] of [
      ["shorter", "x"],
      ["as long", "1e4"],
    ] as const) {
      it(`overwrites ${what} skeletons in place, NUL-padded (${where})`, async () => {
        const original = awkwardLabels();
        const file = await save(original, "v3");
        const before = await inspect(file);
        const labels = await readSlp(file, KEEP);
        renameFirstNode(labels, name);
        const { gate } = await patch(file, labels, where, {
          skeletons: true,
          metadata: true,
        });
        expect(gate).toEqual({ ok: true });
        const after = await inspect(file);
        // Same dataset size; the text is the new canonical text.
        expect(after.skeletons?.size).toBe(before.skeletons?.size);
        expect(after.skeletons?.value).toBe(buildSkeletonsJson(labels));
        // The metadata attribute still holds no copy of the skeletons.
        expect(Object.keys(after.metadata)).not.toContain("skeletons");
        expect(Object.keys(after.metadata)).not.toContain("nodes");
        const want = describeSkeletons(labels.skeletons);
        expect(want[0].nodes[0]).toBe(name);
        for (const [reader, got] of await skeletonsByReader(file)) {
          expect([reader, got]).toEqual([reader, want]);
        }
      });
    }

    it(`refuses skeletons that grew past the dataset (${where})`, async () => {
      const file = await save(awkwardLabels(), "v3");
      const before = await inspect(file);
      const labels = await readSlp(file, KEEP);
      renameFirstNode(labels, "a much longer node name than before");
      // A pose edit too, which a partial write would show.
      labels.labeledFrames[0].instances[0].points[0].xy = [70, 80];
      const { gate, update } = await patch(file, labels, where, {
        skeletons: true,
      });
      expect(gate.ok).toBe(false);
      expect(!gate.ok && gate.reason).toMatch(
        /the skeletons grew to \d+ bytes of JSON, past the \d+ bytes the \/skeletons_json dataset stores.*re-save the whole file/,
      );
      // The writers refuse it too, before writing the dataset.
      const h5 = new H5File(file, "a");
      try {
        expect(() => writeLabelTablesInPlace(h5, update)).toThrow(/grew/);
      } finally {
        h5.close();
      }
      expect(() => updateInWorker(file, update)).toThrow(/grew/);
      // Nothing was written.
      expect(await inspect(file)).toEqual(before);
      const back = await readSlp(file, KEEP);
      expect(back.labeledFrames[0].instances[0].points[0].xy).toEqual([1, 2]);
    });
  }

  for (const where of ["main thread", "worker"] as const) {
    it(`overwrites a Python-written dataset in place (${where})`, async () => {
      const file = tempFile(
        new Uint8Array(readFileSync(slpPath("py_skeletons_json.slp"))),
      );
      const before = await inspect(file);
      const labels = await readSlp(file, KEEP);
      renameFirstNode(labels, "x");
      const { gate } = await patch(file, labels, where, { skeletons: true });
      expect(gate).toEqual({ ok: true });
      const after = await inspect(file);
      expect(after.skeletons?.size).toBe(before.skeletons?.size);
      expect(after.skeletons?.value).toBe(buildSkeletonsJson(labels));
      const want = describeSkeletons(labels.skeletons);
      for (const [reader, got] of await skeletonsByReader(file)) {
        expect([reader, got]).toEqual([reader, want]);
      }
    });
  }

  /** Write `update` into `file` directly (no gate), as a caller would. */
  function writeDirect(
    file: string,
    update: LabelTableUpdate,
    where: "main thread" | "worker",
  ): void {
    if (where === "worker") {
      updateInWorker(file, update);
      return;
    }
    const h5 = new H5File(file, "a");
    try {
      writeLabelTablesInPlace(h5, update);
    } finally {
      h5.close();
    }
  }

  for (const where of ["main thread", "worker"] as const) {
    it(`refuses full-form metadata without skeletonsJson, writing nothing (${where})`, async () => {
      // A caller that doesn't know /skeletons_json: it compares and passes
      // the full legacy form only.
      const file = await save(awkwardLabels(), "v3");
      const labels = await readSlp(file, KEEP);
      renameFirstNode(labels, "x");
      labels.labeledFrames[0].instances[0].points[0].xy = [70, 80];
      const update = buildLabelTableUpdate(labels, {
        metadataJson: buildMetadataJson(labels),
      });
      const bytes = new Uint8Array(readFileSync(file));
      expect(() => writeDirect(file, update, where)).toThrow(
        /stores its skeletons in the \/skeletons_json dataset.*skeletonsJson.*omitSkeletons: true.*nothing was written/,
      );
      expect(new Uint8Array(readFileSync(file))).toEqual(bytes);
    });

    it(`writes metadata built with omitSkeletons alone (${where})`, async () => {
      const file = await save(awkwardLabels(), "v3");
      const before = await inspect(file);
      const labels = await readSlp(file, KEEP);
      labels.provenance = { ...labels.provenance, note: "edited" };
      const metadataJson = buildMetadataJson(labels, { omitSkeletons: true });
      writeDirect(file, buildLabelTableUpdate(labels, { metadataJson }), where);
      const after = await inspect(file);
      expect(JSON.stringify(after.metadata)).toBe(metadataJson);
      expect(after.metadata.provenance.note).toBe("edited");
      expect(after.skeletons).toEqual(before.skeletons);
    });

    it(`writes full-form metadata with skeletonsJson, dropping its skeleton keys (${where})`, async () => {
      const file = await save(awkwardLabels(), "v3");
      const labels = await readSlp(file, KEEP);
      renameFirstNode(labels, "x");
      writeDirect(
        file,
        buildLabelTableUpdate(labels, {
          metadataJson: buildMetadataJson(labels),
          skeletonsJson: buildSkeletonsJson(labels),
        }),
        where,
      );
      const after = await inspect(file);
      expect(JSON.stringify(after.metadata)).toBe(
        buildMetadataJson(labels, { omitSkeletons: true }),
      );
      expect(after.skeletons?.value).toBe(buildSkeletonsJson(labels));
    });
  }

  it("refuses changed skeletons that the update doesn't carry", async () => {
    const file = await save(awkwardLabels(), "v3");
    const labels = await readSlp(file, KEEP);
    renameFirstNode(labels, "x");
    const { gate } = await patch(file, labels, "main thread", {
      metadata: true,
    });
    expect(gate.ok).toBe(false);
    expect(!gate.ok && gate.reason).toMatch(/update\.skeletonsJson/);
  });

  it("passes a pose edit with unchanged skeletons, carrying nothing", async () => {
    const file = await save(awkwardLabels(), "v3");
    const before = await inspect(file);
    const labels = await readSlp(file, KEEP);
    labels.labeledFrames[0].instances[0].points[0].xy = [9, 9];
    const { gate } = await patch(file, labels, "main thread");
    expect(gate).toEqual({ ok: true });
    expect((await inspect(file)).skeletons).toEqual(before.skeletons);
    const back = await readSlp(file, KEEP);
    expect(back.labeledFrames[0].instances[0].points[0].xy).toEqual([9, 9]);
  });

  it("a file without the dataset keeps the attribute rewrite", async () => {
    const labels0 = awkwardLabels();
    labels0.skeletons.splice(0, 1);
    const file = await save(labels0, "v2");
    const labels = await readSlp(file, KEEP);
    labels.skeletons[0].nodes[0].name = "renamed";
    labels.skeletons[0].rebuildCache();
    // Without metadataJson the change is refused, as before.
    expect((await patch(file, labels, "main thread")).gate.ok).toBe(false);
    const { gate } = await patch(file, labels, "main thread", {
      skeletons: true,
      metadata: true,
    });
    expect(gate).toEqual({ ok: true });
    const after = await inspect(file);
    expect(after.skeletons).toBeNull();
    expect(JSON.stringify(after.metadata)).toBe(buildMetadataJson(labels));
    expect((await readSlp(file, KEEP)).skeletons[0].nodeNames[0]).toBe(
      "renamed",
    );
  });
});

// ---- Python-written files ---------------------------------------------------

/**
 * Python sleap-io's reading of its own `/skeletons_json` files, and the
 * canonical JSON it encodes for those skeletons (see
 * tests/data/slp/gen_skeletons_json_fixture.py).
 */
const PYTHON = JSON.parse(
  readFileSync(slpPath("py_skeletons_json.json"), "utf8"),
);

describe("Python-written /skeletons_json files", () => {
  it("were written by the sleap-io commit the generator names", () => {
    const source = readFileSync(
      slpPath("gen_skeletons_json_fixture.py"),
      "utf8",
    );
    expect(PYTHON._sleap_io.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(source).toContain(PYTHON._sleap_io.commit);
  });

  for (const name of [
    "py_skeletons_json.slp",
    "py_skeletons_json_padded.slp",
  ]) {
    it(`every reader reads ${name} as Python does`, async () => {
      const py = PYTHON[name];
      for (const [reader, got] of await skeletonsByReader(slpPath(name))) {
        expect([reader, got]).toEqual([reader, py.skeletons]);
      }
      const labels = await readSlp(slpPath(name), KEEP);
      const inst = labels.labeledFrames[0].instances[0];
      expect(labels.skeletons.indexOf(inst.skeleton)).toBe(
        py.instance_skeleton,
      );
      const stored = await inspect(slpPath(name));
      expect(stored.skeletons?.size).toBe(py.dataset_size);
      expect(stored.requiredFeatures).toEqual(py.required_features);
      expect(Object.keys(stored.metadata).sort()).toEqual(py.metadata_keys);
    });
  }

  it("the padded file stores NUL bytes after the JSON", async () => {
    const plain = PYTHON["py_skeletons_json.slp"];
    const padded = PYTHON["py_skeletons_json_padded.slp"];
    expect(padded.dataset_size).toBe(plain.dataset_size + 16);
    expect(padded.stored).toBe(plain.stored);
  });

  it("JS serializes the skeletons to the bytes Python writes", async () => {
    const py = PYTHON["py_skeletons_json.slp"];
    const labels = await readSlp(slpPath("py_skeletons_json.slp"), KEEP);
    const js = buildSkeletonsJson(labels);
    expect(js).toBe(py.encoded);
    expect(js).toBe(py.stored);
    // And a JS save of what it read stores the same bytes.
    const file = await save(labels, "v3");
    const ours = await inspect(file);
    expect(ours.skeletons?.value).toBe(py.stored);
    expect(ours.skeletons?.size).toBe(py.dataset_size);
  });
});

// ---- Python reads JS-written files (live) ------------------------------------

/** Python's reading of a file's skeletons, its encoding, and the stored text. */
const READ_SKELETONS_PY = `
import json, sys
import h5py
import sleap_io as sio
from sleap_io.io.skeleton import encode_skeletons_json
labels = sio.load_slp(sys.argv[1])
def describe(s):
    inds = {n: i for i, n in enumerate(s.nodes)}
    return {
        "name": s.name,
        "nodes": [n.name for n in s.nodes],
        "edges": [[inds[e.source], inds[e.destination]] for e in s.edges],
        "symmetries": [sorted(inds[n] for n in sym.nodes) for sym in s.symmetries],
    }
with h5py.File(sys.argv[1], "r") as f:
    stored = f["skeletons_json"][()].decode("utf-8")
print(json.dumps({
    "version": sio.__version__,
    "skeletons": [describe(s) for s in labels.skeletons],
    "encoded": encode_skeletons_json(labels.skeletons),
    "stored": stored,
}))
`;

/**
 * Whether the sleap-io under test reads `/skeletons_json` (sleap-io's
 * `feature/skeletons-json` and later). Older versions refuse these files by
 * design, so the live checks skip there; the committed Python-written
 * fixtures above run everywhere.
 */
const PYTHON_HAS_SKELETONS_JSON = (() => {
  if (process.env.SLEAP_IO_SKIP_PYTHON_TESTS === "1") return false;
  try {
    execFileSync(
      UV_SLEAP_IO_PYTHON.cmd,
      [
        ...UV_SLEAP_IO_PYTHON.args,
        "-c",
        "from sleap_io.io.skeleton import encode_skeletons_json",
      ],
      { timeout: 120_000, stdio: "pipe" },
    );
    return true;
  } catch {
    console.log(
      `[slp-skeletons-json] ${UV_SLEAP_IO_PYTHON.label} has no /skeletons_json support; skipping the live Python checks`,
    );
    return false;
  }
})();

function readInPython(file: string): Record<string, any> {
  logSleapIoVersion("slp-skeletons-json", UV_SLEAP_IO_PYTHON);
  const out = execFileSync(
    UV_SLEAP_IO_PYTHON.cmd,
    [...UV_SLEAP_IO_PYTHON.args, "-c", READ_SKELETONS_PY, file],
    { encoding: "utf-8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(out.trim().split("\n").pop() ?? "{}");
}

describe("Python reads JS-written /skeletons_json", () => {
  it.skipIf(!PYTHON_HAS_SKELETONS_JSON)(
    "a fresh 3.0 save: same skeletons, and Python encodes the bytes JS stored",
    async () => {
      const labels = awkwardLabels();
      const file = await save(labels, "v3");
      const py = readInPython(file);
      expect(py.skeletons).toEqual(describeSkeletons(labels.skeletons));
      expect(py.stored).toBe(buildSkeletonsJson(labels));
      expect(py.encoded).toBe(py.stored);
    },
  );

  it.skipIf(!PYTHON_HAS_SKELETONS_JSON)(
    "a JS in-place overwrite of a Python-written dataset",
    async () => {
      const file = tempFile(
        new Uint8Array(readFileSync(slpPath("py_skeletons_json.slp"))),
      );
      const labels = await readSlp(file, KEEP);
      renameFirstNode(labels, "x");
      const { gate } = await patch(file, labels, "main thread", {
        skeletons: true,
      });
      expect(gate).toEqual({ ok: true });
      const py = readInPython(file);
      expect(py.skeletons).toEqual(describeSkeletons(labels.skeletons));
      expect(py.stored).toBe(buildSkeletonsJson(labels));
    },
  );

  it.skipIf(!PYTHON_HAS_SKELETONS_JSON)(
    "an in-place overwrite, NUL-padded",
    async () => {
      const file = await save(awkwardLabels(), "v3");
      const labels = await readSlp(file, KEEP);
      renameFirstNode(labels, "x");
      const { gate } = await patch(file, labels, "main thread", {
        skeletons: true,
      });
      expect(gate).toEqual({ ok: true });
      const stored = await inspect(file);
      expect(stored.skeletons!.size).toBeGreaterThan(
        new TextEncoder().encode(stored.skeletons!.value).length,
      );
      const py = readInPython(file);
      expect(py.skeletons).toEqual(describeSkeletons(labels.skeletons));
      expect(py.encoded).toBe(buildSkeletonsJson(labels));
      expect(py.stored).toBe(buildSkeletonsJson(labels));
    },
  );
});
