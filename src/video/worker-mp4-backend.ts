/**
 * Off-main mp4 backend: the main-thread half of the split (scrub-proxy v2 →
 * off-main-thread decode).
 *
 * Implements the SAME {@link VideoBackend} interface as {@link Mp4BoxVideoBackend}
 * so it is a drop-in replacement, but does no decoding itself. The mp4 is parsed
 * once on the main thread (reusing `Mp4BoxVideoBackend.getParseResult`); this proxy
 * then forwards each read to the decode worker (`mp4box-decode-worker.ts`) and
 * receives finished frames back as Transferable `ImageBitmap`s. It owns the LRU
 * cache (so cache hits are instant, main-only) and answers `nearestKeyframe`
 * synchronously from the keyframe table it already holds. See the design doc
 * `docs/plans/2026-09-07-offmain-decode-design.md`.
 *
 * @module
 */

import type {
  VideoBackend,
  VideoCacheOptions,
  VideoFrame,
  GetFrameOptions,
} from "./backend.js";
import {
  type Mp4ParseResult,
  type Mp4Sample,
  findKeyframeBefore,
  planDecodeRange,
  computeCacheWindow,
  markViewed,
  nextUncached,
  pickEvictionVictim,
  trimViewed,
  viewedFrameCapacity,
  shouldDecodeAhead,
} from "./mp4-decode-core.js";
import {
  type ByteSourceDescriptor,
  type WorkerInMessage,
  type WorkerOutMessage,
  createDecodeWorker,
} from "./mp4box-decode-worker.js";
import {
  checkCacheOptions,
  closeBitmap,
  evictableKeys,
  frameCount,
  readAcrossClears,
} from "./frame-cache.js";
import {
  type FrameCacheBudget,
  type FrameCacheShare,
  bitmapBytes,
} from "./frame-cache-budget.js";

const DEFAULT_CACHE_SIZE = 120;
const DEFAULT_LOOKAHEAD = 60;
const DECODE_AHEAD_MARGIN = 30;

/**
 * Cheap main-thread pre-check: can a Web Worker even be constructed here? The real
 * capability gate is the worker's own self-test (VideoDecoder-in-worker + a
 * readable byte source), which surfaces as {@link WorkerMp4BoxBackend.create}
 * rejecting — the caller then keeps the on-main {@link Mp4BoxVideoBackend}.
 */
export function isWorkerDecodeAvailable(): boolean {
  return (
    typeof Worker !== "undefined" &&
    typeof Blob !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  );
}

/** The subset of `Worker` this backend uses — injectable so tests pass a fake. */
export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror?: ((ev: unknown) => void) | null;
}

export interface WorkerBackendParams {
  /** Main-thread parse result (from `Mp4BoxVideoBackend.getParseResult()`). */
  parseResult: Mp4ParseResult;
  /** Serializable byte source the WORKER reconstructs into `readRange`. */
  byteSource: ByteSourceDescriptor;
  filename: string;
  cacheSize?: number;
  lookahead?: number;
  /** Injectable worker factory (defaults to the real blob worker). For tests. */
  createWorker?: () => WorkerLike;
  /** Memory budget shared with other backends' frame caches. */
  cacheBudget?: FrameCacheBudget;
}

interface PendingRead {
  target: number;
  resolve: (frame: VideoFrame | null) => void;
  settled: boolean;
  /** A `pinned` read: exempt from drop-stale. */
  pinned: boolean;
}

export class WorkerMp4BoxBackend implements VideoBackend {
  filename: string;
  shape?: [number, number, number, number];
  fps?: number;
  dataset?: string | null;
  /**
   * Frames an MP4/MOV edit list hides (#274), from the parse result; see
   * {@link VideoBackend.hiddenLeadingFrames}. Public frame `i` is
   * `samples[i + hiddenLeadingFrames]`; every internal index (cache, keyframes,
   * worker decode ranges) is a `samples` index.
   */
  hiddenLeadingFrames: number;

  private worker: WorkerLike;
  private samples: Mp4Sample[];
  private keyframeIndices: number[];
  private samplesLength: number;
  private cache: Map<number, ImageBitmap>;
  /**
   * Frames recently returned by {@link getFrame}, protected from eviction (see
   * {@link viewedFrameCapacity}; issue #242).
   */
  private viewed: Set<number>;
  private cacheSize: number;
  private lookahead: number;
  private reqCounter: number;
  private pending: Map<number, PendingRead>;
  private aheadReqId: number | null;
  private aheadInFlight: boolean;
  private closed: boolean;
  /** Bumped by {@link clearCache}; lets a read notice its frame was closed. */
  private cacheEpoch = 0;
  /** `samples` index of the newest non-pinned read that missed the cache. */
  private latestDemand: number | null = null;
  /** This backend's part of a shared {@link FrameCacheBudget}, if any. */
  private share: FrameCacheShare | null;
  /** `samples` index of the frame {@link getFrame} returned last. */
  private lastReturned: number | null = null;

  /** Resolves once the worker reports `ready`; rejects on `unsupported`. */
  readonly ready: Promise<void>;
  private resolveReady!: () => void;
  private rejectReady!: (err: Error) => void;

  constructor(params: WorkerBackendParams) {
    this.filename = params.filename;
    this.samples = params.parseResult.samples;
    this.keyframeIndices = params.parseResult.keyframeIndices;
    this.samplesLength = this.samples.length;
    this.hiddenLeadingFrames = params.parseResult.hiddenLeadingFrames ?? 0;
    this.shape = params.parseResult.shape;
    this.fps = params.parseResult.fps;
    this.dataset = null;
    this.cacheSize = params.cacheSize ?? DEFAULT_CACHE_SIZE;
    this.lookahead = params.lookahead ?? DEFAULT_LOOKAHEAD;
    this.cache = new Map();
    this.viewed = new Set();
    this.pending = new Map();
    this.reqCounter = 0;
    this.aheadReqId = null;
    this.aheadInFlight = false;
    this.closed = false;
    this.share =
      params.cacheBudget?.join({
        evictForBudget: (bytes) => this.evictForBudget(bytes),
      }) ?? null;

    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });

    this.worker = params.createWorker
      ? params.createWorker()
      : (createDecodeWorker() as unknown as WorkerLike);
    this.worker.onmessage = (ev) =>
      this.handleMessage(ev.data as WorkerOutMessage);
    if ("onerror" in this.worker) {
      this.worker.onerror = () =>
        this.rejectReady(new Error("decode worker errored during init"));
    }

    const init: WorkerInMessage = {
      type: "init",
      samples: this.samples,
      config: params.parseResult.config,
      byteSource: params.byteSource,
    };
    this.worker.postMessage(init);
  }

  /**
   * Build a worker backend and wait for its self-test. Rejects (worker
   * `unsupported`: no WebCodecs-in-worker / unreadable source / codec) so the
   * caller can keep the on-main {@link Mp4BoxVideoBackend} fallback.
   */
  static async create(
    params: WorkerBackendParams,
  ): Promise<WorkerMp4BoxBackend> {
    const backend = new WorkerMp4BoxBackend(params);
    try {
      await backend.ready;
    } catch (err) {
      backend.close();
      throw err;
    }
    return backend;
  }

  private handleMessage(msg: WorkerOutMessage): void {
    switch (msg.type) {
      case "ready":
        this.resolveReady();
        break;
      case "unsupported":
        this.rejectReady(new Error(`decode worker unsupported: ${msg.reason}`));
        break;
      case "bitmap":
        this.onBitmap(msg.reqId, msg.frame, msg.bitmap);
        break;
      case "decodeDone":
        this.onDecodeSettled(msg.reqId);
        break;
      case "decodeError":
        this.onDecodeSettled(msg.reqId);
        break;
    }
  }

  private onBitmap(reqId: number, frame: number, bitmap: ImageBitmap): void {
    if (this.closed) {
      try {
        bitmap.close();
      } catch {
        // ignore
      }
      return;
    }
    this.addToCache(frame, bitmap);
    const pending = this.pending.get(reqId);
    if (pending && !pending.settled && frame === pending.target) {
      pending.settled = true;
      pending.resolve(this.cache.get(pending.target) ?? null);
    }
  }

  private onDecodeSettled(reqId: number): void {
    const pending = this.pending.get(reqId);
    if (pending) {
      if (!pending.settled) {
        pending.settled = true;
        pending.resolve(this.cache.get(pending.target) ?? null);
      }
      this.pending.delete(reqId);
    }
    if (reqId === this.aheadReqId) {
      this.aheadInFlight = false;
      this.aheadReqId = null;
    }
  }

  async getFrame(
    frameIndex: number,
    opts?: GetFrameOptions,
  ): Promise<VideoFrame | null> {
    const index = frameIndex + this.hiddenLeadingFrames;
    this.share?.touch();
    // A clearCache() between the target bitmap's arrival and this read
    // returning closes it: read it again unless a newer read took over.
    return readAcrossClears(
      () => this.readFrame(frameIndex, opts),
      () => this.cacheEpoch,
      (frame) => this.cache.get(index) === frame,
      () =>
        !this.closed &&
        !opts?.signal?.aborted &&
        (opts?.pinned === true || this.latestDemand === index),
    );
  }

  /** One attempt of {@link getFrame} (public frame index). */
  private async readFrame(
    frameIndex: number,
    opts?: GetFrameOptions,
  ): Promise<VideoFrame | null> {
    await this.ready;
    // Public frame index → samples index (skips edit-list-hidden frames, #274).
    if (frameIndex < 0) return null;
    frameIndex += this.hiddenLeadingFrames;
    if (frameIndex < 0 || frameIndex >= this.samplesLength) return null;

    // Cache hit: served entirely on main, no worker round-trip (LRU touch).
    if (this.cache.has(frameIndex)) {
      return this.noteReturned(frameIndex, this.cache.get(frameIndex), opts);
    }

    if (!opts?.pinned) this.latestDemand = frameIndex;
    // A demand read preempts speculative decode-ahead (frees the worker queue).
    if (this.aheadInFlight && this.aheadReqId != null) {
      this.worker.postMessage({ type: "abort", reqId: this.aheadReqId });
    }

    // Drop-stale: a newer demand read supersedes any older in-flight demand
    // reads. Abort them in the worker so its SERIAL decode queue can't back up —
    // otherwise a fast scrub piles up hundreds of decodes that each resolve
    // seconds later against a long-moved playhead (the frame shown then mismatches
    // the labels). Settle their promises now with whatever's cached. This mirrors
    // the on-main backend's `latestRequestedFrame` drop-stale.
    // Pinned reads (embedding) are exempt both ways: a pinned read never
    // supersedes the others, and is never superseded itself.
    if (!opts?.pinned && this.pending.size > 0) {
      for (const [staleId, stale] of this.pending) {
        if (stale.pinned) continue;
        this.worker.postMessage({ type: "abort", reqId: staleId });
        if (!stale.settled) {
          stale.settled = true;
          stale.resolve(this.cache.get(stale.target) ?? null);
        }
        this.pending.delete(staleId);
      }
    }

    this.reqCounter += 1;
    const reqId = this.reqCounter;
    const { start, end } = planDecodeRange(
      this.samplesLength,
      this.keyframeIndices,
      frameIndex,
      { scrub: opts?.scrub, lookahead: this.lookahead },
    );
    const { cacheStart, cacheEnd } = computeCacheWindow(
      start,
      end,
      frameIndex,
      this.cacheSize,
    );

    if (opts?.signal?.aborted) {
      // Never issue an already-cancelled read.
      return this.cache.get(frameIndex) ?? null;
    }

    const promise = new Promise<VideoFrame | null>((resolve) => {
      this.pending.set(reqId, {
        target: frameIndex,
        resolve,
        settled: false,
        pinned: opts?.pinned === true,
      });
    });

    if (opts?.signal) {
      opts.signal.addEventListener(
        "abort",
        () => {
          this.worker.postMessage({ type: "abort", reqId });
          const pending = this.pending.get(reqId);
          if (pending && !pending.settled) {
            pending.settled = true;
            pending.resolve(this.cache.get(frameIndex) ?? null);
            this.pending.delete(reqId);
          }
        },
        { once: true },
      );
    }

    const decode: WorkerInMessage = {
      type: "decode",
      reqId,
      start,
      end,
      target: frameIndex,
      cacheStart,
      cacheEnd,
    };
    this.worker.postMessage(decode);
    return promise.then((frame) => this.noteReturned(frameIndex, frame, opts));
  }

  /**
   * Bookkeeping for a frame handed to a caller: if it is (still) the cached
   * bitmap, touch it as most-recently-used and, for a non-pinned read, mark it
   * viewed so later decode windows evict speculative neighbours first.
   */
  private noteReturned(
    frameIndex: number,
    frame: VideoFrame | null | undefined,
    opts?: GetFrameOptions,
  ): VideoFrame | null {
    if (frame == null) return null;
    const cached = this.cache.get(frameIndex);
    if (cached === frame) {
      this.cache.delete(frameIndex);
      this.cache.set(frameIndex, cached);
      this.lastReturned = frameIndex;
      if (!opts?.pinned) {
        markViewed(
          this.viewed,
          frameIndex,
          viewedFrameCapacity(this.cacheSize),
        );
      }
    }
    return frame;
  }

  decodeAhead(fromFrame: number, opts?: GetFrameOptions): void {
    if (this.closed || !this.samplesLength) return;
    // Public frame index → samples index (#274).
    fromFrame = Math.max(0, fromFrame) + this.hiddenLeadingFrames;
    if (opts?.signal?.aborted) return;
    this.share?.touch();
    if (this.aheadInFlight) return; // coalesce: one ahead task at a time
    const has = (i: number) => this.cache.has(i);
    if (
      !shouldDecodeAhead(
        fromFrame,
        this.samplesLength,
        DECODE_AHEAD_MARGIN,
        has,
      )
    )
      return;

    const startFrame = nextUncached(fromFrame, this.samplesLength, has);
    if (startFrame >= this.samplesLength) return;

    const { start, end } = planDecodeRange(
      this.samplesLength,
      this.keyframeIndices,
      startFrame,
      { scrub: false, lookahead: this.lookahead },
    );
    const { cacheStart, cacheEnd } = computeCacheWindow(
      start,
      end,
      startFrame,
      this.cacheSize,
    );

    this.reqCounter += 1;
    const reqId = this.reqCounter;
    this.aheadReqId = reqId;
    this.aheadInFlight = true;
    const decode: WorkerInMessage = {
      type: "decode",
      reqId,
      start,
      end,
      target: startFrame,
      cacheStart,
      cacheEnd,
    };
    this.worker.postMessage(decode);
  }

  nearestKeyframe(frameIndex: number): number {
    if (!this.samplesLength) return 0;
    // Public → samples index and back (#274). A keyframe among the hidden
    // frames maps to public frame 0, the nearest frame that is shown.
    const hidden = this.hiddenLeadingFrames;
    const clamped = Math.max(
      hidden,
      Math.min(frameIndex + hidden, this.samplesLength - 1),
    );
    return Math.max(
      0,
      findKeyframeBefore(this.keyframeIndices, clamped) - hidden,
    );
  }

  async getFrameTimes(): Promise<number[] | null> {
    return this.samples
      .slice(this.hiddenLeadingFrames)
      .map((sample) => sample.timestamp / 1e6);
  }

  private addToCache(frameIndex: number, bitmap: ImageBitmap): void {
    const existing = this.cache.get(frameIndex);
    if (existing && existing !== bitmap) {
      this.share?.remove(this.frameBytes(existing));
      closeBitmap(existing);
      this.cache.delete(frameIndex);
    }
    if (!this.cache.has(frameIndex) && this.cache.size >= this.cacheSize) {
      // Evict the oldest speculative frame first; frames a caller was shown
      // are evicted only when nothing else is left (issue #242).
      const victim = pickEvictionVictim(this.cache.keys(), this.viewed);
      if (victim !== undefined) this.dropFrame(victim);
    }
    const added = existing !== bitmap;
    this.cache.set(frameIndex, bitmap);
    if (added) this.share?.add(this.frameBytes(bitmap));
  }

  /** Close and forget one cached frame; returns the bytes it held. */
  private dropFrame(frameIndex: number): number {
    const bitmap = this.cache.get(frameIndex);
    if (!bitmap) return 0;
    const bytes = this.frameBytes(bitmap);
    this.share?.remove(bytes);
    closeBitmap(bitmap);
    this.cache.delete(frameIndex);
    this.viewed.delete(frameIndex);
    return bytes;
  }

  /** Decoded size of a cached frame (read it before closing the bitmap). */
  private frameBytes(bitmap: ImageBitmap): number {
    return bitmapBytes(bitmap, this.shape?.[2], this.shape?.[1]);
  }

  /**
   * Evict for the shared budget, in the order a full cache evicts (frames
   * never returned first, oldest first), sparing the frame returned last.
   */
  private evictForBudget(bytes: number): number {
    let freed = 0;
    while (freed < bytes) {
      const victim = pickEvictionVictim(
        evictableKeys(this.cache.keys(), this.lastReturned),
        this.viewed,
      );
      if (victim === undefined) break;
      freed += this.dropFrame(victim);
    }
    // A read waiting on an evicted frame reads it again.
    if (freed > 0) this.cacheEpoch += 1;
    return freed;
  }

  /**
   * Change `cacheSize` and/or `lookahead` (see
   * {@link VideoBackend.setCacheOptions}); other options are ignored. They
   * apply to reads posted from now on; a smaller cache evicts at once,
   * speculative frames before viewed ones, as a full cache does.
   */
  setCacheOptions(options: VideoCacheOptions): void {
    checkCacheOptions(options);
    if (options.lookahead !== undefined) {
      this.lookahead = frameCount(options.lookahead);
    }
    if (options.cacheSize !== undefined) {
      this.cacheSize = frameCount(options.cacheSize);
      if (this.cache.size > this.cacheSize) this.cacheEpoch += 1;
      while (this.cache.size > this.cacheSize) {
        const victim = pickEvictionVictim(this.cache.keys(), this.viewed);
        if (victim === undefined) break;
        this.dropFrame(victim);
      }
      trimViewed(this.viewed, viewedFrameCapacity(this.cacheSize));
    }
  }

  /**
   * Close and drop every cached frame; the worker keeps its decoder and byte
   * source (see {@link VideoBackend.clearCache}). Decode-ahead in flight is
   * aborted. Bitmaps the worker still sends for reads in flight are cached
   * as usual, and a pending {@link getFrame} whose frame this closed reads it
   * again.
   */
  clearCache(): void {
    if (this.closed) return;
    if (this.aheadInFlight && this.aheadReqId != null) {
      this.worker.postMessage({ type: "abort", reqId: this.aheadReqId });
    }
    this.cacheEpoch += 1;
    for (const index of [...this.cache.keys()]) this.dropFrame(index);
    this.viewed.clear();
    this.lastReturned = null;
  }

  close(): void {
    this.closed = true;
    try {
      this.worker.postMessage({ type: "close" });
    } catch {
      // ignore
    }
    try {
      this.worker.terminate();
    } catch {
      // ignore
    }
    this.cache.forEach((bitmap) => {
      try {
        bitmap.close();
      } catch {
        // ignore
      }
    });
    this.cache.clear();
    this.viewed.clear();
    this.share?.leave();
    this.pending.forEach((pending) => {
      if (!pending.settled) {
        pending.settled = true;
        pending.resolve(null);
      }
    });
    this.pending.clear();
  }
}
