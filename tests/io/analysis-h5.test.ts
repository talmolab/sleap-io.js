/**
 * Tests for SLEAP Analysis HDF5 I/O.
 *
 * Two complementary layers:
 *  (A) Mirror of the Python suite `tests/io/test_analysis_h5.py`
 *      (TestFormatDetection, TestWriteLabels, TestReadLabels, TestRoundTrip,
 *      TestMainAPI, TestEdgeCases) adapted to the JS API.
 *  (B) Differential validation: load each Python-generated fixture under
 *      `tests/data/analysis-h5` and compare against its `<name>.expected.json`
 *      sidecar (schema documented in the differential section below).
 *
 * SKIPPED Python cases (require a real decodable video with a frame-gap, which
 * we do not have as a JS fixture):
 *  - test_write_spans_full_video           (needs Video length > last labeled)
 *  - test_write_spans_full_video_all_frames_false
 * Both depend on `len(video)` being known from a real backend; the JS Video
 * built here has no backend, so its frame count is unknown and the codec sizes
 * the frame axis to the last labeled frame. These are exercised in Python.
 */
import { describe, it, expect } from "../bun-test";
import {
  loadAnalysisH5,
  saveAnalysisH5,
  saveAnalysisH5ToBytes,
  isAnalysisH5File,
} from "../../src/io/main.js";
import {
  readLabels as readAnalysisH5,
  writeLabels as writeAnalysisH5,
} from "../../src/io/analysis-h5.js";
import { openH5File } from "../../src/codecs/slp/h5.js";
import { Labels } from "../../src/model/labels.js";
import {
  Instance,
  PredictedInstance,
  Track,
} from "../../src/model/instance.js";
import { LabeledFrame } from "../../src/model/labeled-frame.js";
import { Skeleton } from "../../src/model/skeleton.js";
import { Video } from "../../src/model/video.js";
import { Identity } from "../../src/model/identity.js";
import { Embedding } from "../../src/model/embedding.js";
import { UserCentroid, PredictedCentroid } from "../../src/model/centroid.js";
import { UserBoundingBox, PredictedBoundingBox } from "../../src/model/bbox.js";
import { UserROI, PredictedROI } from "../../src/model/roi.js";
import {
  SegmentationMask,
  UserSegmentationMask,
  PredictedSegmentationMask,
  encodeRle,
} from "../../src/model/mask.js";
import {
  UserLabelImage,
  PredictedLabelImage,
  type LabelImageObjectInfo,
} from "../../src/model/label-image.js";
import {
  Camera,
  CameraGroup,
  FrameGroup,
  InstanceGroup,
  RecordingSession,
} from "../../src/model/camera.js";
import { Instance3D, PredictedInstance3D } from "../../src/model/instance3d.js";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

// =============================================================================
// Helpers
// =============================================================================

const fixtureRoot = fileURLToPath(new URL("../data", import.meta.url));
const analysisDir = path.join(fixtureRoot, "analysis-h5");
const slpDir = path.join(fixtureRoot, "slp");

/** Create a unique temp directory for a test; caller removes it in `finally`. */
function mkTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "analysis-h5-"));
}

/**
 * Parse a value that may be the JSON string "NaN" into a real number.
 * Expected-JSON encodes missing coordinates/scores as the string "NaN".
 */
function parseMaybeNaN(v: unknown): number {
  if (v === "NaN" || v === null || v === undefined) return NaN;
  return typeof v === "number" ? v : Number(v);
}

/** True if a and b are equal within atol, treating NaN-vs-NaN as equal. */
function allclose(a: number, b: number, atol = 1e-6): boolean {
  const an = Number.isNaN(a);
  const bn = Number.isNaN(b);
  if (an || bn) return an && bn; // NaN == NaN, but NaN != number
  return Math.abs(a - b) <= atol;
}

/** Assert two flat numeric arrays are allclose (NaN==NaN). */
function expectArraysClose(
  actual: ArrayLike<number>,
  expected: ArrayLike<number>,
  atol = 1e-6,
): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    if (!allclose(actual[i], expected[i], atol)) {
      throw new Error(
        `arrays differ at index ${i}: actual=${actual[i]} expected=${expected[i]}`,
      );
    }
  }
}

/** Decode an h5wasm shape (number|bigint dims) to a plain number[]. */
function shapeOf(ds: { shape?: ArrayLike<number | bigint> } | null): number[] {
  if (!ds || !ds.shape) return [];
  return Array.from(ds.shape, (s) => Number(s));
}

/** Read a dataset's `dims` attribute (stored as a JSON-array string). */
function dimsOf(ds: { attrs?: Record<string, unknown> } | null): string[] {
  if (!ds || !ds.attrs || !("dims" in ds.attrs)) return [];
  let raw: unknown = ds.attrs["dims"];
  if (raw != null && typeof raw === "object" && "value" in (raw as object)) {
    raw = (raw as { value: unknown }).value;
  }
  if (Array.isArray(raw)) return raw.map((x) => String(x));
  let s: string;
  if (typeof raw === "string") s = raw;
  else if (raw instanceof Uint8Array) s = new TextDecoder().decode(raw);
  else s = String(raw);
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) return parsed.map((x) => String(x));
  } catch {
    /* not JSON */
  }
  return [];
}

/** Read a root file-level string attribute, decoding bytes if needed. */
function rootAttrString(
  file: { attrs?: Record<string, unknown> },
  name: string,
): string | undefined {
  const attrs = file.attrs;
  if (!attrs || !(name in attrs)) return undefined;
  let raw: unknown = attrs[name];
  if (raw != null && typeof raw === "object" && "value" in (raw as object)) {
    raw = (raw as { value: unknown }).value;
  }
  if (typeof raw === "string") return raw;
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw);
  if (Array.isArray(raw)) return raw.length ? String(raw[0]) : "";
  return String(raw);
}

/** Decode a scalar string dataset value. */
function scalarString(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (v instanceof Uint8Array) return new TextDecoder().decode(v);
  if (Array.isArray(v)) return v.length ? scalarString(v[0]) : "";
  return String(v);
}

/** Decode a string-array dataset value. */
function stringArray(v: unknown): string[] {
  if (v == null) return [];
  if (typeof v === "string") return [v];
  if (v instanceof Uint8Array) return [new TextDecoder().decode(v)];
  if (Array.isArray(v)) return v.map((x) => scalarString(x));
  if (typeof (v as { length?: number }).length === "number") {
    return Array.from(v as ArrayLike<unknown>).map((x) => scalarString(x));
  }
  return [scalarString(v)];
}

// Skeleton builders mirroring the Python fixtures.
function simpleSkeleton(): Skeleton {
  return new Skeleton({
    nodes: ["head", "tail"],
    edges: [["head", "tail"]],
    name: "simple",
  });
}

function complexSkeleton(): Skeleton {
  const skel = new Skeleton({
    nodes: ["nose", "left_ear", "right_ear", "tail"],
    edges: [
      ["nose", "left_ear"],
      ["nose", "right_ear"],
      ["nose", "tail"],
    ],
    name: "mouse",
  });
  skel.addSymmetry("left_ear", "right_ear");
  return skel;
}

// Labels builders mirroring the Python fixtures.
function simpleLabels(): Labels {
  const skel = simpleSkeleton();
  const video = new Video({ filename: "video.mp4" });
  const track = new Track("animal1");
  const frames: LabeledFrame[] = [];
  for (let i = 0; i < 3; i++) {
    // Per-point scores are carried as the 3rd column of pointsData
    // ([x, y, score]); the model has no separate point-scores option.
    const inst = PredictedInstance.fromNumpy({
      pointsData: [
        [100.0 + i, 200.0 + i, 0.9],
        [150.0 + i, 250.0 + i, 0.85],
      ],
      skeleton: skel,
      score: 0.95,
      track,
      trackingScore: 0.88,
    });
    frames.push(new LabeledFrame({ video, frameIdx: i, instances: [inst] }));
  }
  return new Labels({
    labeledFrames: frames,
    videos: [video],
    skeletons: [skel],
    tracks: [track],
  });
}

function multiAnimalLabels(): Labels {
  const skel = simpleSkeleton();
  const video = new Video({ filename: "video.mp4" });
  const track1 = new Track("animal1");
  const track2 = new Track("animal2");
  const frames: LabeledFrame[] = [];
  for (let i = 0; i < 3; i++) {
    const inst1 = PredictedInstance.fromNumpy({
      pointsData: [
        [100.0 + i, 200.0 + i, 0.9],
        [150.0 + i, 250.0 + i, 0.85],
      ],
      skeleton: skel,
      score: 0.95,
      track: track1,
    });
    const inst2 = PredictedInstance.fromNumpy({
      pointsData: [
        [300.0 + i, 400.0 + i, 0.88],
        [350.0 + i, 450.0 + i, 0.82],
      ],
      skeleton: skel,
      score: 0.92,
      track: track2,
    });
    frames.push(
      new LabeledFrame({ video, frameIdx: i, instances: [inst1, inst2] }),
    );
  }
  return new Labels({
    labeledFrames: frames,
    videos: [video],
    skeletons: [skel],
    tracks: [track1, track2],
  });
}

function sparseLabels(): Labels {
  const skel = simpleSkeleton();
  const video = new Video({ filename: "video.mp4" });
  const track1 = new Track("animal1");
  const track2 = new Track("animal2");
  const track3 = new Track("spurious"); // low-occupancy track
  const frames: LabeledFrame[] = [];

  // Frame 0: all three tracks.
  frames.push(
    new LabeledFrame({
      video,
      frameIdx: 0,
      instances: [
        PredictedInstance.fromNumpy({
          pointsData: [
            [100.0, 200.0, 0.9],
            [150.0, 250.0, 0.85],
          ],
          skeleton: skel,
          score: 0.95,
          track: track1,
        }),
        PredictedInstance.fromNumpy({
          pointsData: [
            [300.0, 400.0, 0.88],
            [350.0, 450.0, 0.82],
          ],
          skeleton: skel,
          score: 0.92,
          track: track2,
        }),
        PredictedInstance.fromNumpy({
          pointsData: [
            [500.0, 600.0, 0.5],
            [550.0, 650.0, 0.5],
          ],
          skeleton: skel,
          score: 0.5,
          track: track3,
        }),
      ],
    }),
  );

  // Frames 1-9: only track1 and track2.
  for (let i = 1; i < 10; i++) {
    frames.push(
      new LabeledFrame({
        video,
        frameIdx: i,
        instances: [
          PredictedInstance.fromNumpy({
            pointsData: [
              [100.0 + i, 200.0 + i, 0.9],
              [150.0 + i, 250.0 + i, 0.85],
            ],
            skeleton: skel,
            score: 0.95,
            track: track1,
          }),
          PredictedInstance.fromNumpy({
            pointsData: [
              [300.0 + i, 400.0 + i, 0.88],
              [350.0 + i, 450.0 + i, 0.82],
            ],
            skeleton: skel,
            score: 0.92,
            track: track2,
          }),
        ],
      }),
    );
  }

  return new Labels({
    labeledFrames: frames,
    videos: [video],
    skeletons: [skel],
    tracks: [track1, track2, track3],
  });
}

// =============================================================================
// 1. Format detection (mirror TestFormatDetection)
// =============================================================================

describe("Analysis HDF5 format detection", () => {
  it("detects a valid Analysis HDF5 fixture", async () => {
    const h5 = path.join(analysisDir, "simple_matlab.analysis.h5");
    expect(await isAnalysisH5File(h5)).toBe(true);
  });

  it("returns false for a non-analysis HDF5 (.slp lacks track_occupancy)", async () => {
    const slp = path.join(slpDir, "typical.slp");
    expect(await isAnalysisH5File(slp)).toBe(false);
  });

  it("returns false for a garbage (non-HDF5) file", async () => {
    // Mirror of Python's test_is_analysis_h5_file_invalid, which writes a .txt
    // file. We write garbage bytes to a temp path; the node h5 provider opens
    // by path, so this exercises the real "not an HDF5 file" failure branch.
    const tmp = mkTmp();
    try {
      const txt = path.join(tmp, "garbage.txt");
      fs.writeFileSync(txt, "not an hdf5 file");
      expect(await isAnalysisH5File(txt)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns false for a non-existent file", async () => {
    // Mirror of Python's test_is_analysis_h5_file_nonexistent.
    const missing = path.join(os.tmpdir(), "definitely-does-not-exist-xyz.h5");
    expect(await isAnalysisH5File(missing)).toBe(false);
  });
});

// =============================================================================
// 2. Write (JS write -> open with openH5File -> assert shapes/dims/attrs)
//    Mirror of TestWriteLabels.
// =============================================================================

describe("Analysis HDF5 write", () => {
  it("writes matlab tracks shape (n_tracks,2,n_nodes,n_frames) & dims", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "matlab.analysis.h5");
      await writeAnalysisH5(multiAnimalLabels(), out, { preset: "matlab" });
      const { file, close } = await openH5File(out);
      try {
        const tracks = file.get("tracks") as never;
        // 3 frames, 2 tracks, 2 nodes -> matlab (track, xy, node, frame)
        expect(shapeOf(tracks)).toEqual([2, 2, 2, 3]);
        expect(dimsOf(tracks)).toEqual(["track", "xy", "node", "frame"]);
        expect(rootAttrString(file as never, "preset")).toBe("matlab");
        expect(rootAttrString(file as never, "format")).toBe("analysis");
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("writes standard tracks shape (n_frames,n_tracks,n_nodes,2) & dims", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "standard.analysis.h5");
      await writeAnalysisH5(simpleLabels(), out, { preset: "standard" });
      const { file, close } = await openH5File(out);
      try {
        const tracks = file.get("tracks") as never;
        expect(shapeOf(tracks)).toEqual([3, 1, 2, 2]);
        expect(dimsOf(tracks)).toEqual(["frame", "track", "node", "xy"]);
        expect(rootAttrString(file as never, "preset")).toBe("standard");
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("writes custom explicit dims (node, frame, track, xy)", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "custom.analysis.h5");
      await writeAnalysisH5(simpleLabels(), out, {
        frameDim: 1,
        trackDim: 2,
        nodeDim: 0,
        xyDim: 3,
      });
      const { file, close } = await openH5File(out);
      try {
        const tracks = file.get("tracks") as never;
        // (node, frame, track, xy) -> (2, 3, 1, 2)
        expect(shapeOf(tracks)).toEqual([2, 3, 1, 2]);
        expect(dimsOf(tracks)).toEqual(["node", "frame", "track", "xy"]);
        expect(rootAttrString(file as never, "preset")).toBe("custom");
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("track_occupancy dims are ALWAYS [frame, track] (matlab quirk + standard)", async () => {
    const tmp = mkTmp();
    try {
      // matlab
      const outM = path.join(tmp, "occ_matlab.analysis.h5");
      await writeAnalysisH5(multiAnimalLabels(), outM, { preset: "matlab" });
      {
        const { file, close } = await openH5File(outM);
        try {
          const occ = file.get("track_occupancy") as never;
          expect(dimsOf(occ)).toEqual(["frame", "track"]);
          // SLEAP quirk: stored as (frames, tracks) even in matlab.
          expect(shapeOf(occ)).toEqual([3, 2]);
        } finally {
          close();
        }
      }
      // standard
      const outS = path.join(tmp, "occ_standard.analysis.h5");
      await writeAnalysisH5(simpleLabels(), outS, { preset: "standard" });
      {
        const { file, close } = await openH5File(outS);
        try {
          const occ = file.get("track_occupancy") as never;
          expect(dimsOf(occ)).toEqual(["frame", "track"]);
        } finally {
          close();
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("score-array dims per preset (matlab)", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "dims_matlab.analysis.h5");
      await writeAnalysisH5(simpleLabels(), out, { preset: "matlab" });
      const { file, close } = await openH5File(out);
      try {
        expect(dimsOf(file.get("tracks") as never)).toEqual([
          "track",
          "xy",
          "node",
          "frame",
        ]);
        expect(dimsOf(file.get("track_occupancy") as never)).toEqual([
          "frame",
          "track",
        ]);
        expect(dimsOf(file.get("point_scores") as never)).toEqual([
          "track",
          "node",
          "frame",
        ]);
        expect(dimsOf(file.get("instance_scores") as never)).toEqual([
          "track",
          "frame",
        ]);
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("matlab shapes exactly match SLEAP reference", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "sleap_compat.analysis.h5");
      await writeAnalysisH5(multiAnimalLabels(), out, { preset: "matlab" });
      const nFrames = 3,
        nTracks = 2,
        nNodes = 2;
      const { file, close } = await openH5File(out);
      try {
        expect(shapeOf(file.get("tracks") as never)).toEqual([
          nTracks,
          2,
          nNodes,
          nFrames,
        ]);
        expect(shapeOf(file.get("track_occupancy") as never)).toEqual([
          nFrames,
          nTracks,
        ]); // SLEAP quirk
        expect(shapeOf(file.get("point_scores") as never)).toEqual([
          nTracks,
          nNodes,
          nFrames,
        ]);
        expect(shapeOf(file.get("instance_scores") as never)).toEqual([
          nTracks,
          nFrames,
        ]);
        expect(shapeOf(file.get("tracking_scores") as never)).toEqual([
          nTracks,
          nFrames,
        ]);
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("score-array dims per preset (standard)", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "dims_standard.analysis.h5");
      await writeAnalysisH5(simpleLabels(), out, { preset: "standard" });
      const { file, close } = await openH5File(out);
      try {
        expect(dimsOf(file.get("tracks") as never)).toEqual([
          "frame",
          "track",
          "node",
          "xy",
        ]);
        expect(dimsOf(file.get("track_occupancy") as never)).toEqual([
          "frame",
          "track",
        ]);
        expect(dimsOf(file.get("point_scores") as never)).toEqual([
          "frame",
          "track",
          "node",
        ]);
        expect(dimsOf(file.get("instance_scores") as never)).toEqual([
          "frame",
          "track",
        ]);
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("min_occupancy filtering reduces track_names", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "filtered.analysis.h5");
      await writeAnalysisH5(sparseLabels(), out, { minOccupancy: 0.5 });
      const { file, close } = await openH5File(out);
      try {
        const names = stringArray((file.get("track_names") as never).value);
        expect(names.length).toBe(2);
        expect(names).not.toContain("spurious");
        expect(names).toContain("animal1");
        expect(names).toContain("animal2");
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("writes labels_path metadata", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "with_path.analysis.h5");
      const source = "/path/to/source.slp";
      await writeAnalysisH5(simpleLabels(), out, { labelsPath: source });
      const { file, close } = await openH5File(out);
      try {
        expect(scalarString((file.get("labels_path") as never).value)).toBe(
          source,
        );
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("writes skeleton symmetries metadata", async () => {
    const tmp = mkTmp();
    try {
      const skel = complexSkeleton();
      const video = new Video({ filename: "video.mp4" });
      const track = new Track("animal1");
      const inst = PredictedInstance.fromNumpy({
        pointsData: [
          [10, 20, 0.9],
          [30, 40, 0.85],
          [50, 60, 0.88],
          [70, 80, 0.92],
        ],
        skeleton: skel,
        score: 0.95,
        track,
      });
      const labels = new Labels({
        labeledFrames: [
          new LabeledFrame({ video, frameIdx: 0, instances: [inst] }),
        ],
        videos: [video],
        skeletons: [skel],
        tracks: [track],
      });
      const out = path.join(tmp, "symmetries.analysis.h5");
      await writeAnalysisH5(labels, out);
      const { file, close } = await openH5File(out);
      try {
        const symRaw = rootAttrString(file as never, "skeleton_symmetries");
        expect(symRaw).toBeDefined();
        const syms = JSON.parse(symRaw as string) as string[][];
        expect(syms.length).toBe(1);
        expect(new Set(syms[0])).toEqual(new Set(["left_ear", "right_ear"]));
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("writes extended metadata when saveMetadata=true", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "metadata.analysis.h5");
      await writeAnalysisH5(simpleLabels(), out, { saveMetadata: true });
      const { file, close } = await openH5File(out);
      try {
        expect(rootAttrString(file as never, "format")).toBe("analysis");
        expect(rootAttrString(file as never, "skeleton_name")).toBe("simple");
        expect(
          rootAttrString(file as never, "skeleton_symmetries"),
        ).toBeDefined();
        expect(
          rootAttrString(file as never, "video_backend_metadata"),
        ).toBeDefined();
        expect(rootAttrString(file as never, "sleap_io_version")).toBeDefined();
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("omits extended metadata when saveMetadata=false (format/preset still present)", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "no_metadata.analysis.h5");
      await writeAnalysisH5(simpleLabels(), out, { saveMetadata: false });
      const { file, close } = await openH5File(out);
      try {
        expect(rootAttrString(file as never, "format")).toBe("analysis");
        expect(rootAttrString(file as never, "preset")).toBe("matlab");
        expect(rootAttrString(file as never, "skeleton_name")).toBeUndefined();
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("throws when preset and explicit dims are both given", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "err.analysis.h5");
      await expect(
        writeAnalysisH5(simpleLabels(), out, {
          preset: "matlab",
          frameDim: 0,
          trackDim: 1,
          nodeDim: 2,
          xyDim: 3,
        }),
      ).rejects.toThrow(/Cannot specify both/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("throws when explicit dims are incomplete", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "err.analysis.h5");
      await expect(
        writeAnalysisH5(simpleLabels(), out, {
          frameDim: 0,
          trackDim: 1,
        }),
      ).rejects.toThrow(/all four must be specified/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("throws when explicit dims are not a permutation of [0,1,2,3]", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "err.analysis.h5");
      await expect(
        writeAnalysisH5(simpleLabels(), out, {
          frameDim: 0,
          trackDim: 0, // duplicate
          nodeDim: 2,
          xyDim: 3,
        }),
      ).rejects.toThrow(/permutation of/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("throws on an invalid preset", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "err.analysis.h5");
      await expect(
        writeAnalysisH5(simpleLabels(), out, { preset: "invalid" }),
      ).rejects.toThrow(/Unknown preset/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("throws on empty labels (no labeled frames)", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "empty.analysis.h5");
      const skel = simpleSkeleton();
      const video = new Video({ filename: "video.mp4" });
      const labels = new Labels({
        labeledFrames: [],
        videos: [video],
        skeletons: [skel],
        tracks: [],
      });
      await expect(writeAnalysisH5(labels, out)).rejects.toThrow(
        /No labeled frames/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// =============================================================================
// 3. Read + round-trip (JS write to tmp -> loadAnalysisH5 -> assert)
//    Mirror of TestReadLabels + TestRoundTrip.
// =============================================================================

describe("Analysis HDF5 read + round-trip", () => {
  it("reads basic frame/track counts and track name", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "basic.analysis.h5");
      await writeAnalysisH5(simpleLabels(), out);
      const loaded = await readAnalysisH5(out);
      expect(loaded.labeledFrames.length).toBe(3);
      expect(loaded.tracks.length).toBe(1);
      expect(loaded.tracks[0].name).toBe("animal1");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reads multiple animals", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "multi.analysis.h5");
      await writeAnalysisH5(multiAnimalLabels(), out);
      const loaded = await readAnalysisH5(out);
      expect(loaded.labeledFrames.length).toBe(3);
      expect(loaded.tracks.length).toBe(2);
      const names = loaded.tracks.map((t) => t.name);
      expect(names).toContain("animal1");
      expect(names).toContain("animal2");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reconstructs the skeleton (nodes, edges, name)", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "skel.analysis.h5");
      await writeAnalysisH5(simpleLabels(), out);
      const loaded = await readAnalysisH5(out);
      expect(loaded.skeletons.length).toBe(1);
      const skel = loaded.skeletons[0];
      expect(skel.nodeNames).toEqual(["head", "tail"]);
      expect(skel.edges.length).toBe(1);
      expect(skel.name).toBe("simple");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reconstructs skeleton symmetries", async () => {
    const tmp = mkTmp();
    try {
      const skel = complexSkeleton();
      const video = new Video({ filename: "video.mp4" });
      const track = new Track("animal1");
      const inst = PredictedInstance.fromNumpy({
        pointsData: [
          [10, 20, 0.9],
          [30, 40, 0.85],
          [50, 60, 0.88],
          [70, 80, 0.92],
        ],
        skeleton: skel,
        score: 0.95,
        track,
      });
      const labels = new Labels({
        labeledFrames: [
          new LabeledFrame({ video, frameIdx: 0, instances: [inst] }),
        ],
        videos: [video],
        skeletons: [skel],
        tracks: [track],
      });
      const out = path.join(tmp, "symmetries.analysis.h5");
      await writeAnalysisH5(labels, out);
      const loaded = await readAnalysisH5(out);
      expect(loaded.skeletons[0].symmetries.length).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("honors a custom video path override", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "custom_video.analysis.h5");
      await writeAnalysisH5(simpleLabels(), out);
      const custom = path.join(tmp, "custom_video.mp4");
      const loaded = await loadAnalysisH5(out, { video: custom });
      expect(loaded.videos[0].filename).toBe(custom);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("honors a custom Video object override", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "custom_videoobj.analysis.h5");
      await writeAnalysisH5(simpleLabels(), out);
      const custom = new Video({
        filename: path.join(tmp, "custom_video.mp4"),
      });
      const loaded = await loadAnalysisH5(out, { video: custom });
      expect(loaded.videos[0].filename).toBe(custom.filename);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("loads point scores and instance score", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "scores.analysis.h5");
      await writeAnalysisH5(simpleLabels(), out);
      const loaded = await readAnalysisH5(out);
      const inst = loaded.labeledFrames[0].instances[0];
      expect(inst).toBeInstanceOf(PredictedInstance);
      const pred = inst as PredictedInstance;
      expect(pred.score).toBeDefined();
      expect(pred.score).toBeCloseTo(0.95, 6);
      // Point scores present and finite.
      const withScores = pred.numpy({ scores: true });
      expect(withScores[0][2]).toBeCloseTo(0.9, 6);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("loads tracking score", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "tracking.analysis.h5");
      await writeAnalysisH5(simpleLabels(), out);
      const loaded = await readAnalysisH5(out);
      const inst = loaded.labeledFrames[0].instances[0] as PredictedInstance;
      expect(inst.trackingScore).toBeCloseTo(0.88, 6);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("round-trips point coords (matlab preset)", async () => {
    const tmp = mkTmp();
    try {
      const labels = simpleLabels();
      const out = path.join(tmp, "rt_matlab.analysis.h5");
      await writeAnalysisH5(labels, out, { preset: "matlab" });
      const loaded = await readAnalysisH5(out);
      const orig = labels.labeledFrames[0].instances[0].numpy().flat();
      const got = loaded.labeledFrames[0].instances[0].numpy().flat();
      expectArraysClose(got, orig);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("round-trips point coords (standard preset) and frame count", async () => {
    const tmp = mkTmp();
    try {
      const labels = simpleLabels();
      const out = path.join(tmp, "rt_standard.analysis.h5");
      await writeAnalysisH5(labels, out, { preset: "standard" });
      const loaded = await readAnalysisH5(out);
      const orig = labels.labeledFrames[0].instances[0].numpy().flat();
      const got = loaded.labeledFrames[0].instances[0].numpy().flat();
      expectArraysClose(got, orig);
      expect(loaded.labeledFrames.length).toBe(labels.labeledFrames.length);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("round-trips point coords with custom dims", async () => {
    const tmp = mkTmp();
    try {
      const labels = simpleLabels();
      const out = path.join(tmp, "rt_custom.analysis.h5");
      await writeAnalysisH5(labels, out, {
        frameDim: 2,
        trackDim: 0,
        nodeDim: 3,
        xyDim: 1,
      });
      const loaded = await readAnalysisH5(out);
      const orig = labels.labeledFrames[0].instances[0].numpy().flat();
      const got = loaded.labeledFrames[0].instances[0].numpy().flat();
      expectArraysClose(got, orig);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("round-trips multiple animals", async () => {
    const tmp = mkTmp();
    try {
      const labels = multiAnimalLabels();
      const out = path.join(tmp, "rt_multi.analysis.h5");
      await writeAnalysisH5(labels, out);
      const loaded = await readAnalysisH5(out);
      expect(loaded.labeledFrames.length).toBe(labels.labeledFrames.length);
      expect(loaded.tracks.length).toBe(labels.tracks.length);
      for (let i = 0; i < labels.labeledFrames[0].instances.length; i++) {
        const orig = labels.labeledFrames[0].instances[i].numpy().flat();
        const got = loaded.labeledFrames[0].instances[i].numpy().flat();
        expectArraysClose(got, orig);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("round-trips provenance", async () => {
    const tmp = mkTmp();
    try {
      const labels = simpleLabels();
      labels.provenance["source"] = "test";
      labels.provenance["version"] = "1.0";
      const out = path.join(tmp, "provenance.analysis.h5");
      await writeAnalysisH5(labels, out);
      const loaded = await readAnalysisH5(out);
      expect(loaded.provenance["source"]).toBe("test");
      expect(loaded.provenance["version"]).toBe("1.0");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// =============================================================================
// 4. Main API integration (mirror TestMainAPI)
// =============================================================================

describe("Analysis HDF5 main API", () => {
  it("saveAnalysisH5 + loadAnalysisH5 round-trips frame count", async () => {
    const tmp = mkTmp();
    try {
      const labels = simpleLabels();
      const out = path.join(tmp, "api.analysis.h5");
      await saveAnalysisH5(labels, out);
      const loaded = await loadAnalysisH5(out);
      expect(loaded.labeledFrames.length).toBe(labels.labeledFrames.length);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("saveAnalysisH5 honors the preset option", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "api_preset.analysis.h5");
      await saveAnalysisH5(simpleLabels(), out, { preset: "standard" });
      const loaded = await loadAnalysisH5(out);
      expect(loaded.labeledFrames.length).toBe(3);
      const { file, close } = await openH5File(out);
      try {
        expect(rootAttrString(file as never, "preset")).toBe("standard");
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("isAnalysisH5File detects a saved file", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "detect.h5");
      await saveAnalysisH5(simpleLabels(), out);
      expect(await isAnalysisH5File(out)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// =============================================================================
// 4b. Browser-safe bytes API (saveAnalysisH5ToBytes)
// =============================================================================

describe("saveAnalysisH5ToBytes (browser-safe)", () => {
  it("returns a valid Analysis HDF5 file as bytes", async () => {
    const bytes = await saveAnalysisH5ToBytes(simpleLabels());
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.length).toBeGreaterThan(0);
    expect(await isAnalysisH5File(bytes)).toBe(true);
  });

  it("matches the on-disk saveAnalysisH5 when reloaded", async () => {
    // HDF5 files aren't guaranteed byte-identical for identical data (internal
    // heap/free-space layout, padding), so compare the reconstructed Labels
    // rather than raw bytes — this proves the bytes path and the disk path carry
    // the same content.
    const tmp = mkTmp();
    try {
      const labels = simpleLabels();

      const diskOut = path.join(tmp, "ondisk.analysis.h5");
      await saveAnalysisH5(labels, diskOut, { preset: "standard" });
      const fromDisk = await loadAnalysisH5(diskOut);

      const bytes = await saveAnalysisH5ToBytes(labels, { preset: "standard" });
      const memOut = path.join(tmp, "inmem.analysis.h5");
      fs.writeFileSync(memOut, bytes);
      const fromMem = await loadAnalysisH5(memOut);

      expect(fromMem.labeledFrames.length).toBe(fromDisk.labeledFrames.length);
      expect(fromMem.tracks.map((t) => t.name)).toEqual(
        fromDisk.tracks.map((t) => t.name),
      );
      expect(fromMem.skeletons[0].nodeNames).toEqual(
        fromDisk.skeletons[0].nodeNames,
      );
      for (let i = 0; i < fromDisk.labeledFrames.length; i++) {
        const mem = fromMem.labeledFrames[i].instances.map((ins) =>
          ins.numpy(),
        );
        const disk = fromDisk.labeledFrames[i].instances.map((ins) =>
          ins.numpy(),
        );
        expect(mem).toEqual(disk);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("round-trips through loadAnalysisH5", async () => {
    const tmp = mkTmp();
    try {
      const bytes = await saveAnalysisH5ToBytes(simpleLabels());
      const out = path.join(tmp, "roundtrip.analysis.h5");
      fs.writeFileSync(out, bytes);
      const loaded = await loadAnalysisH5(out);
      expect(loaded.labeledFrames.length).toBe(3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// =============================================================================
// 5. Edge cases (mirror TestEdgeCases)
// =============================================================================

describe("Analysis HDF5 edge cases", () => {
  it("single untracked instance exports exactly one track slot", async () => {
    const tmp = mkTmp();
    try {
      const skel = simpleSkeleton();
      const video = new Video({ filename: "video.mp4" });
      const frames: LabeledFrame[] = [];
      for (let i = 0; i < 3; i++) {
        const inst = PredictedInstance.fromNumpy({
          pointsData: [
            [100.0 + i, 200.0 + i, 0.9],
            [150.0 + i, 250.0 + i, 0.85],
          ],
          skeleton: skel,
          score: 0.95,
        });
        frames.push(
          new LabeledFrame({ video, frameIdx: i, instances: [inst] }),
        );
      }
      const labels = new Labels({
        labeledFrames: frames,
        videos: [video],
        skeletons: [skel],
        tracks: [],
      });
      const out = path.join(tmp, "untracked_single.analysis.h5");
      await writeAnalysisH5(labels, out, { preset: "standard" });
      const { file, close } = await openH5File(out);
      try {
        expect(shapeOf(file.get("tracks") as never)).toEqual([3, 1, 2, 2]);
        expect(stringArray((file.get("track_names") as never).value)).toEqual([
          "track_0",
        ]);
      } finally {
        close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("untracked multi-animal keeps both instances on round-trip", async () => {
    const tmp = mkTmp();
    try {
      const skel = simpleSkeleton();
      const video = new Video({ filename: "video.mp4" });
      const frames: LabeledFrame[] = [];
      for (let i = 0; i < 5; i++) {
        const inst1 = PredictedInstance.fromNumpy({
          pointsData: [
            [10.0 + i, 20.0 + i, 0.9],
            [30.0 + i, 40.0 + i, 0.85],
          ],
          skeleton: skel,
          score: 0.95,
        });
        const inst2 = PredictedInstance.fromNumpy({
          pointsData: [
            [100.0 + i, 200.0 + i, 0.8],
            [300.0 + i, 400.0 + i, 0.75],
          ],
          skeleton: skel,
          score: 0.9,
        });
        frames.push(
          new LabeledFrame({ video, frameIdx: i, instances: [inst1, inst2] }),
        );
      }
      const labels = new Labels({
        labeledFrames: frames,
        videos: [video],
        skeletons: [skel],
        tracks: [],
      });

      for (const [preset, expectedShape] of [
        ["matlab", [2, 2, 2, 5]],
        ["standard", [5, 2, 2, 2]],
      ] as Array<[string, number[]]>) {
        const out = path.join(tmp, `untracked_multi_${preset}.analysis.h5`);
        await writeAnalysisH5(labels, out, { preset });
        const { file, close } = await openH5File(out);
        try {
          expect(shapeOf(file.get("tracks") as never)).toEqual(expectedShape);
          expect(stringArray((file.get("track_names") as never).value)).toEqual(
            ["track_0", "track_1"],
          );
        } finally {
          close();
        }
        const loaded = await readAnalysisH5(out);
        expect(loaded.labeledFrames.length).toBe(5);
        for (let i = 0; i < 5; i++) {
          expect(loaded.labeledFrames[i].instances.length).toBe(2);
          expectArraysClose(
            loaded.labeledFrames[i].instances[0].numpy().flat(),
            frames[i].instances[0].numpy().flat(),
          );
          expectArraysClose(
            loaded.labeledFrames[i].instances[1].numpy().flat(),
            frames[i].instances[1].numpy().flat(),
          );
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles a single frame at index 5", async () => {
    const tmp = mkTmp();
    try {
      const skel = simpleSkeleton();
      const video = new Video({ filename: "video.mp4" });
      const track = new Track("animal1");
      const inst = PredictedInstance.fromNumpy({
        pointsData: [
          [100.0, 200.0, 0.9],
          [150.0, 250.0, 0.85],
        ],
        skeleton: skel,
        score: 0.95,
        track,
      });
      const labels = new Labels({
        labeledFrames: [
          new LabeledFrame({ video, frameIdx: 5, instances: [inst] }),
        ],
        videos: [video],
        skeletons: [skel],
        tracks: [track],
      });
      const out = path.join(tmp, "single.analysis.h5");
      await writeAnalysisH5(labels, out);
      const loaded = await readAnalysisH5(out);
      expect(loaded.labeledFrames.length).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles a skeleton with no edges", async () => {
    const tmp = mkTmp();
    try {
      const skel = new Skeleton({
        nodes: ["point1", "point2"],
        edges: [],
        name: "noedges",
      });
      const video = new Video({ filename: "video.mp4" });
      const track = new Track("animal1");
      const inst = PredictedInstance.fromNumpy({
        pointsData: [
          [100.0, 200.0, 0.9],
          [150.0, 250.0, 0.85],
        ],
        skeleton: skel,
        score: 0.95,
        track,
      });
      const labels = new Labels({
        labeledFrames: [
          new LabeledFrame({ video, frameIdx: 0, instances: [inst] }),
        ],
        videos: [video],
        skeletons: [skel],
        tracks: [track],
      });
      const out = path.join(tmp, "noedges.analysis.h5");
      await writeAnalysisH5(labels, out);
      const loaded = await readAnalysisH5(out);
      expect(loaded.skeletons[0].edges.length).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves a user (non-predicted) instance's points", async () => {
    const tmp = mkTmp();
    try {
      const skel = simpleSkeleton();
      const video = new Video({ filename: "video.mp4" });
      const track = new Track("animal1");
      const userInst = Instance.fromArray(
        [
          [100.0, 200.0],
          [150.0, 250.0],
        ],
        skel,
      );
      userInst.track = track;
      const labels = new Labels({
        labeledFrames: [
          new LabeledFrame({ video, frameIdx: 0, instances: [userInst] }),
        ],
        videos: [video],
        skeletons: [skel],
        tracks: [track],
      });
      const out = path.join(tmp, "user.analysis.h5");
      await writeAnalysisH5(labels, out);
      const loaded = await readAnalysisH5(out);
      expect(loaded.labeledFrames.length).toBe(1);
      const got = loaded.labeledFrames[0].instances[0].numpy();
      // Compare x, y only (reader builds PredictedInstances with scores).
      expectArraysClose(
        [got[0][0], got[0][1], got[1][0], got[1][1]],
        [100.0, 200.0, 150.0, 250.0],
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("loads legacy files (no dims, transpose=true) from fixtures", async () => {
    const h5 = path.join(analysisDir, "legacy_nodims.analysis.h5");
    const loaded = await readAnalysisH5(h5);
    expect(loaded.labeledFrames.length).toBeGreaterThanOrEqual(1);
  });

  it("loads legacy files (transpose=false) from fixtures", async () => {
    const h5 = path.join(analysisDir, "legacy_transpose_false.analysis.h5");
    const loaded = await readAnalysisH5(h5);
    expect(loaded.labeledFrames.length).toBeGreaterThanOrEqual(1);
  });
});

// =============================================================================
// 6. Differential validation against Python-generated fixtures (KEY PARITY)
//
//    Expected-JSON schema (per fixture <name>.expected.json):
//      nFrames        : number
//      frameIndices   : number[]
//      trackNames     : string[]            (order matters)
//      nodeNames      : string[]
//      edgeInds       : [number, number][]
//      edgeNames      : [string, string][]
//      symmetries     : [string, string][]  (compared as sorted pairs)
//      skeletonName   : string
//      videoFilename  : string
//      provenance     : object (excluding 'filename', which the reader injects)
//      frames[]       : { frameIdx, instances[] }
//        instances[]  : { points: [[x,y,score]] ("NaN" strings -> NaN),
//                         score, trackingScore, isPredicted }
// =============================================================================

interface ExpectedInstance {
  points: unknown[][];
  score: number | string | null;
  trackingScore: number | string | null;
  isPredicted: boolean;
}
interface ExpectedFrame {
  frameIdx: number;
  instances: ExpectedInstance[];
}
interface Expected {
  nFrames: number;
  frameIndices: number[];
  trackNames: string[];
  nodeNames: string[];
  edgeInds: number[][];
  edgeNames: string[][];
  symmetries: string[][];
  skeletonName: string;
  videoFilename: string;
  provenance: Record<string, unknown>;
  frames: ExpectedFrame[];
}
interface ManifestEntry {
  name: string;
  h5: string;
  expected: string;
  preset: string;
  legacy: boolean;
}

/** Sort a list of [a,b] pairs canonically for order-independent comparison. */
function sortedPairs(pairs: string[][]): string[][] {
  return pairs
    .map((p) => [...p].sort())
    .sort((a, b) => (a[0] + a[1]).localeCompare(b[0] + b[1]));
}

const manifest = JSON.parse(
  fs.readFileSync(path.join(analysisDir, "manifest.json"), "utf-8"),
) as ManifestEntry[];

describe("Analysis HDF5 differential parity with Python fixtures", () => {
  for (const entry of manifest) {
    it(`matches expected for fixture: ${entry.name}`, async () => {
      const h5 = path.join(analysisDir, entry.h5);
      const expected = JSON.parse(
        fs.readFileSync(path.join(analysisDir, entry.expected), "utf-8"),
      ) as Expected;

      const labels = await loadAnalysisH5(h5);

      // --- Frame count + indices. ---
      expect(labels.labeledFrames.length).toBe(expected.nFrames);
      const frameIdxs = labels.labeledFrames.map((lf) => lf.frameIdx);
      expect(frameIdxs).toEqual(expected.frameIndices);

      // --- Track names (order matters). ---
      expect(labels.tracks.map((t) => t.name)).toEqual(expected.trackNames);

      // --- Skeleton structure. ---
      const skel = labels.skeletons[0];
      expect(skel.nodeNames).toEqual(expected.nodeNames);
      expect(skel.edgeIndices.map((p) => [...p])).toEqual(expected.edgeInds);
      const gotEdgeNames = skel.edges.map((e) => [
        e.source.name,
        e.destination.name,
      ]);
      expect(gotEdgeNames).toEqual(expected.edgeNames);
      expect(sortedPairs(skel.symmetryNames)).toEqual(
        sortedPairs(expected.symmetries),
      );
      // Normalize "no name" across both sides: the Python sidecar encodes a
      // missing skeleton name as null, while the JS reader produces an empty
      // string / undefined. Treat all three as equivalent.
      const gotName = skel.name ? skel.name : null;
      const expName = expected.skeletonName ? expected.skeletonName : null;
      expect(gotName).toBe(expName);

      // --- Video filename. ---
      expect(labels.videos[0].filename).toBe(expected.videoFilename);

      // --- Provenance (excluding the reader-injected 'filename'). ---
      const prov = { ...labels.provenance };
      delete (prov as Record<string, unknown>)["filename"];
      expect(prov).toEqual(expected.provenance);

      // --- Per-frame, per-instance comparison. ---
      expect(labels.labeledFrames.length).toBe(expected.frames.length);
      for (let f = 0; f < expected.frames.length; f++) {
        const ef = expected.frames[f];
        const lf = labels.labeledFrames[f];
        expect(lf.frameIdx).toBe(ef.frameIdx);
        expect(lf.instances.length).toBe(ef.instances.length);

        for (let i = 0; i < ef.instances.length; i++) {
          const ei = ef.instances[i];
          const inst = lf.instances[i];

          // isPredicted flag.
          expect(inst instanceof PredictedInstance).toBe(ei.isPredicted);

          // Points: [[x,y,score], ...] with "NaN" strings mapping to NaN.
          const got = inst.numpy({ scores: true });
          expect(got.length).toBe(ei.points.length);
          for (let n = 0; n < ei.points.length; n++) {
            const ep = ei.points[n];
            for (let c = 0; c < ep.length; c++) {
              expect(allclose(got[n][c], parseMaybeNaN(ep[c]))).toBe(true);
            }
          }

          // Instance score.
          if (ei.isPredicted) {
            const pred = inst as PredictedInstance;
            expect(allclose(pred.score ?? NaN, parseMaybeNaN(ei.score))).toBe(
              true,
            );
            // Tracking score. The JS Instance model defaults trackingScore to
            // 0 (not null/NaN); the reader leaves the default in place when the
            // stored value is NaN. So a Python-side `null` (no tracking score)
            // maps to 0 on the JS side. Normalize both to 0 for comparison.
            const expTs =
              ei.trackingScore == null || ei.trackingScore === "NaN"
                ? 0
                : Number(ei.trackingScore);
            const gotTs = pred.trackingScore ?? 0;
            expect(allclose(gotTs, expTs)).toBe(true);
          }
        }
      }
    });
  }
});

// =============================================================================
// 7. SLP 3.0 v3-Bridge Format Tests
// =============================================================================

describe("Analysis HDF5 v3-bridge: point states, includeOccluded, verified, user vs predicted", () => {
  it("writes & round-trips all 4 PointStates with includeOccluded=false and true (matlab + standard)", async () => {
    const skel = new Skeleton({
      nodes: ["vis", "occ", "abs", "unlab"],
      name: "states4",
    });
    const video = new Video({ filename: "video.mp4" });
    const track = new Track("mouse1");

    const userInst = new Instance({
      points: [
        { xy: [10, 20], visible: true, complete: true, labeled: true },
        { xy: [30, 40], visible: false, complete: false, labeled: true }, // OCCLUDED
        {
          xy: [Number.NaN, Number.NaN],
          visible: false,
          complete: false,
          labeled: true,
        }, // ABSENT
        {
          xy: [Number.NaN, Number.NaN],
          visible: false,
          complete: false,
          labeled: false,
        }, // UNLABELED
      ],
      skeleton: skel,
      track,
    });

    const predInst = new PredictedInstance({
      points: [
        {
          xy: [11, 21],
          visible: true,
          complete: false,
          labeled: true,
          score: 0.91,
        },
        {
          xy: [31, 41],
          visible: false,
          complete: false,
          labeled: true,
          score: 0.42,
        }, // OCCLUDED
        {
          xy: [Number.NaN, Number.NaN],
          visible: false,
          complete: false,
          labeled: true,
          score: Number.NaN,
        }, // ABSENT
        {
          xy: [Number.NaN, Number.NaN],
          visible: false,
          complete: false,
          labeled: false,
          score: Number.NaN,
        }, // UNLABELED
      ],
      skeleton: skel,
      track,
      score: 0.87,
      trackingScore: 0.77,
    });

    const labels = new Labels({
      labeledFrames: [
        new LabeledFrame({ video, frameIdx: 0, instances: [userInst] }),
        new LabeledFrame({ video, frameIdx: 1, instances: [predInst] }),
      ],
      videos: [video],
      skeletons: [skel],
      tracks: [track],
    });

    for (const preset of ["matlab", "standard"] as const) {
      // 1) Default includeOccluded=false: occluded coords masked to NaN in tracks.
      const bytesMasked = await saveAnalysisH5ToBytes(labels, { preset });
      {
        const { file, close } = await openH5File(bytesMasked);
        try {
          const tracksDs = file.get("tracks") as any;
          expect(Number(tracksDs.attrs["include_occluded"].value)).toBe(0);
          const statesDs = file.get("point_states") as any;
          expect(statesDs).not.toBeNull();
          expect(statesDs.dtype).toBe("<b");
          expect(
            JSON.parse(String(statesDs.attrs["state_names"].value)),
          ).toEqual(["unlabeled", "occluded", "visible", "absent"]);
          expect(file.get("point_labeled")).not.toBeNull();
          expect(file.get("point_verified")).not.toBeNull();
          expect(file.get("instance_is_predicted")).not.toBeNull();
        } finally {
          close();
        }
      }
      const loadedMasked = await loadAnalysisH5(bytesMasked);
      expect(loadedMasked.labeledFrames.length).toBe(2);
      const u0 = loadedMasked.labeledFrames[0].instances[0];
      const p1 = loadedMasked.labeledFrames[1].instances[0];
      expect(u0 instanceof PredictedInstance).toBe(false);
      expect(p1 instanceof PredictedInstance).toBe(true);
      expect(u0.points[0].visible).toBe(true);
      expect(u0.points[0].complete).toBe(true);
      expect(u0.points[0].xy).toEqual([10, 20]);
      // Occluded was masked to NaN when includeOccluded=false
      expect(u0.points[1].visible).toBe(false);
      expect(u0.points[1].labeled).toBe(true);
      expect(Number.isNaN(u0.points[1].xy[0])).toBe(true);
      // Absent
      expect(u0.points[2].visible).toBe(false);
      expect(u0.points[2].labeled).toBe(true);
      expect(Number.isNaN(u0.points[2].xy[0])).toBe(true);
      // Unlabeled
      expect(u0.points[3].visible).toBe(false);
      expect(u0.points[3].labeled).toBe(false);
      expect(u0.nUnlabeled).toBe(1);

      // 2) includeOccluded=true: occluded coords survive round-trip!
      const bytesOcc = await saveAnalysisH5ToBytes(labels, {
        preset,
        includeOccluded: true,
      });
      {
        const { file, close } = await openH5File(bytesOcc);
        try {
          const tracksDs = file.get("tracks") as any;
          expect(Number(tracksDs.attrs["include_occluded"].value)).toBe(1);
        } finally {
          close();
        }
      }
      const loadedOcc = await loadAnalysisH5(bytesOcc);
      const u0Occ = loadedOcc.labeledFrames[0].instances[0];
      const p1Occ = loadedOcc.labeledFrames[1]
        .instances[0] as PredictedInstance;
      expect(u0Occ.points[1].visible).toBe(false);
      expect(u0Occ.points[1].labeled).toBe(true);
      expect(u0Occ.points[1].xy).toEqual([30, 40]);
      // Default numpy() still returns NaN for invisible points; invisibleAsNaN:false returns [30, 40].
      expect(Number.isNaN(u0Occ.numpy()[1][0])).toBe(true);
      expect(u0Occ.numpy({ invisibleAsNaN: false })[1]).toEqual([30, 40]);
      // Predicted occluded point also keeps xy and score
      expect(p1Occ.points[1].visible).toBe(false);
      expect(p1Occ.points[1].labeled).toBe(true);
      expect(p1Occ.points[1].xy).toEqual([31, 41]);
      expect(p1Occ.points[1].score).toBeCloseTo(0.42, 6);
      expect(p1Occ.score).toBeCloseTo(0.87, 6);
      expect(p1Occ.trackingScore).toBeCloseTo(0.77, 6);
    }
  });

  it("presence-guards point_verified (omitted when all complete=false)", async () => {
    const bytes = await saveAnalysisH5ToBytes(simpleLabels());
    const { file, close } = await openH5File(bytes);
    try {
      expect(file.get("point_verified")).toBeNull();
    } finally {
      close();
    }
  });

  it("preserves empty all-NaN instances when track_occupancy == 1", async () => {
    const skel = simpleSkeleton();
    const video = new Video({ filename: "video.mp4" });
    const track = new Track("ghost");
    const emptyUser = new Instance({
      points: [
        {
          xy: [Number.NaN, Number.NaN],
          visible: false,
          complete: false,
          labeled: true,
        }, // ABSENT
        {
          xy: [Number.NaN, Number.NaN],
          visible: false,
          complete: false,
          labeled: false,
        }, // UNLABELED
      ],
      skeleton: skel,
      track,
    });
    const labels = new Labels({
      labeledFrames: [
        new LabeledFrame({ video, frameIdx: 0, instances: [emptyUser] }),
      ],
      videos: [video],
      skeletons: [skel],
      tracks: [track],
    });
    const bytes = await saveAnalysisH5ToBytes(labels);
    const loaded = await loadAnalysisH5(bytes);
    expect(loaded.labeledFrames.length).toBe(1);
    expect(loaded.labeledFrames[0].instances.length).toBe(1);
    const inst = loaded.labeledFrames[0].instances[0];
    expect(inst instanceof PredictedInstance).toBe(false);
    expect(inst.points[0].labeled).toBe(true);
    expect(inst.points[1].labeled).toBe(false);
  });
});

describe("Analysis HDF5 v3-bridge: frame range, first_frame, includeScores", () => {
  it("preserves exact frameIdx when allFrames=false via first_frame scalar", async () => {
    const skel = simpleSkeleton();
    const video = new Video({ filename: "video.mp4" });
    const track = new Track("a1");
    const frames = [10, 12, 15].map(
      (fIdx) =>
        new LabeledFrame({
          video,
          frameIdx: fIdx,
          instances: [
            PredictedInstance.fromNumpy({
              pointsData: [
                [fIdx, fIdx + 1, 0.9],
                [fIdx + 2, fIdx + 3, 0.8],
              ],
              skeleton: skel,
              score: 0.95,
              track,
            }),
          ],
        }),
    );
    const labels = new Labels({
      labeledFrames: frames,
      videos: [video],
      skeletons: [skel],
      tracks: [track],
    });

    const bytes = await saveAnalysisH5ToBytes(labels, {
      allFrames: false,
      preset: "standard",
    });
    const { file, close } = await openH5File(bytes);
    try {
      expect(Number((file.get("first_frame") as any).value)).toBe(10);
      expect(shapeOf(file.get("tracks") as any)).toEqual([6, 1, 2, 2]);
    } finally {
      close();
    }
    const loaded = await loadAnalysisH5(bytes);
    expect(loaded.labeledFrames.map((lf) => lf.frameIdx)).toEqual([10, 12, 15]);
    expect(loaded.labeledFrames[1].instances[0].numpy()[0]).toEqual([12, 13]);
  });

  it("slices frames and standalone detections to [startFrame, endFrame) while keeping static ROIs", async () => {
    const skel = simpleSkeleton();
    const video = new Video({ filename: "video.mp4" });
    const track = new Track("a1");
    const staticRoi = UserROI.fromXyxy(0, 0, 100, 100, {
      name: "arena",
      video,
    });
    const frames = [0, 1, 2, 3, 4].map((fIdx) => {
      const inst = PredictedInstance.fromNumpy({
        pointsData: [
          [10 * fIdx, 20 * fIdx, 0.9],
          [10 * fIdx + 5, 20 * fIdx + 5, 0.8],
        ],
        skeleton: skel,
        score: 0.9,
        track,
      });
      return new LabeledFrame({
        video,
        frameIdx: fIdx,
        instances: fIdx === 2 ? [] : [inst],
        isNegative: fIdx === 2,
        bboxes: [
          new UserBoundingBox({
            x1: fIdx,
            y1: fIdx,
            x2: fIdx + 10,
            y2: fIdx + 10,
            name: `box_${fIdx}`,
          }),
        ],
      });
    });
    const labels = new Labels({
      labeledFrames: frames,
      videos: [video],
      skeletons: [skel],
      tracks: [track],
      rois: [staticRoi],
    });

    const bytes = await saveAnalysisH5ToBytes(labels, {
      startFrame: 1,
      endFrame: 4,
      preset: "standard",
    });
    const { file, close } = await openH5File(bytes);
    try {
      expect(Number((file.get("first_frame") as any).value)).toBe(1);
      expect(shapeOf(file.get("tracks") as any)).toEqual([3, 1, 2, 2]);
    } finally {
      close();
    }
    const loaded = await loadAnalysisH5(bytes);
    expect(loaded.labeledFrames.map((lf) => lf.frameIdx)).toEqual([1, 2, 3]);
    expect(loaded.labeledFrames[1].isNegative).toBe(true);
    expect(
      loaded.labeledFrames.flatMap((lf) => lf.bboxes).map((b) => b.name),
    ).toEqual(["box_1", "box_2", "box_3"]);
    expect(loaded.staticRois.length).toBe(1);
    expect(loaded.staticRois[0].name).toBe("arena");
  });

  it("omits score datasets when includeScores=false and loads scores as NaN", async () => {
    const bytes = await saveAnalysisH5ToBytes(simpleLabels(), {
      includeScores: false,
    });
    const { file, close } = await openH5File(bytes);
    try {
      expect(file.get("point_scores")).toBeNull();
      expect(file.get("instance_scores")).toBeNull();
      expect(file.get("tracking_scores")).toBeNull();
    } finally {
      close();
    }
    const loaded = await loadAnalysisH5(bytes);
    expect(loaded.labeledFrames.length).toBe(3);
    const inst = loaded.labeledFrames[0].instances[0] as PredictedInstance;
    expect(inst).toBeInstanceOf(PredictedInstance);
    expect(Number.isNaN(inst.points[0].score)).toBe(true);
  });

  it("rejects negative startFrame and empty frame ranges (startFrame >= endFrame)", async () => {
    const roiOnly = new Labels({
      rois: [
        new UserROI({
          geometry: { type: "Point", coordinates: [1, 2] },
          name: "r",
        }),
      ],
    });
    await expect(
      saveAnalysisH5ToBytes(roiOnly, { startFrame: -1 }),
    ).rejects.toThrow(/startFrame must be >= 0/);
    await expect(
      saveAnalysisH5ToBytes(roiOnly, { startFrame: 5, endFrame: 5 }),
    ).rejects.toThrow(/Empty frame range/);
    await expect(
      saveAnalysisH5ToBytes(roiOnly, { startFrame: 6, endFrame: 3 }),
    ).rejects.toThrow(/Empty frame range/);
    await expect(
      saveAnalysisH5ToBytes(simpleLabels(), { endFrame: 0 }),
    ).rejects.toThrow(/Empty frame range/);
    await expect(
      saveAnalysisH5ToBytes(simpleLabels(), { startFrame: 2, endFrame: 2 }),
    ).rejects.toThrow(/Empty frame range/);
  });
});

describe("Analysis HDF5 v3-bridge: negative frames & record metadata", () => {
  it("presence-guards and round-trips frame_is_negative + /frame_metadata + /instance_metadata (matlab & standard)", async () => {
    const skel = simpleSkeleton();
    const video = new Video({ filename: "video.mp4" });
    const t1 = new Track("a1");
    const t2 = new Track("a2");

    const inst0a = new Instance({
      points: [
        [10, 20],
        [30, 40],
      ],
      skeleton: skel,
      track: t1,
      metadata: {
        verified_flag: true,
        count: 7,
        temp: 36.5,
        label: "café_a1",
      },
    });
    const inst0b = new PredictedInstance({
      points: [
        { xy: [50, 60], visible: true, complete: false, score: 0.9 },
        { xy: [70, 80], visible: true, complete: false, score: 0.8 },
      ],
      skeleton: skel,
      track: t2,
      score: 0.92,
      metadata: {
        verified_flag: false,
        count: 12,
        // omit temp & label on this instance to exercise `present` mask!
      },
    });

    const lf0 = new LabeledFrame({
      video,
      frameIdx: 0,
      instances: [inst0a, inst0b],
      metadata: {
        good: true,
        trial: 1,
        gain: 2.5,
        phase: "baseline",
      },
    });
    const lf1 = new LabeledFrame({
      video,
      frameIdx: 1,
      isNegative: true,
      metadata: {
        good: false,
        trial: 2,
        // omit gain & phase to exercise sparse `present` mask
      },
    });
    const lf2 = new LabeledFrame({
      video,
      frameIdx: 2,
      metadata: {
        good: true,
        trial: 3,
        gain: 4.0,
        phase: "stim",
      },
    });

    const labels = new Labels({
      labeledFrames: [lf0, lf1, lf2],
      videos: [video],
      skeletons: [skel],
      tracks: [t1, t2],
    });

    for (const preset of ["matlab", "standard"] as const) {
      const bytes = await saveAnalysisH5ToBytes(labels, { preset });
      const { file, close } = await openH5File(bytes);
      try {
        expect(file.get("frame_is_negative")).not.toBeNull();
        // `good` and `trial` are present on all 3 frames -> `present` omitted!
        expect(file.get("frame_metadata/good/present")).toBeNull();
        expect(file.get("frame_metadata/trial/present")).toBeNull();
        // `gain` and `phase` are missing on frame 1 -> `present` written!
        expect(file.get("frame_metadata/gain/present")).not.toBeNull();
        expect(file.get("frame_metadata/phase/present")).not.toBeNull();
        // Instance metadata present on frame 0 only (missing on frames 1 & 2).
        expect(file.get("instance_metadata/label/values")).not.toBeNull();
        expect(
          dimsOf(file.get("instance_metadata/label/values") as any),
        ).toEqual(dimsOf(file.get("instance_scores") as any));
      } finally {
        close();
      }

      const loaded = await loadAnalysisH5(bytes);
      expect(loaded.labeledFrames.length).toBe(3);
      expect(loaded.labeledFrames[0].isNegative).toBe(false);
      expect(loaded.labeledFrames[1].isNegative).toBe(true);
      expect(loaded.labeledFrames[0].metadata).toEqual({
        good: true,
        trial: 1,
        gain: 2.5,
        phase: "baseline",
      });
      expect(loaded.labeledFrames[1].metadata).toEqual({
        good: false,
        trial: 2,
      });
      expect(loaded.labeledFrames[2].metadata).toEqual({
        good: true,
        trial: 3,
        gain: 4.0,
        phase: "stim",
      });

      const rInst0a = loaded.labeledFrames[0].instances[0];
      const rInst0b = loaded.labeledFrames[0].instances[1];
      expect(rInst0a.metadata).toEqual({
        verified_flag: true,
        count: 7,
        temp: 36.5,
        label: "café_a1",
      });
      expect(rInst0b.metadata).toEqual({
        verified_flag: false,
        count: 12,
      });
    }
  });

  it("throws TypeError on mixed incompatible metadata kinds", async () => {
    const skel = simpleSkeleton();
    const video = new Video({ filename: "video.mp4" });
    const labels = new Labels({
      labeledFrames: [
        new LabeledFrame({ video, frameIdx: 0, metadata: { k: true } }),
        new LabeledFrame({ video, frameIdx: 1, metadata: { k: 42 } }),
      ],
      videos: [video],
      skeletons: [skel],
    });
    await expect(saveAnalysisH5ToBytes(labels)).rejects.toThrow(TypeError);
  });
});

describe("Analysis HDF5 v3-bridge: identities & categories", () => {
  it("round-trips identity & category catalogs and pose 2D links (matlab & standard)", async () => {
    const skel = simpleSkeleton();
    const video = new Video({ filename: "video.mp4" });
    const idA = new Identity({
      name: "mouse_A",
      color: "#ff0000",
      metadata: { genotype: "WT", age: 12 },
    });
    const idB = new Identity({ name: "mouse_B" });
    const t1 = new Track("t1");
    const t2 = new Track("t2");

    const inst1 = PredictedInstance.fromNumpy({
      pointsData: [
        [10, 20, 0.9],
        [30, 40, 0.8],
      ],
      skeleton: skel,
      score: 0.95,
      track: t1,
    });
    inst1.identity = idA;
    inst1.identityScore = 0.91;
    inst1.category = "resident";
    inst1.categoryScore = 0.88;

    const inst2 = PredictedInstance.fromNumpy({
      pointsData: [
        [50, 60, 0.9],
        [70, 80, 0.8],
      ],
      skeleton: skel,
      score: 0.9,
      track: t2,
    });
    inst2.identity = idB;
    inst2.category = "intruder";

    const labels = new Labels({
      labeledFrames: [
        new LabeledFrame({ video, frameIdx: 0, instances: [inst1, inst2] }),
      ],
      videos: [video],
      skeletons: [skel],
      tracks: [t1, t2],
      identities: [idA, idB],
    });

    for (const preset of ["matlab", "standard"] as const) {
      const bytes = await saveAnalysisH5ToBytes(labels, { preset });
      const loaded = await loadAnalysisH5(bytes);
      expect(loaded.identities.length).toBe(2);
      expect(loaded.identities[0].name).toBe("mouse_A");
      expect(loaded.identities[0].color).toBe("#ff0000");
      expect(loaded.identities[0].metadata).toEqual({
        genotype: "WT",
        age: 12,
      });
      expect(loaded.identities[1].name).toBe("mouse_B");

      const r1 = loaded.labeledFrames[0].instances[0];
      const r2 = loaded.labeledFrames[0].instances[1];
      expect(r1.identity).toBe(loaded.identities[0]);
      expect(r1.identityScore).toBeCloseTo(0.91, 6);
      expect(r1.category).toBe("resident");
      expect(r1.categoryScore).toBeCloseTo(0.88, 6);
      expect(r2.identity).toBe(loaded.identities[1]);
      expect(r2.identityScore).toBeNull();
      expect(r2.category).toBe("intruder");
      expect(r2.categoryScore).toBeNull();
    }
  });
});

describe("Analysis HDF5 v3-bridge: standalone modalities", () => {
  it("round-trips centroids, bboxes (+ metadata), ROIs (frame-bound + static), and instance links", async () => {
    const skel = simpleSkeleton();
    const video = new Video({ filename: "video.mp4" });
    const track = new Track("animal1");
    const id1 = new Identity({ name: "id1" });

    const inst = PredictedInstance.fromNumpy({
      pointsData: [
        [100, 200, 0.9],
        [150, 250, 0.85],
      ],
      skeleton: skel,
      score: 0.95,
      track,
    });

    const userCent = new UserCentroid({
      x: 125,
      y: 225,
      z: 3.5,
      track,
      instance: inst,
      category: "body",
      name: "c0",
      source: "manual",
    });
    userCent.identity = id1;
    userCent.identityScore = 0.99;
    userCent.categoryScore = 0.85;

    const predCent = new PredictedCentroid({
      x: 10,
      y: 20,
      score: 0.77,
      trackingScore: 0.66,
      source: "center_of_mass",
    });

    const userBox = new UserBoundingBox({
      x1: 90,
      y1: 190,
      x2: 160,
      y2: 260,
      angle: 0.25,
      track,
      instance: inst,
      category: "mouse",
      name: "b0",
      source: "manual",
      metadata: { occluded: true, area_bin: 3, iou: 0.92, note: "tight" },
    });
    userBox.identity = id1;
    userBox.identityScore = 0.95;

    const predBox = new PredictedBoundingBox({
      x1: 1,
      y1: 2,
      x2: 30,
      y2: 40,
      score: 0.81,
      trackingScore: 0.55,
      category: "mouse",
      source: "yolo",
    });
    predBox.categoryScore = 0.83;

    const frameRoi = new PredictedROI({
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [10, 0],
            [10, 10],
            [0, 10],
            [0, 0],
          ],
        ],
      },
      name: "roi_f0",
      category: "zone",
      source: "sam",
      track,
      instance: inst,
      score: 0.89,
      trackingScore: 0.71,
    });
    frameRoi.identity = id1;

    const staticRoi = new UserROI({
      geometry: {
        type: "MultiPolygon",
        coordinates: [
          [
            [
              [0, 0],
              [5, 0],
              [5, 5],
              [0, 5],
              [0, 0],
            ],
          ],
          [
            [
              [10, 10],
              [15, 10],
              [15, 15],
              [10, 15],
              [10, 10],
            ],
          ],
        ],
      },
      name: "arena_multi",
      category: "arena",
      source: "manual",
      video,
    });

    const labels = new Labels({
      labeledFrames: [
        new LabeledFrame({
          video,
          frameIdx: 0,
          instances: [inst],
          centroids: [userCent, predCent],
          bboxes: [userBox, predBox],
          rois: [frameRoi],
        }),
      ],
      videos: [video],
      skeletons: [skel],
      tracks: [track],
      identities: [id1],
      rois: [staticRoi],
    });

    const bytes = await saveAnalysisH5ToBytes(labels);
    const loaded = await loadAnalysisH5(bytes);

    const lf = loaded.labeledFrames[0];
    const rInst = lf.instances[0];

    // Centroids
    expect(lf.centroids.length).toBe(2);
    expect(lf.centroids[0] instanceof UserCentroid).toBe(true);
    expect(lf.centroids[0].x).toBe(125);
    expect(lf.centroids[0].y).toBe(225);
    expect(lf.centroids[0].z).toBe(3.5);
    expect(lf.centroids[0].track?.name).toBe("animal1");
    expect(lf.centroids[0].instance).toBe(rInst);
    expect(lf.centroids[0].identity?.name).toBe("id1");
    expect(lf.centroids[0].identityScore).toBeCloseTo(0.99, 6);
    expect(lf.centroids[0].category).toBe("body");
    expect(lf.centroids[0].categoryScore).toBeCloseTo(0.85, 6);

    expect(lf.centroids[1] instanceof PredictedCentroid).toBe(true);
    expect((lf.centroids[1] as PredictedCentroid).score).toBeCloseTo(0.77, 6);
    expect(lf.centroids[1].trackingScore).toBeCloseTo(0.66, 6);
    expect(lf.centroids[1].z).toBeNull();

    // Bboxes
    expect(lf.bboxes.length).toBe(2);
    expect(lf.bboxes[0] instanceof UserBoundingBox).toBe(true);
    expect(lf.bboxes[0].angle).toBeCloseTo(0.25, 6);
    expect(lf.bboxes[0].instance).toBe(rInst);
    expect(lf.bboxes[0].identity?.name).toBe("id1");
    expect(lf.bboxes[0].metadata).toEqual({
      occluded: true,
      area_bin: 3,
      iou: 0.92,
      note: "tight",
    });
    expect(lf.bboxes[1] instanceof PredictedBoundingBox).toBe(true);
    expect((lf.bboxes[1] as PredictedBoundingBox).score).toBeCloseTo(0.81, 6);
    expect(lf.bboxes[1].categoryScore).toBeCloseTo(0.83, 6);
    expect(lf.bboxes[1].metadata).toEqual({});

    // ROIs
    expect(lf.rois.length).toBe(1);
    expect(lf.rois[0] instanceof PredictedROI).toBe(true);
    expect((lf.rois[0] as PredictedROI).score).toBeCloseTo(0.89, 6);
    expect(lf.rois[0].instance).toBe(rInst);
    expect(lf.rois[0].identity?.name).toBe("id1");
    expect(lf.rois[0].geometry).toEqual(frameRoi.geometry);

    expect(loaded.staticRois.length).toBe(1);
    expect(loaded.staticRois[0] instanceof UserROI).toBe(true);
    expect(loaded.staticRois[0].name).toBe("arena_multi");
    expect(loaded.staticRois[0].geometry).toEqual(staticRoi.geometry);
  });

  it("round-trips uniform masks (3D /masks/data), from_predicted, and /masks/score_maps", async () => {
    const skel = simpleSkeleton();
    const video = new Video({ filename: "video.mp4" });
    const track = new Track("t1");
    const inst = PredictedInstance.fromNumpy({
      pointsData: [
        [1, 2, 0.9],
        [3, 4, 0.8],
      ],
      skeleton: skel,
      score: 0.9,
      track,
    });

    const pix0 = new Uint8Array([1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0]);
    const sm0 = new Float32Array([
      0.9, 0.8, 0.1, 0.0, 0.85, 0.75, 0.2, 0.1, 0.0, 0.0, 0.0, 0.0,
    ]);
    const predMask = new PredictedSegmentationMask({
      rleCounts: encodeRle(pix0, 3, 4),
      height: 3,
      width: 4,
      score: 0.93,
      trackingScore: 0.84,
      track,
      instance: inst,
      name: "pm",
      category: "body",
      source: "sam2",
      scale: [0.5, 0.5],
      offset: [10, 20],
      scoreMap: sm0,
      scoreMapScale: [0.5, 0.5],
      scoreMapOffset: [10, 20],
    });
    const userMask = predMask.toUser(true);

    const labels = new Labels({
      labeledFrames: [
        new LabeledFrame({
          video,
          frameIdx: 0,
          instances: [inst],
          masks: [predMask, userMask],
        }),
      ],
      videos: [video],
      skeletons: [skel],
      tracks: [track],
    });

    const bytes = await saveAnalysisH5ToBytes(labels);
    const { file, close } = await openH5File(bytes);
    try {
      const dataDs = file.get("masks/data") as any;
      expect("value" in dataDs).toBe(true);
      expect(shapeOf(dataDs)).toEqual([2, 3, 4]);
      expect(dimsOf(dataDs)).toEqual(["mask", "height", "width"]);

      const smDs = file.get("masks/score_maps/data") as any;
      expect("value" in smDs).toBe(true);
      expect(shapeOf(smDs)).toEqual([1, 3, 4]);
    } finally {
      close();
    }

    const loaded = await loadAnalysisH5(bytes);
    const rMasks = loaded.labeledFrames[0].masks;
    expect(rMasks.length).toBe(2);
    const rPred = rMasks[0] as PredictedSegmentationMask;
    const rUser = rMasks[1] as UserSegmentationMask;
    expect(rPred).toBeInstanceOf(PredictedSegmentationMask);
    expect(rUser).toBeInstanceOf(UserSegmentationMask);
    expect(rPred.data).toEqual(pix0);
    expect(rPred.scale).toEqual([0.5, 0.5]);
    expect(rPred.offset).toEqual([10, 20]);
    expect(rPred.score).toBeCloseTo(0.93, 6);
    expect(rPred.instance).toBe(loaded.labeledFrames[0].instances[0]);
    expect(rPred.scoreMap).not.toBeNull();
    expectArraysClose(rPred.scoreMap!, sm0, 1e-5);
    expect(rPred.scoreMapScale).toEqual([0.5, 0.5]);
    expect(rPred.scoreMapOffset).toEqual([10, 20]);
    expect(rUser.fromPredicted).toBe(rPred);
  });

  it("round-trips mixed-size masks + mixed score_maps as groups (/masks/data/0, 1, ...)", async () => {
    const video = new Video({ filename: "video.mp4" });
    const m0 = SegmentationMask.fromArray(new Uint8Array([1, 0, 1, 0]), 2, 2, {
      name: "small",
    });
    const m1 = new PredictedSegmentationMask({
      rleCounts: encodeRle(new Uint8Array([0, 1, 1, 0, 1, 0]), 2, 3),
      height: 2,
      width: 3,
      score: 0.88,
      name: "wide",
      scoreMap: new Float32Array([0.1, 0.9, 0.8, 0.2, 0.7, 0.0]),
    });
    const m2 = new PredictedSegmentationMask({
      rleCounts: encodeRle(new Uint8Array(0), 0, 0),
      height: 0,
      width: 0,
      score: 0.5,
      name: "zero_sized",
    });

    const labels = new Labels({
      labeledFrames: [
        new LabeledFrame({ video, frameIdx: 0, masks: [m0, m1, m2] }),
      ],
      videos: [video],
    });

    const bytes = await saveAnalysisH5ToBytes(labels);
    const { file, close } = await openH5File(bytes);
    try {
      // Mixed/0-sized -> /masks/data is a Group with datasets "0", "1", "2".
      const dataGrp = file.get("masks/data") as any;
      expect("value" in dataGrp).toBe(false);
      expect(shapeOf(file.get("masks/data/0") as any)).toEqual([2, 2]);
      expect(shapeOf(file.get("masks/data/1") as any)).toEqual([2, 3]);
      expect(shapeOf(file.get("masks/data/2") as any)).toEqual([0, 0]);
    } finally {
      close();
    }

    const loaded = await loadAnalysisH5(bytes);
    const rMasks = loaded.labeledFrames[0].masks;
    expect(rMasks.length).toBe(3);
    expect(rMasks[0].height).toBe(2);
    expect(rMasks[0].width).toBe(2);
    expect(rMasks[0].data).toEqual(new Uint8Array([1, 0, 1, 0]));
    expect(rMasks[1].height).toBe(2);
    expect(rMasks[1].width).toBe(3);
    expect((rMasks[1] as PredictedSegmentationMask).scoreMap).not.toBeNull();
    expectArraysClose(
      (rMasks[1] as PredictedSegmentationMask).scoreMap!,
      [0.1, 0.9, 0.8, 0.2, 0.7, 0.0],
      1e-5,
    );
    expect(rMasks[2].height).toBe(0);
    expect(rMasks[2].width).toBe(0);
  });

  it("round-trips label_images (uniform & mixed), objects table, and score_maps", async () => {
    const skel = simpleSkeleton();
    const video = new Video({ filename: "video.mp4" });
    const t1 = new Track("cell1");
    const t2 = new Track("cell2");
    const inst = PredictedInstance.fromNumpy({
      pointsData: [
        [2, 2, 0.9],
        [3, 3, 0.9],
      ],
      skeleton: skel,
      score: 0.9,
      track: t1,
    });

    const objs0 = new Map<number, LabelImageObjectInfo>([
      [
        1,
        {
          track: t1,
          instance: inst,
          category: "cell",
          name: "c1",
          score: 0.95,
          trackingScore: 0.85,
        },
      ],
      [
        2,
        {
          track: t2,
          instance: null,
          category: "nucleus",
          name: "c2",
          score: 0.82,
          trackingScore: null,
        },
      ],
    ]);
    const li0 = new PredictedLabelImage({
      data: new Int32Array([0, 1, 1, 0, 2, 2]),
      height: 2,
      width: 3,
      objects: objs0,
      source: "cellpose",
      score: 0.91,
      scale: [0.5, 0.5],
      offset: [2, 4],
      scoreMap: new Float32Array([0.0, 0.9, 0.95, 0.1, 0.8, 0.85]),
      scoreMapScale: [0.5, 0.5],
      scoreMapOffset: [2, 4],
    });
    const li1 = new UserLabelImage({
      data: new Int32Array([1, 0, 0, 1, 0, 0]),
      height: 2,
      width: 3,
      objects: new Map([
        [
          1,
          {
            track: t1,
            instance: null,
            category: "cell",
            name: "u1",
          },
        ],
      ]),
      source: "manual",
    });

    // Uniform test
    const labelsUniform = new Labels({
      labeledFrames: [
        new LabeledFrame({
          video,
          frameIdx: 0,
          instances: [inst],
          labelImages: [li0],
        }),
        new LabeledFrame({ video, frameIdx: 1, labelImages: [li1] }),
      ],
      videos: [video],
      skeletons: [skel],
      tracks: [t1, t2],
    });

    const bytes = await saveAnalysisH5ToBytes(labelsUniform);
    const { file, close } = await openH5File(bytes);
    try {
      const ds = file.get("label_images/data") as any;
      expect("value" in ds).toBe(true);
      expect(shapeOf(ds)).toEqual([2, 2, 3]);
      expect(dimsOf(ds)).toEqual(["label_image", "height", "width"]);
    } finally {
      close();
    }

    const loaded = await loadAnalysisH5(bytes);
    const rLi0 = loaded.labeledFrames[0].labelImages[0] as PredictedLabelImage;
    const rLi1 = loaded.labeledFrames[1].labelImages[0] as UserLabelImage;
    expect(rLi0).toBeInstanceOf(PredictedLabelImage);
    expect(rLi1).toBeInstanceOf(UserLabelImage);
    expect(rLi0.data).toEqual(new Int32Array([0, 1, 1, 0, 2, 2]));
    expect(rLi0.score).toBeCloseTo(0.91, 6);
    expect(rLi0.scale).toEqual([0.5, 0.5]);
    expect(rLi0.offset).toEqual([2, 4]);
    expect(rLi0.objects.size).toBe(2);
    expect(rLi0.objects.get(1)?.track?.name).toBe("cell1");
    expect(rLi0.objects.get(1)?.instance).toBe(
      loaded.labeledFrames[0].instances[0],
    );
    expect(rLi0.objects.get(1)?.score).toBeCloseTo(0.95, 6);
    expect(rLi0.objects.get(1)?.trackingScore).toBeCloseTo(0.85, 6);
    expect(rLi0.objects.get(2)?.category).toBe("nucleus");
    expectArraysClose(rLi0.scoreMap!, [0.0, 0.9, 0.95, 0.1, 0.8, 0.85], 1e-5);
    expect(rLi1.objects.get(1)?.name).toBe("u1");

    // Mixed sizes test
    const liMixed = new UserLabelImage({
      data: new Int32Array([1, 1, 0, 0]),
      height: 2,
      width: 2,
    });
    const labelsMixed = new Labels({
      labeledFrames: [
        new LabeledFrame({ video, frameIdx: 0, labelImages: [li0, liMixed] }),
      ],
      videos: [video],
    });
    const bytesMixed = await saveAnalysisH5ToBytes(labelsMixed);
    const loadedMixed = await loadAnalysisH5(bytesMixed);
    expect(loadedMixed.labeledFrames[0].labelImages.length).toBe(2);
    expect(loadedMixed.labeledFrames[0].labelImages[1].width).toBe(2);
    expect(loadedMixed.labeledFrames[0].labelImages[1].data).toEqual(
      new Int32Array([1, 1, 0, 0]),
    );
  });
});

describe("Analysis HDF5 v3-bridge: pose-free projects", () => {
  it("writes & detects pose-free bbox/centroid/static-ROI/negative project without tracks/skeleton", async () => {
    const video = new Video({ filename: "detections_only.mp4" });
    const track = new Track("obj1");
    const box = new PredictedBoundingBox({
      x1: 10,
      y1: 20,
      x2: 50,
      y2: 60,
      score: 0.9,
      track,
      category: "rat",
    });
    const cent = new UserCentroid({ x: 30, y: 40, track, name: "mid" });
    const staticRoi = UserROI.fromXyxy(0, 0, 640, 480, {
      name: "box",
      video,
    });

    const labels = new Labels({
      labeledFrames: [
        new LabeledFrame({
          video,
          frameIdx: 2,
          bboxes: [box],
          centroids: [cent],
        }),
        new LabeledFrame({ video, frameIdx: 4, isNegative: true }),
      ],
      videos: [video],
      tracks: [track],
      rois: [staticRoi],
    });

    const bytes = await saveAnalysisH5ToBytes(labels);
    expect(await isAnalysisH5File(bytes)).toBe(true);

    const { file, close } = await openH5File(bytes);
    try {
      expect(file.get("tracks")).toBeNull();
      expect(file.get("track_occupancy")).toBeNull();
      expect(file.get("node_names")).toBeNull();
      expect(file.get("edge_names")).toBeNull();
      expect(file.get("edge_inds")).toBeNull();
      expect(rootAttrString(file as any, "format")).toBe("analysis");
      expect(file.get("track_names")).not.toBeNull();
    } finally {
      close();
    }

    const loaded = await loadAnalysisH5(bytes);
    expect(loaded.skeletons.length).toBe(0);
    expect(loaded.tracks.map((t) => t.name)).toEqual(["obj1"]);
    expect(loaded.labeledFrames.map((lf) => lf.frameIdx)).toEqual([2, 4]);
    expect(loaded.labeledFrames[0].bboxes[0].track?.name).toBe("obj1");
    expect(loaded.labeledFrames[0].centroids[0].x).toBe(30);
    expect(loaded.labeledFrames[1].isNegative).toBe(true);
    expect(loaded.staticRois.length).toBe(1);
    expect(loaded.staticRois[0].name).toBe("box");
  });

  it("handles static-ROI-only project with no labeled frames and no video", async () => {
    const roi = UserROI.fromXyxy(1, 2, 3, 4, { name: "only_roi" });
    const labels = new Labels({ rois: [roi] });
    const bytes = await saveAnalysisH5ToBytes(labels);
    expect(await isAnalysisH5File(bytes)).toBe(true);
    const loaded = await loadAnalysisH5(bytes);
    expect(loaded.labeledFrames.length).toBe(0);
    expect(loaded.staticRois.length).toBe(1);
    expect(loaded.staticRois[0].name).toBe("only_roi");
  });
});

describe("Analysis HDF5 v3-bridge: 3D / RecordingSession", () => {
  it("round-trips /cameras and 3D poses (matlab + standard + includeScores=false)", async () => {
    const skel = simpleSkeleton();
    const vid0 = new Video({ filename: "cam0.mp4" });
    const vid1 = new Video({ filename: "cam1.mp4" });
    const id0 = new Identity({ name: "animal_3d" });

    const cam0 = new Camera({
      name: "front",
      rvec: [0.1, 0.2, 0.3],
      tvec: [1, 2, 3],
      matrix: [
        [1000, 0, 320],
        [0, 1000, 240],
        [0, 0, 1],
      ],
      distortions: [0.01, -0.02, 0, 0, 0.001],
      size: [480, 640],
    });
    const cam1 = new Camera({
      name: "side",
      rvec: [0.4, 0.5, 0.6],
      tvec: [4, 5, 6],
      matrix: [
        [950, 0, 320],
        [0, 950, 240],
        [0, 0, 1],
      ],
      distortions: [0, 0, 0, 0, 0],
      size: [480, 640],
    });
    const camGroup = new CameraGroup({
      cameras: [cam0, cam1],
      metadata: { board: "charuco" },
    });
    const session = new RecordingSession({
      cameraGroup: camGroup,
      metadata: { rig: "arena_3d" },
    });
    session.addVideo(vid0, cam0);
    session.addVideo(vid1, cam1);

    const inst2d = PredictedInstance.fromNumpy({
      pointsData: [
        [100, 200, 0.9],
        [150, 250, 0.85],
      ],
      skeleton: skel,
      score: 0.95,
    });
    const lf0 = new LabeledFrame({
      video: vid0,
      frameIdx: 0,
      instances: [inst2d],
    });

    const pred3d = new PredictedInstance3D({
      points: [
        [1.5, 2.5, 3.5],
        [4.5, 5.5, 6.5],
      ],
      skeleton: skel,
      score: 0.94,
      pointScores: [0.96, 0.92],
    });
    const user3d = new Instance3D({
      points: [
        [7.0, 8.0, 9.0],
        [10.0, 11.0, 12.0],
      ],
      skeleton: skel,
    });

    session.frameGroupByFrameIdx.set(
      0,
      new FrameGroup({
        frameIdx: 0,
        instanceGroups: [
          new InstanceGroup({ instance3d: pred3d, score: 0.94, identity: id0 }),
          new InstanceGroup({ instance3d: user3d }),
        ],
        labeledFrameByCamera: new Map([[cam0, lf0]]),
      }),
    );

    const labels = new Labels({
      labeledFrames: [lf0],
      videos: [vid0, vid1],
      skeletons: [skel],
      identities: [id0],
      sessions: [session],
    });

    for (const preset of ["matlab", "standard"] as const) {
      const bytes = await saveAnalysisH5ToBytes(labels, { preset });
      const { file, close } = await openH5File(bytes);
      try {
        const t3d = file.get("tracks_3d") as any;
        expect(dimsOf(t3d)).toContain("xyz");
        const camGrp = file.get("cameras") as any;
        expect(Number(camGrp.attrs["camera_index"].value)).toBe(0);
      } finally {
        close();
      }

      const loaded = await loadAnalysisH5(bytes);
      expect(loaded.sessions.length).toBe(1);
      const rs = loaded.sessions[0];
      expect(rs.metadata).toEqual({ rig: "arena_3d" });
      expect(rs.cameraGroup.metadata).toEqual({ board: "charuco" });
      expect(rs.cameraGroup.cameras.length).toBe(2);
      expect(rs.cameraGroup.cameras[0].name).toBe("front");
      expect(rs.cameraGroup.cameras[0].size).toEqual([480, 640]);
      expectArraysClose(rs.cameraGroup.cameras[0].rvec, [0.1, 0.2, 0.3]);
      expectArraysClose(rs.cameraGroup.cameras[1].tvec, [4, 5, 6]);

      const fg = rs.frameGroupByFrameIdx.get(0);
      expect(fg).toBeDefined();
      expect(fg!.instanceGroups.length).toBe(2);
      const ig0 = fg!.instanceGroups[0];
      const ig1 = fg!.instanceGroups[1];
      expect(ig0.identity?.name).toBe("animal_3d");
      expect(ig0.instance3d).toBeInstanceOf(PredictedInstance3D);
      expect((ig0.instance3d as PredictedInstance3D).points).toEqual([
        [1.5, 2.5, 3.5],
        [4.5, 5.5, 6.5],
      ]);
      expect((ig0.instance3d as PredictedInstance3D).pointScores).toEqual([
        0.96, 0.92,
      ]);
      expect(ig0.instance3d?.score).toBeCloseTo(0.94, 6);
      expect(ig1.instance3d instanceof PredictedInstance3D).toBe(false);
      expect(ig1.instance3d?.points).toEqual([
        [7.0, 8.0, 9.0],
        [10.0, 11.0, 12.0],
      ]);
    }

    // includeScores=false omits 3D score arrays too
    const bytesNoScores = await saveAnalysisH5ToBytes(labels, {
      includeScores: false,
    });
    const { file, close } = await openH5File(bytesNoScores);
    try {
      expect(file.get("point_scores_3d")).toBeNull();
      expect(file.get("instance_scores_3d")).toBeNull();
    } finally {
      close();
    }
  });
});

describe("Analysis HDF5 v3-bridge: opt-in embeddings & resilience", () => {
  it("omits /embeddings by default and round-trips all 5 owner types when saveEmbeddingVectors=true", async () => {
    const skel = simpleSkeleton();
    const video = new Video({ filename: "video.mp4" });
    const track = new Track("a1");

    const inst = PredictedInstance.fromNumpy({
      pointsData: [
        [10, 20, 0.9],
        [30, 40, 0.8],
      ],
      skeleton: skel,
      score: 0.9,
      track,
    });
    inst.identityEmbedding = new Embedding([0.1, 0.2, 0.3]);
    inst.categoryEmbedding = new Embedding([1.0, 2.0]);

    const cent = new UserCentroid({ x: 5, y: 6 });
    cent.identityEmbedding = new Embedding([0.4, 0.5, 0.6]);

    const mask = SegmentationMask.fromArray(new Uint8Array([1, 0, 0, 1]), 2, 2);
    mask.identityEmbedding = new Embedding([0.7, 0.8, 0.9]);
    mask.categoryEmbedding = new Embedding([3.0, 4.0]);

    const box = new UserBoundingBox({ x1: 1, y1: 2, x2: 3, y2: 4 });
    box.identityEmbedding = new Embedding([1.1, 1.2, 1.3]);

    const roi = UserROI.fromXyxy(0, 0, 5, 5);
    roi.identityEmbedding = new Embedding([1.4, 1.5, 1.6]);
    roi.categoryEmbedding = new Embedding([5.0, 6.0]);

    const labels = new Labels({
      labeledFrames: [
        new LabeledFrame({
          video,
          frameIdx: 3,
          instances: [inst],
          centroids: [cent],
          masks: [mask],
          bboxes: [box],
          rois: [roi],
        }),
      ],
      videos: [video],
      skeletons: [skel],
      tracks: [track],
    });

    // Default: opt-in OFF -> no /embeddings group
    const bytesDefault = await saveAnalysisH5ToBytes(labels);
    {
      const { file, close } = await openH5File(bytesDefault);
      try {
        expect(file.get("embeddings")).toBeNull();
      } finally {
        close();
      }
    }

    // Opt-in ON -> all 5 owner types round-trip!
    const bytesEmb = await saveAnalysisH5ToBytes(labels, {
      saveEmbeddingVectors: true,
      allFrames: false,
    });
    const loaded = await loadAnalysisH5(bytesEmb);
    const lf = loaded.labeledFrames[0];
    expect(lf.frameIdx).toBe(3);
    expectArraysClose(
      lf.instances[0].identityEmbedding!.vector,
      [0.1, 0.2, 0.3],
    );
    expectArraysClose(lf.instances[0].categoryEmbedding!.vector, [1.0, 2.0]);
    expectArraysClose(
      lf.centroids[0].identityEmbedding!.vector,
      [0.4, 0.5, 0.6],
    );
    expect(lf.centroids[0].categoryEmbedding).toBeNull();
    expectArraysClose(lf.masks[0].identityEmbedding!.vector, [0.7, 0.8, 0.9]);
    expectArraysClose(lf.masks[0].categoryEmbedding!.vector, [3.0, 4.0]);
    expectArraysClose(lf.bboxes[0].identityEmbedding!.vector, [1.1, 1.2, 1.3]);
    expectArraysClose(lf.rois[0].identityEmbedding!.vector, [1.4, 1.5, 1.6]);
    expectArraysClose(lf.rois[0].categoryEmbedding!.vector, [5.0, 6.0]);
  });

  it("masks URL credentials in video_path, labels_path, provenance, and video_backend_metadata", async () => {
    const skel = simpleSkeleton();
    const video = new Video({
      filename: "https://alice:s3cr3t@example.com/video.mp4?token=abc123",
    });
    video.backendMetadata = {
      source_url: "https://bob:pw@example.com/raw.mp4?sig=xyz",
    };
    const inst = PredictedInstance.fromNumpy({
      pointsData: [
        [1, 2, 0.9],
        [3, 4, 0.9],
      ],
      skeleton: skel,
      score: 0.9,
    });
    const labels = new Labels({
      labeledFrames: [
        new LabeledFrame({ video, frameIdx: 0, instances: [inst] }),
      ],
      videos: [video],
      skeletons: [skel],
      provenance: { url: "https://user:secret@host.test/proj.slp" },
    });

    const bytes = await saveAnalysisH5ToBytes(labels, {
      labelsPath: "https://u:p@host.test/labels.slp",
    });
    const { file, close } = await openH5File(bytes);
    try {
      const vp = scalarString((file.get("video_path") as any).value);
      const lp = scalarString((file.get("labels_path") as any).value);
      const prov = scalarString((file.get("provenance") as any).value);
      const vbm = rootAttrString(file as any, "video_backend_metadata") ?? "";
      expect(vp).not.toContain("s3cr3t");
      expect(vp).not.toContain("abc123");
      expect(lp).not.toContain(":p@");
      expect(prov).not.toContain("secret");
      expect(vbm).not.toContain("pw");
      expect(vbm).not.toContain("xyz");
    } finally {
      close();
    }
  });

  it("ignores Python-written /events and /event_types groups cleanly on read", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "with_events.analysis.h5");
      await saveAnalysisH5(simpleLabels(), out);

      // Append /event_types and /events groups directly via h5wasm to mimic a Python file.
      const h5wasm = (await import("h5wasm/node")).default;
      await h5wasm.ready;
      const rw = new h5wasm.File(out, "a");
      try {
        rw.create_group("event_types");
        rw.create_dataset({ name: "event_types/name", data: ["grooming"] });
        rw.create_group("events");
        rw.create_dataset({
          name: "events/start_frame",
          data: new Int32Array([0]),
          shape: [1],
          dtype: "<i",
        });
        rw.create_dataset({
          name: "events/end_frame",
          data: new Int32Array([2]),
          shape: [1],
          dtype: "<i",
        });
        rw.create_dataset({
          name: "events/type_idx",
          data: new Int32Array([0]),
          shape: [1],
          dtype: "<i",
        });
      } finally {
        rw.close();
      }

      expect(await isAnalysisH5File(out)).toBe(true);
      const loaded = await loadAnalysisH5(out);
      expect(loaded.labeledFrames.length).toBe(3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to point_labeled when point_states is absent", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "point_labeled_only.analysis.h5");
      const h5wasm = (await import("h5wasm/node")).default;
      await h5wasm.ready;
      const f = new h5wasm.File(out, "w");
      try {
        // 1 frame, 1 track, 3 nodes: [visible, absent, unlabeled]
        f.create_dataset({
          name: "tracks",
          data: new Float64Array([
            10,
            20,
            Number.NaN,
            Number.NaN,
            Number.NaN,
            Number.NaN,
          ]),
          shape: [1, 1, 3, 2],
          dtype: "<d",
        });
        (f.get("tracks") as any).create_attribute(
          "dims",
          JSON.stringify(["frame", "track", "node", "xy"]),
        );
        f.create_dataset({
          name: "track_occupancy",
          data: new Uint8Array([1]),
          shape: [1, 1],
          dtype: "<B",
        });
        (f.get("track_occupancy") as any).create_attribute(
          "dims",
          JSON.stringify(["frame", "track"]),
        );
        f.create_dataset({
          name: "point_labeled",
          data: new Uint8Array([1, 1, 0]),
          shape: [1, 1, 3],
          dtype: "<B",
        });
        (f.get("point_labeled") as any).create_attribute(
          "dims",
          JSON.stringify(["frame", "track", "node"]),
        );
        f.create_dataset({ name: "node_names", data: ["a", "b", "c"] });
        f.create_dataset({ name: "track_names", data: ["t0"] });
        f.create_dataset({ name: "video_path", data: "v.mp4" });
        f.create_attribute("format", "analysis");
      } finally {
        f.close();
      }

      const loaded = await loadAnalysisH5(out);
      const inst = loaded.labeledFrames[0].instances[0];
      expect(inst instanceof PredictedInstance).toBe(true); // legacy fallback
      expect(inst.points[0].visible).toBe(true);
      expect(inst.points[0].labeled).toBe(true);
      expect(inst.points[1].visible).toBe(false);
      expect(inst.points[1].labeled).toBe(true); // ABSENT
      expect(inst.points[2].visible).toBe(false);
      expect(inst.points[2].labeled).toBe(false); // UNLABELED
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("saveAnalysisH5 on-disk forwards v3-bridge options cleanly", async () => {
    const tmp = mkTmp();
    try {
      const out = path.join(tmp, "disk_opts.analysis.h5");
      const labels = simpleLabels();
      labels.labeledFrames[1].instances[0].identityEmbedding = new Embedding([
        0.5, 0.25,
      ]);
      await saveAnalysisH5(labels, out, {
        preset: "standard",
        startFrame: 1,
        endFrame: 3,
        includeScores: false,
        includeOccluded: true,
        saveEmbeddingVectors: true,
      });
      const loaded = await loadAnalysisH5(out);
      expect(loaded.labeledFrames.map((lf) => lf.frameIdx)).toEqual([1, 2]);
      expectArraysClose(
        loaded.labeledFrames[0].instances[0].identityEmbedding!.vector,
        [0.5, 0.25],
      );
      const pred = loaded.labeledFrames[0].instances[0] as PredictedInstance;
      expect(Number.isNaN(pred.points[0].score)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
