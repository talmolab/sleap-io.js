/**
 * SLP files whose tables are LZF compressed, and failed HDF5 reads.
 *
 * Python sleap-io saves with `compression="lzf"` (HDF5 filter 32000, shipped
 * with h5py, not HDF5). Fixtures (`tests/data/slp/gen_lzf_fixture.py`):
 *   - format3_lzf.slp: format 3.0, LZF tables; `/pred_points/score` spans
 *     several chunks, some stored raw (LZF skipped by the filter mask)
 *   - format3_lzf.none.slp: the same labels without compression
 *   - format3_lzf.patches.json: byte patches that make a copy with a filter
 *     nothing registers (Blosc) and a copy with a corrupt LZF chunk
 *
 * Every reader (in memory, lazy, streaming worker, lite) must read the LZF
 * file as its twin. A failed read must throw SlpReadError, not return
 * whatever was in the wasm heap.
 */
import { describe, it, expect, afterAll } from "./bun-test";
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ready, File as H5File } from "h5wasm/node";
import { readSlp, readSlpLazy } from "../src/codecs/slp/read.js";
import { readSlpStreaming } from "../src/codecs/slp/read-streaming.js";
import {
  SlpFormatError,
  SlpReadError,
  SlpTableError,
} from "../src/codecs/slp/format-check.js";
import {
  guardH5Reads,
  lzfPluginBytes,
  lzfPluginFiles,
  MEMFS_PLUGIN_DIR,
  prepareH5ModuleMemfs,
} from "../src/codecs/slp/h5-read-guard.js";
import {
  ERRNO_MODULE_FILE,
  toBase64,
} from "../src/codecs/slp/h5-plugin-link.js";
import {
  LZF_PLUGIN_BASE64,
  LZF_PLUGIN_SHA256,
} from "../src/codecs/slp/lzf-plugin.generated.js";
import {
  LzfDecodeError,
  lzfDecompress,
  lzfFilter,
} from "../src/codecs/slp/lzf.js";
import { H5_WORKER_CODE } from "../src/codecs/slp/h5-worker.js";
import { readStreamingOrNull } from "../src/io/load-route.js";
import {
  buildExpectedSidecars,
  buildLabelTableUpdate,
  checkInPlaceWritable,
  onDiskTablesFromFile,
  writeLabelTablesInPlace,
} from "../src/codecs/slp/write.js";
import { loadSlp, saveSlp } from "../src/index.js";
import { loadSlpMetadata } from "../src/lite.js";
import { Instance, PredictedInstance } from "../src/model/instance.js";
import type { Labels } from "../src/model/labels.js";
import { slpBytes, slpPath } from "./slp-format3-files";

const LZF = "format3_lzf.slp";
const NONE = "format3_lzf.none.slp";
const OPTS = { openVideos: false } as const;
const root = fileURLToPath(new URL("..", import.meta.url));
const IIFE = path.join(root, "node_modules/h5wasm/dist/iife/h5wasm.js");

/** `format3_lzf.slp` with one of its byte patches applied. */
function patched(kind: "missingFilter" | "corruptChunk"): Uint8Array {
  const patches = JSON.parse(
    readFileSync(slpPath("format3_lzf.patches.json"), "utf8"),
  ) as Record<string, Array<[number, number, number]>>;
  const bytes = slpBytes(LZF);
  for (const [offset, length, byte] of patches[kind]) {
    bytes.fill(byte, offset, offset + length);
  }
  return bytes;
}

/** A dataset value to compare exactly: typed arrays by their bytes (NaN too). */
function exact(value: unknown): unknown {
  return ArrayBuffer.isView(value)
    ? Array.from(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      )
    : value;
}

/** Everything the two files must agree on. */
function summarize(labels: Labels) {
  const all = labels.labeledFrames.flatMap((f) => f.instances);
  return {
    tracks: labels.tracks.map((t) => t.name),
    nodes: labels.skeletons.map((s) => s.nodeNames),
    categories: labels.categories.map((c) => c.name),
    frames: labels.labeledFrames.map((frame) => ({
      frameIdx: frame.frameIdx,
      instances: frame.instances.map((inst) => ({
        predicted: inst instanceof PredictedInstance,
        track: inst.track?.name ?? null,
        xy: inst.points.map((p) => [p.xy[0], p.xy[1]]),
        visible: inst.points.map((p) => p.visible),
        pointScores:
          inst instanceof PredictedInstance
            ? inst.points.map((p) => p.score)
            : null,
        score: inst instanceof PredictedInstance ? inst.score : null,
        trackingScore: inst.trackingScore,
        category: inst.category?.name ?? null,
        categoryScore: inst.categoryScore ?? null,
        metadata: inst.metadata,
        fromPredicted:
          inst instanceof Instance &&
          !(inst instanceof PredictedInstance) &&
          inst.fromPredicted
            ? all.indexOf(inst.fromPredicted)
            : null,
      })),
    })),
  };
}

// ---- The streaming worker, run in this process ------------------------------
//
// readSlpStreaming starts H5_WORKER_CODE in a Web Worker and loads h5wasm's
// IIFE build there with importScripts. Bun has no classic workers, so this
// stand-in runs the same code in-process with a fresh IIFE h5wasm per worker:
// the worker's own LZF registration, read guard and error serialization run
// exactly as in a browser.
const iifeSource = readFileSync(IIFE, "utf8");

class InProcessWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  private self: {
    onmessage?: (e: { data: unknown }) => void;
    postMessage: (d: unknown) => void;
  };

  constructor() {
    const self = {
      postMessage: (data: unknown) =>
        queueMicrotask(() => this.onmessage?.({ data })),
    } as InProcessWorker["self"];
    new Function(
      "self",
      "__loadH5wasm",
      `var h5wasm; function importScripts() { h5wasm = __loadH5wasm(); }\n${H5_WORKER_CODE}`,
    )(self, () => new Function(`${iifeSource}\nreturn h5wasm;`)());
    this.self = self;
  }

  postMessage(data: unknown): void {
    queueMicrotask(() => this.self.onmessage?.({ data }));
  }
  addEventListener(): void {}
  terminate(): void {}
}

const realWorker = (globalThis as { Worker?: unknown }).Worker;
(globalThis as { Worker?: unknown }).Worker = InProcessWorker;
afterAll(() => {
  (globalThis as { Worker?: unknown }).Worker = realWorker;
});

function readStreaming(bytes: Uint8Array, lazy = false): Promise<Labels> {
  return readSlpStreaming(new Uint8Array(bytes), {
    ...OPTS,
    h5wasmUrl: "in-process",
    filenameHint: "streamed.slp",
    lazy,
  }).then((labels) => {
    if (lazy) labels.materialize();
    return labels;
  });
}

// ---- Reading LZF tables ------------------------------------------------------

describe("LZF tables read as their uncompressed twin", () => {
  it("the fixture's LZF column has raw and compressed chunks", async () => {
    // Guards the fixture: the generator asserts this with h5py too.
    await ready;
    const f = new H5File(slpPath(LZF), "r");
    try {
      const ds = f.get("pred_points/score") as any;
      expect(ds.filters.map((x: { id: number }) => x.id)).toEqual([2, 32000]);
    } finally {
      f.close();
    }
  });

  const READERS: Array<[string, (name: string) => Promise<Labels>]> = [
    ["readSlp (in memory)", (n) => readSlp(slpPath(n), OPTS)],
    ["loadSlp from bytes", (n) => loadSlp(slpBytes(n), OPTS)],
    [
      "readSlpLazy",
      async (n) => {
        const labels = await readSlpLazy(slpPath(n), OPTS);
        labels.materialize();
        return labels;
      },
    ],
    ["readSlpStreaming (worker)", (n) => readStreaming(slpBytes(n))],
    ["readSlpStreaming lazy (worker)", (n) => readStreaming(slpBytes(n), true)],
  ];

  for (const [name, read] of READERS) {
    it(name, async () => {
      const expected = summarize(await read(NONE));
      expect(expected.frames).toHaveLength(24);
      expect(summarize(await read(LZF))).toEqual(expected);
    });
  }

  it("loadSlpMetadata (lite, jsfive)", async () => {
    const lzf = await loadSlpMetadata(slpBytes(LZF), { filename: "x.slp" });
    const none = await loadSlpMetadata(slpBytes(NONE), { filename: "x.slp" });
    expect(lzf).toEqual(none);
    expect(lzf.counts.predictedPoints).toBe(72);
  });

  it("the browser build (ESM h5wasm, in-memory files) reads every dataset", async () => {
    const h5wasm = await import("h5wasm");
    const M = await h5wasm.ready;
    await prepareH5ModuleMemfs(M);
    await prepareH5ModuleMemfs(M); // once per module: a second call is a no-op
    M.FS.writeFile("/lzf.slp", slpBytes(LZF));
    M.FS.writeFile("/none.slp", slpBytes(NONE));
    const a = new h5wasm.File("/lzf.slp", "r");
    const b = new h5wasm.File("/none.slp", "r");
    try {
      const paths: string[] = [];
      const walk = (g: any, prefix: string) => {
        for (const key of g.keys()) {
          const node = g.get(key);
          const p = `${prefix}/${key}`;
          if (node.type === "Group") walk(node, p);
          else paths.push(p);
        }
      };
      walk(b, "");
      const lzfPaths = paths.filter(
        (p) => (a.get(p) as any).filters.length > 0,
      );
      expect(lzfPaths).toContain("/pred_points/score");
      for (const p of paths) {
        expect([p, exact((a.get(p) as any).value)]).toEqual([
          p,
          exact((b.get(p) as any).value),
        ]);
      }
    } finally {
      a.close();
      b.close();
    }
  });
});

describe("the LZF decoder of the lite reader", () => {
  it("decodes literals and overlapping back references", () => {
    // "abc" literal, then a back reference of 6 bytes to offset 3.
    const input = new Uint8Array([2, 97, 98, 99, 0x80, 2]);
    expect(Array.from(lzfDecompress(input, 9))).toEqual(
      Array.from(new TextEncoder().encode("abcabcabc")),
    );
  });

  it("refuses a chunk that decodes shorter than its stated size", () => {
    // Three literal bytes, where the filter says the chunk holds nine.
    const chunk = new Uint8Array([2, 1, 2, 3]).buffer;
    expect(() => lzfFilter(chunk, 1, [4, 261, 9])).toThrow(LzfDecodeError);
    // Longer is fine: variable-length data outgrows its stated size.
    expect(new Uint8Array(lzfFilter(chunk, 1, [4, 261, 2]))).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it("refuses a reference before the start", () => {
    expect(() => lzfDecompress(new Uint8Array([0xff, 0xff, 0xff]), 8)).toThrow(
      "reference",
    );
  });
});

// ---- Failed reads ------------------------------------------------------------

function expectReadError(
  e: unknown,
  expected: Partial<Pick<SlpReadError, "datasetPath" | "filterMissing">> & {
    filterId: number;
    labelsPath?: string;
  },
): SlpReadError {
  expect(e).toBeInstanceOf(SlpReadError);
  expect(e).toBeInstanceOf(SlpFormatError);
  expect(e).not.toBeInstanceOf(SlpTableError);
  const err = e as SlpReadError;
  expect(err.name).toBe("SlpReadError");
  expect(err.filter?.id).toBe(expected.filterId);
  if (expected.filterMissing !== undefined) {
    expect(err.filterMissing).toBe(expected.filterMissing);
  }
  if (expected.datasetPath !== undefined) {
    expect(err.datasetPath).toBe(expected.datasetPath);
  }
  if (expected.labelsPath !== undefined) {
    expect(err.labelsPath).toBe(expected.labelsPath);
    expect(err.message).toContain(`'${expected.labelsPath}'`);
  }
  expect(err.message).toContain(err.datasetPath);
  return err;
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected the read to fail");
}

describe("a filter this build lacks", () => {
  const MISSING = { filterId: 32001, filterMissing: true };

  it("eager: names the dataset, the filter and the fix", async () => {
    const err = expectReadError(
      await rejection(
        loadSlp(patched("missingFilter"), {
          ...OPTS,
          h5: { filenameHint: "x.slp" },
        }),
      ),
      { ...MISSING, labelsPath: "x.slp" },
    );
    expect(err.message).toContain("Blosc compression (HDF5 filter 32001)");
    expect(err.message).toContain('compression="gzip"');
    // The module is still sound after the failed read.
    expect(summarize(await readSlp(slpPath(LZF), OPTS))).toEqual(
      summarize(await readSlp(slpPath(NONE), OPTS)),
    );
  });

  it("lazy", async () => {
    expectReadError(
      await rejection(readSlpLazy(patched("missingFilter"), OPTS)),
      MISSING,
    );
  });

  it("streaming: the error keeps its type and fields across the worker", async () => {
    const err = expectReadError(
      await rejection(readStreaming(patched("missingFilter"))),
      { ...MISSING, labelsPath: "streamed.slp" },
    );
    expect(err.filter?.name).toBe("Blosc");
  });

  it("lite", async () => {
    expectReadError(
      await rejection(
        loadSlpMetadata(patched("missingFilter"), { filename: "x.slp" }),
      ),
      { ...MISSING, labelsPath: "x.slp" },
    );
  });

  it("without the LZF plugin, LZF files fail clearly and others still open", async () => {
    // As when registering the plugin fails: a fresh Emscripten module (not
    // the shared h5wasm one), guarded only, read through its low-level calls.
    const factoryUrl = new URL(
      "../node_modules/h5wasm/dist/esm/hdf5_util.js",
      import.meta.url,
    ).href;
    const factory = (await import(factoryUrl)).default;
    const M = await factory({ noInitialRun: true });
    guardH5Reads(M);
    M.FS.writeFile("/lzf.slp", slpBytes(LZF));
    M.FS.writeFile("/none.slp", slpBytes(NONE));
    const read = (fileId: bigint, p: string): Uint8Array => {
      const md = M.get_dataset_metadata(fileId, p);
      const n = md.size * md.total_size;
      const ptr = M._malloc(n);
      try {
        M.get_dataset_data(fileId, p, null, null, null, BigInt(ptr));
        return M.HEAPU8.slice(ptr, ptr + n);
      } finally {
        M._free(ptr);
      }
    };
    const a = M.open("/lzf.slp", M.H5F_ACC_RDONLY);
    const b = M.open("/none.slp", M.H5F_ACC_RDONLY);
    try {
      let caught: unknown;
      try {
        read(a, "/pred_points/x");
      } catch (e) {
        caught = e;
      }
      const err = expectReadError(caught, {
        filterId: 32000,
        filterMissing: true,
        datasetPath: "/pred_points/x",
      });
      expect(err.message).toContain("LZF compression");
      expect(read(b, "/pred_points/x")).toHaveLength(72 * 8);
    } finally {
      M.close_file(a);
      M.close_file(b);
    }
  });
});

describe("a failed read of variable-length strings", () => {
  it("frees nothing it didn't allocate", async () => {
    // h5wasm reclaims a vlen read's buffer even when the read failed. The
    // guard zeroes it first; otherwise stale heap bytes are freed as pointers.
    const factoryUrl = new URL(
      "../node_modules/h5wasm/dist/esm/hdf5_util.js",
      import.meta.url,
    ).href;
    const M = await (await import(factoryUrl)).default({ noInitialRun: true });
    guardH5Reads(M); // no LZF plugin: every read of an LZF column fails
    M.FS.writeFile("/lzf.slp", slpBytes(LZF));
    M.FS.writeFile("/none.slp", slpBytes(NONE));
    const column = "/instances/metadata/model/values";
    const a = M.open("/lzf.slp", M.H5F_ACC_RDONLY);
    const b = M.open("/none.slp", M.H5F_ACC_RDONLY);
    const quiet = console.error;
    console.error = () => {};
    try {
      const md = M.get_dataset_metadata(a, column);
      expect(md.type).toBe(M.H5T_class_t.H5T_STRING.value);
      const n = md.size * md.total_size;
      let failures = 0;
      for (let i = 0; i < 200; i += 1) {
        // Leave pointer-like garbage where the read buffer will be.
        const junk = M._malloc(n);
        M.HEAPU8.fill(0x11 + (i % 7), junk, junk + n);
        M._free(junk);
        const ptr = M._malloc(n);
        try {
          M.get_dataset_data(a, column, null, null, null, BigInt(ptr));
        } catch (e) {
          if (e instanceof SlpReadError) failures += 1;
        } finally {
          M.reclaim_vlen_memory(a, column, "", BigInt(ptr));
          M._free(ptr);
        }
      }
      expect(failures).toBe(200);
      // The heap is intact: the twin's strings still read.
      const ptr = M._malloc(n);
      try {
        M.get_dataset_data(b, column, null, null, null, BigInt(ptr));
        const view = new Uint32Array(M.HEAPU8.buffer, ptr, md.total_size);
        const strings = Array.from(view, (q) => (q ? M.UTF8ToString(q) : ""));
        expect(strings.filter(Boolean)).toContain("model_2");
      } finally {
        M.reclaim_vlen_memory(b, column, "", BigInt(ptr));
        M._free(ptr);
      }
    } finally {
      console.error = quiet;
      M.close_file(a);
      M.close_file(b);
    }
  });
});

describe("a corrupt LZF chunk", () => {
  const CORRUPT = {
    filterId: 32000,
    filterMissing: false,
    datasetPath: "/pred_points/score",
  };

  it("eager", async () => {
    const err = expectReadError(
      await rejection(loadSlp(patched("corruptChunk"), OPTS)),
      CORRUPT,
    );
    expect(err.message).toContain("may be damaged");
  });

  it("streaming", async () => {
    expectReadError(
      await rejection(readStreaming(patched("corruptChunk"))),
      CORRUPT,
    );
  });

  it("fails cleanly over and over, and good reads still work", async () => {
    // Without the errno companion each failure threw through HDF5 and leaked
    // the module's stack, which ran out after about 1,900 failures.
    const h5: any = await import("h5wasm/node");
    await readSlp(slpPath(NONE), OPTS); // the shared, registered module
    const dir = mkdtempSync(path.join(tmpdir(), "sleap-io-lzf-corrupt-"));
    const file = path.join(dir, "corrupt.slp");
    writeFileSync(file, patched("corruptChunk"));
    const bad = new h5.File(file, "r");
    const good = new h5.File(slpPath(NONE), "r");
    const want = exact(good.get("pred_points/score").value);
    const quiet = console.error;
    console.error = () => {};
    try {
      for (let i = 0; i < 2500; i += 1) {
        let caught: unknown;
        try {
          bad.get("pred_points/score").value;
        } catch (e) {
          caught = e;
        }
        expect((caught as SlpReadError)?.filterMissing).toBe(false);
      }
      expect(exact(good.get("pred_points/score").value)).toEqual(want);
    } finally {
      console.error = quiet;
      bad.close();
      good.close();
      rmSync(dir, { recursive: true, force: true });
    }
    expect(summarize(await readSlp(slpPath(LZF), OPTS))).toEqual(
      summarize(await readSlp(slpPath(NONE), OPTS)),
    );
  });
});

describe("the message of a failed LZF read", () => {
  it("says variable-length LZF data needs h5wasm 0.11", () => {
    const err = new SlpReadError({
      datasetPath: "/instances/metadata/model/values",
      filter: { id: 32000, name: "LZF" },
      variableLength: true,
    });
    expect(err.variableLength).toBe(true);
    expect(err.message).toContain("needs h5wasm 0.11 or newer");
    expect(err.message).toContain('compression="gzip"');
  });
});

describe("loadSlp's streaming route", () => {
  const fail = (e: unknown) => () => Promise.reject(e);

  it("does not read a file with a missing filter twice", async () => {
    const e = new SlpReadError({
      datasetPath: "/x",
      filter: { id: 32001, name: "Blosc" },
      filterMissing: true,
    });
    await expect(
      readStreamingOrNull("x.slp", {}, "auto", fail(e)),
    ).rejects.toBe(e);
  });

  it("reads again on the main thread after another failed worker read", async () => {
    const e = new SlpReadError({ datasetPath: "/x" });
    expect(await readStreamingOrNull("x.slp", {}, "auto", fail(e))).toBeNull();
    await expect(
      readStreamingOrNull("x.slp", {}, "range", fail(e)),
    ).rejects.toBe(e);
  });
});

// ---- Saving ------------------------------------------------------------------

describe("saving labels read from LZF tables", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sleap-io-lzf-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("a full save keeps every value", async () => {
    const out = path.join(dir, "saved.slp");
    await saveSlp(await loadSlp(slpPath(LZF), OPTS), out);
    expect(summarize(await loadSlp(out, OPTS))).toEqual(
      summarize(await loadSlp(slpPath(NONE), OPTS)),
    );
  });

  it("an in-place update rewrites the LZF columns", async () => {
    const file = path.join(dir, "inplace.slp");
    copyFileSync(slpPath(LZF), file);
    const labels = await loadSlp(file, OPTS);
    const pred = labels.labeledFrames[20].instances[0] as PredictedInstance;
    pred.points[0].xy = [123.5, 456.25];
    const update = buildLabelTableUpdate(labels);
    const sidecars = buildExpectedSidecars(labels);
    const h5 = new H5File(file, "r");
    let gate: ReturnType<typeof checkInPlaceWritable>;
    try {
      gate = checkInPlaceWritable(update, onDiskTablesFromFile(h5), {
        onDisk: sidecars,
        expected: sidecars,
      });
    } finally {
      h5.close();
    }
    expect(gate).toEqual({ ok: true });
    const h5a = new H5File(file, "a");
    try {
      writeLabelTablesInPlace(h5a, update);
    } finally {
      h5a.close();
    }
    const back = await loadSlp(file, OPTS);
    expect(summarize(back)).toEqual(summarize(labels));
    const h5b = new H5File(file, "r");
    try {
      const ds = h5b.get("pred_points/x") as any;
      expect(ds.filters.map((x: { id: number }) => x.id)).toEqual([2, 32000]);
    } finally {
      h5b.close();
    }
  });
});

describe("the embedded LZF plugin", () => {
  it("matches its recorded hash and the h5wasm-plugins file", () => {
    const bytes = lzfPluginBytes();
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      LZF_PLUGIN_SHA256,
    );
    const shipped = readFileSync(
      path.join(root, "node_modules/h5wasm-plugins/plugins/libH5Zlzf.so"),
    );
    expect(Buffer.from(bytes).equals(shipped)).toBe(true);
    expect(LZF_PLUGIN_BASE64.length).toBeGreaterThan(8000);
    // The worker carries the plugin linked to its errno companion.
    for (const f of lzfPluginFiles(MEMFS_PLUGIN_DIR)) {
      expect(H5_WORKER_CODE).toContain(toBase64(f.bytes));
    }
  });

  it("is linked to a companion that supplies every symbol h5wasm lacks", async () => {
    const [errno, plugin] = lzfPluginFiles("/d");
    const companion = new WebAssembly.Module(errno.bytes as BufferSource);
    // Some runtimes add a `type` field to the descriptors (Bun 1.3).
    expect(
      WebAssembly.Module.exports(companion).map(({ name, kind }) => ({
        name,
        kind,
      })),
    ).toEqual([{ name: "__errno_location", kind: "function" }]);
    // Same code and imports, plus the needed library in dylink.0.
    const linked = new WebAssembly.Module(plugin.bytes as BufferSource);
    const shipped = new WebAssembly.Module(lzfPluginBytes() as BufferSource);
    expect(WebAssembly.Module.imports(linked)).toEqual(
      WebAssembly.Module.imports(shipped),
    );
    expect(
      new TextDecoder().decode(
        WebAssembly.Module.customSections(linked, "dylink.0")[0],
      ),
    ).toContain(`/d/${ERRNO_MODULE_FILE}`);
    // Every function the plugin imports from env is exported by h5wasm's
    // main module or by the companion.
    const h5wasm = await import("h5wasm");
    const M: any = await h5wasm.ready;
    const missing = WebAssembly.Module.imports(shipped)
      .filter((i) => i.module === "env" && i.kind === "function")
      .map((i) => i.name)
      .filter((n) => typeof M[`_${n}`] !== "function");
    expect(missing).toEqual(["__errno_location"]);
  });
});

describe("the Node plugin directory", () => {
  it("is private to this process and holds only our files", async () => {
    const h5: any = await import("h5wasm/node");
    await readSlp(slpPath(LZF), OPTS); // the first load registers it
    const M = await h5.ready;
    const dir = M.get_plugin_search_paths()[0] as string;
    expect(path.basename(dir)).toMatch(/^sleap-io-h5plugins-/);
    expect(readdirSync(dir).sort()).toEqual(
      [ERRNO_MODULE_FILE, "libH5Zlzf.so"].sort(),
    );
    if (process.platform !== "win32") {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it("an unusable temp dir leaves files without LZF readable", () => {
    // A temp dir that is a file: the plugin can't be written.
    const dir = mkdtempSync(path.join(tmpdir(), "sleap-io-lzf-tmp-"));
    const notADir = path.join(dir, "file");
    writeFileSync(notADir, "x");
    const script = `
      const { loadSlp } = await import(${JSON.stringify(path.join(root, "src/index.ts"))});
      const none = await loadSlp(${JSON.stringify(slpPath(NONE))}, { openVideos: false });
      let err;
      try { await loadSlp(${JSON.stringify(slpPath(LZF))}, { openVideos: false }); } catch (e) { err = e; }
      console.log(JSON.stringify({ frames: none.labeledFrames.length, name: err?.name, missing: err?.filterMissing }));
    `;
    try {
      const out = execFileSync(process.execPath, ["-e", script], {
        env: { ...process.env, TMPDIR: notADir, TMP: notADir, TEMP: notADir },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      expect(JSON.parse(out.trim().split("\n").pop()!)).toEqual({
        frames: 24,
        name: "SlpReadError",
        missing: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
