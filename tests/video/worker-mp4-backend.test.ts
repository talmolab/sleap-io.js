import { describe, it, expect } from "../bun-test";
import {
  WorkerMp4BoxBackend,
  type WorkerLike,
} from "../../src/video/worker-mp4-backend";
import type {
  Mp4ParseResult,
  Mp4Sample,
} from "../../src/video/mp4-decode-core";
import type { ByteSourceDescriptor } from "../../src/video/mp4box-decode-worker";
import { FrameCacheBudget } from "../../src/video/frame-cache-budget";

/** A controllable stand-in for the decode Worker. */
class FakeWorker implements WorkerLike {
  posted: Array<Record<string, unknown>> = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  terminated = false;

  postMessage(message: unknown): void {
    this.posted.push(message as Record<string, unknown>);
  }
  terminate(): void {
    this.terminated = true;
  }
  /** Simulate a worker→main message. */
  emit(message: unknown): void {
    this.onmessage?.({ data: message });
  }
  lastOfType(type: string): Record<string, unknown> | undefined {
    for (let i = this.posted.length - 1; i >= 0; i -= 1) {
      if (this.posted[i].type === type) return this.posted[i];
    }
    return undefined;
  }
  countOfType(type: string): number {
    return this.posted.filter((m) => m.type === type).length;
  }
}

interface FakeBitmap {
  id: string;
  closed: boolean;
  close(): void;
}
function fakeBitmap(id: string): ImageBitmap {
  const b: FakeBitmap = {
    id,
    closed: false,
    close() {
      this.closed = true;
    },
  };
  return b as unknown as ImageBitmap;
}

function makeParseResult(count: number, kfStep = 30): Mp4ParseResult {
  const samples: Mp4Sample[] = [];
  const keyframeIndices: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const isKeyframe = i % kfStep === 0;
    if (isKeyframe) keyframeIndices.push(i);
    samples.push({
      offset: i * 10,
      size: 10,
      timestamp: i * 1000,
      duration: 1000,
      isKeyframe,
      cts: i,
      decodeIndex: i,
    });
  }
  return {
    samples,
    keyframeIndices,
    config: { codec: "avc1.42E01E", codedWidth: 64, codedHeight: 64 },
    shape: [count, 64, 64, 3],
    fps: 30,
    fileSize: count * 10,
  };
}

const BYTE_SOURCE: ByteSourceDescriptor = {
  kind: "tauri",
  url: "ipc://localhost/read_range",
  headers: { "Tauri-Invoke-Key": "k" },
  path: "/x.mp4",
  size: 1000,
};

const tick = () => new Promise((r) => setTimeout(r, 0));

function makeBackend(parseResult = makeParseResult(1000)) {
  const fake = new FakeWorker();
  const backend = new WorkerMp4BoxBackend({
    parseResult,
    byteSource: BYTE_SOURCE,
    filename: "x.mp4",
    createWorker: () => fake,
  });
  return { fake, backend };
}

async function makeReadyBackend(parseResult = makeParseResult(1000)) {
  const { fake, backend } = makeBackend(parseResult);
  fake.emit({ type: "ready" });
  await backend.ready;
  return { fake, backend };
}

describe("WorkerMp4BoxBackend init", () => {
  it("posts init and resolves ready on the worker's ready message", async () => {
    const { fake, backend } = makeBackend();
    expect(fake.posted[0].type).toBe("init");
    expect((fake.posted[0] as { byteSource: unknown }).byteSource).toEqual(
      BYTE_SOURCE,
    );
    fake.emit({ type: "ready" });
    await expect(backend.ready).resolves.toBeUndefined();
    expect(backend.shape).toEqual([1000, 64, 64, 3]);
    expect(backend.fps).toBe(30);
  });

  it("create() rejects (and cleans up) when the worker is unsupported", async () => {
    const fake = new FakeWorker();
    const p = WorkerMp4BoxBackend.create({
      parseResult: makeParseResult(10),
      byteSource: BYTE_SOURCE,
      filename: "x.mp4",
      createWorker: () => fake,
    });
    fake.emit({ type: "unsupported", reason: "no WebCodecs in worker" });
    await expect(p).rejects.toThrow(/unsupported/);
    expect(fake.terminated).toBe(true);
  });
});

describe("WorkerMp4BoxBackend getFrame", () => {
  it("cache miss → posts a decode with the planned range, resolves on target bitmap", async () => {
    const { fake, backend } = await makeReadyBackend();
    const gp = backend.getFrame(50);
    await tick();
    const decode = fake.lastOfType("decode");
    expect(decode).toMatchObject({
      type: "decode",
      target: 50,
      start: 30, // keyframe before 50
      end: 110, // min(50 + lookahead(60), 999)
      cacheStart: 40, // 50 - CACHE_WINDOW_BEHIND (issue #242)
      cacheEnd: 110,
    });
    const reqId = decode?.reqId as number;
    const bmp = fakeBitmap("f50");
    fake.emit({ type: "bitmap", reqId, frame: 50, bitmap: bmp });
    await expect(gp).resolves.toBe(bmp);
  });

  // Issue #242: frames shown to the caller must survive later seeks' windows,
  // so jumping back to an earlier target is a cache hit.
  it("revisiting earlier jump targets hits the cache", async () => {
    const { fake, backend } = await makeReadyBackend(
      makeParseResult(3000, 250),
    );
    const pool = [400, 900, 1500, 2100, 2700];
    for (const t of pool) {
      const gp = backend.getFrame(t);
      await tick();
      const decode = fake.lastOfType("decode") as Record<string, number>;
      // Simulate the worker sending every frame of the window it was asked for.
      for (let f = decode.cacheStart; f <= decode.cacheEnd; f += 1) {
        fake.emit({
          type: "bitmap",
          reqId: decode.reqId,
          frame: f,
          bitmap: fakeBitmap(`f${f}`),
        });
      }
      fake.emit({ type: "decodeDone", reqId: decode.reqId, aborted: false });
      await gp;
    }
    const before = fake.countOfType("decode");
    for (const t of pool) {
      const hit = await backend.getFrame(t);
      expect((hit as unknown as FakeBitmap).id).toBe(`f${t}`);
    }
    expect(fake.countOfType("decode")).toBe(before);
  });

  it("caches neighbor frames pushed during the same decode", async () => {
    const { fake, backend } = await makeReadyBackend();
    const gp = backend.getFrame(50);
    await tick();
    const reqId = fake.lastOfType("decode")?.reqId as number;
    fake.emit({ type: "bitmap", reqId, frame: 51, bitmap: fakeBitmap("f51") });
    fake.emit({ type: "bitmap", reqId, frame: 50, bitmap: fakeBitmap("f50") });
    await gp;
    // Frame 51 is now a cache hit — no new decode posted.
    const before = fake.countOfType("decode");
    const hit = await backend.getFrame(51);
    expect((hit as unknown as FakeBitmap).id).toBe("f51");
    expect(fake.countOfType("decode")).toBe(before);
  });

  it("resolves with the cached frame on decodeDone if the target never arrived", async () => {
    const { fake, backend } = await makeReadyBackend();
    const gp = backend.getFrame(50);
    await tick();
    const reqId = fake.lastOfType("decode")?.reqId as number;
    // decodeDone without a bitmap for 50 → resolves null (nothing cached).
    fake.emit({ type: "decodeDone", reqId, aborted: false });
    await expect(gp).resolves.toBeNull();
  });

  it("drop-stale: a newer demand aborts older in-flight demands + settles them", async () => {
    const { fake, backend } = await makeReadyBackend();
    const gp1 = backend.getFrame(50);
    await tick();
    const reqId1 = fake.lastOfType("decode")?.reqId as number;

    // A newer demand supersedes the first (fast-scrub case).
    const gp2 = backend.getFrame(500);
    await tick();

    // The stale request was aborted in the worker so its serial queue can't back up,
    const abort = fake.lastOfType("abort");
    expect(abort).toMatchObject({ type: "abort", reqId: reqId1 });
    // ...and its promise settled NOW (null — nothing cached) instead of hanging
    // until the worker eventually decodes a long-superseded frame.
    await expect(gp1).resolves.toBeNull();

    // The new demand gets its own decode and resolves normally.
    const decode = fake.lastOfType("decode");
    expect(decode?.target).toBe(500);
    expect(decode?.reqId).not.toBe(reqId1);
    const bmp = fakeBitmap("f500");
    fake.emit({
      type: "bitmap",
      reqId: decode?.reqId,
      frame: 500,
      bitmap: bmp,
    });
    await expect(gp2).resolves.toBe(bmp);
  });
});

describe("WorkerMp4BoxBackend pinned reads (embedding)", () => {
  it("a newer demand does not cancel a pinned read", async () => {
    const { fake, backend } = await makeReadyBackend();
    const pinned = backend.getFrame(50, { pinned: true });
    await tick();
    const pinnedReq = fake.lastOfType("decode")?.reqId as number;

    const ui = backend.getFrame(500); // e.g. the app showing another frame
    await tick();

    expect(
      fake.posted.some((m) => m.type === "abort" && m.reqId === pinnedReq),
    ).toBe(false);
    const bmp = fakeBitmap("f50");
    fake.emit({ type: "bitmap", reqId: pinnedReq, frame: 50, bitmap: bmp });
    await expect(pinned).resolves.toBe(bmp);

    const uiReq = fake.lastOfType("decode")?.reqId as number;
    const bmp500 = fakeBitmap("f500");
    fake.emit({ type: "bitmap", reqId: uiReq, frame: 500, bitmap: bmp500 });
    await expect(ui).resolves.toBe(bmp500);
  });

  it("a pinned read does not cancel an older demand either", async () => {
    const { fake, backend } = await makeReadyBackend();
    const ui = backend.getFrame(50);
    await tick();
    const uiReq = fake.lastOfType("decode")?.reqId as number;

    backend.getFrame(500, { pinned: true });
    await tick();

    expect(
      fake.posted.some((m) => m.type === "abort" && m.reqId === uiReq),
    ).toBe(false);
    const bmp = fakeBitmap("f50");
    fake.emit({ type: "bitmap", reqId: uiReq, frame: 50, bitmap: bmp });
    await expect(ui).resolves.toBe(bmp);
  });
});

describe("WorkerMp4BoxBackend abort", () => {
  it("posts abort and resolves when the caller's signal fires", async () => {
    const { fake, backend } = await makeReadyBackend();
    const controller = new AbortController();
    const gp = backend.getFrame(50, { signal: controller.signal });
    await tick();
    const reqId = fake.lastOfType("decode")?.reqId as number;
    controller.abort();
    const abort = fake.lastOfType("abort");
    expect(abort).toMatchObject({ type: "abort", reqId });
    await expect(gp).resolves.toBeNull();
  });

  it("never issues an already-aborted read", async () => {
    const { fake, backend } = await makeReadyBackend();
    const controller = new AbortController();
    controller.abort();
    const before = fake.countOfType("decode");
    const result = await backend.getFrame(50, { signal: controller.signal });
    expect(result).toBeNull();
    expect(fake.countOfType("decode")).toBe(before);
  });
});

describe("WorkerMp4BoxBackend decodeAhead", () => {
  it("posts a decode, caches pushed aheadFrames, and coalesces", async () => {
    const { fake, backend } = await makeReadyBackend();
    backend.decodeAhead(100);
    const decode = fake.lastOfType("decode");
    expect(decode).toMatchObject({ type: "decode", target: 100, start: 90 });
    const reqId = decode?.reqId as number;

    // Second call while in flight → coalesced (no new decode).
    backend.decodeAhead(100);
    expect(fake.countOfType("decode")).toBe(1);

    // Pushed frame gets cached; then decodeDone frees the ahead slot.
    fake.emit({
      type: "bitmap",
      reqId,
      frame: 105,
      bitmap: fakeBitmap("a105"),
    });
    fake.emit({ type: "decodeDone", reqId, aborted: false });

    const hit = await backend.getFrame(105);
    expect((hit as unknown as FakeBitmap).id).toBe("a105");

    // After the ahead completed, a new decodeAhead can post again.
    backend.decodeAhead(200);
    expect(fake.countOfType("decode")).toBeGreaterThan(1);
  });

  it("a demand getFrame preempts in-flight decode-ahead", async () => {
    const { fake, backend } = await makeReadyBackend();
    backend.decodeAhead(100);
    const aheadReqId = fake.lastOfType("decode")?.reqId as number;
    backend.getFrame(500);
    await tick();
    const abort = fake.lastOfType("abort");
    expect(abort).toMatchObject({ type: "abort", reqId: aheadReqId });
  });
});

describe("WorkerMp4BoxBackend nearestKeyframe", () => {
  it("answers synchronously from the keyframe table", async () => {
    const { backend } = await makeReadyBackend();
    expect(backend.nearestKeyframe(75)).toBe(60);
    expect(backend.nearestKeyframe(30)).toBe(30);
    expect(backend.nearestKeyframe(5)).toBe(0);
    expect(backend.nearestKeyframe(100000)).toBe(990); // clamped
  });
});

describe("WorkerMp4BoxBackend close", () => {
  it("terminates the worker, closes cached bitmaps, and resolves pending", async () => {
    const { fake, backend } = await makeReadyBackend();
    const gp = backend.getFrame(50);
    await tick();
    const reqId = fake.lastOfType("decode")?.reqId as number;
    const cached = fakeBitmap("c");
    fake.emit({ type: "bitmap", reqId, frame: 51, bitmap: cached });

    // Pending read for 50 hasn't resolved yet.
    const pending = backend.getFrame(52);
    await tick();

    backend.close();
    expect(fake.terminated).toBe(true);
    expect((cached as unknown as FakeBitmap).closed).toBe(true);
    await expect(gp).resolves.toBeNull();
    await expect(pending).resolves.toBeNull();
  });
});

// Issue #274: the main-thread parse keeps edit-list-hidden samples (decode
// references) and passes their count; the worker backend must index frames
// from the first SHOWN sample, like the main-thread backend.
describe("WorkerMp4BoxBackend edit-list hidden frames", () => {
  function hiddenParseResult(): Mp4ParseResult {
    const parse = makeParseResult(100);
    return { ...parse, shape: [98, 64, 64, 3], hiddenLeadingFrames: 2 };
  }

  it("maps public frame indices past the hidden samples", async () => {
    const { fake, backend } = await makeReadyBackend(hiddenParseResult());
    expect(backend.hiddenLeadingFrames).toBe(2);
    expect(backend.shape?.[0]).toBe(98);
    const times = (await backend.getFrameTimes()) ?? [];
    expect(times.length).toBe(98);
    expect(times[0]).toBe(0.002); // sample 2's timestamp (2000 µs)

    const gp = backend.getFrame(0);
    await tick();
    const decode = fake.lastOfType("decode");
    expect(decode).toMatchObject({ target: 2, start: 0 }); // samples index
    const bmp = fakeBitmap("s2");
    fake.emit({ type: "bitmap", reqId: decode?.reqId, frame: 2, bitmap: bmp });
    await expect(gp).resolves.toBe(bmp);

    expect(await backend.getFrame(98)).toBeNull();
    expect(await backend.getFrame(-1)).toBeNull();
  });

  it("reports keyframes in public indices", async () => {
    const { backend } = await makeReadyBackend(hiddenParseResult());
    // Keyframes every 30 samples: sample 30 → public 28; sample 0 is hidden.
    expect(backend.nearestKeyframe(40)).toBe(28);
    expect(backend.nearestKeyframe(10)).toBe(0);
  });
});

describe("WorkerMp4BoxBackend clearCache (#311)", () => {
  it("closes cached bitmaps and decodes again on the next read", async () => {
    const { fake, backend } = await makeReadyBackend();
    const gp = backend.getFrame(50);
    await tick();
    const reqId = fake.lastOfType("decode")?.reqId as number;
    const f50 = fakeBitmap("f50");
    const f51 = fakeBitmap("f51");
    fake.emit({ type: "bitmap", reqId, frame: 50, bitmap: f50 });
    fake.emit({ type: "bitmap", reqId, frame: 51, bitmap: f51 });
    fake.emit({ type: "decodeDone", reqId, aborted: false });
    await gp;

    backend.clearCache();
    expect((f50 as unknown as FakeBitmap).closed).toBe(true);
    expect((f51 as unknown as FakeBitmap).closed).toBe(true);
    expect(fake.terminated).toBe(false);

    const before = fake.countOfType("decode");
    const again = backend.getFrame(51);
    await tick();
    expect(fake.countOfType("decode")).toBe(before + 1);
    const req2 = fake.lastOfType("decode")?.reqId as number;
    const g51 = fakeBitmap("g51");
    fake.emit({ type: "bitmap", reqId: req2, frame: 51, bitmap: g51 });
    await expect(again).resolves.toBe(g51);
  });

  it("a read whose bitmap a clear closed before it returned reads it again", async () => {
    const { fake, backend } = await makeReadyBackend();
    const gp = backend.getFrame(50);
    await tick();
    const reqId = fake.lastOfType("decode")?.reqId as number;
    const first = fakeBitmap("first");
    fake.emit({ type: "bitmap", reqId, frame: 50, bitmap: first });
    // The pending read is settled with `first`, but the caller has not got it
    // yet: a clear now closes it.
    backend.clearCache();
    expect((first as unknown as FakeBitmap).closed).toBe(true);
    await tick();
    const retry = fake.lastOfType("decode") as Record<string, number>;
    expect(retry.reqId).not.toBe(reqId);
    expect(retry.target).toBe(50);
    const second = fakeBitmap("second");
    fake.emit({
      type: "bitmap",
      reqId: retry.reqId,
      frame: 50,
      bitmap: second,
    });
    const frame = await gp;
    expect(frame).toBe(second);
    expect((second as unknown as FakeBitmap).closed).toBe(false);
  });

  it("bitmaps arriving after a clear are cached, and the pending read gets its frame", async () => {
    const { fake, backend } = await makeReadyBackend();
    const gp = backend.getFrame(50);
    await tick();
    const reqId = fake.lastOfType("decode")?.reqId as number;
    backend.clearCache();
    const f50 = fakeBitmap("f50");
    const f51 = fakeBitmap("f51");
    fake.emit({ type: "bitmap", reqId, frame: 50, bitmap: f50 });
    fake.emit({ type: "bitmap", reqId, frame: 51, bitmap: f51 });
    fake.emit({ type: "decodeDone", reqId, aborted: false });
    await expect(gp).resolves.toBe(f50);
    expect((f51 as unknown as FakeBitmap).closed).toBe(false);
    // Cached, not leaked: the next clear closes it.
    backend.clearCache();
    expect((f51 as unknown as FakeBitmap).closed).toBe(true);
  });

  it("a superseded read is not re-issued after a clear", async () => {
    const { fake, backend } = await makeReadyBackend();
    const gp1 = backend.getFrame(50);
    await tick();
    const req1 = fake.lastOfType("decode")?.reqId as number;
    const f50 = fakeBitmap("f50");
    fake.emit({ type: "bitmap", reqId: req1, frame: 50, bitmap: f50 });
    backend.clearCache();
    const gp2 = backend.getFrame(500);
    await tick();
    // Only the newer read is decoded; the old one resolves null instead of
    // stealing the worker from it.
    expect(fake.lastOfType("decode")?.target).toBe(500);
    await expect(gp1).resolves.toBeNull();
    const req2 = fake.lastOfType("decode")?.reqId as number;
    const f500 = fakeBitmap("f500");
    fake.emit({ type: "bitmap", reqId: req2, frame: 500, bitmap: f500 });
    await expect(gp2).resolves.toBe(f500);
  });

  it("aborts decode-ahead in flight", async () => {
    const { fake, backend } = await makeReadyBackend();
    backend.decodeAhead(10);
    const aheadReq = fake.lastOfType("decode")?.reqId as number;
    backend.clearCache();
    expect(fake.lastOfType("abort")).toMatchObject({ reqId: aheadReq });
  });
});

describe("WorkerMp4BoxBackend setCacheOptions (#311)", () => {
  it("shrinking evicts speculative frames before viewed ones, at once", async () => {
    const { fake, backend } = await makeReadyBackend();
    const gp = backend.getFrame(50);
    await tick();
    const reqId = fake.lastOfType("decode")?.reqId as number;
    const bitmaps = new Map<number, ImageBitmap>();
    for (let f = 40; f <= 60; f += 1) {
      bitmaps.set(f, fakeBitmap(`f${f}`));
      fake.emit({ type: "bitmap", reqId, frame: f, bitmap: bitmaps.get(f) });
    }
    fake.emit({ type: "decodeDone", reqId, aborted: false });
    await gp; // frame 50 is now viewed
    backend.setCacheOptions({ cacheSize: 4 });
    const cache = (backend as unknown as { cache: Map<number, unknown> }).cache;
    expect(cache.size).toBe(4);
    expect(cache.has(50)).toBe(true);
    const closed = [...bitmaps.values()].filter(
      (b) => (b as unknown as FakeBitmap).closed,
    );
    expect(closed).toHaveLength(17);
  });

  it("new cacheSize and lookahead apply to the next decode", async () => {
    const { fake, backend } = await makeReadyBackend();
    backend.setCacheOptions({ cacheSize: 8, lookahead: 5 });
    backend.getFrame(50);
    await tick();
    expect(fake.lastOfType("decode")).toMatchObject({
      start: 30,
      end: 55,
      cacheEnd: 55,
    });
  });

  it("rejects a negative or non-finite size", async () => {
    const { backend } = await makeReadyBackend();
    expect(() => backend.setCacheOptions({ cacheSize: -1 })).toThrow(
      RangeError,
    );
    expect(() => backend.setCacheOptions({ lookahead: Number.NaN })).toThrow(
      RangeError,
    );
  });
});

describe("WorkerMp4BoxBackend in a FrameCacheBudget (#311)", () => {
  // Fake bitmaps report no size: 64x64 from the parse result, 4 bytes/pixel.
  const FRAME = 64 * 64 * 4;

  async function sharedPair(maxBytes: number) {
    const budget = new FrameCacheBudget(maxBytes);
    const make = async () => {
      const fake = new FakeWorker();
      const backend = new WorkerMp4BoxBackend({
        parseResult: makeParseResult(1000),
        byteSource: BYTE_SOURCE,
        filename: "x.mp4",
        createWorker: () => fake,
        cacheBudget: budget,
      });
      fake.emit({ type: "ready" });
      await backend.ready;
      return { fake, backend };
    };
    return { budget, a: await make(), b: await make() };
  }

  /** Read `target`, the worker sending frames `from..to`. */
  async function read(
    { fake, backend }: { fake: FakeWorker; backend: WorkerMp4BoxBackend },
    target: number,
    from: number,
    to: number,
    tag: string,
  ) {
    const gp = backend.getFrame(target);
    await tick();
    const reqId = fake.lastOfType("decode")?.reqId as number;
    const sent = new Map<number, ImageBitmap>();
    for (let f = from; f <= to; f += 1) {
      sent.set(f, fakeBitmap(`${tag}${f}`));
      fake.emit({ type: "bitmap", reqId, frame: f, bitmap: sent.get(f) });
    }
    fake.emit({ type: "decodeDone", reqId, aborted: false });
    return { frame: await gp, sent };
  }

  const cacheOf = (backend: WorkerMp4BoxBackend) =>
    (backend as unknown as { cache: Map<number, ImageBitmap> }).cache;

  it("evicts the other video, sparing the frame it returned last", async () => {
    const { budget, a, b } = await sharedPair(8 * FRAME);
    const ra = await read(a, 50, 48, 53, "a");
    expect(budget.totalBytes).toBe(6 * FRAME);
    const rb = await read(b, 10, 10, 14, "b");
    // b added 5 frames: a (least recent) gave up 3, never frame 50.
    expect(budget.totalBytes).toBe(8 * FRAME);
    expect(cacheOf(b.backend).size).toBe(5);
    expect([...cacheOf(a.backend).keys()].sort()).toContain(50);
    expect(cacheOf(a.backend).size).toBe(3);
    expect((ra.frame as unknown as FakeBitmap).closed).toBe(false);
    expect((rb.frame as unknown as FakeBitmap).closed).toBe(false);
    // Evicted frames were closed, kept ones not.
    for (const [f, bmp] of ra.sent) {
      expect((bmp as unknown as FakeBitmap).closed).toBe(
        !cacheOf(a.backend).has(f),
      );
    }

    // When nothing else is left, a keeps the frame it returned last.
    await read(b, 400, 400, 409, "b");
    expect([...cacheOf(a.backend).keys()]).toEqual([50]);
    expect(budget.totalBytes).toBe(
      (cacheOf(a.backend).size + cacheOf(b.backend).size) * FRAME,
    );
  });

  it("a frame evicted before its read returned is read again", async () => {
    const { a, b } = await sharedPair(2 * FRAME);
    const gp = a.backend.getFrame(50);
    await tick();
    const reqId = a.fake.lastOfType("decode")?.reqId as number;
    b.backend.getFrame(10); // b is now the most recently used
    await tick();
    const bReq = b.fake.lastOfType("decode")?.reqId as number;
    // a's frame arrives and, before a's caller gets it, b's frames fill the
    // budget: a's frame (not yet returned, so not spared) is evicted.
    const first = fakeBitmap("first");
    a.fake.emit({ type: "bitmap", reqId, frame: 50, bitmap: first });
    for (let f = 10; f <= 11; f += 1) {
      const bitmap = fakeBitmap(`b${f}`);
      b.fake.emit({ type: "bitmap", reqId: bReq, frame: f, bitmap });
    }
    expect((first as unknown as FakeBitmap).closed).toBe(true);
    await tick();
    const retry = a.fake.lastOfType("decode") as Record<string, number>;
    expect(retry.reqId).not.toBe(reqId);
    expect(retry.target).toBe(50);
    const second = fakeBitmap("second");
    a.fake.emit({
      type: "bitmap",
      reqId: retry.reqId,
      frame: 50,
      bitmap: second,
    });
    expect(await gp).toBe(second);
  });

  it("close() and clearCache() give the bytes back", async () => {
    const { budget, a, b } = await sharedPair(100 * FRAME);
    await read(a, 50, 48, 53, "a");
    await read(b, 10, 10, 14, "b");
    a.backend.clearCache();
    expect(budget.totalBytes).toBe(5 * FRAME);
    b.backend.close();
    expect(budget.totalBytes).toBe(0);
    expect(budget.memberCount).toBe(1);
  });
});
