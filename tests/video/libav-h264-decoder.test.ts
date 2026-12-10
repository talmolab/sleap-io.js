/**
 * Unit tests for the libav H.264 fallback decoder's gate + configuration
 * (`src/video/libav-h264-decoder.ts`). The actual WASM decode is browser-only and
 * was validated byte-exact vs native in the spike; here we lock down the
 * zero-regression gate, the config seam, and the timestamps decoded frames
 * carry (with a fake libav, no WASM).
 */
import { describe, it, expect } from "../bun-test";
import {
  shouldUseLibavH264,
  configureLibavDecoder,
  isLibavDecoderConfigured,
  ensureNativeH264Probe,
  nativeH264DecodableSync,
  overrideNativeH264Decodable,
  LibavH264Decoder,
  PacketTimestamps,
} from "../../src/video/libav-h264-decoder.js";

describe("shouldUseLibavH264 gate (anti-regression)", () => {
  it("engages only for H.264 when configured AND native cannot decode", () => {
    expect(shouldUseLibavH264("avc", true, false)).toBe(true);
  });

  it("does NOT engage when native CAN decode — no macOS/Windows regression", () => {
    expect(shouldUseLibavH264("avc", true, true)).toBe(false);
  });

  it("does NOT engage before the probe resolves (null) — never preempt native", () => {
    expect(shouldUseLibavH264("avc", true, null)).toBe(false);
  });

  it("does NOT engage when unconfigured", () => {
    expect(shouldUseLibavH264("avc", false, false)).toBe(false);
  });

  it("does NOT engage for non-H.264 codecs", () => {
    expect(shouldUseLibavH264("vp8", true, false)).toBe(false);
    expect(shouldUseLibavH264("hevc", true, false)).toBe(false);
    expect(shouldUseLibavH264("av1", true, false)).toBe(false);
  });
});

describe("configuration seam", () => {
  it("starts unconfigured", () => {
    expect(isLibavDecoderConfigured()).toBe(false);
  });

  it("becomes configured after configureLibavDecoder", () => {
    configureLibavDecoder({ wasmBaseUrl: "/decoders/libav-h264/" });
    expect(isLibavDecoderConfigured()).toBe(true);
  });
});

describe("native-capability probe", () => {
  it("reports native H.264 unavailable when WebCodecs is absent (bun/node env)", async () => {
    expect(typeof (globalThis as { VideoDecoder?: unknown }).VideoDecoder).toBe(
      "undefined",
    );
    const ok = await ensureNativeH264Probe();
    expect(ok).toBe(false);
    expect(nativeH264DecodableSync()).toBe(false);
  });
});

describe("native override (force fallback for testing)", () => {
  it("forces native-unavailable (fallback engages) then clears back to the probe", () => {
    overrideNativeH264Decodable(true); // pretend native works
    expect(nativeH264DecodableSync()).toBe(true);
    overrideNativeH264Decodable(false); // force fallback
    expect(nativeH264DecodableSync()).toBe(false);
    overrideNativeH264Decodable(undefined); // clear → real probe value
    expect(nativeH264DecodableSync()).toBe(false);
  });
});

describe("PacketTimestamps (exact timestamps across the decoder)", () => {
  it("returns each packet's timestamp for its tag, in any order", () => {
    const times = new PacketTimestamps();
    const a = times.tag(0);
    const b = times.tag(0.2666666);
    const c = times.tag(0.1333333);
    expect(new Set([a, b, c]).size).toBe(3);
    // B-frame reorder: frames come back in presentation, not decode, order.
    expect(times.take(a)).toBe(0);
    expect(times.take(c)).toBe(0.1333333);
    expect(times.take(b)).toBe(0.2666666);
    expect(times.size).toBe(0);
  });

  it("falls back to the earliest pending timestamp for an unknown pts", () => {
    const times = new PacketTimestamps();
    times.tag(0.4);
    times.tag(0.1);
    times.tag(0.3);
    expect(times.take(undefined)).toBe(0.1);
    expect(times.take(12345)).toBe(0.3);
    expect(times.take(undefined)).toBe(0.4);
    expect(times.take(undefined)).toBeUndefined();
  });

  it("forgets pending packets on clear and starts tags over", () => {
    const times = new PacketTimestamps();
    const first = times.tag(1);
    times.tag(2);
    times.clear();
    expect(times.size).toBe(0);
    expect(times.take(first)).toBeUndefined();
    expect(times.tag(3)).toBe(first);
  });

  // sleap-app #677: a 7.5 fps MP4 with a 10^7 timescale, so a frame lasts
  // 133333.3 µs. mediabunny hands a decoded sample to the reader only if it
  // is not earlier than the requested packet (minus 1e-10 s), after rounding
  // the sample's timestamp to the track's time resolution.
  it("keeps sub-microsecond frame times that a microsecond pts loses", () => {
    const timescale = 1e7;
    const accepted = (sample: number, wanted: number) =>
      Math.round(sample * timescale) / timescale - wanted > -1e-10;

    const times = new PacketTimestamps();
    let exactDropped = 0;
    let microsecondDropped = 0;
    for (let i = 0; i < 4515; i += 1) {
      const wanted = (i * 1333333) / timescale;
      if (!accepted(times.take(times.tag(wanted)) as number, wanted)) {
        exactDropped += 1;
      }
      // What the decoder did before: the time as a whole-microsecond pts.
      if (!accepted(Math.round(wanted * 1e6) / 1e6, wanted)) {
        microsecondDropped += 1;
      }
    }
    expect(exactDropped).toBe(0);
    expect(microsecondDropped).toBeGreaterThan(1000);
  });
});

describe("LibavH264Decoder sample timestamps", () => {
  it("emits each frame with its packet's exact timestamp", async () => {
    // Minimal stand-in for the WebCodecs VideoFrame the decoder wraps (absent
    // under bun); mediabunny's VideoSample only reads these fields.
    class FakeVideoFrame {
      format: string;
      codedWidth: number;
      codedHeight: number;
      displayWidth: number;
      displayHeight: number;
      timestamp: number;
      duration = 0;
      colorSpace = {};
      constructor(_data: unknown, init: Record<string, number | string>) {
        this.format = init.format as string;
        this.codedWidth = init.codedWidth as number;
        this.codedHeight = init.codedHeight as number;
        this.displayWidth = init.displayWidth as number;
        this.displayHeight = init.displayHeight as number;
        this.timestamp = init.timestamp as number;
      }
      close() {}
    }
    const globals = globalThis as { VideoFrame?: unknown };
    const savedVideoFrame = globals.VideoFrame;
    globals.VideoFrame = FakeVideoFrame;

    try {
      // Fake libav: holds every packet's pts and, on flush, returns the frames
      // in presentation order (I, B, P) for packets sent in decode order
      // (I, P, B), as a real decoder does with B-frames.
      const sentPts: number[] = [];
      const frame = (pts: number) => ({
        data: new Uint8Array(6),
        width: 2,
        height: 2,
        format: 0,
        pts,
        ptshi: 0,
      });
      const fakeLibav = {
        ff_decode_multi: async (
          _c: number,
          _pkt: number,
          _frame: number,
          packets: Array<{ pts: number }>,
          opts: { fin: boolean },
        ) => {
          for (const p of packets) sentPts.push(p.pts);
          if (!opts.fin) return [];
          const [i, p, b] = sentPts;
          return [frame(i), frame(b), frame(p)];
        },
      };

      const decoder = new (
        LibavH264Decoder as unknown as new () => {
          decode(packet: unknown): Promise<void>;
          flush(): Promise<void>;
        }
      )();
      const internals = decoder as unknown as Record<string, unknown>;
      internals.libav = fakeLibav;
      internals.c = 1;
      const emitted: number[] = [];
      const frameMicros: number[] = [];
      internals.onSample = (sample: {
        timestamp: number;
        microsecondTimestamp: number;
      }) => {
        emitted.push(sample.timestamp);
        frameMicros.push(sample.microsecondTimestamp);
      };

      // Frame times of a 10^7-timescale track: not whole microseconds.
      const [tI, tB, tP] = [0, 1333333 / 1e7, 2666666 / 1e7];
      const packet = (type: string, timestamp: number) => ({
        type,
        timestamp,
        data: new Uint8Array([0, 0, 0, 1, 0x65]),
      });
      await decoder.decode(packet("key", tI));
      await decoder.decode(packet("delta", tP));
      await decoder.decode(packet("delta", tB));
      expect(emitted).toEqual([]);
      await decoder.flush();

      expect(emitted).toEqual([tI, tB, tP]);
      expect(frameMicros).toEqual([0, 133333, 266666]);
      // The pts values sent to libav are small distinct tags, not times.
      expect(new Set(sentPts).size).toBe(3);
      expect(Math.max(...sentPts)).toBeLessThan(3);
    } finally {
      globals.VideoFrame = savedVideoFrame;
    }
  });
});
