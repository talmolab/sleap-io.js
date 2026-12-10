import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";

type GlobalSnapshot = {
  window?: typeof globalThis.window;
  document?: typeof globalThis.document;
  fetch?: typeof globalThis.fetch;
  MP4Box?: any;
  DataStream?: any;
  VideoDecoder?: typeof globalThis.VideoDecoder;
  EncodedVideoChunk?: typeof globalThis.EncodedVideoChunk;
  createImageBitmap?: any;
};

const sampleInfo = [
  { offset: 0, size: 1, cts: 0, duration: 1000, is_sync: true },
  { offset: 1, size: 1, cts: 2000, duration: 1000, is_sync: false },
  { offset: 2, size: 1, cts: 1000, duration: 1000, is_sync: false },
];

function createMp4BoxMock() {
  return {
    createFile() {
      const file: any = {
        _ready: false,
        onReady: null,
        onError: null,
        appendBuffer(buffer: ArrayBuffer) {
          if (!file._ready) {
            file._ready = true;
            file.onReady?.({
              videoTracks: [
                {
                  id: 1,
                  codec: "avc1.42E01E",
                  video: { width: 1024, height: 1024 },
                  duration: 3000,
                  timescale: 1000,
                },
              ],
            });
          }
          const start = (buffer as any).fileStart ?? 0;
          return start + buffer.byteLength;
        },
        getTrackSamplesInfo() {
          return sampleInfo;
        },
        getTrackById() {
          return {
            mdia: {
              minf: {
                stbl: {
                  stsd: {
                    entries: [],
                  },
                },
              },
            },
          };
        },
      };
      return file;
    },
  };
}

// Build N synthetic samples with a keyframe every `gop` frames (matches the
// short-GOP scrub proxy). cts increases with index so sorted order == index
// order, keeping decodeIndex == frame index for straightforward assertions.
function makeSamples(n: number, gop = 15) {
  return Array.from({ length: n }, (_, i) => ({
    offset: i,
    size: 1,
    cts: i * 1000,
    duration: 1000,
    is_sync: i % gop === 0,
  }));
}

// Like createMp4BoxMock but with a caller-supplied sample table, so decode-ahead
// tests can exercise a video long enough to have a real "runway" ahead.
function createMp4BoxMockWithSamples(samples: ReturnType<typeof makeSamples>) {
  return {
    createFile() {
      const file: any = {
        _ready: false,
        onReady: null,
        onError: null,
        appendBuffer(buffer: ArrayBuffer) {
          if (!file._ready) {
            file._ready = true;
            file.onReady?.({
              videoTracks: [
                {
                  id: 1,
                  codec: "avc1.42E01E",
                  video: { width: 1024, height: 1024 },
                  duration: samples.length * 1000,
                  timescale: 1000,
                },
              ],
            });
          }
          const start = (buffer as any).fileStart ?? 0;
          return start + buffer.byteLength;
        },
        getTrackSamplesInfo() {
          return samples;
        },
        getTrackById() {
          return {
            mdia: { minf: { stbl: { stsd: { entries: [] } } } },
          };
        },
      };
      return file;
    },
  };
}

function createFetchMock(supportsRange = true) {
  return vi.fn(
    async (
      _url: string,
      options?: { method?: string; headers?: Record<string, string> },
    ) => {
      if (options?.headers?.Range) {
        if (supportsRange) {
          return {
            ok: true,
            status: 206,
            headers: {
              get(name: string) {
                return name.toLowerCase() === "content-range"
                  ? "bytes 0-0/1024"
                  : null;
              },
            },
            arrayBuffer: async () => new ArrayBuffer(1),
          } as any;
        }
        return {
          ok: true,
          status: 200,
          headers: {
            get() {
              return null;
            },
          },
          blob: async () => new Blob([new Uint8Array(16)]),
        } as any;
      }
      return {
        ok: true,
        blob: async () => new Blob([new Uint8Array(16)]),
      } as any;
    },
  );
}

describe("Mp4BoxVideoBackend", () => {
  const globals: GlobalSnapshot = {};

  beforeEach(() => {
    globals.window = globalThis.window;
    globals.document = globalThis.document;
    globals.fetch = globalThis.fetch;
    globals.MP4Box = (globalThis as any).MP4Box;
    globals.DataStream = (globalThis as any).DataStream;
    globals.VideoDecoder = globalThis.VideoDecoder;
    globals.EncodedVideoChunk = globalThis.EncodedVideoChunk;
    globals.createImageBitmap = (globalThis as any).createImageBitmap;

    (globalThis as any).window = globalThis;
    (globalThis as any).document = {
      createElement: vi.fn(() => ({})),
      head: { appendChild: vi.fn() },
    };

    class FakeVideoDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }

      private outputCb: ((frame: any) => void) | null = null;

      constructor(options: any) {
        this.outputCb = options?.output ?? null;
      }
      configure() {}
      decode(chunk: any) {
        if (this.outputCb) {
          const frame = { timestamp: chunk?.timestamp ?? 0, close() {} };
          this.outputCb(frame);
        }
      }
      flush() {
        return Promise.resolve();
      }
      close() {}
    }

    class FakeEncodedVideoChunk {
      timestamp: number;
      constructor(init: any) {
        this.timestamp = init?.timestamp ?? 0;
      }
    }

    globalThis.VideoDecoder = FakeVideoDecoder as any;
    globalThis.EncodedVideoChunk = FakeEncodedVideoChunk as any;
    (globalThis as any).createImageBitmap = async () => ({ close() {} });

    (globalThis as any).MP4Box = createMp4BoxMock();
    (globalThis as any).DataStream = undefined;
    globalThis.fetch = createFetchMock() as any;
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.window = globals.window as any;
    globalThis.document = globals.document as any;
    globalThis.fetch = globals.fetch as any;
    (globalThis as any).MP4Box = globals.MP4Box;
    (globalThis as any).DataStream = globals.DataStream;
    globalThis.VideoDecoder = globals.VideoDecoder as any;
    globalThis.EncodedVideoChunk = globals.EncodedVideoChunk as any;
    (globalThis as any).createImageBitmap = globals.createImageBitmap;
    vi.restoreAllMocks();
  });

  it("returns frame times sorted by CTS", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend("https://example.com/video.mp4");
    const times = await backend.getFrameTimes();
    expect(times).toEqual([0, 1, 2]);
    expect(backend.shape?.[0]).toBe(3);
    backend.close();
  });

  it("selects mp4box backend for mp4 files", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const { createVideoBackend } = await import("../../src/video/factory.js");
    const backend = await createVideoBackend("https://example.com/video.mp4");
    expect(backend).toBeInstanceOf(Mp4BoxVideoBackend);
    if (backend instanceof Mp4BoxVideoBackend) {
      await backend.getFrameTimes();
      backend.close();
    }
  });

  it("accepts a Blob source without calling fetch", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const blob = new Blob([new Uint8Array(16)]);
    const backend = new Mp4BoxVideoBackend(blob);
    const times = await backend.getFrameTimes();
    expect(times).toEqual([0, 1, 2]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    backend.close();
  });

  it("accepts a File source without calling fetch", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const file = new File([new Uint8Array(16)], "test.mp4", {
      type: "video/mp4",
    });
    const backend = new Mp4BoxVideoBackend(file);
    const times = await backend.getFrameTimes();
    expect(times).toEqual([0, 1, 2]);
    expect(backend.filename).toBe("test.mp4");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    backend.close();
  });

  it("falls back to blob when range requests are not supported", async () => {
    globalThis.fetch = createFetchMock(false) as any;
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend("https://example.com/video.mp4");
    const times = await backend.getFrameTimes();
    expect(times).toEqual([0, 1, 2]);
    backend.close();
  });

  it("does not send HEAD requests", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend("https://example.com/video.mp4");
    await backend.getFrameTimes();
    const calls = (globalThis.fetch as any).mock.calls;
    const headCalls = calls.filter((c: any) => c[1]?.method === "HEAD");
    expect(headCalls).toHaveLength(0);
    backend.close();
  });

  it("cache hit returns immediately without decoding", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend("https://example.com/video.mp4");
    await backend.getFrameTimes();

    const mockBitmap = { close: vi.fn() } as any;
    (backend as any).cache.set(1, mockBitmap);

    const result = await backend.getFrame(1);
    expect(result).toBe(mockBitmap);
    backend.close();
  });

  it("concurrent getFrame calls all resolve without hanging", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const blob = new Blob([new Uint8Array(16)]);
    const backend = new Mp4BoxVideoBackend(blob);
    const results = await Promise.all([
      backend.getFrame(0),
      backend.getFrame(1),
      backend.getFrame(2),
    ]);
    expect(results).toHaveLength(3);
    backend.close();
  });

  it("rapid sequential calls only decode the latest frame", async () => {
    let decodeRangeCallCount = 0;
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const blob = new Blob([new Uint8Array(16)]);
    const backend = new Mp4BoxVideoBackend(blob);
    await backend.getFrameTimes();

    const originalDecodeRange = (backend as any).decodeRange.bind(backend);
    (backend as any).decodeRange = async (...args: any[]) => {
      decodeRangeCallCount++;
      return originalDecodeRange(...args);
    };

    const p1 = backend.getFrame(0);
    const p2 = backend.getFrame(1);
    const p3 = backend.getFrame(2);

    await Promise.all([p1, p2, p3]);

    expect(decodeRangeCallCount).toBe(1);
    backend.close();
  });

  it("AbortSignal cancels decode before it starts", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const blob = new Blob([new Uint8Array(16)]);
    const backend = new Mp4BoxVideoBackend(blob);
    const controller = new AbortController();
    controller.abort();
    const result = await backend.getFrame(0, { signal: controller.signal });
    expect(result).toBeNull();
    backend.close();
  });

  it("returns null for out-of-range frame indices", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const blob = new Blob([new Uint8Array(16)]);
    const backend = new Mp4BoxVideoBackend(blob);
    expect(await backend.getFrame(-1)).toBeNull();
    expect(await backend.getFrame(999)).toBeNull();
    backend.close();
  });

  it("forwards custom headers alongside Range on range fetches", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend("https://example.com/video.mp4", {
      headers: { Authorization: "Bearer T" },
    });
    await backend.getFrameTimes();
    const calls = (globalThis.fetch as any).mock.calls;
    // Every fetch carries the custom header AND a Range (Range wins).
    for (const c of calls) {
      const headers = c[1]?.headers ?? {};
      expect(headers.Authorization).toBe("Bearer T");
      expect(headers.Range).toBeTruthy();
    }
    backend.close();
  });

  it("forces Accept-Encoding: identity on every ranged fetch", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend("https://example.com/video.mp4", {
      // A user-supplied Accept-Encoding (any case) must be overridden, never
      // honored, so a gzip transfer-encoding can't corrupt range semantics.
      headers: { "accept-encoding": "gzip", Authorization: "Bearer T" },
    });
    await backend.getFrameTimes();
    const calls = (globalThis.fetch as any).mock.calls;
    // Every ranged fetch (probe + readChunk) carries identity encoding, drops
    // the user's lowercase accept-encoding, and keeps the auth header.
    const ranged = calls.filter((c: any) => c[1]?.headers?.Range);
    expect(ranged.length).toBeGreaterThan(0);
    for (const c of ranged) {
      const headers = c[1].headers as Record<string, string>;
      expect(headers["Accept-Encoding"]).toBe("identity");
      expect(headers["accept-encoding"]).toBeUndefined();
      expect(headers.Authorization).toBe("Bearer T");
    }
    backend.close();
  });

  it("does not let a user-supplied Range header override the byte range", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend("https://example.com/video.mp4", {
      headers: { Range: "bytes=999-1000", Authorization: "Bearer T" },
    });
    await backend.getFrameTimes();
    const calls = (globalThis.fetch as any).mock.calls;
    // The probe is bytes=0-0; the user Range must not clobber it.
    const probe = calls.find((c: any) => c[1]?.headers?.Range === "bytes=0-0");
    expect(probe).toBeTruthy();
    expect(probe[1].headers.Authorization).toBe("Bearer T");
    backend.close();
  });

  it("routes a custom-header video URL through createVideoBackend", async () => {
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const { createVideoBackend } = await import("../../src/video/factory.js");
    const backend = await createVideoBackend("https://example.com/video.mp4", {
      headers: { Authorization: "Bearer T" },
    });
    expect(backend).toBeInstanceOf(Mp4BoxVideoBackend);
    if (backend instanceof Mp4BoxVideoBackend) {
      await backend.getFrameTimes();
      const calls = (globalThis.fetch as any).mock.calls;
      expect(
        calls.every((c: any) => c[1]?.headers?.Authorization === "Bearer T"),
      ).toBe(true);
      backend.close();
    }
  });

  // --- Thread A: proactive decode-ahead during playback (v2) ---

  it("decodeAhead decodes frames ahead of the playhead into the cache", async () => {
    (globalThis as any).MP4Box = createMp4BoxMockWithSamples(makeSamples(100));
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    await backend.getFrameTimes();

    // Nothing cached yet: decode-ahead from frame 10 must fill a forward runway.
    backend.decodeAhead(10);
    await (backend as any).decodeQueue;

    expect((backend as any).cache.has(11)).toBe(true);
    expect((backend as any).cache.has(40)).toBe(true);
    backend.close();
  });

  it("decodeAhead is a no-op when the runway ahead is already cached", async () => {
    (globalThis as any).MP4Box = createMp4BoxMockWithSamples(makeSamples(100));
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    await backend.getFrameTimes();

    // Pre-fill a dense runway ahead of the playhead.
    for (let i = 10; i <= 85; i += 1) {
      (backend as any).cache.set(i, { close() {} });
    }

    let decodeRangeCalls = 0;
    const orig = (backend as any).decodeRange.bind(backend);
    (backend as any).decodeRange = async (...args: any[]) => {
      decodeRangeCalls += 1;
      return orig(...args);
    };

    backend.decodeAhead(10);
    await (backend as any).decodeQueue;

    expect(decodeRangeCalls).toBe(0);
    backend.close();
  });

  it("decodeAhead coalesces overlapping calls into a single decode", async () => {
    (globalThis as any).MP4Box = createMp4BoxMockWithSamples(makeSamples(100));
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    await backend.getFrameTimes();

    let decodeRangeCalls = 0;
    const orig = (backend as any).decodeRange.bind(backend);
    (backend as any).decodeRange = async (...args: any[]) => {
      decodeRangeCalls += 1;
      return orig(...args);
    };

    backend.decodeAhead(10);
    backend.decodeAhead(10);
    backend.decodeAhead(11);
    await (backend as any).decodeQueue;

    expect(decodeRangeCalls).toBe(1);
    backend.close();
  });

  it("a demand getFrame miss aborts in-flight decode-ahead work", async () => {
    (globalThis as any).MP4Box = createMp4BoxMockWithSamples(makeSamples(100));
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    await backend.getFrameTimes();

    backend.decodeAhead(10);
    const aheadAbort = (backend as any).aheadAbort as AbortController;
    // A real demand read for a far frame must win: it aborts the speculative
    // ahead-work, which is cut short, while the demand target gets decoded.
    await backend.getFrame(80);

    // The demand read aborted the speculative ahead controller...
    expect(aheadAbort.signal.aborted).toBe(true);
    // ...was itself served (its target got decoded)...
    expect((backend as any).cache.has(80)).toBe(true);
    // ...and the ahead-work never filled its runway (frame 70 was to be cached
    // by the aborted ahead task; the demand only covers ~75+).
    expect((backend as any).cache.has(70)).toBe(false);
    backend.close();
  });

  it("getFrame with { scrub: true } decodes only keyframe→target (no lookahead)", async () => {
    (globalThis as any).MP4Box = createMp4BoxMockWithSamples(makeSamples(100));
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    await backend.getFrameTimes();

    // Scrub read for frame 50 (keyframe 45 with gop 15): caches 45..50 only.
    await backend.getFrame(50, { scrub: true });

    expect((backend as any).cache.has(50)).toBe(true); // the target
    expect((backend as any).cache.has(45)).toBe(true); // its keyframe
    // The +60 lookahead is skipped, so a frame past the target is NOT cached
    // (it WOULD be without scrub).
    expect((backend as any).cache.has(60)).toBe(false);
    backend.close();
  });

  // Issue #242: the issue's far-apart jump pool (400, 900, 1500, 2100, 2700)
  // used to flush the cache on every seek, so going back never hit the cache.
  it("revisiting earlier jump targets hits the cache (default options)", async () => {
    (globalThis as any).MP4Box = createMp4BoxMockWithSamples(
      makeSamples(3000, 250),
    );
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    await backend.getFrameTimes();

    const pool = [400, 900, 1500, 2100, 2700];
    for (const t of pool) await backend.getFrame(t);

    let decodes = 0;
    const orig = (backend as any).decodeRange.bind(backend);
    (backend as any).decodeRange = async (...args: any[]) => {
      decodes += 1;
      return orig(...args);
    };
    for (const t of [...pool].reverse()) {
      expect(await backend.getFrame(t)).not.toBeNull();
    }
    expect(decodes).toBe(0);
    backend.close();
  });

  // Issue #242: the issue measured `cacheSize: 8, lookahead: 0` as a workaround;
  // even a small cache must keep more than the latest seek.
  it("a small cache keeps the previous jump targets", async () => {
    (globalThis as any).MP4Box = createMp4BoxMockWithSamples(
      makeSamples(3000, 250),
    );
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]), {
      cacheSize: 8,
      lookahead: 0,
    });
    await backend.getFrameTimes();

    // None of these is a keyframe, so each decode has frames behind the target.
    for (const t of [400, 900, 1600]) await backend.getFrame(t);
    expect((backend as any).cache.has(400)).toBe(true);
    expect((backend as any).cache.has(900)).toBe(true);
    expect((backend as any).cache.has(1600)).toBe(true);
    expect((backend as any).cache.size).toBeLessThanOrEqual(8);
    backend.close();
  });

  // Issue #242: retained frames per decode used to be ~cacheSize; it is now the
  // lookahead plus a short step-back neighbourhood, so a jump makes far fewer
  // (expensive at 1080p) ImageBitmaps.
  it("a jump retains only the lookahead plus a short step-back window", async () => {
    (globalThis as any).MP4Box = createMp4BoxMockWithSamples(
      makeSamples(3000, 250),
    );
    let bitmaps = 0;
    (globalThis as any).createImageBitmap = async () => {
      bitmaps += 1;
      return { close() {} };
    };
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const { CACHE_WINDOW_BEHIND } = await import(
      "../../src/video/mp4-decode-core.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    await backend.getFrameTimes();

    await backend.getFrame(400); // keyframe 250, lookahead 60 → decodes 250..460
    expect(bitmaps).toBe(CACHE_WINDOW_BEHIND + 1 + 60);
    expect((backend as any).cache.has(400 - CACHE_WINDOW_BEHIND)).toBe(true);
    expect((backend as any).cache.has(400 - CACHE_WINDOW_BEHIND - 1)).toBe(
      false,
    );
    expect((backend as any).cache.has(460)).toBe(true);
    backend.close();
  });

  // Re-decoding a range that overlaps the cache must not re-create (and leak)
  // bitmaps for frames that are already cached.
  it("does not re-bitmap frames that are already cached", async () => {
    (globalThis as any).MP4Box = createMp4BoxMockWithSamples(
      makeSamples(3000, 250),
    );
    let bitmaps = 0;
    (globalThis as any).createImageBitmap = async () => {
      bitmaps += 1;
      return { close() {} };
    };
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    await backend.getFrameTimes();

    await backend.getFrame(400); // caches 390..460
    bitmaps = 0;
    await backend.getFrame(380); // window 370..440 overlaps 390..440
    expect(bitmaps).toBe(20); // only 370..389 are new
    backend.close();
  });

  it("nearestKeyframe returns the keyframe at or before a frame", async () => {
    (globalThis as any).MP4Box = createMp4BoxMockWithSamples(makeSamples(100));
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    await backend.getFrameTimes();

    // gop 15 → keyframes at 0, 15, 30, 45, 60, …
    expect(backend.nearestKeyframe(50)).toBe(45);
    expect(backend.nearestKeyframe(45)).toBe(45);
    expect(backend.nearestKeyframe(7)).toBe(0);
    expect(backend.nearestKeyframe(0)).toBe(0);
    backend.close();
  });

  it("decodeRange bails mid-decode when its signal aborts", async () => {
    (globalThis as any).MP4Box = createMp4BoxMockWithSamples(makeSamples(100));
    const controller = new AbortController();
    let decodeCalls = 0;
    class CountingDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      private outputCb: ((frame: any) => void) | null = null;
      constructor(options: any) {
        this.outputCb = options?.output ?? null;
      }
      configure() {}
      decode(chunk: any) {
        decodeCalls += 1;
        if (decodeCalls === 20) controller.abort();
        this.outputCb?.({ timestamp: chunk?.timestamp ?? 0, close() {} });
      }
      flush() {
        return Promise.resolve();
      }
      close() {}
    }
    globalThis.VideoDecoder = CountingDecoder as any;

    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    await backend.getFrameTimes();

    // Decode the whole 100-frame span; the signal aborts after 20 feeds, so the
    // batch loop must stop early instead of feeding all 100 samples.
    await (backend as any).decodeRange(0, 99, 50, {
      signal: controller.signal,
    });

    expect(decodeCalls).toBeLessThan(100);
    backend.close();
  });

  // Open-GOP HEVC: the leading pictures stored after a keyframe are dropped by
  // the decoder when decode starts at that keyframe. Fewer frames come out than
  // samples went in, and the decode must still finish.
  it("decodeRange finishes when the decoder drops frames", async () => {
    (globalThis as any).MP4Box = createMp4BoxMockWithSamples(makeSamples(100));
    let decodeCalls = 0;
    class DroppingDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      private outputCb: ((frame: any) => void) | null = null;
      constructor(options: any) {
        this.outputCb = options?.output ?? null;
      }
      configure() {}
      decode(chunk: any) {
        decodeCalls += 1;
        // Drop the 2nd through 5th fed samples.
        if (decodeCalls >= 2 && decodeCalls <= 5) return;
        this.outputCb?.({ timestamp: chunk?.timestamp ?? 0, close() {} });
      }
      flush() {
        return Promise.resolve();
      }
      close() {}
    }
    globalThis.VideoDecoder = DroppingDecoder as any;

    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    await backend.getFrameTimes();

    const outcome = await Promise.race([
      (backend as any).decodeRange(0, 29, 20).then(() => "done"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 1000)),
    ]);

    expect(outcome).toBe("done");
    expect(decodeCalls).toBeGreaterThanOrEqual(30);
    expect((backend as any).cache.has(20)).toBe(true);
    backend.close();
  });

  it("rejects instead of hanging forever when EOF is reached without a moov box", async () => {
    // Simulates non-MP4 bytes (e.g. HTML or truncated data) where mp4box never
    // fires onReady or onError after all bytes are appended.
    (globalThis as any).MP4Box = {
      createFile: () => ({
        onReady: null as any,
        onError: null as any,
        appendBuffer: (buf: ArrayBuffer) =>
          ((buf as any).fileStart ?? 0) + buf.byteLength,
        flush: () => {},
      }),
    };
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(
      new Blob([new TextEncoder().encode("<!doctype html><html></html>")]),
    );
    await expect((backend as any).ready).rejects.toThrow(/no moov box/i);
    backend.close();
  });

  it("rejects immediately when fetch returns text/html (e.g. Vite SPA fallback)", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("<!doctype html><html></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as any;
    try {
      const { Mp4BoxVideoBackend } = await import(
        "../../src/video/mp4box-video.js"
      );
      const backend = new Mp4BoxVideoBackend("/home/u/video.mp4");
      await expect((backend as any).ready).rejects.toThrow(/text\/html/i);
      backend.close();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // Issue #274: a stream-copy cut keeps decode-reference frames before the
  // edit list's start. They must stay decodable but out of the frame index, so
  // frame 0 is the first frame ffmpeg / Python sleap-io show.
  it("skips frames hidden by the edit list (#274)", async () => {
    const mock = createMp4BoxMockWithSamples(makeSamples(100));
    const createFile = mock.createFile;
    mock.createFile = () => {
      const file = createFile();
      // media_time 2000 → samples at cts 0 and 1000 start before the edit.
      file.getTrackById = () => ({
        mdia: { minf: { stbl: { stsd: { entries: [] } } } },
        edts: {
          elst: { entries: [{ segment_duration: 98000, media_time: 2000 }] },
        },
      });
      return file;
    };
    (globalThis as any).MP4Box = mock;
    // Tag each bitmap with the decoded frame's timestamp so we can tell which
    // sample a public frame index resolved to.
    (globalThis as any).createImageBitmap = async (frame: any) => ({
      timestamp: frame.timestamp,
      close() {},
    });
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    const times = await backend.getFrameTimes();

    expect(backend.hiddenLeadingFrames).toBe(2);
    expect(backend.shape?.[0]).toBe(98);
    expect(times?.length).toBe(98);
    expect(times?.[0]).toBe(2); // cts 2000 / timescale 1000

    // Public frame 0 is sample 2; the last public frame is sample 99.
    const first = (await backend.getFrame(0, { scrub: true })) as any;
    expect(first.timestamp).toBe(2_000_000);
    const last = (await backend.getFrame(97, { scrub: true })) as any;
    expect(last.timestamp).toBe(99_000_000);
    expect(await backend.getFrame(98)).toBeNull();
    expect(await backend.getFrame(-1)).toBeNull();

    // Keyframes (every 15 samples) in public indices: sample 15 → frame 13;
    // the hidden keyframe at sample 0 maps to frame 0.
    expect(backend.nearestKeyframe(20)).toBe(13);
    expect(backend.nearestKeyframe(5)).toBe(0);
    expect(backend.nearestKeyframe(0)).toBe(0);

    // The worker hand-off keeps every sample (decode references) plus the offset.
    const parse = await backend.getParseResult();
    expect(parse.samples.length).toBe(100);
    expect(parse.hiddenLeadingFrames).toBe(2);
    expect(parse.shape[0]).toBe(98);
    backend.close();
  });

  // Ordinary files: x264's usual edit list (cancelling the B-frame delay)
  // starts at the first sample, so nothing is hidden.
  it("hides nothing when the edit list starts at the first sample", async () => {
    const mock = createMp4BoxMockWithSamples(makeSamples(30));
    const createFile = mock.createFile;
    mock.createFile = () => {
      const file = createFile();
      file.getTrackById = () => ({
        mdia: { minf: { stbl: { stsd: { entries: [] } } } },
        edts: {
          elst: { entries: [{ segment_duration: 30000, media_time: 0 }] },
        },
      });
      return file;
    };
    (globalThis as any).MP4Box = mock;
    const { Mp4BoxVideoBackend } = await import(
      "../../src/video/mp4box-video.js"
    );
    const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
    await backend.getFrameTimes();
    expect(backend.hiddenLeadingFrames).toBe(0);
    expect(backend.shape?.[0]).toBe(30);
    backend.close();
  });

  describe("clearCache (#311)", () => {
    type TrackedBitmap = { closed: boolean; close(): void };
    // createImageBitmap that records every bitmap it makes and runs `onMake`
    // with the running count (to clear the cache mid-decode).
    function trackBitmaps(onMake?: (count: number) => void) {
      const made: TrackedBitmap[] = [];
      (globalThis as any).createImageBitmap = async () => {
        const bitmap: TrackedBitmap = {
          closed: false,
          close() {
            this.closed = true;
          },
        };
        made.push(bitmap);
        onMake?.(made.length);
        return bitmap;
      };
      return made;
    }

    it("closes cached frames and decodes again without reopening", async () => {
      (globalThis as any).MP4Box = createMp4BoxMockWithSamples(
        makeSamples(100),
      );
      const made = trackBitmaps();
      const { Mp4BoxVideoBackend } = await import(
        "../../src/video/mp4box-video.js"
      );
      const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
      await backend.getFrame(20);
      expect(made.length).toBeGreaterThan(1);

      backend.clearCache();
      expect(made.every((b) => b.closed)).toBe(true);
      expect((backend as any).cache.size).toBe(0);
      expect((backend as any).config).not.toBeNull();

      const frame = (await backend.getFrame(20)) as unknown as TrackedBitmap;
      expect(frame.closed).toBe(false);
      expect((backend as any).cache.get(20)).toBe(frame);
      backend.close();
    });

    it("a clear during a demand decode leaks nothing and the read gets an open frame", async () => {
      (globalThis as any).MP4Box = createMp4BoxMockWithSamples(
        makeSamples(100),
      );
      let backend: any;
      let cleared = false;
      // getFrame(20): keyframe 15, window 15..80. Frame 20 is the 6th bitmap;
      // clear at the 30th, after it was cached.
      const made = trackBitmaps((count) => {
        if (count === 30 && !cleared) {
          cleared = true;
          backend.clearCache();
        }
      });
      const { Mp4BoxVideoBackend } = await import(
        "../../src/video/mp4box-video.js"
      );
      backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
      const frame = (await backend.getFrame(20)) as TrackedBitmap;
      expect(cleared).toBe(true);
      expect(frame).not.toBeNull();
      expect(frame.closed).toBe(false);
      expect(backend.cache.get(20)).toBe(frame);
      // Every bitmap made is either in the cache or closed.
      const cached = new Set(backend.cache.values());
      expect(made.every((b) => b.closed || cached.has(b))).toBe(true);
      backend.close();
    });

    it("cancels decode-ahead in flight", async () => {
      (globalThis as any).MP4Box = createMp4BoxMockWithSamples(
        makeSamples(100),
      );
      const { Mp4BoxVideoBackend } = await import(
        "../../src/video/mp4box-video.js"
      );
      const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
      await backend.getFrameTimes();
      backend.decodeAhead(10);
      const aheadAbort = (backend as any).aheadAbort as AbortController;
      backend.clearCache();
      expect(aheadAbort.signal.aborted).toBe(true);
      await (backend as any).decodeQueue;
      // The aborted ahead task never ran, so nothing was cached.
      expect((backend as any).cache.size).toBe(0);
      backend.close();
    });
  });

  describe("setCacheOptions (#311)", () => {
    it("shrinking the cache evicts at once and keeps viewed frames", async () => {
      (globalThis as any).MP4Box = createMp4BoxMockWithSamples(
        makeSamples(100),
      );
      const made: Array<{ closed: boolean; close(): void }> = [];
      (globalThis as any).createImageBitmap = async () => {
        const bitmap = {
          closed: false,
          close() {
            this.closed = true;
          },
        };
        made.push(bitmap);
        return bitmap;
      };
      const { Mp4BoxVideoBackend } = await import(
        "../../src/video/mp4box-video.js"
      );
      const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
      const shown = await backend.getFrame(20);
      const cache = (backend as any).cache as Map<number, unknown>;
      expect(cache.size).toBeGreaterThan(10);

      backend.setCacheOptions({ cacheSize: 3 });
      expect(cache.size).toBe(3);
      expect(cache.get(20)).toBe(shown);
      expect(made.filter((b) => !b.closed)).toHaveLength(3);
      backend.close();
    });

    it("a new lookahead applies to the next decode", async () => {
      (globalThis as any).MP4Box = createMp4BoxMockWithSamples(
        makeSamples(100),
      );
      const { Mp4BoxVideoBackend } = await import(
        "../../src/video/mp4box-video.js"
      );
      const backend = new Mp4BoxVideoBackend(new Blob([new Uint8Array(16)]));
      await backend.getFrameTimes();
      const ranges: number[][] = [];
      const orig = (backend as any).decodeRange.bind(backend);
      (backend as any).decodeRange = async (...args: any[]) => {
        ranges.push(args.slice(0, 3));
        return orig(...args);
      };
      backend.setCacheOptions({ lookahead: 5 });
      await backend.getFrame(20);
      expect(ranges).toEqual([[15, 25, 20]]);
      backend.close();
    });
  });

  describe("cacheBudget (#311)", () => {
    it("two videos share a budget; the other one is evicted, sparing its last frame", async () => {
      (globalThis as any).MP4Box = createMp4BoxMockWithSamples(
        makeSamples(100),
      );
      const made: Array<{
        width: number;
        height: number;
        closed: boolean;
        close(): void;
      }> = [];
      (globalThis as any).createImageBitmap = async () => {
        const bitmap = {
          width: 16,
          height: 8,
          closed: false,
          close() {
            this.closed = true;
          },
        };
        made.push(bitmap);
        return bitmap;
      };
      const FRAME = 16 * 8 * 4;
      const { Mp4BoxVideoBackend } = await import(
        "../../src/video/mp4box-video.js"
      );
      const { FrameCacheBudget } = await import(
        "../../src/video/frame-cache-budget.js"
      );
      const budget = new FrameCacheBudget(70 * FRAME);
      const blob = new Blob([new Uint8Array(16)]);
      const a = new Mp4BoxVideoBackend(blob, { cacheBudget: budget });
      const b = new Mp4BoxVideoBackend(blob, { cacheBudget: budget });
      const cacheA = (a as any).cache as Map<number, unknown>;
      const cacheB = (b as any).cache as Map<number, unknown>;

      const shownA = (await a.getFrame(20)) as any; // caches 15..80
      expect(cacheA.size).toBe(66);
      expect(budget.totalBytes).toBe(66 * FRAME);

      await b.getFrame(20);
      expect(cacheB.size).toBe(66);
      expect(budget.totalBytes).toBe(70 * FRAME);
      expect(cacheA.size).toBe(4);
      expect(cacheA.get(20)).toBe(shownA);
      expect(shownA.closed).toBe(false);
      // Every bitmap is either cached or closed.
      const cached = new Set([...cacheA.values(), ...cacheB.values()]);
      expect(made.every((bm) => bm.closed !== cached.has(bm))).toBe(true);

      b.close();
      expect(budget.totalBytes).toBe(4 * FRAME);
      a.clearCache();
      expect(budget.totalBytes).toBe(0);
      a.close();
      expect(budget.memberCount).toBe(0);
    });
  });

  it("createVideoBackend forwards cacheSize, lookahead and cacheBudget (#311)", async () => {
    const { createVideoBackend } = await import("../../src/video/factory.js");
    const { FrameCacheBudget } = await import(
      "../../src/video/frame-cache-budget.js"
    );
    const cacheBudget = new FrameCacheBudget(1 << 30);
    const tuned = (await createVideoBackend("https://example.com/video.mp4", {
      cacheSize: 7,
      lookahead: 3,
      cacheBudget,
      headers: { Authorization: "Bearer t" },
    })) as any;
    expect(tuned.cacheSize).toBe(7);
    expect(tuned.lookahead).toBe(3);
    expect(tuned.headers).toEqual({ Authorization: "Bearer t" });
    expect(cacheBudget.memberCount).toBe(1);
    tuned.close();
    expect(cacheBudget.memberCount).toBe(0);

    const plain = (await createVideoBackend(
      new File([new Uint8Array(16)], "v.mp4"),
    )) as any;
    expect(plain.cacheSize).toBe(120);
    expect(plain.lookahead).toBe(60);
    expect(plain.share).toBeNull();
    await plain.getFrameTimes();
    plain.close();
  });
});
