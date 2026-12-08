/**
 * SLP serialization of TIFF videos, in parity with Python sleap-io
 * (`sleap_io/io/slp.py` `video_to_dict` / `make_video`):
 *
 * - a video backed by `TiffVideoBackend` is written as
 *   `{"type": "TiffVideo", "shape", "filename", "grayscale", "keep_open",
 *   "format", "fps"}`;
 * - on read, `backend.format` of a TiffVideo / `.tif` entry is the TIFF layout
 *   (not the embedded image format), so a Python-saved multi-page entry opens
 *   with all its frames;
 * - Python cross-check (when `uv` is available and SLEAP_IO_SKIP_PYTHON_TESTS
 *   is not 1): Python reads the JS-written entries as TiffVideo with the same
 *   frames, and JS reads Python-written TiffVideo entries likewise.
 */
import { describe, it, expect, setDefaultTimeout } from "../bun-test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ready, File as H5File } from "h5wasm/node";
import { loadSlp, saveSlp } from "../../src/io/main";
import { Labels } from "../../src/model/labels";
import { LabeledFrame } from "../../src/model/labeled-frame";
import { Instance } from "../../src/model/instance";
import { Skeleton } from "../../src/model/skeleton";
import { Video } from "../../src/model/video";
import { TiffVideoBackend } from "../../src/video/tiff-video";
import { GrayscaleVideoBackend } from "../../src/video/grayscale-backend";
import { UV_SLEAP_IO_PYTHON, logSleapIoVersion } from "../sleap-io-requirement";
import { fill, makeTiff } from "./tiff-writer";

setDefaultTimeout(180_000);

const DIR = path.resolve(import.meta.dirname, "../data/tiff");
const posix = (p: string) => p.replace(/\\/g, "/");
const fx = (name: string) => posix(path.join(DIR, name));

async function videosJson(slpPath: string): Promise<any[]> {
  await ready;
  const f = new H5File(slpPath, "r");
  try {
    const ds = f.get("videos_json") as { value: unknown };
    const values = ds.value as (string | Uint8Array)[];
    return values.map((v) =>
      JSON.parse(typeof v === "string" ? v : new TextDecoder().decode(v)),
    );
  } finally {
    f.close();
  }
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tiff-slp-"));
}

async function tiffVideo(name: string): Promise<Video> {
  const backend = await TiffVideoBackend.create(fx(name));
  return new Video({ filename: fx(name), backend });
}

describe("TiffVideo SLP round trip", () => {
  it("writes Python's TiffVideo entry and reads it back", async () => {
    const dir = tmpDir();
    const out = path.join(dir, "labels.slp");
    try {
      const videos = [
        await tiffVideo("multipage.tif"),
        await tiffVideo("stacked_as_channels.tif"),
      ];
      const labels = new Labels({
        skeletons: [new Skeleton({ name: "s", nodes: ["a"] })],
        videos,
      });
      await saveSlp(labels, out, { embed: false });
      const entries = await videosJson(out);
      expect(entries[0].backend).toEqual({
        type: "TiffVideo",
        shape: [8, 128, 128, 1],
        filename: fx("multipage.tif"),
        grayscale: true,
        keep_open: true,
        format: "multi_page",
        fps: null,
      });
      expect(Object.keys(entries[0].backend)).toEqual([
        "type",
        "shape",
        "filename",
        "grayscale",
        "keep_open",
        "format",
        "fps",
      ]);
      expect(entries[1].backend.format).toBe("HWT");

      const back = await loadSlp(out);
      for (const [i, fmt] of [
        [0, "multi_page"],
        [1, "HWT"],
      ] as const) {
        const be = back.videos[i].backend as TiffVideoBackend;
        expect(be).toBeInstanceOf(TiffVideoBackend);
        expect(be.format).toBe(fmt);
        expect(be.shape).toEqual([8, 128, 128, 1]);
      }
      const a = (await back.videos[0].getRawFrame(5))!.data;
      const b = (await back.videos[1].getRawFrame(5))!.data;
      expect(Array.from(a)).toEqual(Array.from(b));
      for (const v of [...videos, ...back.videos]) v.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a Python-saved multi-page entry opens with all 8 frames", async () => {
    const dir = tmpDir();
    const out = path.join(dir, "py.slp");
    try {
      // A closed video carrying exactly what Python writes.
      const video = new Video({
        filename: fx("multipage.tif"),
        backendMetadata: {
          type: "TiffVideo",
          shape: [8, 128, 128, 1],
          filename: fx("multipage.tif"),
          grayscale: true,
          keep_open: true,
          format: "multi_page",
          fps: null,
        },
      });
      const labels = new Labels({
        skeletons: [new Skeleton({ name: "s", nodes: ["a"] })],
        videos: [video],
      });
      await saveSlp(labels, out, { embed: false });
      expect((await videosJson(out))[0].backend.type).toBe("TiffVideo");
      const back = await loadSlp(out);
      const v = back.videos[0];
      expect(v.backendError).toBeNull();
      // The stored grayscale flag wraps the TIFF backend like any video.
      const be = v.backend!;
      const tiff =
        be instanceof GrayscaleVideoBackend
          ? be.inner
          : (be as TiffVideoBackend);
      expect(tiff).toBeInstanceOf(TiffVideoBackend);
      expect((tiff as TiffVideoBackend).format).toBe("multi_page");
      expect(v.shape![0]).toBe(8);
      expect(await v.getFrame(7)).not.toBeNull();
      v.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an explicitly stored layout wins over detection", async () => {
    const dir = tmpDir();
    const out = path.join(dir, "fmt.slp");
    try {
      const video = new Video({
        filename: fx("codec_lzw_u16_pred2.tif"),
        backendMetadata: {
          type: "TiffVideo",
          shape: [48, 5, 32, 1],
          filename: fx("codec_lzw_u16_pred2.tif"),
          format: "HWT",
        },
      });
      await saveSlp(
        new Labels({
          skeletons: [new Skeleton({ name: "s", nodes: ["a"] })],
          videos: [video],
        }),
        out,
        { embed: false },
      );
      const back = await loadSlp(out);
      const be = back.videos[0].backend as TiffVideoBackend;
      expect(be.format).toBe("HWT"); // detection alone would say THW
      expect(be.shape).toEqual([48, 5, 32, 1]);
      back.videos[0].close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const samples of [3, 4]) {
    it(`THW of an array saved as ${samples} planes of one page reads the same frames`, async () => {
      const dir = tmpDir();
      const tif = posix(path.join(dir, "planar.tif"));
      try {
        fs.writeFileSync(
          tif,
          makeTiff([
            {
              width: 8,
              height: 6,
              samples,
              dtype: "uint8",
              planar: true,
              photometric: 2,
              extraSamples: samples === 4 ? [2] : undefined,
              // Plane s holds s * 50 + (0 .. 47).
              data: fill(
                48 * samples,
                (i) => Math.floor(i / samples) + (i % samples) * 50,
              ),
              description: JSON.stringify({ shape: [samples, 6, 8] }),
            },
          ]),
        );
        // Once saved by this library, once as Python's entry.
        const videos = [
          new Video({
            filename: tif,
            backend: await TiffVideoBackend.create(tif),
          }),
          new Video({
            filename: tif,
            backendMetadata: {
              type: "TiffVideo",
              shape: [samples, 6, 8, 1],
              filename: tif,
              grayscale: true,
              keep_open: true,
              format: "THW",
              fps: null,
            },
          }),
        ];
        for (const [i, video] of videos.entries()) {
          const out = path.join(dir, `planar${i}.slp`);
          await saveSlp(
            new Labels({
              skeletons: [new Skeleton({ name: "s", nodes: ["a"] })],
              videos: [video],
            }),
            out,
            { embed: false },
          );
          video.close();
          const entry = (await videosJson(out))[0].backend;
          expect([entry.type, entry.format]).toEqual(["TiffVideo", "THW"]);
          expect(entry.shape).toEqual([samples, 6, 8, 1]);
          const v = (await loadSlp(out)).videos[0];
          expect(v.backendError).toBeNull();
          expect(v.shape).toEqual([samples, 6, 8, 1]);
          for (let t = 0; t < samples; t++) {
            expect(Array.from((await v.getRawFrame(t))!.data)).toEqual(
              fill(48, (p) => t * 50 + p),
            );
          }
          v.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  // (2: sleap-io 0.9 counted the stacks.)
  for (const stored of [[10, 6, 8, 1], [2, 6, 8, 1], null]) {
    it(`multi_page of two stacks reads every page (stored shape ${stored})`, async () => {
      const dir = tmpDir();
      const tif = posix(path.join(dir, "two.tif"));
      const out = path.join(dir, "two.slp");
      try {
        const pages = fill(10, (t) => ({
          width: 8,
          height: 6,
          dtype: "uint8" as const,
          data: fill(48, (i) => t * 20 + i),
          description:
            t % 5 === 0 ? JSON.stringify({ shape: [5, 6, 8] }) : undefined,
        }));
        fs.writeFileSync(tif, makeTiff(pages, { layout: "table" }));
        // As Python writes it.
        const video = new Video({
          filename: tif,
          backendMetadata: {
            type: "TiffVideo",
            shape: stored,
            filename: tif,
            grayscale: true,
            keep_open: true,
            format: "multi_page",
            fps: null,
          },
        });
        const labels = new Labels({
          skeletons: [new Skeleton({ name: "s", nodes: ["a"] })],
          videos: [video],
        });
        await saveSlp(labels, out, { embed: false });
        const v = (await loadSlp(out)).videos[0];
        expect(v.backendError).toBeNull();
        expect(v.shape).toEqual([10, 6, 8, 1]);
        expect(Array.from((await v.getRawFrame(9))!.data)).toEqual(
          pages[9].data,
        );
        v.close();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("RGBA: shape keeps 4 channels; embedded images are RGB", async () => {
    const dir = tmpDir();
    const tif = posix(path.join(dir, "rgba.tif"));
    try {
      const pages = fill(2, (t) => ({
        width: 8,
        height: 6,
        samples: 4,
        dtype: "uint8" as const,
        photometric: 2,
        extraSamples: [2],
        data: fill(192, (i) => t * 20 + i),
      }));
      fs.writeFileSync(tif, makeTiff(pages));
      const video = new Video({
        filename: tif,
        backend: await TiffVideoBackend.create(tif),
      });
      expect(video.shape).toEqual([2, 6, 8, 4]);
      const skeleton = new Skeleton({ name: "s", nodes: ["a"] });
      const labels = new Labels({
        skeletons: [skeleton],
        videos: [video],
        labeledFrames: [
          new LabeledFrame({
            video,
            frameIdx: 1,
            instances: [Instance.fromArray([[1, 2]], skeleton)],
          }),
        ],
      });
      const out = path.join(dir, "rgba.slp");
      await saveSlp(labels, out, { embed: false });
      expect((await videosJson(out))[0].backend.shape).toEqual([2, 6, 8, 4]);
      const back = (await loadSlp(out)).videos[0];
      expect(back.shape).toEqual([2, 6, 8, 4]);
      expect(Array.from((await back.getRawFrame(1))!.data)).toEqual(
        pages[1].data,
      );
      back.close();

      const pkg = path.join(dir, "rgba.pkg.slp");
      await saveSlp(labels, pkg, { embed: "user" });
      const entry = (await videosJson(pkg))[0].backend;
      expect(entry.shape).toEqual([1, 6, 8, 3]);
      expect(entry.grayscale).toBe(false);
      const embedded = (await loadSlp(pkg)).videos[0];
      const raw = (await embedded.getRawFrame(1))!;
      expect(raw.channels).toBe(3);
      expect(Array.from(raw.data)).toEqual(
        pages[1].data.filter((_, i) => i % 4 < 3),
      );
      embedded.close();
      video.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a saved THW layout survives where detection would say HWT", async () => {
    const dir = tmpDir();
    const tif = posix(path.join(dir, "square.tif"));
    const out = path.join(dir, "thw.slp");
    try {
      // 6 frames of 6 x 8: as many frames as rows.
      const pages = fill(6, (t) => ({
        width: 8,
        height: 6,
        dtype: "uint8" as const,
        data: fill(48, (i) => t * 40 + i),
        description: t === 0 ? JSON.stringify({ shape: [6, 6, 8] }) : undefined,
      }));
      fs.writeFileSync(tif, makeTiff(pages));
      const detected = await TiffVideoBackend.create(tif);
      expect([detected.format, ...detected.shape]).toEqual(["HWT", 8, 6, 6, 1]);
      detected.close();

      const video = new Video({
        filename: tif,
        backend: await TiffVideoBackend.create(tif, { format: "THW" }),
      });
      await saveSlp(
        new Labels({
          skeletons: [new Skeleton({ name: "s", nodes: ["a"] })],
          videos: [video],
        }),
        out,
        { embed: false },
      );
      video.close();
      expect((await videosJson(out))[0].backend.format).toBe("THW");
      const back = await loadSlp(out);
      const v = back.videos[0];
      expect((v.backend as TiffVideoBackend).format).toBe("THW");
      expect(v.shape).toEqual([6, 6, 8, 1]);
      expect(Array.from((await v.getRawFrame(5))!.data)).toEqual(pages[5].data);
      v.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Python cross-check
// ---------------------------------------------------------------------------

let uvChecked: boolean | null = null;
function pythonAvailable(): boolean {
  if (process.env.SLEAP_IO_SKIP_PYTHON_TESTS === "1") return false;
  if (uvChecked === null) {
    try {
      execFileSync("uv", ["--version"], { stdio: "pipe", timeout: 30_000 });
      uvChecked = true;
    } catch {
      uvChecked = false;
    }
  }
  return uvChecked;
}

const READ_PY = `
import json, sys
import numpy as np
import sleap_io as sio
labels = sio.load_slp(sys.argv[1])
out = []
for v in labels.videos:
    b = v.backend
    out.append({
        "type": type(b).__name__,
        "format": getattr(b, "format", None),
        "shape": [int(s) for s in v.shape],
        "sum3": int(np.asarray(v[3]).astype(np.int64).sum()),
    })
print("JSON:" + json.dumps(out))
`;

const WRITE_PY = `
import sys
import sleap_io as sio
videos = [sio.Video.from_filename(p) for p in sys.argv[2:]]
labels = sio.Labels(videos=videos, skeletons=[sio.Skeleton(["a"])])
sio.save_slp(labels, sys.argv[1], embed=False)
print("OK")
`;

/**
 * Save one TIFF as an HWT TiffVideo entry; print its layout, shape and frame 3.
 * The layout is given, as sleap-io versions differ in what they detect.
 */
const WRITE_FRAME_PY = `
import json, sys
import numpy as np
import sleap_io as sio
from sleap_io.io.video_reading import TiffVideo
v = sio.Video(
    filename=sys.argv[2], backend=TiffVideo(filename=sys.argv[2], format="HWT")
)
labels = sio.Labels(videos=[v], skeletons=[sio.Skeleton(["a"])])
sio.save_slp(labels, sys.argv[1], embed=False)
print("JSON:" + json.dumps({
    "format": v.backend.format,
    "shape": [int(s) for s in v.shape],
    "frame3": np.asarray(v[3]).reshape(-1).astype(int).tolist(),
}))
`;

function runPython(script: string, args: string[]): string {
  logSleapIoVersion("tiff-slp", UV_SLEAP_IO_PYTHON);
  const dir = tmpDir();
  const py = path.join(dir, "script.py");
  fs.writeFileSync(py, script);
  try {
    return execFileSync(
      UV_SLEAP_IO_PYTHON.cmd,
      [...UV_SLEAP_IO_PYTHON.args, py, ...args],
      {
        encoding: "utf-8",
        timeout: 170_000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("Python sleap-io cross-check (TiffVideo)", () => {
  it("Python reads the JS-written entries as TiffVideo with the same frames", async () => {
    if (!pythonAvailable()) {
      console.warn(
        "[tiff-slp] uv unavailable or skipped: Python check skipped",
      );
      return;
    }
    const dir = tmpDir();
    const out = path.join(dir, "js.slp");
    try {
      const videos = [
        await tiffVideo("multipage.tif"),
        await tiffVideo("stacked_as_channels.tif"),
      ];
      await saveSlp(
        new Labels({
          skeletons: [new Skeleton({ name: "s", nodes: ["a"] })],
          videos,
        }),
        out,
        { embed: false },
      );
      const stdout = runPython(READ_PY, [out]);
      const py = JSON.parse(stdout.split("JSON:")[1]);
      for (let i = 0; i < 2; i++) {
        const be = videos[i].backend as TiffVideoBackend;
        const raw = (await be.getRawFrame(3))!;
        const sum = Array.from(raw.data).reduce((a, b) => a + b, 0);
        expect(py[i].type).toBe("TiffVideo");
        expect(py[i].format).toBe(be.format);
        expect(py[i].shape).toEqual(be.shape);
        expect(py[i].sum3).toBe(sum);
      }
      for (const v of videos) v.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a Python-written HWT entry of a plain stack reopens with Python's shape and frames", async () => {
    if (!pythonAvailable()) {
      console.warn(
        "[tiff-slp] uv unavailable or skipped: Python check skipped",
      );
      return;
    }
    const dir = tmpDir();
    const tif = path.join(dir, "nonsquare.tif").replace(/\\/g, "/");
    const out = path.join(dir, "py.slp");
    try {
      // 10 pages of 48 x 64, no ImageDescription: as HWT, Python saves the
      // (10, 48, 64) array with shape (64, 10, 48, 1), whose frame count is
      // NOT the page count.
      const pages = fill(10, (p) => ({
        width: 64,
        height: 48,
        dtype: "uint8" as const,
        data: fill(48 * 64, (i) => (p * 7 + i * 3) % 251),
      }));
      fs.writeFileSync(tif, makeTiff(pages));
      const py = JSON.parse(
        runPython(WRITE_FRAME_PY, [out, tif]).split("JSON:")[1],
      );
      expect(py.format).toBe("HWT");
      const entry = (await videosJson(out))[0].backend;
      expect(entry.format).toBe("HWT");
      expect(entry.shape).toEqual(py.shape);
      const back = await loadSlp(out);
      const v = back.videos[0];
      expect(v.backendError).toBeNull();
      expect(v.shape).toEqual(py.shape);
      const raw = (await v.getRawFrame(3))!;
      expect(Array.from(raw.data)).toEqual(py.frame3);
      v.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("JS reads Python-written TiffVideo entries with the same frames", async () => {
    if (!pythonAvailable()) {
      console.warn(
        "[tiff-slp] uv unavailable or skipped: Python check skipped",
      );
      return;
    }
    const dir = tmpDir();
    const out = path.join(dir, "py.slp");
    try {
      const files = [fx("multipage.tif"), fx("stacked_as_channels.tif")];
      expect(runPython(WRITE_PY, [out, ...files])).toContain("OK");
      const entries = await videosJson(out);
      expect(entries.map((e) => e.backend.type)).toEqual([
        "TiffVideo",
        "TiffVideo",
      ]);
      expect(entries.map((e) => e.backend.format)).toEqual([
        "multi_page",
        "HWT",
      ]);
      const py = JSON.parse(runPython(READ_PY, [out]).split("JSON:")[1]);
      const back = await loadSlp(out);
      for (let i = 0; i < 2; i++) {
        const v = back.videos[i];
        expect(v.backendError).toBeNull();
        expect(v.shape).toEqual(py[i].shape);
        const raw = (await v.getRawFrame(3))!;
        expect(Array.from(raw.data).reduce((a, b) => a + b, 0)).toBe(
          py[i].sum3,
        );
        v.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
