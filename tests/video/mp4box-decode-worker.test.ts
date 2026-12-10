import { describe, it, expect } from "../bun-test";
import { frameSnapshotStrategy } from "../../src/video/frame-snapshot";
import type { Mp4Sample } from "../../src/video/mp4-decode-core";
import { MP4_DECODE_WORKER_CODE } from "../../src/video/mp4box-decode-worker";
import { UA } from "./user-agents";

// The decode worker is an inline source string, so these tests run that string
// against stand-ins for the Worker globals it touches.

interface FakeFrame {
  timestamp: number;
  displayWidth: number;
  displayHeight: number;
  closed: boolean;
  close(): void;
}
/** What a fake bitmap remembers: how it was made and which frame it holds. */
interface FakeBitmap {
  via: "software-canvas" | "flushed-canvas" | "unflushed-canvas" | "bitmap";
  timestamp: number;
}
type OutMessage = {
  type: string;
  reqId?: number;
  frame?: number;
  bitmap?: FakeBitmap;
  aborted?: boolean;
};

const FRAME_US = 1000;

function makeSamples(count: number): Mp4Sample[] {
  const samples: Mp4Sample[] = [];
  for (let i = 0; i < count; i += 1) {
    samples.push({
      offset: i * 4,
      size: 4,
      timestamp: i * FRAME_US,
      duration: FRAME_US,
      isKeyframe: i === 0,
      cts: i,
      decodeIndex: i,
    });
  }
  return samples;
}

/**
 * Load the worker source. The fake decoder outputs one frame per chunk, in
 * order, when flushed, except the presentation indices in `drop`.
 */
function startWorker(opts: {
  userAgent: string;
  canvasContext?: boolean;
  /** Presentation indices the decoder silently drops (never outputs). */
  drop?: number[];
}) {
  const dropped = new Set((opts.drop ?? []).map((i) => i * FRAME_US));
  const messages: OutMessage[] = [];
  const waiters: Array<{ type: string; resolve: (m: OutMessage) => void }> = [];
  const drawnWhileClosed: number[] = [];
  const self = {
    navigator: { userAgent: opts.userAgent },
    onmessage: null as ((ev: { data: unknown }) => void) | null,
    postMessage(message: OutMessage) {
      messages.push(message);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].type === message.type) {
          waiters.splice(i, 1)[0].resolve(message);
        }
      }
    },
    close() {},
  };

  class FakeEncodedVideoChunk {
    timestamp: number;
    constructor(init: { timestamp: number }) {
      this.timestamp = init.timestamp;
    }
  }

  class FakeVideoDecoder {
    private pending: number[] = [];
    constructor(
      private callbacks: {
        output: (frame: FakeFrame) => void;
        error: (e: unknown) => void;
      },
    ) {}
    static isConfigSupported() {
      return Promise.resolve({ supported: true });
    }
    configure() {}
    decode(chunk: FakeEncodedVideoChunk) {
      this.pending.push(chunk.timestamp);
    }
    flush() {
      for (const timestamp of this.pending) {
        if (dropped.has(timestamp)) continue;
        this.callbacks.output({
          timestamp,
          displayWidth: 64,
          displayHeight: 48,
          closed: false,
          close() {
            this.closed = true;
          },
        });
      }
      this.pending = [];
      return Promise.resolve();
    }
    close() {}
  }

  class FakeOffscreenCanvas {
    private drawn: FakeFrame | null = null;
    private software = false;
    private flushed = false;
    constructor(
      public width: number,
      public height: number,
    ) {}
    getContext(kind: string, attrs?: { willReadFrequently?: boolean }) {
      if (opts.canvasContext === false || kind !== "2d") return null;
      this.software = !!attrs?.willReadFrequently;
      return {
        drawImage: (frame: FakeFrame) => {
          if (frame.closed) drawnWhileClosed.push(frame.timestamp);
          this.drawn = frame;
          this.flushed = false;
        },
        getImageData: () => {
          this.flushed = true;
          return { data: new Uint8ClampedArray(4) };
        },
      };
    }
    transferToImageBitmap(): FakeBitmap {
      if (!this.drawn) throw new Error("nothing drawn");
      const bitmap: FakeBitmap = {
        via: this.software
          ? "software-canvas"
          : this.flushed
            ? "flushed-canvas"
            : "unflushed-canvas",
        timestamp: this.drawn.timestamp,
      };
      this.drawn = null;
      return bitmap;
    }
  }

  const fakeCreateImageBitmap = (frame: FakeFrame): Promise<FakeBitmap> =>
    Promise.resolve({ via: "bitmap", timestamp: frame.timestamp });

  new Function(
    "self",
    "VideoDecoder",
    "EncodedVideoChunk",
    "createImageBitmap",
    "OffscreenCanvas",
    MP4_DECODE_WORKER_CODE,
  )(
    self,
    FakeVideoDecoder,
    FakeEncodedVideoChunk,
    fakeCreateImageBitmap,
    FakeOffscreenCanvas,
  );

  const send = (message: unknown) => self.onmessage?.({ data: message });
  const next = (type: string) =>
    new Promise<OutMessage>((resolve) => waiters.push({ type, resolve }));

  return { messages, drawnWhileClosed, send, next };
}

type TestWorker = ReturnType<typeof startWorker>;

/** Resolve to "timeout" if the promise has not settled within `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  return Promise.race([
    promise,
    new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), ms),
    ),
  ]);
}

async function initWorker(worker: TestWorker, count: number): Promise<void> {
  const ready = worker.next("ready");
  worker.send({
    type: "init",
    samples: makeSamples(count),
    config: { codec: "avc1.42E01E", codedWidth: 64, codedHeight: 48 },
    byteSource: {
      kind: "blob",
      blob: new Blob([new Uint8Array(count * 4)]),
      size: count * 4,
    },
  });
  await ready;
}

function sendDecode(worker: TestWorker, reqId: number, count: number): void {
  worker.send({
    type: "decode",
    reqId,
    start: 0,
    end: count - 1,
    target: 0,
    cacheStart: 0,
    cacheEnd: count - 1,
  });
}

/** Init the worker and decode frames [0, count); returns the bitmap messages. */
async function decodeAll(
  worker: TestWorker,
  count: number,
): Promise<OutMessage[]> {
  await initWorker(worker, count);
  const done = worker.next("decodeDone");
  sendDecode(worker, 1, count);
  await done;
  return worker.messages.filter((m) => m.type === "bitmap");
}

describe("mp4 decode worker frame snapshot", () => {
  // The worker's inline copy of the strategy must agree with frame-snapshot.ts.
  for (const [name, userAgent] of Object.entries(UA)) {
    it(`${name}: snapshots each frame under its own index with the engine's strategy`, async () => {
      const expected = frameSnapshotStrategy(userAgent, true);
      const worker = startWorker({ userAgent });
      const bitmaps = await decodeAll(worker, 20);

      expect(bitmaps.length).toBe(20);
      for (const m of bitmaps) {
        expect(m.bitmap?.via).toBe(expected);
        expect(m.bitmap?.timestamp).toBe((m.frame as number) * FRAME_US);
      }
      expect(worker.drawnWhileClosed).toEqual([]);
    });
  }

  it("falls back to createImageBitmap without a usable canvas", async () => {
    for (const userAgent of [UA.webkitGtk, UA.edgeWindows]) {
      const worker = startWorker({ userAgent, canvasContext: false });
      const bitmaps = await decodeAll(worker, 20);

      expect(bitmaps.length).toBe(20);
      for (const m of bitmaps) expect(m.bitmap?.via).toBe("bitmap");
    }
  });
});

describe("mp4 decode worker completion", () => {
  // Open-GOP HEVC: the leading pictures stored after a keyframe are dropped by
  // the decoder when decode starts at that keyframe, so fewer frames come out
  // than samples went in. The decode must still finish, or the worker's queue
  // (and every later seek) stalls.
  it("finishes a decode when the decoder drops frames, and takes the next one", async () => {
    const worker = startWorker({
      userAgent: UA.edgeWindows,
      drop: [1, 2, 3, 4],
    });
    await initWorker(worker, 20);

    const first = worker.next("decodeDone");
    sendDecode(worker, 1, 20);
    expect(await within(first, 1000)).toMatchObject({
      reqId: 1,
      aborted: false,
    });
    const frames = worker.messages
      .filter((m) => m.type === "bitmap")
      .map((m) => m.frame as number)
      .sort((a, b) => a - b);
    expect(frames).toEqual([
      0, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
    ]);

    const second = worker.next("decodeDone");
    sendDecode(worker, 2, 20);
    expect(await within(second, 1000)).toMatchObject({
      reqId: 2,
      aborted: false,
    });
  });
});
