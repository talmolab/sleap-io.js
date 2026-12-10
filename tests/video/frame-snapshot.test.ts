import { afterEach, describe, it, expect } from "../bun-test";
import {
  createFrameSnapshotter,
  frameSnapshotStrategy,
} from "../../src/video/frame-snapshot";
import { UA } from "./user-agents";

describe("frameSnapshotStrategy", () => {
  it("Chromium flushes a canvas, on the main thread and in a worker", () => {
    for (const ua of [
      UA.chromeLinux,
      UA.edgeWindows,
      UA.chromeMac,
      UA.chromeAndroid,
    ]) {
      expect(frameSnapshotStrategy(ua, false)).toBe("flushed-canvas");
      expect(frameSnapshotStrategy(ua, true)).toBe("flushed-canvas");
    }
  });

  it("WebKitGTK uses a software canvas in a worker only", () => {
    expect(frameSnapshotStrategy(UA.webkitGtk, true)).toBe("software-canvas");
    expect(frameSnapshotStrategy(UA.webkitGtk, false)).toBe("bitmap");
  });

  it("other engines keep createImageBitmap", () => {
    for (const ua of [UA.safariMac, UA.chromeIos, UA.firefoxLinux, "", null]) {
      expect(frameSnapshotStrategy(ua, false)).toBe("bitmap");
      expect(frameSnapshotStrategy(ua, true)).toBe("bitmap");
    }
    expect(frameSnapshotStrategy(undefined, true)).toBe("bitmap");
  });
});

describe("createFrameSnapshotter", () => {
  const original = {
    OffscreenCanvas: (globalThis as any).OffscreenCanvas,
    createImageBitmap: (globalThis as any).createImageBitmap,
  };
  afterEach(() => {
    (globalThis as any).OffscreenCanvas = original.OffscreenCanvas;
    (globalThis as any).createImageBitmap = original.createImageBitmap;
  });

  /** Canvas + createImageBitmap stand-ins that log what was done, in order. */
  function install(opts: { context?: boolean } = {}) {
    const log: string[] = [];
    const sizes: string[] = [];
    class FakeCanvas {
      constructor(
        public width: number,
        public height: number,
      ) {
        log.push("new-canvas");
      }
      getContext(_kind: string, attrs?: { willReadFrequently?: boolean }) {
        if (opts.context === false) return null;
        log.push(attrs?.willReadFrequently ? "context:software" : "context");
        return {
          drawImage: (frame: { id: string }) => {
            log.push(`draw:${frame.id}`);
            sizes.push(`${this.width}x${this.height}`);
          },
          getImageData: () => {
            log.push("flush");
            return { data: new Uint8ClampedArray(4) };
          },
        };
      }
      transferToImageBitmap() {
        log.push("transfer");
        return { from: "canvas" };
      }
    }
    (globalThis as any).OffscreenCanvas = FakeCanvas;
    (globalThis as any).createImageBitmap = async (frame: { id: string }) => {
      log.push(`bitmap:${frame.id}`);
      return { from: "bitmap" };
    };
    return { log, sizes };
  }
  const frame = (id: string, w = 64, h = 48) =>
    ({ id, displayWidth: w, displayHeight: h }) as unknown as VideoFrame;

  it("flushed-canvas: draws, forces the draw, then snapshots; reuses the canvas", async () => {
    const { log } = install();
    const snapshot = createFrameSnapshotter("flushed-canvas");
    expect(await snapshot(frame("a"))).toEqual({ from: "canvas" } as any);
    await snapshot(frame("b"));
    expect(log).toEqual([
      "new-canvas",
      "context",
      "draw:a",
      "flush",
      "transfer",
      "draw:b",
      "flush",
      "transfer",
    ]);
  });

  it("software-canvas: asks for a readback context and needs no flush", async () => {
    const { log } = install();
    const snapshot = createFrameSnapshotter("software-canvas");
    await snapshot(frame("a"));
    expect(log).toEqual([
      "new-canvas",
      "context:software",
      "draw:a",
      "transfer",
    ]);
  });

  it("resizes the canvas when the frame size changes", async () => {
    const { sizes } = install();
    const snapshot = createFrameSnapshotter("flushed-canvas");
    await snapshot(frame("a", 64, 48));
    await snapshot(frame("b", 32, 24));
    expect(sizes).toEqual(["64x48", "32x24"]);
  });

  it("bitmap: uses createImageBitmap and no canvas", async () => {
    const { log } = install();
    const snapshot = createFrameSnapshotter("bitmap");
    expect(await snapshot(frame("a"))).toEqual({ from: "bitmap" } as any);
    expect(log).toEqual(["bitmap:a"]);
  });

  it("falls back to createImageBitmap for good when the canvas is unusable", async () => {
    const { log } = install({ context: false });
    const snapshot = createFrameSnapshotter("flushed-canvas");
    expect(await snapshot(frame("a"))).toEqual({ from: "bitmap" } as any);
    await snapshot(frame("b"));
    expect(log).toEqual(["new-canvas", "bitmap:a", "bitmap:b"]);
  });

  it("falls back when there is no OffscreenCanvas", async () => {
    const { log } = install();
    (globalThis as any).OffscreenCanvas = undefined;
    const snapshot = createFrameSnapshotter("software-canvas");
    await snapshot(frame("a"));
    expect(log).toEqual(["bitmap:a"]);
  });
});
