/**
 * Labels.merge keeps annotation -> instance links.
 *
 * `_mapInstance` returns a NEW instance for every instance merged in from
 * `other`, so an annotation that came along with it (a predicted box linked to
 * its pose, a centroid, an ROI) must be pointed at that new instance. Without
 * it the annotation stays linked to `other`'s instance, which is not in the
 * merged frame, and a save writes the link as -1.
 */
import { describe, it, expect } from "../bun-test";
import { Instance, PredictedInstance } from "../../src/model/instance.js";
import { Skeleton } from "../../src/model/skeleton.js";
import { Video } from "../../src/model/video.js";
import { Labels } from "../../src/model/labels.js";
import { LabeledFrame } from "../../src/model/labeled-frame.js";
import { PredictedBoundingBox } from "../../src/model/bbox.js";
import { PredictedCentroid } from "../../src/model/centroid.js";

function prediction(skeleton: Skeleton, x: number): PredictedInstance {
  return PredictedInstance.fromNumpy({
    pointsData: [
      [x, x],
      [x + 5, x + 5],
    ],
    skeleton,
    score: 0.9,
  });
}

function predictionsFile(video: Video): {
  labels: Labels;
  poses: PredictedInstance[];
} {
  const skeleton = new Skeleton({ nodes: ["A", "B"] });
  const poses = [prediction(skeleton, 10), prediction(skeleton, 50)];
  const frame = new LabeledFrame({ video, frameIdx: 0, instances: [...poses] });
  for (const [i, pose] of poses.entries()) {
    const x = 10 + 40 * i;
    frame.bboxes.push(
      new PredictedBoundingBox({
        x1: x - 2,
        y1: x - 2,
        x2: x + 7,
        y2: x + 7,
        instance: pose,
        score: 0.8,
      }),
    );
    frame.centroids.push(
      new PredictedCentroid({
        x: x + 2.5,
        y: x + 2.5,
        instance: pose,
        score: 0.8,
      }),
    );
  }
  return {
    labels: new Labels({
      skeletons: [skeleton],
      videos: [video],
      labeledFrames: [frame],
    }),
    poses,
  };
}

describe("Labels.merge annotation instance links", () => {
  it("a new frame's boxes and centroids link to the merged poses", async () => {
    const video = new Video({ filename: "test.mp4", openBackend: false });
    const base = new Labels({
      skeletons: [new Skeleton({ nodes: ["A", "B"] })],
      videos: [video],
    });
    const { labels: other, poses } = predictionsFile(video);

    await base.merge(other);

    const lf = base.labeledFrames[0];
    expect(lf.instances).toHaveLength(2);
    for (const [i, box] of lf.bboxes.entries()) {
      expect(lf.instances).toContain(box.instance);
      expect(poses).not.toContain(box.instance);
      expect(box.instance).toBe(lf.instances[i]);
    }
    for (const [i, c] of lf.centroids.entries())
      expect(c.instance).toBe(lf.instances[i]);
  });

  it("boxes merged into an existing frame link to the merged poses", async () => {
    const video = new Video({ filename: "test.mp4", openBackend: false });
    const skeleton = new Skeleton({ nodes: ["A", "B"] });
    const user = Instance.fromNumpy({
      pointsData: [
        [100, 100],
        [105, 105],
      ],
      skeleton,
    });
    const base = new Labels({
      skeletons: [skeleton],
      videos: [video],
      labeledFrames: [
        new LabeledFrame({ video, frameIdx: 0, instances: [user] }),
      ],
    });
    const { labels: other } = predictionsFile(video);

    await base.merge(other, { frame: "keep_both" });

    const lf = base.labeledFrames[0];
    expect(lf.bboxes).toHaveLength(2);
    for (const box of lf.bboxes) {
      expect(lf.instances).toContain(box.instance);
      expect(box.instance).toBeInstanceOf(PredictedInstance);
    }
    // Each box keeps its own pose (the one whose points it surrounds).
    for (const box of lf.bboxes) {
      const [x, y] = [
        box.instance!.points[0].xy[0],
        box.instance!.points[0].xy[1],
      ];
      expect(x).toBeGreaterThan(box.x1);
      expect(y).toBeLessThan(box.y2);
    }
  });
});
