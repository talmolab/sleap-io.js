import { bR as VideoBackend, c4 as RangeSource$1, bL as GetFrameOptions, bK as VideoFrame, bM as VideoCacheOptions, m as SlpSourceFormat, c5 as MetadataColumn, n as Labels, V as Video, S as Skeleton, T as Track, aQ as SuggestionFrame, b6 as Identity, b7 as Category, b2 as RecordingSession, bb as LazyDataStore, o as LabeledFrame, c6 as MetadataKind, bP as RawPixelFrame, bO as PixelTypedArray, bX as CropRect, c3 as Fill, bN as PixelDtype, bQ as GetRawFrameOptions, ao as FsResolver, bY as FlatPoints, bZ as PointPairs, bH as UserLabelImage, k as Format3Option, x as LegacyPointsOptions, p as LabelsSet, bf as Geometry, R as ROI, I as Instance, s as SegmentationMask, q as PredictedInstance, r as LabelImage, B as BoundingBox } from './dictionary-DY524v_x.js';
import { CustomVideoDecoder, EncodedPacket } from 'mediabunny';

/**
 * MP4/MOV edit lists and the frames they hide (issue #274).
 *
 * A clip cut with stream copy (`ffmpeg -ss 1.0 -i in.mp4 -t 9 -c copy out.mp4`)
 * usually starts between two keyframes. The muxer keeps the samples back to
 * the previous keyframe (the decoder needs them as references) and writes an
 * edit list (`elst`) whose `media_time` says "start showing here". Samples whose
 * presentation time falls before that point are decoded but never shown:
 * ffmpeg marks them as discard, and Python sleap-io (which reads through ffmpeg)
 * never counts them. sleap-io.js indexes frames the same way, so frame 0 is the
 * first frame that is actually shown.
 *
 * sleap-io.js 0.5.17 and earlier counted these hidden frames, so on such a video
 * every frame index was too high by `VideoBackend.hiddenLeadingFrames`.
 *
 * @module
 */
/** One `elst` entry as mp4box.js parses it. */
interface EditListEntry {
    /** Edit duration in MOVIE timescale units (0 = ignore this entry). */
    segment_duration: number;
    /** First media time shown, in TRACK timescale units; -1 = empty edit (a gap). */
    media_time: number;
}
/**
 * The track media time where presentation starts, from an edit list: the
 * `media_time` of the first edit that maps media. Returns `null` when there is
 * no edit list or only empty edits, i.e. nothing is hidden. Only the first
 * such edit is used, like MediaBunny.
 */
declare function editListStartTime(entries: readonly EditListEntry[] | null | undefined): number | null;
/**
 * How many samples, in PRESENTATION order, start before `startTime` and are
 * therefore hidden by the edit list. `sortedTimes` must be ascending and in the
 * same units as `startTime`. A sample that starts before the edit but runs
 * past it is still hidden: ffmpeg drops it too. Never hides every sample (a
 * broken edit list must not make the video empty).
 */
declare function countHiddenLeadingSamples(sortedTimes: readonly number[], startTime: number | null): number;

/**
 * Pure, WebCodecs-free helpers shared by the on-main mp4 backend
 * ({@link Mp4BoxVideoBackend}) and the off-main worker backend
 * ({@link WorkerMp4BoxBackend} + its decode worker).
 *
 * These are the "brain" of mp4 seeking — which frames to decode for a target,
 * which cache window to keep, how to coalesce the byte reads, and decode-ahead
 * coverage — with NO dependency on `VideoDecoder`/`createImageBitmap`. That keeps
 * them unit-testable under bun (which has no WebCodecs) and lets the decode worker
 * inline a copy (see `mp4box-decode-worker.ts`, which keeps its copies in lockstep
 * with this module — the same pattern `h5-worker.ts` uses for `remote.ts`).
 *
 * @module
 */
/**
 * A demuxed mp4 sample in PRESENTATION order (mirrors the `Sample` type in
 * `mp4box-video.ts`). `decodeIndex` is the position in DECODE order; the two
 * differ whenever B-frames reorder presentation vs decode.
 */
type Mp4Sample = {
    /** Byte offset of the sample payload in the file. */
    offset: number;
    /** Byte length of the sample payload. */
    size: number;
    /** Presentation timestamp in microseconds. */
    timestamp: number;
    /** Sample duration in microseconds. */
    duration: number;
    /** True for a sync sample (keyframe / I-frame). */
    isKeyframe: boolean;
    /** Composition time stamp (raw track timescale units), for presentation sort. */
    cts: number;
    /** Index in decode order (order chunks must be fed to the decoder). */
    decodeIndex: number;
};
/**
 * A `VideoDecoderConfig` reduced to structured-cloneable fields, so it can cross
 * a `postMessage` boundary to the decode worker. `description` is the codec
 * private data (avcC/hvcC/…); a `Uint8Array` clones fine.
 */
interface SerializableDecoderConfig {
    codec: string;
    codedWidth: number;
    codedHeight: number;
    description?: Uint8Array;
}
/**
 * Everything the off-main worker backend needs from parsing the mp4 ONCE on the
 * main thread — the sample table, keyframe indices, decoder config, and derived
 * shape/fps/size. Produced by {@link Mp4BoxVideoBackend.getParseResult} and handed
 * to {@link WorkerMp4BoxBackend}, so the worker never touches mp4box.
 */
interface Mp4ParseResult {
    samples: Mp4Sample[];
    keyframeIndices: number[];
    config: SerializableDecoderConfig;
    shape: [number, number, number, number];
    fps?: number;
    fileSize: number;
    /**
     * Leading samples an MP4 edit list hides (#274): `samples` keeps them as
     * decode references, but public frame `i` is `samples[i + hiddenLeadingFrames]`
     * and `shape[0]` counts only shown frames. Absent = 0.
     */
    hiddenLeadingFrames?: number;
}
/** One decode-order sample plus its PRESENTATION index (position in `samples`). */
interface FeedEntry {
    presentationIndex: number;
    sample: Mp4Sample;
}
/** A contiguous byte region to read in one `readRange`, with its member samples. */
interface ReadRegion {
    offset: number;
    length: number;
    members: Array<{
        decodeIndex: number;
        size: number;
    }>;
}
/**
 * The keyframe index at or before `frameIndex` — the cheapest frame to decode
 * near it (an I-frame with no delta chain). `keyframeIndices` must be ascending.
 * Returns 0 when there are none at/before it.
 */
declare function findKeyframeBefore(keyframeIndices: number[], frameIndex: number): number;
/**
 * The presentation range `[start, end]` to decode for `target`: from the keyframe
 * at/before `target` up to `target` (scrub — show only this frame) or
 * `target + lookahead` (normal — prime forward playback), clamped to the last
 * sample. Mirrors the range logic in `Mp4BoxVideoBackend.getFrame`.
 */
declare function planDecodeRange(samplesLength: number, keyframeIndices: number[], target: number, opts: {
    scrub?: boolean;
    lookahead: number;
}): {
    start: number;
    end: number;
};
/**
 * How many frames BEFORE the target one decode keeps, so stepping back a few
 * frames after a jump is still a cache hit. A fixed count, deliberately not
 * derived from `cacheSize` (issue #242).
 */
declare const CACHE_WINDOW_BEHIND = 10;
/**
 * How many recently viewed frames (frames a `getFrame` returned) the cache
 * protects from eviction: a quarter of the cache. Speculative neighbours from a
 * decode are evicted before these, so a bigger cache retains more past seeks
 * (issue #242). The rest of the cache holds the current decode window.
 */
declare function viewedFrameCapacity(cacheSize: number): number;
/**
 * The sub-range of `[start, end]` whose decoded frames are worth keeping in the
 * cache: up to {@link CACHE_WINDOW_BEHIND} frames before `target`, the target,
 * and everything decoded after it (the lookahead), clamped to `[start, end]`.
 * Frames decoded only to satisfy the delta chain (outside this window) are
 * discarded, not cached.
 *
 * The window does NOT grow with `cacheSize` (issue #242: it used to be
 * `target ± cacheSize/2`, so one decode filled the whole cache and every seek
 * evicted the previous one). `cacheSize` only caps it: the window never takes
 * more than `cacheSize - viewedFrameCapacity(cacheSize)` slots, trimming the
 * frames behind the target first, then the far end of the lookahead. The target
 * itself is always kept.
 */
declare function computeCacheWindow(start: number, end: number, target: number, cacheSize: number): {
    cacheStart: number;
    cacheEnd: number;
};
/**
 * Record that `frame` was shown to a caller: move it to the newest end of the
 * `viewed` set (insertion order = least → most recent) and drop the oldest
 * entries beyond `capacity`. Dropped frames stay cached; they just lose their
 * protection from eviction.
 */
declare function markViewed(viewed: Set<number>, frame: number, capacity: number): void;
/**
 * Drop the oldest entries of the `viewed` set beyond `capacity` (after the
 * cache shrank). Dropped frames stay cached, unprotected.
 */
declare function trimViewed(viewed: Set<number>, capacity: number): void;
/**
 * The cache key to evict when the cache is full: the least recently used frame
 * that is NOT protected (not in `protectedFrames`), else the least recently used
 * frame overall. `keysInLruOrder` is the cache `Map`'s keys (oldest first).
 * Returns `undefined` for an empty cache.
 */
declare function pickEvictionVictim(keysInLruOrder: Iterable<number>, protectedFrames: ReadonlySet<number>): number | undefined;
/**
 * The samples that must be FED to the decoder (in decode order) to decode the
 * presentation range `[start, end]`. Because presentation and decode order differ
 * with B-frames, this widens to every sample whose `decodeIndex` falls in the
 * `[min, max]` decodeIndex span of the range, then sorts by `decodeIndex`.
 * Mirrors the `toFeed` construction in `Mp4BoxVideoBackend.decodeRange`.
 */
declare function selectFeedSamples(samples: Mp4Sample[], start: number, end: number): FeedEntry[];
/**
 * Merge decode-order samples into the fewest contiguous byte regions so a run of
 * adjacent samples is read in a single `readRange` (one IPC/HTTP round-trip)
 * instead of one per sample. Mirrors the region loop in
 * `Mp4BoxVideoBackend.readSampleDataByDecodeOrder`.
 */
declare function planReadRegions(toFeed: FeedEntry[]): ReadRegion[];
/**
 * Read every sample's encoded bytes (keyed by `decodeIndex`) via `readRange`,
 * coalescing contiguous samples into single reads. Pure aside from the injected
 * `readRange`, so it is unit-testable with a fake source. Mirrors
 * `Mp4BoxVideoBackend.readSampleDataByDecodeOrder`.
 */
declare function readSamplesByDecodeOrder(toFeed: FeedEntry[], readRange: (offset: number, length: number) => Promise<Uint8Array>): Promise<Map<number, Uint8Array>>;
/**
 * The first frame at/after `from` that is NOT yet covered (per `has`) — where
 * decode-ahead should start so it extends the runway rather than re-decoding.
 * Mirrors the skip loop in `Mp4BoxVideoBackend.decodeAhead`.
 */
declare function nextUncached(from: number, length: number, has: (index: number) => boolean): number;
/**
 * Whether decode-ahead should run from `fromFrame`: there is runway left and the
 * frame `margin` steps ahead is not already covered. Mirrors the coverage gate in
 * `Mp4BoxVideoBackend.decodeAhead`.
 */
declare function shouldDecodeAhead(fromFrame: number, length: number, margin: number, has: (index: number) => boolean): boolean;

/**
 * What a backend gives a {@link FrameCacheBudget} when it joins: a way to free
 * its own cached data. Implemented by the backends; applications do not call
 * it.
 */
interface FrameCacheBudgetMember {
    /**
     * Evict cached data until at least `bytes` are freed or nothing evictable
     * is left, in the backend's own eviction order, reporting each removal to
     * its {@link FrameCacheShare}. Must not evict the frame the backend's
     * `getFrame` returned last (callers may still be drawing it). Returns the
     * bytes freed.
     */
    evictForBudget(bytes: number): number;
}
/**
 * A memory budget shared by the frame caches of several video backends, so
 * that the total held across every open video stays bounded without closing
 * any of them. Pass the same instance as `cacheBudget` to each backend (or to
 * `createVideoBackend` / `loadVideo` / `loadSlp`).
 *
 * Each backend still evicts within its own size (`cacheSize`, `cacheBytes`,
 * ...). In addition, whenever a backend's cache grows and the total of all
 * members is over {@link maxBytes}, the budget evicts from the other members,
 * least recently used video first (a video is used when `getFrame` or
 * `decodeAhead` is called on it), until the total fits. The video that is
 * adding frames is never evicted by the budget, so a decode never loses the
 * frame it is decoding; it is bounded by its own cache size. Nor is each
 * video's most recently returned frame, so a returned frame stays valid as
 * `getFrame` documents. The total can therefore exceed `maxBytes` by at most
 * the part of the active video's own cache above it plus one frame per other
 * video; keep per-video sizes below the budget for a strict bound.
 *
 * The budget holds its members weakly: it does not keep a backend alive. A
 * backend dropped without `close()` stays a member (its frames remain
 * evictable) until it is garbage collected; then its remaining bytes are
 * given back and it no longer counts in {@link memberCount}. `close()` is
 * still the prompt way to leave.
 *
 * Bytes counted: 4 per pixel for an `ImageBitmap` (its decoded size), the
 * buffer size of `ImageData`, decoded TIFF pixels and read image bytes.
 *
 * ```ts
 * const cacheBudget = new FrameCacheBudget(1024 ** 3); // 1 GiB for all videos
 * const a = await createVideoBackend(fileA, { cacheBudget });
 * const b = await createVideoBackend(fileB, { cacheBudget });
 * ```
 */
declare class FrameCacheBudget {
    private max;
    private total;
    private clock;
    private enforcing;
    /** Every live member's state; holds no member strongly. */
    private readonly states;
    private readonly byMember;
    private readonly registry;
    /** @param maxBytes Total bytes the members may hold (finite, at least 0). */
    constructor(maxBytes: number);
    /** The budget in bytes. */
    get maxBytes(): number;
    /** Bytes currently held by all members together. */
    get totalBytes(): number;
    /**
     * Number of backends sharing this budget: joined, not closed and not
     * garbage collected.
     */
    get memberCount(): number;
    /**
     * Change the budget. A smaller one evicts at once, least recently used
     * video first (still sparing each video's most recently returned frame).
     */
    setMaxBytes(maxBytes: number): void;
    /**
     * Add a backend. Called by the backends' constructors; the returned share
     * is how the backend reports what it holds.
     */
    join(member: FrameCacheBudgetMember): FrameCacheShare;
    /** @internal */
    _add(member: FrameCacheBudgetMember, bytes: number): void;
    /** @internal */
    _remove(member: FrameCacheBudgetMember, bytes: number): void;
    /** @internal */
    _touch(member: FrameCacheBudgetMember): void;
    /** @internal */
    _leave(member: FrameCacheBudgetMember): void;
    /** @internal */
    _bytesOf(member: FrameCacheBudgetMember): number;
    /**
     * Drop a member's state and give back its bytes: on leave, and when the
     * member was garbage collected (the finalization registry calls this).
     */
    private forget;
    /** Forget members already collected whose finalizer has not run yet. */
    private sweep;
    /**
     * While over budget, ask members other than `adding`, least recently used
     * first, to evict the excess.
     */
    private enforce;
}
/**
 * One backend's handle on a {@link FrameCacheBudget}: it reports the bytes it
 * caches and when it is used, and leaves the budget when closed. Every method
 * is a no-op after {@link leave}.
 */
declare class FrameCacheShare {
    private readonly budget;
    private readonly member;
    private left;
    constructor(budget: FrameCacheBudget, member: FrameCacheBudgetMember);
    /** Bytes this backend holds, as reported. */
    get bytes(): number;
    /** Report `bytes` newly cached (may evict other members' frames). */
    add(bytes: number): void;
    /** Report `bytes` no longer cached. */
    remove(bytes: number): void;
    /** Mark this backend as the most recently used. */
    touch(): void;
    /** Leave the budget (on close), giving back everything still counted. */
    leave(): void;
}

declare class Mp4BoxVideoBackend implements VideoBackend {
    filename: string;
    shape?: [number, number, number, number];
    fps?: number;
    dataset?: string | null;
    /**
     * Frames an MP4/MOV edit list hides (#274); see
     * {@link VideoBackend.hiddenLeadingFrames}. They stay in {@link samples} (later
     * frames need them as decode references) but are not part of the public frame
     * index: public frame `i` is `samples[i + hiddenLeadingFrames]`. Every
     * internal index (cache, keyframes, decode ranges) is a `samples` index.
     */
    hiddenLeadingFrames: number;
    private ready;
    private mp4box;
    private mp4boxFile;
    private videoTrack;
    private samples;
    private keyframeIndices;
    private cache;
    /**
     * Frames recently returned by {@link getFrame} (oldest first), capped at
     * {@link viewedFrameCapacity}. Eviction skips these while it can, so jumping
     * back to a frame the user already saw stays a cache hit (issue #242).
     */
    private viewed;
    private cacheSize;
    private lookahead;
    private decoder;
    private snapshotFrame;
    private config;
    private fileSize;
    private supportsRangeRequests;
    private fileBlob;
    /**
     * Lazy byte source (desktop): read only the ranges we need via a native
     * `read_range` instead of materializing the whole file. Mutually exclusive
     * with `fileBlob` / URL fetching.
     */
    private rangeSource;
    private decodeQueue;
    private latestRequestedFrame;
    /**
     * AbortController for the current speculative decode-ahead task. A demand
     * {@link getFrame} miss aborts it so the demand read never waits behind
     * speculative ahead-work (which bails between decode batches on the signal).
     */
    private aheadAbort;
    /** True while a decode-ahead task is queued/running, to coalesce calls. */
    private aheadScheduled;
    /** Extra HTTP headers (e.g. Authorization) applied to every byte fetch. */
    private headers;
    /** Bumped by {@link clearCache}; lets a read notice its frame was closed. */
    private cacheEpoch;
    /** This backend's part of a shared {@link FrameCacheBudget}, if any. */
    private share;
    /** `samples` index of the frame {@link getFrame} returned last. */
    private lastReturned;
    constructor(source: string | File | Blob | RangeSource$1, options?: {
        cacheSize?: number;
        lookahead?: number;
        /** Memory budget shared with other backends' frame caches. */
        cacheBudget?: FrameCacheBudget;
        headers?: Record<string, string>;
        /** Display name when the source carries none (e.g. a {@link RangeSource}). */
        filename?: string;
    });
    getFrame(frameIndex: number, opts?: GetFrameOptions): Promise<VideoFrame | null>;
    /** One attempt of {@link getFrame}, for a `samples` index. */
    private readFrame;
    /**
     * Return a cached frame to a caller: touch it as most-recently-used and, for
     * a non-pinned read, mark it viewed so later decode windows don't evict it.
     * Pinned (batch/embedding) reads are not the user looking at a frame, so they
     * don't take protection away from frames the user actually saw.
     */
    private takeFromCache;
    /**
     * Proactively decode a run of frames AHEAD of `fromFrame` into the cache so
     * sequential playback finds cache hits instead of blocking on the periodic
     * keyframe→+lookahead decode (the ~2 s play-freeze). Fire-and-forget: returns
     * immediately, scheduling one background {@link decodeRange} on the shared
     * decode queue. No-ops when the runway is already cached, near the end, or an
     * ahead task is already in flight (coalesced). A demand {@link getFrame} miss
     * aborts the in-flight ahead-work. The app drives this once per painted frame
     * while playing (and stops on seek/pause), so ahead-work never fights a seek.
     */
    decodeAhead(fromFrame: number, opts?: GetFrameOptions): void;
    getFrameTimes(): Promise<number[] | null>;
    /**
     * The parse result (sample table, keyframe indices, decoder config, shape/fps)
     * from this main-thread parse, so an off-main {@link WorkerMp4BoxBackend} can
     * decode WITHOUT re-parsing or loading mp4box in the worker. Call after the
     * backend is ready. See the off-main-decode design (scrub-proxy v2 follow-up).
     */
    getParseResult(): Promise<Mp4ParseResult>;
    /**
     * The keyframe index at or before `frameIndex` — the cheapest frame to show
     * near it (a lone I-frame decode). The scrub UI snaps to this on a fast drag.
     * Clamps to the valid range; returns 0 before samples are parsed.
     */
    nearestKeyframe(frameIndex: number): number;
    /**
     * Close and drop every cached frame, keeping the parsed sample table, the
     * decoder config and the byte source (see {@link VideoBackend.clearCache}).
     * Decode-ahead in flight is cancelled; a demand decode in flight caches the
     * frames it still produces, and its {@link getFrame} decodes its frame again
     * if this closed it.
     */
    clearCache(): void;
    /**
     * Change `cacheSize` and/or `lookahead` (see
     * {@link VideoBackend.setCacheOptions}); other options are ignored. A
     * smaller cache evicts at once, speculative frames before viewed ones, as
     * a full cache does.
     */
    setCacheOptions(options: VideoCacheOptions): void;
    close(): void;
    private init;
    private openSource;
    private readChunk;
    private extractSamples;
    private findKeyframeBefore;
    private getCodecDescription;
    private readSampleDataByDecodeOrder;
    private decodeRange;
    /**
     * How decoded frames become cached bitmaps on this engine (see
     * frame-snapshot.ts). Built on first use so it reads the globals of the
     * moment, like the backend's other capability probes.
     */
    private frameSnapshotter;
    private addToCache;
    /** Close and forget one cached frame; returns the bytes it held. */
    private dropFrame;
    /** Decoded size of a cached frame (read it before closing the bitmap). */
    private frameBytes;
    /**
     * Evict for the shared budget, in the order a full cache evicts (frames
     * never returned first, oldest first), sparing the frame returned last.
     */
    private evictForBudget;
}

/**
 * Off-main mp4 decode worker (scrub-proxy v2 → off-main-thread decode).
 *
 * The main thread parses the mp4 once (mp4box) and sends this worker the sample
 * table + decoder config + a serializable byte-source descriptor. The worker then
 * owns the per-seek heavy work that used to block the UI: reading sample bytes
 * (`readRange`), feeding `VideoDecoder`, and `createImageBitmap`. It streams each
 * decoded frame back to the main thread as a Transferable `ImageBitmap` (zero
 * copy); the main-thread proxy caches + blits. The worker needs NO mp4box — only
 * `VideoDecoder`/`EncodedVideoChunk`/`createImageBitmap` + a byte source, all of
 * which exist in a Worker (verified by the 2026-09-07 spike on macOS + Windows).
 *
 * Packaging follows the io idiom (`h5-worker.ts`): the worker is an inline
 * template-string turned into a Blob URL, so it bundles with the library without
 * separate file hosting and needs no bundler cooperation. The WebCodecs-free
 * helpers below are COPIES of `mp4-decode-core.ts` and MUST be kept in lockstep
 * with it (that module is the tested source of truth; this string can't import).
 *
 * @module
 */

/**
 * A structured-cloneable byte source the worker reconstructs into a `readRange`.
 * Closures can't cross `postMessage`, so desktop (Tauri) must be described by
 * primitives (the app captures the invoke key + IPC url); browser passes the Blob
 * or a ranged URL directly.
 */
type ByteSourceDescriptor = {
    /** Desktop: POST to the Tauri custom-protocol IPC url with the invoke key. */
    kind: "tauri";
    /** `convertFileSrc("plugin:sleap|read_range","ipc")` (mac ipc://, win http://ipc.localhost). */
    url: string;
    /** Includes `Tauri-Invoke-Key` (+ dummy `Tauri-Callback`/`Tauri-Error`, Content-Type). */
    headers: Record<string, string>;
    /** Absolute file path passed to `read_range`. */
    path: string;
    size: number;
} | {
    kind: "blob";
    blob: Blob;
    size: number;
} | {
    kind: "url";
    url: string;
    headers: Record<string, string>;
    size: number;
};
/** main → worker. */
type WorkerInMessage = {
    type: "init";
    samples: Mp4Sample[];
    config: SerializableDecoderConfig;
    byteSource: ByteSourceDescriptor;
} | {
    type: "decode";
    reqId: number;
    start: number;
    end: number;
    target: number;
    cacheStart: number;
    cacheEnd: number;
} | {
    type: "abort";
    reqId: number;
} | {
    type: "close";
};
/** worker → main. */
type WorkerOutMessage = {
    type: "ready";
} | {
    type: "unsupported";
    reason: string;
} | {
    type: "bitmap";
    reqId: number;
    frame: number;
    bitmap: ImageBitmap;
} | {
    type: "decodeDone";
    reqId: number;
    aborted: boolean;
} | {
    type: "decodeError";
    reqId: number;
    message: string;
};
/**
 * The worker source. No `${}` interpolation or nested backticks so the outer
 * template literal passes it through verbatim. Helpers mirror `mp4-decode-core.ts`
 * (KEEP IN LOCKSTEP); the WebCodecs feed loop mirrors
 * `Mp4BoxVideoBackend.decodeRange`.
 */
declare const MP4_DECODE_WORKER_CODE = "\n\"use strict\";\n\nvar SAMPLES = null;\nvar CONFIG = null;\nvar readRange = null;\nvar decoder = null;\n// reqIds the main thread has aborted (checked between decode batches + in output).\nvar abortedReqs = new Set();\n// Serialize decode work: one VideoDecoder at a time, like the on-main decodeQueue.\nvar queue = Promise.resolve();\n\n// --- byte source (reconstructed from the descriptor) ---\nfunction buildReadRange(bs) {\n  if (bs.kind === \"blob\") {\n    return function (offset, length) {\n      return bs.blob.slice(offset, offset + length).arrayBuffer().then(function (b) {\n        return new Uint8Array(b);\n      });\n    };\n  }\n  if (bs.kind === \"tauri\") {\n    return function (offset, length) {\n      return fetch(bs.url, {\n        method: \"POST\",\n        headers: bs.headers,\n        body: JSON.stringify({ path: bs.path, offset: offset, length: length }),\n      }).then(function (resp) {\n        if (resp.headers.get(\"Tauri-Response\") === \"error\") {\n          return resp.text().then(function (t) { throw new Error(\"read_range: \" + t); });\n        }\n        return resp.arrayBuffer().then(function (b) { return new Uint8Array(b); });\n      });\n    };\n  }\n  // ranged URL\n  return function (offset, length) {\n    var headers = Object.assign({}, bs.headers || {});\n    headers.Range = \"bytes=\" + offset + \"-\" + (offset + length - 1);\n    return fetch(bs.url, { headers: headers }).then(function (resp) {\n      return resp.arrayBuffer().then(function (b) { return new Uint8Array(b); });\n    });\n  };\n}\n\n// --- decode-core copies (KEEP IN LOCKSTEP with mp4-decode-core.ts) ---\nfunction selectFeedSamples(samples, start, end) {\n  var minDI = Infinity, maxDI = -Infinity;\n  for (var i = start; i <= end; i += 1) {\n    if (samples[i].decodeIndex < minDI) minDI = samples[i].decodeIndex;\n    if (samples[i].decodeIndex > maxDI) maxDI = samples[i].decodeIndex;\n  }\n  var toFeed = [];\n  for (var k = 0; k < samples.length; k += 1) {\n    var s = samples[k];\n    if (s.decodeIndex >= minDI && s.decodeIndex <= maxDI) {\n      toFeed.push({ presentationIndex: k, sample: s });\n    }\n  }\n  toFeed.sort(function (a, b) { return a.sample.decodeIndex - b.sample.decodeIndex; });\n  return toFeed;\n}\n\nfunction planReadRegions(toFeed) {\n  var regions = [];\n  var i = 0;\n  while (i < toFeed.length) {\n    var first = toFeed[i].sample;\n    var regionEnd = i;\n    var regionBytes = first.size;\n    while (regionEnd < toFeed.length - 1) {\n      var cur = toFeed[regionEnd].sample;\n      var next = toFeed[regionEnd + 1].sample;\n      if (next.offset === cur.offset + cur.size) {\n        regionEnd += 1;\n        regionBytes += next.size;\n      } else {\n        break;\n      }\n    }\n    var members = [];\n    for (var j = i; j <= regionEnd; j += 1) {\n      members.push({ decodeIndex: toFeed[j].sample.decodeIndex, size: toFeed[j].sample.size });\n    }\n    regions.push({ offset: first.offset, length: regionBytes, members: members });\n    i = regionEnd + 1;\n  }\n  return regions;\n}\n\nfunction readSamplesByDecodeOrder(toFeed) {\n  var regions = planReadRegions(toFeed);\n  var results = new Map();\n  var idx = 0;\n  function step() {\n    if (idx >= regions.length) return Promise.resolve(results);\n    var region = regions[idx];\n    idx += 1;\n    return readRange(region.offset, region.length).then(function (buffer) {\n      var view = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);\n      var off = 0;\n      for (var m = 0; m < region.members.length; m += 1) {\n        var member = region.members[m];\n        results.set(member.decodeIndex, view.slice(off, off + member.size));\n        off += member.size;\n      }\n      return step();\n    });\n  }\n  return step();\n}\n\n// --- frame snapshot (KEEP IN LOCKSTEP with frame-snapshot.ts) ---\n// createImageBitmap(frame) can hand back a bitmap that shows a LATER frame: it\n// still refers to the decoder's picture buffer when the decoder reuses it\n// (Chromium with hardware HEVC; WebKitGTK in a worker, sleap-app#677). Drawing the\n// frame into a canvas inside the decoder output callback copies the pixels while\n// they still belong to this frame. See frame-snapshot.ts for what was measured.\nfunction frameSnapshotStrategy(userAgent, inWorker) {\n  if (!userAgent) return \"bitmap\";\n  if (/Chrome\\/|Chromium\\//.test(userAgent)) return \"flushed-canvas\";\n  var webKitGtk =\n    /AppleWebKit\\//.test(userAgent) &&\n    /Linux|X11/.test(userAgent) &&\n    !/Android/.test(userAgent);\n  return webKitGtk && inWorker ? \"software-canvas\" : \"bitmap\";\n}\n\nvar SNAPSHOT = frameSnapshotStrategy(self.navigator ? self.navigator.userAgent : \"\", true);\nvar SNAPSHOT_VIA_CANVAS = SNAPSHOT !== \"bitmap\" && typeof OffscreenCanvas !== \"undefined\";\nvar snapCanvas = null;\nvar snapCtx = null;\n\nfunction snapshotViaCanvas(frame) {\n  var w = frame.displayWidth, h = frame.displayHeight;\n  if (!snapCanvas || !snapCtx) {\n    snapCanvas = new OffscreenCanvas(w, h);\n    snapCtx = snapCanvas.getContext(\n      \"2d\",\n      SNAPSHOT === \"software-canvas\" ? { willReadFrequently: true } : {}\n    );\n    if (!snapCtx) throw new Error(\"no 2d context\");\n  } else if (snapCanvas.width !== w || snapCanvas.height !== h) {\n    snapCanvas.width = w;\n    snapCanvas.height = h;\n  }\n  snapCtx.drawImage(frame, 0, 0, w, h);\n  // A GPU canvas only records the draw; reading a pixel makes it run now, while\n  // the frame's picture buffer still holds this frame.\n  if (SNAPSHOT === \"flushed-canvas\") snapCtx.getImageData(0, 0, 1, 1);\n  return snapCanvas.transferToImageBitmap();\n}\n\n// Resolve to an ImageBitmap holding this frame's pixels. The canvas path runs\n// synchronously, before the frame is closed or the decoder outputs the next one.\nfunction snapshotFrame(frame) {\n  if (SNAPSHOT_VIA_CANVAS) {\n    try {\n      return Promise.resolve(snapshotViaCanvas(frame));\n    } catch (e) {\n      // No usable canvas here: a possibly-late bitmap beats no video at all.\n      SNAPSHOT_VIA_CANVAS = false;\n      snapCanvas = null;\n      snapCtx = null;\n    }\n  }\n  return createImageBitmap(frame);\n}\n\n// --- decode one range (mirrors Mp4BoxVideoBackend.decodeRange) ---\nfunction handleDecode(msg) {\n  var reqId = msg.reqId;\n  if (abortedReqs.has(reqId)) {\n    self.postMessage({ type: \"decodeDone\", reqId: reqId, aborted: true });\n    abortedReqs.delete(reqId);\n    return Promise.resolve();\n  }\n  var toFeed = selectFeedSamples(SAMPLES, msg.start, msg.end);\n  return readSamplesByDecodeOrder(toFeed).then(function (dataMap) {\n    if (abortedReqs.has(reqId)) {\n      self.postMessage({ type: \"decodeDone\", reqId: reqId, aborted: true });\n      return;\n    }\n    var timestampMap = new Map();\n    for (var t = 0; t < toFeed.length; t += 1) {\n      timestampMap.set(Math.round(toFeed[t].sample.timestamp), toFeed[t].presentationIndex);\n    }\n\n    if (decoder) { try { decoder.close(); } catch (e) {} }\n\n    // A decode is complete when the decoder has flushed AND every snapshot started\n    // in the output callback has settled. It is NOT \"one output per fed sample\":\n    // a decoder drops frames it cannot decode. Open-GOP HEVC stores a keyframe's\n    // leading pictures after it, and they are dropped whenever decode starts at\n    // that keyframe; waiting for them would hang this request and, through the\n    // queue, every later one.\n    var flushed = false;\n    var snapshotsPending = 0;\n    var resolveComplete, rejectComplete;\n    var completion = new Promise(function (res, rej) { resolveComplete = res; rejectComplete = rej; });\n\n    decoder = new VideoDecoder({\n      output: function (frame) {\n        var rounded = Math.round(frame.timestamp);\n        var fi = timestampMap.get(rounded);\n        if (fi === undefined) {\n          var best = Infinity;\n          timestampMap.forEach(function (idx, ts) {\n            var d = Math.abs(ts - frame.timestamp);\n            if (d < best) { best = d; fi = idx; }\n          });\n        }\n        if (fi !== undefined && fi >= msg.cacheStart && fi <= msg.cacheEnd && !abortedReqs.has(reqId)) {\n          var frameIdx = fi;\n          var finish = function () {\n            try { frame.close(); } catch (e) {}\n            snapshotsPending -= 1;\n            settle();\n          };\n          snapshotsPending += 1;\n          snapshotFrame(frame).then(function (bmp) {\n            self.postMessage({ type: \"bitmap\", reqId: reqId, frame: frameIdx, bitmap: bmp }, [bmp]);\n          }).then(finish, finish);\n        } else {\n          try { frame.close(); } catch (e) {}\n        }\n      },\n      error: function (e) {\n        if (e && e.name === \"AbortError\") resolveComplete();\n        else rejectComplete(e);\n      },\n    });\n    decoder.configure(CONFIG);\n\n    function settle() {\n      if (flushed && snapshotsPending === 0) resolveComplete();\n    }\n\n    var BATCH = 15;\n    var i = 0;\n    function feedBatch() {\n      if (i >= toFeed.length) return Promise.resolve();\n      var slice = toFeed.slice(i, i + BATCH);\n      for (var b = 0; b < slice.length; b += 1) {\n        var fe = slice[b];\n        var data = dataMap.get(fe.sample.decodeIndex);\n        if (!data) continue;\n        decoder.decode(new EncodedVideoChunk({\n          type: fe.sample.isKeyframe ? \"key\" : \"delta\",\n          timestamp: fe.sample.timestamp,\n          duration: fe.sample.duration,\n          data: data,\n        }));\n      }\n      i += BATCH;\n      if (i < toFeed.length) {\n        return new Promise(function (r) { setTimeout(r, 0); }).then(function () {\n          if (abortedReqs.has(reqId)) {\n            try { decoder.close(); } catch (e) {}\n            return \"aborted\";\n          }\n          return feedBatch();\n        });\n      }\n      return Promise.resolve();\n    }\n\n    return feedBatch().then(function (result) {\n      if (result === \"aborted\") {\n        self.postMessage({ type: \"decodeDone\", reqId: reqId, aborted: true });\n        return;\n      }\n      return decoder.flush().then(function () {\n        flushed = true;\n        settle();\n        return completion;\n      }).then(function () {\n        self.postMessage({ type: \"decodeDone\", reqId: reqId, aborted: abortedReqs.has(reqId) });\n      });\n    });\n  }).catch(function (e) {\n    self.postMessage({ type: \"decodeError\", reqId: reqId, message: String((e && e.message) || e) });\n  }).then(function () {\n    abortedReqs.delete(reqId);\n  });\n}\n\nfunction handleInit(msg) {\n  SAMPLES = msg.samples;\n  CONFIG = msg.config;\n  if (typeof VideoDecoder === \"undefined\" || typeof EncodedVideoChunk === \"undefined\" || typeof createImageBitmap === \"undefined\") {\n    self.postMessage({ type: \"unsupported\", reason: \"no WebCodecs in worker\" });\n    return;\n  }\n  try {\n    readRange = buildReadRange(msg.byteSource);\n  } catch (e) {\n    self.postMessage({ type: \"unsupported\", reason: \"byte source: \" + String((e && e.message) || e) });\n    return;\n  }\n  var probeLen = Math.min(8, msg.byteSource.size || 8);\n  Promise.resolve()\n    .then(function () { return readRange(0, probeLen); })\n    .then(function () { return VideoDecoder.isConfigSupported(CONFIG); })\n    .then(function (support) {\n      if (!support || !support.supported) {\n        self.postMessage({ type: \"unsupported\", reason: \"codec unsupported in worker\" });\n        return;\n      }\n      self.postMessage({ type: \"ready\" });\n    })\n    .catch(function (e) {\n      self.postMessage({ type: \"unsupported\", reason: String((e && e.message) || e) });\n    });\n}\n\nself.onmessage = function (ev) {\n  var msg = ev.data;\n  if (!msg) return;\n  if (msg.type === \"init\") {\n    handleInit(msg);\n  } else if (msg.type === \"decode\") {\n    queue = queue.then(function () { return handleDecode(msg); });\n  } else if (msg.type === \"abort\") {\n    // Handled OUTSIDE the queue so it preempts a running decode immediately.\n    abortedReqs.add(msg.reqId);\n  } else if (msg.type === \"close\") {\n    try { if (decoder) decoder.close(); } catch (e) {}\n    decoder = null;\n    self.close();\n  }\n};\n";
/** Create the decode worker from the inline blob (io idiom). */
declare function createDecodeWorker(): Worker;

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

/**
 * Cheap main-thread pre-check: can a Web Worker even be constructed here? The real
 * capability gate is the worker's own self-test (VideoDecoder-in-worker + a
 * readable byte source), which surfaces as {@link WorkerMp4BoxBackend.create}
 * rejecting — the caller then keeps the on-main {@link Mp4BoxVideoBackend}.
 */
declare function isWorkerDecodeAvailable(): boolean;
/** The subset of `Worker` this backend uses — injectable so tests pass a fake. */
interface WorkerLike {
    postMessage(message: unknown, transfer?: Transferable[]): void;
    terminate(): void;
    onmessage: ((ev: {
        data: unknown;
    }) => void) | null;
    onerror?: ((ev: unknown) => void) | null;
}
interface WorkerBackendParams {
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
declare class WorkerMp4BoxBackend implements VideoBackend {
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
    private worker;
    private samples;
    private keyframeIndices;
    private samplesLength;
    private cache;
    /**
     * Frames recently returned by {@link getFrame}, protected from eviction (see
     * {@link viewedFrameCapacity}; issue #242).
     */
    private viewed;
    private cacheSize;
    private lookahead;
    private reqCounter;
    private pending;
    private aheadReqId;
    private aheadInFlight;
    private closed;
    /** Bumped by {@link clearCache}; lets a read notice its frame was closed. */
    private cacheEpoch;
    /** `samples` index of the newest non-pinned read that missed the cache. */
    private latestDemand;
    /** This backend's part of a shared {@link FrameCacheBudget}, if any. */
    private share;
    /** `samples` index of the frame {@link getFrame} returned last. */
    private lastReturned;
    /** Resolves once the worker reports `ready`; rejects on `unsupported`. */
    readonly ready: Promise<void>;
    private resolveReady;
    private rejectReady;
    constructor(params: WorkerBackendParams);
    /**
     * Build a worker backend and wait for its self-test. Rejects (worker
     * `unsupported`: no WebCodecs-in-worker / unreadable source / codec) so the
     * caller can keep the on-main {@link Mp4BoxVideoBackend} fallback.
     */
    static create(params: WorkerBackendParams): Promise<WorkerMp4BoxBackend>;
    private handleMessage;
    private onBitmap;
    private onDecodeSettled;
    getFrame(frameIndex: number, opts?: GetFrameOptions): Promise<VideoFrame | null>;
    /** One attempt of {@link getFrame} (public frame index). */
    private readFrame;
    /**
     * Bookkeeping for a frame handed to a caller: if it is (still) the cached
     * bitmap, touch it as most-recently-used and, for a non-pinned read, mark it
     * viewed so later decode windows evict speculative neighbours first.
     */
    private noteReturned;
    decodeAhead(fromFrame: number, opts?: GetFrameOptions): void;
    nearestKeyframe(frameIndex: number): number;
    getFrameTimes(): Promise<number[] | null>;
    private addToCache;
    /** Close and forget one cached frame; returns the bytes it held. */
    private dropFrame;
    /** Decoded size of a cached frame (read it before closing the bitmap). */
    private frameBytes;
    /**
     * Evict for the shared budget, in the order a full cache evicts (frames
     * never returned first, oldest first), sparing the frame returned last.
     */
    private evictForBudget;
    /**
     * Change `cacheSize` and/or `lookahead` (see
     * {@link VideoBackend.setCacheOptions}); other options are ignored. They
     * apply to reads posted from now on; a smaller cache evicts at once,
     * speculative frames before viewed ones, as a full cache does.
     */
    setCacheOptions(options: VideoCacheOptions): void;
    /**
     * Close and drop every cached frame; the worker keeps its decoder and byte
     * source (see {@link VideoBackend.clearCache}). Decode-ahead in flight is
     * aborted. Bitmaps the worker still sends for reads in flight are cached
     * as usual, and a pending {@link getFrame} whose frame this closed reads it
     * again.
     */
    clearCache(): void;
    close(): void;
}

/**
 * MediaBunny Video Backend
 *
 * Alternative video decoding backend using MediaBunny. Supports additional
 * formats beyond MP4: WebM, Matroska, Ogg, MOV, MPEG-TS.
 *
 * Uses timestamp-based frame access internally, with a frame time index
 * built on initialization from packet metadata (no payload reads), sorted
 * into presentation order.
 */

interface MediaBunnyOptions {
    cacheSize?: number;
    /** Memory budget shared with other backends' frame caches. */
    cacheBudget?: FrameCacheBudget;
}
declare class MediaBunnyVideoBackend implements VideoBackend {
    filename: string | string[];
    shape?: [number, number, number, number];
    fps?: number;
    dataset?: string | null;
    /** Frames an MP4/MOV edit list hides; see {@link VideoBackend.hiddenLeadingFrames}. */
    hiddenLeadingFrames: number;
    private input;
    private sink;
    private _frameTimes;
    private cache;
    private cacheSize;
    private frameCount;
    private decodingPromise;
    /** Bumped by {@link clearCache}; lets a read notice its frame was closed. */
    private cacheEpoch;
    /** This backend's part of a shared {@link FrameCacheBudget}, if any. */
    private share;
    /** Index of the frame {@link getFrame} returned last. */
    private lastReturned;
    constructor(filename: string | string[], options?: MediaBunnyOptions);
    static fromUrl(url: string, options?: MediaBunnyOptions & {
        headers?: Record<string, string>;
    }): Promise<MediaBunnyVideoBackend>;
    static fromBlob(blob: Blob, filename: string, options?: MediaBunnyOptions): Promise<MediaBunnyVideoBackend>;
    /**
     * Build from a lazy {@link RangeSource} — reads only the container index +
     * decoded frames' byte ranges via `readRange`, never the whole file. The
     * desktop counterpart of {@link fromBlob}, avoiding a multi-GB in-memory copy.
     * MediaBunny's {@link StreamSource} drives the reads; `read(start, end)` uses
     * an EXCLUSIVE end, so length is `end - start`.
     */
    static fromRangeSource(rangeSource: RangeSource$1, filename: string, options?: MediaBunnyOptions): Promise<MediaBunnyVideoBackend>;
    private initialize;
    getFrame(frameIndex: number): Promise<VideoFrame | null>;
    /** One attempt of {@link getFrame}. */
    private readFrame;
    private decodeSingleFrame;
    prefetch(startIndex: number, endIndex: number): Promise<void>;
    getFrames(startIndex: number, endIndex: number): Promise<Map<number, ImageBitmap>>;
    private decodeRange;
    getFrameTimes(): Promise<number[] | null>;
    get numFrames(): number;
    /**
     * Close and drop every cached frame, keeping the demuxer, the sample sink
     * and the frame time index (see {@link VideoBackend.clearCache}). Frames a
     * {@link prefetch} in flight still decodes are cached as usual.
     */
    clearCache(): void;
    close(): void;
    /**
     * Change `cacheSize` (see {@link VideoBackend.setCacheOptions}); other
     * options are ignored. A smaller cache evicts its oldest frames at once.
     */
    setCacheOptions(options: VideoCacheOptions): void;
    /** Close and forget one cached frame; returns the bytes it held. */
    private dropFrame;
    /** Decoded size of a cached frame (read it before closing the bitmap). */
    private frameBytes;
    /** Record `frameIndex` as the frame returned last (see evictForBudget). */
    private returned;
    /**
     * Evict for the shared budget, oldest frames first, sparing the frame
     * returned last.
     */
    private evictForBudget;
    /**
     * Cache a decoded frame and return the cached one: when the frame is
     * already cached (decoded twice by concurrent reads), the copy already
     * there stays (a caller may hold it) and the new one is closed.
     */
    private cacheFrame;
}

/**
 * AVI Video Backend
 *
 * Frame-accurate `.avi` (and `.wmv`) decoding in the browser / Tauri WebView,
 * with NO external ffmpeg install. The browser has no AVI demuxer and WebCodecs
 * cannot demux containers, so this uses `web-demuxer` (a slim ffmpeg-wasm
 * demuxer) to pull the encoded stream out of the AVI, then decodes it with the
 * platform's own decoders:
 *
 *   - H.264 / H.265 / VP8 / VP9 / AV1  → WebCodecs `VideoDecoder`
 *   - MJPEG (SLEAP's NWB / JABS annotation-frame container) → `ImageDecoder`
 *     via `createImageBitmap` per frame (each frame is an independent JPEG)
 *
 * Codecs WebCodecs cannot decode (Xvid/DivX = MPEG-4 ASP, WMV3/VC-1, raw) are
 * rejected at `initialize()` with a clear "transcode to H.264" error — the
 * factory surfaces it as {@link UnsupportedVideoFormatError} for the app.
 *
 * ── Frame-accurate seeking ────────────────────────────────────────────────────
 * To read frame N, web-demuxer does a BACKWARD seek to the keyframe ≤ N's time
 * and streams the GOP forward; we decode it and map each decoded frame back to
 * an index by `round(frame.timestamp * fps)`. Frames arrive in DECODE order
 * (B-frame reorder ≠ presentation order), so we key by timestamp, not arrival
 * order (verified in the spike: seeking to frame 7 returns byte-identical pixels
 * to a sequential decode). AVI is constant-frame-rate, so `time(i) = i / fps`.
 *
 * ── WASM delivery ─────────────────────────────────────────────────────────────
 * This module ships NO wasm (mirrors {@link file://./libav-h264-decoder.ts}).
 * The embedding app vendors web-demuxer's `.wasm` and points
 * `configureWebDemuxer({ wasmFilePath })` at it before opening a video.
 */

interface WebDemuxerConfig {
    /** Absolute URL of web-demuxer's `.wasm` (fetched inside its worker). */
    wasmFilePath: string;
}
/** Point the AVI backend at web-demuxer's vendored wasm. Call before opening a video. */
declare function configureWebDemuxer(config: WebDemuxerConfig): void;
/** True once {@link configureWebDemuxer} has been called. */
declare function isWebDemuxerConfigured(): boolean;
interface AviVideoOptions {
    cacheSize?: number;
    /** Memory budget shared with other backends' frame caches. */
    cacheBudget?: FrameCacheBudget;
}
declare class AviVideoBackend implements VideoBackend {
    filename: string | string[];
    shape?: [number, number, number, number];
    fps?: number;
    dataset?: string | null;
    private demuxer;
    private mode;
    private decoderConfig;
    private cache;
    private cacheSize;
    private frameCount;
    /** Serializes decodes so we never run two `VideoDecoder`s at once. */
    private decodeQueue;
    /** Newest requested frame — lets an in-flight decode bail during a scrub. */
    private latestRequested;
    /** Bumped by {@link clearCache}; lets a read notice its frame was closed. */
    private cacheEpoch;
    /** This backend's part of a shared {@link FrameCacheBudget}, if any. */
    private share;
    /** Index of the frame {@link getFrame} returned last. */
    private lastReturned;
    constructor(filename: string | string[], options?: AviVideoOptions);
    static fromBlob(blob: Blob, filename: string, options?: AviVideoOptions): Promise<AviVideoBackend>;
    static fromUrl(url: string, options?: AviVideoOptions): Promise<AviVideoBackend>;
    /**
     * Build from a lazy {@link RangeSource} (desktop). web-demuxer 4.x's `load()`
     * accepts only a `File`/URL (no custom lazy source), so we materialize the
     * bytes into a `File`. AVIs are typically modest; true byte-range streaming for
     * multi-GB AVIs is a follow-up (needs a web-demuxer source hook).
     */
    static fromRangeSource(rangeSource: RangeSource$1, filename: string, options?: AviVideoOptions): Promise<AviVideoBackend>;
    private initialize;
    getFrame(frameIndex: number, opts?: {
        signal?: AbortSignal;
        pinned?: boolean;
    }): Promise<VideoFrame | null>;
    /** One attempt of {@link getFrame}. */
    private readFrame;
    /** Serialize decodes: one `VideoDecoder`/packet-read at a time. */
    private enqueue;
    private decodeMjpegFrame;
    private decodeWebCodecsFrame;
    get numFrames(): number;
    /**
     * Close and drop every cached frame, keeping the demuxer and decoder
     * config (see {@link VideoBackend.clearCache}). A decode in flight caches
     * the frames it still produces, and its {@link getFrame} decodes its frame
     * again if this closed it.
     */
    clearCache(): void;
    close(): void;
    /**
     * Change `cacheSize` (see {@link VideoBackend.setCacheOptions}); other
     * options are ignored. A smaller cache evicts its oldest frames at once.
     */
    setCacheOptions(options: VideoCacheOptions): void;
    /** Close and forget one cached frame; returns the bytes it held. */
    private dropFrame;
    /** Decoded size of a cached frame (read it before closing the bitmap). */
    private frameBytes;
    /** Record `frameIndex` as the frame returned last (see evictForBudget). */
    private returned;
    /**
     * Evict for the shared budget, oldest frames first, sparing the frame
     * returned last.
     */
    private evictForBudget;
    /**
     * Cache a decoded frame and return the cached one: when the frame is
     * already cached, the copy already there stays (a caller may hold it) and
     * the new one is closed.
     */
    private cacheFrame;
}

/**
 * Software H.264 decoder for mediabunny, backed by a libav.js (FFmpeg) WASM build.
 *
 * Why: on the Linux desktop build (Tauri → WebKitGTK) many machines cannot decode
 * H.264 via native WebCodecs (the GStreamer H.264 plugin is omitted for patent
 * reasons), so MP4 videos render as blank frames. This registers a mediabunny
 * `CustomVideoDecoder` that decodes H.264 entirely in WASM as a *fallback*.
 *
 * ── Zero-regression gate ──────────────────────────────────────────────────────
 * mediabunny uses a registered custom decoder UNCONDITIONALLY whenever its static
 * `supports()` returns true — it never falls back to native. So `supports()` gates
 * on a cached, async native-capability probe (`VideoDecoder.isConfigSupported`):
 * it returns true ONLY when native H.264 decode is unavailable. On macOS, Windows,
 * and Linux-with-codec, native works → `supports()` is false → native is used →
 * no regression. The probe is capability-based, not OS-based (some Linux boxes have
 * the codec; some browsers lack it).
 *
 * ── WASM delivery ─────────────────────────────────────────────────────────────
 * This module ships no WASM. The embedding app vendors the libav.js build and
 * points `configureLibavDecoder({ wasmBaseUrl })` at it; the decoder loads the
 * loader `.mjs` from that base URL at runtime. Keeps an H.264 decoder off npm and
 * out of everyone's bundle — it loads only when actually needed.
 *
 * The decode path (extradata init, AVCC→decode, PTS, B-frame reorder, I420 output)
 * was validated byte-exact vs native WebCodecs. See docs/plans for the spike.
 */

interface LibavDecoderConfig {
    /** Base URL under which the libav.js loader + wasm files are served. */
    wasmBaseUrl: string;
    /** Loader entry filename (default: the decoder-h264 variant loader). */
    loaderFileName?: string;
}
/** Configure where the libav.js WASM decoder is loaded from. Call before opening video. */
declare function configureLibavDecoder(config: LibavDecoderConfig): void;
/** True once {@link configureLibavDecoder} has been called. */
declare function isLibavDecoderConfigured(): boolean;
/**
 * Test/dev override for the native-H.264 capability the gate sees. Pass `false`
 * to force the software fallback even on a machine that CAN decode natively
 * (useful for exercising the decoder end-to-end); `undefined` clears it.
 */
declare function overrideNativeH264Decodable(value: boolean | null | undefined): void;
/**
 * Resolve (once) whether this environment can decode H.264 via native WebCodecs.
 * Must complete before the first decode so the sync `supports()` reads a ready
 * value — {@link MediaBunnyVideoBackend} awaits this in `initialize()`. Returns
 * the effective capability (honoring {@link overrideNativeH264Decodable}).
 */
declare function ensureNativeH264Probe(): Promise<boolean>;
/**
 * Synchronous view of the effective capability: `true`/`false` once resolved (or
 * overridden), `null` before. Used by the routing layer to decide MP4 →
 * MediaBunny fallback.
 */
declare function nativeH264DecodableSync(): boolean | null;
declare class LibavH264Decoder extends CustomVideoDecoder {
    private libav;
    private c;
    private pkt;
    private frame;
    private nalLen;
    private paramSets;
    private colorSpace;
    /** Exact timestamps of the packets libav has not produced a frame for yet. */
    private timestamps;
    static supports(codec: string, _config: VideoDecoderConfig): boolean;
    init(): Promise<void>;
    decode(packet: EncodedPacket): Promise<void>;
    flush(): Promise<void>;
    close(): Promise<void>;
    private emit;
    /** Extract the first SPS NAL (Annex-B, without start code) from the avcC. */
    private spsNal;
    private parseAvcC;
    private avccToAnnexB;
}
/**
 * Register the libav H.264 fallback decoder with mediabunny (idempotent) and kick
 * off the native-capability probe. No-op decode impact on machines with native
 * H.264 (see the `supports()` gate). Call after {@link configureLibavDecoder}.
 */
declare function registerLibavH264Decoder(): Promise<void>;

interface H5WorkerResponse {
    id: number;
    success: boolean;
    error?: string;
    [key: string]: unknown;
}

/**
 * Preview frame embedding option for SLP writers:
 * - `"auto"` (default): preserve already-attached preview frames, skip
 *   embedded `.pkg.slp` saves, or capture 1 frame if a non-embedded video
 *   backend is already attached and readable.
 * - `true`: capture 1 preview frame (best-effort; never fails a save).
 * - `false` or `0`: omit the `/preview` group completely.
 * - positive integer `N`: store up to `N` preview frames.
 */
type PreviewOption = "auto" | boolean | number;

/**
 * The layout an SLP save writes, and the process-wide switch for it.
 *
 * sleap-io.js reads both SLP layouts: the 2.x layout (compound pose tables,
 * which SLEAP and sleap-io < 0.10 open) and format 3.0 (every table a group of
 * columns, Python sleap-io 0.10). Every SLP writer takes a `slpVersion`
 * option:
 *
 * - `"auto"` (the default) writes the 2.x layout unless the labels need format
 *   3.0 (see `resolveSlpVersion` in `write.ts` for the rule);
 * - `"v2"` always writes the 2.x layout;
 * - `"v3"` always writes format 3.0.
 *
 * The switch ({@link setV3Defaults}, or in Node the environment variable
 * `SLEAP_IO_V3_DEFAULTS=1`) makes `"auto"` write format 3.0 for the whole
 * process, as Python sleap-io's `set_v3_defaults`. Explicit options win over
 * it.
 *
 * This module has no HDF5 dependency.
 */
/** The `slpVersion` option of every SLP writer. */
type SlpVersion = "auto" | "v2" | "v3";
/** The layout a save writes, once `"auto"` is decided. */
type SlpLayout = "v2" | "v3";
/** The environment variable that turns on the format 3.0 defaults (Node). */
declare const V3_DEFAULTS_ENV = "SLEAP_IO_V3_DEFAULTS";
/**
 * Turn the format 3.0 defaults on or off for this process: with them on, every
 * save with `slpVersion: "auto"` writes format 3.0. Explicit options win.
 *
 * @param enabled `true` to turn them on, `false` to turn them off, `null` to
 *   defer to the environment variable `SLEAP_IO_V3_DEFAULTS` again (Node).
 * @throws {TypeError} If `enabled` is not `true`, `false` or `null`.
 */
declare function setV3Defaults(enabled: boolean | null): void;
/**
 * Whether the format 3.0 defaults are on for this process: the value set with
 * {@link setV3Defaults}, or else, in Node, whether `SLEAP_IO_V3_DEFAULTS` is
 * `1`, `true`, `yes` or `on` (in any case).
 */
declare function getV3Defaults(): boolean;

/**
 * The image format embedded frames are stored in (`imageFormat` /
 * `imageQuality` of the SLP writers), as Python sleap-io's `image_format` /
 * `image_quality`: option checks, and turning one frame into the bytes stored
 * for it.
 *
 * With an explicit format, a frame already encoded in that format that needs
 * no red/blue swap is stored verbatim (image files, or encoded bytes a backend
 * returns); everything else is decoded to RGB and encoded in the format.
 * Without one, the writers keep the format they always used (see
 * `planEmbedding`).
 *
 * @module
 */

/** Formats new embeds can be stored in. `"jpeg"` is accepted as `"jpg"`. */
type EmbedImageFormat = "png" | "jpg";
/** The stored names {@link checkEmbedImageFormat} accepts. */
declare const EMBED_IMAGE_FORMATS: readonly EmbedImageFormat[];
/**
 * Check and normalize the `imageFormat` / `imageQuality` options, as Python
 * sleap-io's `_check_embed_image_format`.
 *
 * @param imageFormat - `undefined`/`null` (the writers' default), `"png"`,
 *   `"jpg"` or `"jpeg"`, in any case.
 * @param imageQuality - `undefined`/`null` for the encoder default, a JPEG
 *   quality (0-100) with `"jpg"` or a PNG compression level (0-9) with
 *   `"png"`.
 * @returns `"png"`, `"jpg"`, or `null` when no format was given.
 * @throws Error If the format is not one of {@link EMBED_IMAGE_FORMATS}, or
 *   the quality is given without an explicit format or out of its range.
 */
declare function checkEmbedImageFormat(imageFormat: string | null | undefined, imageQuality?: number | null): EmbedImageFormat | null;

/**
 * Which frame images `saveSlp` / `saveSlpToBytes` embed, as Python sleap-io's
 * `embed`: `true`/`"all"` (all labeled frames and suggestions), `"user"`,
 * `"suggestions"`, `"user+suggestions"`, `"source"` (no images; restore the
 * source video), `false` (no embedding), or an explicit list of
 * `[video, frameIdx]` pairs. `"all+suggestions"` is kept as an alias of
 * `"all"`.
 */
type EmbedOption = boolean | string | Array<[Video, number]>;
/**
 * Thrown when an `onProgress` callback returns `false` during an embedding
 * save, as Python sleap-io's `ExportCancelled`. Nothing is written.
 */
declare class ExportCancelled extends Error {
    constructor(message?: string);
}
type SlpWriteOptions = {
    /**
     * Set when these bytes become the file the labels were read from (the file
     * a later in-place save patches): the save then records both the written
     * SLP layout (remembered for future `"auto"` saves, `Labels.sourceFormatId`,
     * and ending the raw-legacy exemption on format 3.0) and the category
     * catalog and instances' links it wrote, which the in-place check compares
     * with. Leave it unset for copies (drafts, exports, packages): they mutate
     * nothing on `labels`, so background autosaves or 2.x copies cannot alter
     * layout state or bypass in-place refusals until a full save to the source
     * is marked. `writeSlp`/`saveSlp` record it only after the file is written
     * (a failed write records nothing); the bytes functions record it when the
     * bytes are built, before the caller writes them, so with those prefer
     * calling {@link markSavedToSource} once the bytes are on disk.
     */
    savedToSource?: boolean;
    embed?: EmbedOption;
    restoreOriginalVideos?: boolean;
    /**
     * When embedding, also turn videos with no frames to embed into (empty)
     * embedded videos that reference the package, so it doesn't point at source
     * files that may not travel with it. Default `true`, as Python sleap-io's
     * `embed_all_videos`. `false` leaves those videos as external references.
     */
    embedAllVideos?: boolean;
    /**
     * Called as frame images are read and encoded for embedding from a
     * continuous video (`message` "Embedding frames"), then as embedded images
     * are written (`message` "Writing frames"), with `current` of `total`.
     * Already-embedded videos copy their stored images in one go and don't
     * report reading. Return `false` to cancel: the save throws
     * {@link ExportCancelled}, as Python's `progress_callback`.
     */
    onProgress?: (current: number, total: number, message?: string) => unknown;
    /**
     * Image format to store embedded frames in: `"png"` (lossless) or
     * `"jpg"` (lossy, smaller and faster to decode; `"jpeg"` is accepted and
     * stored as `"jpg"`), as Python sleap-io's `image_format`. With a format,
     * frames already encoded in it (image files, encoded bytes a backend
     * returns that need no red/blue swap, or an already-embedded video's
     * stored images) are stored verbatim and every other frame is decoded and encoded
     * in it, so an already-embedded video stored in another format is
     * converted; a grayscale video's frames are stored with one channel.
     * Unlike Python, a conversion keeps all of the video's stored images
     * (Python keeps only the frames `embed` selects), and a save without
     * `embed` converts too (Python's `embed=False` writes no images). When
     * omitted, frames are stored as before: new frames as PNG, except encoded
     * bytes a backend returns, which are kept as they are (color bytes stored
     * BGR are re-encoded as RGB PNGs), and already-embedded images copied as
     * they are.
     */
    imageFormat?: EmbedImageFormat | "jpeg";
    /**
     * Encoder setting for frames encoded with {@link imageFormat}: JPEG quality
     * (0-100, default 95) for `"jpg"`, or PNG compression level (0-9) for
     * `"png"`. Needs an explicit `imageFormat`. Frames stored verbatim keep
     * their bytes. (The streaming writer's worker compresses PNGs with the
     * platform's zlib, whose level can't be set: there 0 stores them
     * uncompressed and any other level uses its default.)
     */
    imageQuality?: number | null;
    /**
     * How the 2.x layout saves unlabelled points (`labeled` and `visible` both
     * false), which it cannot store; see {@link UnlabeledAs}. Ignored when
     * format 3.0 is written, which stores them.
     * Decided record by record: points of instances loaded from a format 3.0
     * file with `format3: "edit"` (wherever they have been merged or copied
     * since) are written as absent unless this is `"error"`; points of any other
     * instance are refused unless this is `"absent"`. Records loaded with
     * `format3: "view"` are never written.
     */
    unlabeledAs?: UnlabeledAs;
    /**
     * The layout to write: `"auto"` (the default) writes the SLP 2.x layout that
     * SLEAP and sleap-io < 0.10 open, unless the labels need format 3.0 (see
     * {@link resolveSlpVersion}); `"v2"` always writes the 2.x layout, with
     * `unlabeledAs` and dropping metadata with a warning; `"v3"` always writes
     * format 3.0, which stores everything (`unlabeledAs` is ignored).
     */
    slpVersion?: SlpVersion;
    /**
     * Whether to embed lightweight downscaled JPEG preview frame(s) in the
     * optional `/preview` HDF5 group for fast out-of-band previews when videos
     * are external/linked. One of `"auto"` (default: preserve attached previews,
     * skip embedded `.pkg.slp` saves, or capture 1 frame from an already-open
     * non-embedded backend), `true` (capture 1 frame), `false` / `0` (omit
     * `/preview`), or a positive integer frame count.
     */
    preview?: PreviewOption;
};
/**
 * How a writer of the 2.x layout handles unlabelled points, as Python
 * sleap-io's `unlabeled_as`: `"error"` throws before anything is written,
 * naming the count; `"absent"` writes them as hidden points with no location
 * (labelled, not visible, NaN coordinates), which is how a 2.x reader will
 * read them back.
 */
type UnlabeledAs = "error" | "absent";
/**
 * Decide the SLP layout of a save: `"v2"` (the 2.x layout) or `"v3"` (format
 * 3.0), as every SLP writer does before it writes anything.
 *
 * With `slpVersion: "auto"` (the default of every writer), the layout is:
 *
 * 1. the layout the labels were last saved to their source in
 *    (`savedToSource: true` or {@link markSavedToSource}), when that was
 *    format 3.0;
 * 2. the 2.x layout for labels loaded from a 3.0 file with `format3: "edit"`
 *    (the caller chose to save that layout and drop what it cannot store);
 * 3. format 3.0 when the format 3.0 defaults are on ({@link setV3Defaults});
 * 4. format 3.0 when the labels, or any of their records, were loaded from a
 *    3.0 file without `"edit"`, so a file never changes layout silently
 *    (copies, extracts and materialized labels keep this) — unless the labels
 *    were since saved to their source in the 2.x layout;
 * 5. format 3.0 when the labels hold what only format 3.0 can store: points
 *    marked as not labelled, occluded estimates (hidden points with
 *    coordinates), metadata on instances, frames or bounding boxes, unknown
 *    columns kept from a newer file, or skeletons too large for the 2.x
 *    layout's `/metadata` attribute. This warns once (`console.warn`), naming
 *    the content;
 * 6. the 2.x layout otherwise.
 *
 * Several files written together share one layout: format 3.0 if any of them
 * needs it. Pass all their labels to decide them together.
 *
 * @param labels The labels of one file, or of every file written together.
 * @param slpVersion `"auto"`, `"v2"` or `"v3"`; `"v2"` and `"v3"` are
 *   returned as they are.
 * @param options.warn Warn when `"auto"` picks format 3.0 because of content
 *   (default `true`).
 * @throws {TypeError} If `slpVersion` is not one of the three values.
 */
declare function resolveSlpVersion(labels: Labels | Iterable<Labels>, slpVersion?: SlpVersion, options?: {
    warn?: boolean;
}): SlpLayout;
/** Options for {@link markSavedToSource}. */
type MarkSavedToSourceOptions = {
    /**
     * The SLP layout the save wrote (`"v2"` or `"v3"`). When omitted, resolved
     * from `labels` with `slpVersion: "auto"` (matching a default save, without
     * warning). Pass this when the save used an explicit `slpVersion` (`"v2"` or
     * `"v3"`) that may differ from `"auto"`.
     */
    layout?: SlpLayout;
};
/**
 * Mark a full save of `labels` as written to the file they were read from (the
 * file a later in-place save patches): records both the written SLP layout
 * (remembered for future `"auto"` saves, updating `Labels.sourceFormatId`, and
 * ending the raw-legacy exemption on format 3.0) and the category catalog and
 * instances' links as they are now, which the in-place check
 * (`checkInPlaceWritable` with {@link buildExpectedSidecars}) compares with.
 *
 * Call it after the bytes of a full save (`saveSlpToBytes`,
 * `saveSlpStructureToBytes` plus the embedded frames, ...) are written to the
 * source path, before any further edit; `saveSlp` with `savedToSource: true`
 * does it after writing the file. Saving copies elsewhere needs nothing and
 * leaves `labels`'s layout and source state untouched. When the save used an
 * explicit `slpVersion` (`"v2"` or `"v3"`) that may differ from `"auto"`, pass
 * `{ layout }`. For a 2.x streaming writer, which writes no links, pass
 * `savedToSource: true` to `openSlpWriter` instead. Lazy labels with links:
 * what the file's links hold is recorded as unknown (a lazy save copies the
 * store's links, not edits of frames read), so in-place saves stay refused
 * until the file is read again or a save of materialized labels is marked.
 *
 * @throws {TypeError} If `options.layout` is set and is not `"v2"` or `"v3"`.
 */
declare function markSavedToSource(labels: Labels, options?: MarkSavedToSourceOptions): void;
/** Static header (everything except the pose frames) for {@link openSlpWriter}. */
interface SlpWriteHeader {
    skeletons: Skeleton[];
    videos: Video[];
    tracks?: Track[];
    suggestions?: SuggestionFrame[];
    identities?: Identity[];
    /**
     * The category catalog with its metadata (see `Labels.categories`). A 2.x
     * writer writes it when it opens (with no per-detection links); a format
     * 3.0 writer writes it when it finishes, before any other category a
     * detection names.
     */
    categories?: Category[];
    sessions?: RecordingSession[];
    provenance?: Record<string, unknown>;
}
/** Per-store id offsets applied while appending (see {@link SlpStreamWriter.appendStore}). */
interface AppendStoreOptions {
    /** Added to each frame's (remapped) video index. */
    videoIndexOffset?: number;
    /** Added to each instance's non-null track index. */
    trackOffset?: number;
    /** Added to each instance's skeleton index. */
    skeletonOffset?: number;
    /** Frames per append window (defaults to {@link DEFAULT_WRITE_WINDOW_FRAMES}). */
    windowFrames?: number;
    /**
     * How to write unlabelled points (see {@link UnlabeledAs}). Points of a
     * store loaded with `format3: "edit"` are written as absent unless this is
     * `"error"`; any other store's are refused unless this is `"absent"`.
     */
    unlabeledAs?: UnlabeledAs;
    /**
     * The layout this append may write, which must be the writer's (see
     * {@link openSlpWriter}): `"auto"` (the default) writes the writer's layout,
     * but a writer of the 2.x layout refuses a store loaded from a format 3.0
     * file to be kept in 3.0, so its layout never changes silently; `"v2"`
     * writes such a store in the 2.x layout anyway (unlabelled points follow
     * `unlabeledAs`, metadata is dropped with a warning); `"v3"` requires a
     * format 3.0 writer.
     */
    slpVersion?: SlpVersion;
}
/**
 * A chunked byte sink for {@link SlpStreamWriter.writeToSink} — the output-side
 * companion to the append writer. Satisfied by a browser
 * `FileSystemWritableFileStream` (OPFS / save-file-picker) and by Node's
 * `fs.WriteStream`, so the finished file need not be resident as one big
 * `Uint8Array`.
 */
interface SlpWriteSink {
    write(chunk: Uint8Array): unknown | Promise<unknown>;
    close?(): unknown | Promise<unknown>;
}
declare class SlpStreamWriter {
    private file;
    private module;
    private memPath;
    private videos;
    private skeletons;
    private tracks;
    private frameRows;
    private instRows;
    private pointRows;
    private predPointRows;
    private negativeFrames;
    private closed;
    /** The layout of the file, decided at open. */
    readonly layout: SlpLayout;
    /** Format 3.0: metadata of frame and instance rows, by output row. */
    private frameMeta;
    private instanceMeta;
    /**
     * Format 3.0: the owners of the point rows written, in row order, with
     * their per-point metadata (runs of rows without any are merged).
     */
    private pointRowOwners;
    private metaKinds;
    /**
     * The header labels, which record layout and source state when the writer
     * was opened with `savedToSource: true` and finishes.
     */
    private headerLabels;
    /** What a finished source save of the header labels records. */
    private rememberSave;
    /** The identity catalog written in the header. */
    private identities;
    private categories;
    /**
     * Format 3.0: the identity and category of each output instance row that
     * has any (links and embeddings are written at finalize).
     */
    private instanceDetections;
    private writtenFrames;
    private pendingRois;
    private pendingMasks;
    private pendingBboxes;
    private pendingCentroids;
    private pendingLabelImages;
    /** @internal — use {@link openSlpWriter}. */
    constructor(module: any, file: any, memPath: string, header: {
        videos: Video[];
        skeletons: Skeleton[];
        tracks: Track[];
        identities?: Identity[];
        categories?: Category[];
        sessions?: RecordingSession[];
    }, layout?: SlpLayout, headerLabels?: Labels | null);
    /**
     * Check, before anything of an append is written, that its content may go
     * into this writer's layout (see {@link AppendStoreOptions.slpVersion}).
     */
    private checkAppendLayout;
    /**
     * Format 3.0: record the owner of the next `rows` rows of a point table, an
     * instance with `nPoints` points (`rows` unless the writer padded or
     * truncated it to its skeleton), and its per-point metadata, if any.
     */
    private notePointRows;
    /** Format 3.0: remember metadata kinds read from a source. */
    private noteKinds;
    /**
     * Append rows to the pose tables, from row-major buffers in the 2.x column
     * order (frames: id, video, frame_idx, start, end; instances: the 10
     * columns of `INSTANCES_FIELDS`; points: x, y, visible, complete[, score]).
     * Format 3.0 drops the id columns and takes `is_negative` per frame and
     * `labeled` per point.
     */
    private appendPoseRows;
    /** Whether the header written at open holds identities and sessions. */
    private headerHas;
    /**
     * Append every frame of `store` (in windows), rebasing its ids onto the
     * running file so the store's videos/instances/points/tracks land at the
     * offsets given in `opts`. Point coordinates and all per-instance fields are
     * copied verbatim from the store's columns — no `Instance`/`LabeledFrame`
     * object is constructed. The store's frame/instance/point tables are assumed
     * ordered by frame (the SLP on-disk invariant).
     *
     * A `(video, frameIdx)` already written (by an earlier append) is SKIPPED — so
     * append overlays via {@link appendFrames} first for them to win. Frame /
     * instance / point ids are assigned from running OUTPUT counters (not the
     * store's positions), so skips leave no gaps; cross-references
     * (`from_predicted`, annotation instance links) are remapped through the
     * skipped ranges. `store` must not itself contain duplicate `(video, frameIdx)`.
     */
    appendStore(store: LazyDataStore, opts?: AppendStoreOptions): void;
    /**
     * Append a batch of already-materialized `LabeledFrame`s — the write-side of
     * an edit overlay: user-corrected or newly-added frames layered onto a lazy
     * stream. Each frame's `video`/`skeleton`/`track` is resolved against this
     * writer's header (by identity); `from_predicted` links are resolved among the
     * batch. Intended for a bounded batch (the corrected subset), so it is not
     * windowed. Interleave freely with {@link appendStore}.
     *
     * Before anything is written, each frame, instance and annotation is
     * checked against the format 3.0 file it was loaded from, if any: a record
     * loaded with `format3: "view"` throws {@link SlpViewOnlyError}; unlabelled
     * points of records loaded with `"edit"` are written as absent; those of
     * other records follow `options.unlabeledAs` (see {@link UnlabeledAs},
     * default `"error"`).
     */
    appendFrames(frames: LabeledFrame[], options?: {
        unlabeledAs?: UnlabeledAs;
        slpVersion?: SlpVersion;
    }): void;
    /**
     * Collect a store's per-frame + undistributed annotations, remapping the
     * video index (`+vOff`) and the instance link (through `outIdxOf`, `+instBase`)
     * onto the combined file. Annotations on a SKIPPED (overlaid) frame — whose
     * combined `"vid:frameIdx"` key is in `skippedKeys` — are dropped. The store's
     * map keys are `"videoIndex:frameIdx"` (array-index video).
     */
    private collectStoreAnnotations;
    /**
     * Collect a materialized frame's annotations, resolving each annotation's live
     * `instance` to its GLOBAL index via the batch's local map (`+instBase`).
     * Annotations without a live `instance` in the batch drop their link (-1).
     */
    private collectFrameAnnotations;
    /**
     * Write all accumulated annotation datasets. The per-type writers read the
     * instance link off each object, so the resolved GLOBAL index is applied via a
     * contained mutate→write→restore (source annotations are left unchanged).
     */
    private writePendingAnnotations;
    /** Write pending `negative_frames` and close the HDF5 file (shared finalize). */
    private finalizeFile;
    /** Write the pending annotations, links, metadata and negative frames. */
    private finalizeTables;
    /** Finalize the file (writes `negative_frames` if any) and return its bytes. */
    close(): Uint8Array;
    /**
     * Finalize and stream the file to `sink` in chunks, then unlink it — the
     * output-side companion to {@link appendStore}, so the finished file never has
     * to be resident as one big `Uint8Array` on the JS side. Reads the in-memory
     * HDF5 file with chunked FS reads when available (falling back to a single
     * read). `sink.close()` is awaited if present.
     *
     * @param opts.chunkBytes Chunk size (default 8 MiB).
     */
    writeToSink(sink: SlpWriteSink, opts?: {
        chunkBytes?: number;
    }): Promise<void>;
    /**
     * Release the underlying HDF5 file WITHOUT producing bytes — call to clean up
     * a writer that will not be finished (e.g. after an error). Idempotent and
     * best-effort (never throws); the file/MEMFS path are closed and unlinked.
     */
    dispose(): void;
}
/**
 * Open a streaming SLP writer: create the in-memory HDF5 file, write the header
 * (skeletons/videos/tracks/suggestions/identities/sessions/provenance), and
 * create the resizable `frames`/`instances`/`points`/`pred_points` datasets.
 * Frame data is appended later via {@link SlpStreamWriter.appendStore}.
 *
 * `header` may be a `Labels`; labels loaded with `format3: "view"` are refused
 * with {@link SlpViewOnlyError} before anything is created.
 *
 * The layout (`slpVersion: "auto"`) is decided from the header's own fields
 * (a layout remembered from a save, the `format3` choice, the v3 defaults),
 * not from what the labels hold, unlike `saveSlp` and
 * `saveSlpMergedFromStores`. So labels whose content needs format 3.0 (for
 * example points read as unlabelled with `legacyHidden: "unlabeled"` from a
 * 2.x file, or occluded estimates) open a 2.x writer: `appendStore` and
 * `appendFrames` then refuse unlabelled points (unless
 * `unlabeledAs: "absent"`) and warn about occluded estimates. Pass
 * `slpVersion: "v3"` to keep such content.
 */
declare function openSlpWriter(header: SlpWriteHeader, options?: {
    slpVersion?: SlpVersion;
    /**
     * With `Labels` as the header: the file this writer produces becomes the
     * file the labels were read from (see `SlpWriteOptions.savedToSource`),
     * recorded on `close()` or after `writeToSink`. The frames must be
     * appended in the order the labels hold them, or the recorded rows are
     * wrong.
     */
    savedToSource?: boolean;
}): Promise<SlpStreamWriter>;
/**
 * Merge N per-camera {@link LazyDataStore}s into one combined multi-video
 * `.slp`, streaming each store's frames in bounded windows (peak memory ≪ the
 * whole graph). The combined `videos` and `tracks` are the concatenation of the
 * stores' (video index and track index remapped accordingly); all stores must
 * share a structurally-identical skeleton list (the multi-camera case), which
 * becomes the combined skeleton set. Session graph / identities / suggestions /
 * provenance for the combined file are supplied via `options`.
 *
 * @returns the SLP file bytes (round-trips via `readSlpStreaming` / `readSlp`).
 */
interface MergeStoresOptions {
    /**
     * The layout of the merged file: `"auto"` (the default) writes the 2.x
     * layout unless a store needs format 3.0 (loaded from a 3.0 file without
     * `format3: "edit"`, or holding content only 3.0 can store), `"v2"` or
     * `"v3"`. See {@link resolveSlpVersion}.
     */
    slpVersion?: SlpVersion;
    sessions?: RecordingSession[];
    identities?: Identity[];
    /** The category catalog with its metadata (see `Labels.categories`). */
    categories?: Category[];
    suggestions?: SuggestionFrame[];
    provenance?: Record<string, unknown>;
    windowFrames?: number;
}
/**
 * Merge N per-camera {@link LazyDataStore}s into one combined multi-video
 * `.slp`, streaming each store's frames in bounded windows (peak memory ≪ the
 * whole graph). The combined `videos` and `tracks` are the concatenation of the
 * stores' (video index and track index remapped accordingly); all stores must
 * share a structurally-identical skeleton list (the multi-camera case), which
 * becomes the combined skeleton set. Session graph / identities / suggestions /
 * provenance for the combined file are supplied via `options`.
 *
 * @returns the SLP file bytes (round-trips via `readSlpStreaming` / `readSlp`).
 */
declare function saveSlpMergedFromStores(stores: LazyDataStore[], options?: MergeStoresOptions): Promise<Uint8Array>;
/**
 * Like {@link saveSlpMergedFromStores}, but streams the combined file to `sink`
 * in chunks instead of returning bytes — so neither the input `Labels` graph nor
 * the whole output is ever fully resident. Use with a browser
 * `FileSystemWritableFileStream` (OPFS / save picker) or Node `fs.WriteStream`.
 */
declare function saveSlpMergedToSink(stores: LazyDataStore[], sink: SlpWriteSink, options?: MergeStoresOptions & {
    chunkBytes?: number;
}): Promise<void>;
declare function saveSlpToBytes(labels: Labels, options?: SlpWriteOptions): Promise<Uint8Array>;
/**
 * Main-thread half of the streaming pkg.slp writer (Phase 2 / Task 2.1, see
 * spike/write-bseam-device): write the small structure ONLY — labels,
 * skeletons, tracks, suggestions, metadata, and `videos_json` (marking
 * embedded videos per the same plan `saveSlpToBytes` would use) — but SKIP
 * the big `video{i}/video` embedded-image datasets (and their sibling
 * `frame_numbers`/`frame_sizes`). A Web Worker later opens the resulting file
 * in append mode and adds those datasets directly to disk via the raw-copy
 * path (see `buildSerializableEmbedPlan`), so a desktop save of a many-GB
 * pkg.slp never needs to hold the embedded image bytes in the wasm heap on
 * the main thread.
 *
 * Shares its setup (embed-mode resolution, lazy materialization, the
 * `embed:"source"` rebuild, and embedding plan computation) with
 * `saveSlpToBytes` via the private `writeSlpBytes` helper — the two functions
 * differ only in whether `writeEmbeddedVideoData` runs afterward, and in that
 * this one plans a new embed of a continuous video WITHOUT reading its frames
 * (the worker encodes and appends them; see `appendEncodedVideos` in
 * stream-embed.ts).
 *
 * @returns SLP bytes containing the structure only. NOT a directly-loadable
 *   embedded pkg.slp on its own if the plan embeds anything (the videos_json
 *   claims embedded images that aren't actually present yet) — it is an
 *   intermediate artifact meant to be completed by the worker's append step.
 */
declare function saveSlpStructureToBytes(labels: Labels, options?: SlpWriteOptions): Promise<Uint8Array>;
/**
 * Build the exact JSON string written into the `/metadata` `json` attribute by
 * {@link writeMetadata}. Exposed so the in-place saver can re-emit that attribute
 * (via {@link writeLabelTablesInPlace}) without re-serializing the whole file.
 * The caller decides WHEN metadata actually changed and passes this into
 * {@link buildLabelTableUpdate}'s `metadataJson` option; a value-only pose edit
 * leaves it unset so the attribute is untouched.
 *
 * By default the JSON holds the skeletons in the legacy `skeletons` and
 * `nodes` keys, as a 2.x file stores them. With `omitSkeletons: true` it
 * leaves those keys out, as a file with the `/skeletons_json` dataset (every
 * format 3.0 file this version writes) stores it; the skeletons are then
 * {@link buildSkeletonsJson}. For an in-place save of a file with the
 * dataset, pass the metadata with `omitSkeletons: true`, or pass the full form
 * together with `skeletonsJson` (the writers then drop the two keys, so the
 * file never holds two copies of its skeletons); the full form without
 * `skeletonsJson` is refused, since the skeletons in it would be lost.
 */
declare function buildMetadataJson(labels: Labels, options?: {
    omitSkeletons?: boolean;
}): string;
/**
 * Build the exact text of the `/skeletons_json` dataset that
 * {@link writeMetadata} writes for a format 3.0 file: one
 * `{name, nodes, edges, symmetries}` object per skeleton, in skeleton order,
 * serialized as Python sleap-io serializes it. The in-place saver passes it
 * as {@link LabelTableUpdate}'s `skeletonsJson` when the skeletons changed.
 */
declare function buildSkeletonsJson(labels: Labels): string;
/**
 * Serialize `tracks` to the exact per-track JSON strings written into the
 * `tracks_json` dataset. Shared by {@link writeTracks} and the in-place
 * writability gate ({@link buildExpectedSidecars}) so the gate's comparison to
 * the on-disk `tracks_json` is byte-exact.
 */
declare function buildTracksJson(tracks: Array<{
    name: string;
}>): string[];
/**
 * Serialize `suggestions` to the exact per-suggestion JSON strings written into
 * the `suggestions_json` dataset. Shared by {@link writeSuggestions} and the
 * in-place writability gate so the comparison is byte-exact.
 */
declare function buildSuggestionsJson(suggestions: SuggestionFrame[], videos: Video[]): string[];
/**
 * A cheap per-video signature — filename(s), shape, and embedded-flag — that
 * uniquely identifies a video WITHOUT reproducing the full `videos_json`
 * serialization (which depends on backend metadata and is easy to diff
 * spuriously). Used by the in-place writability gate to refuse an edit that
 * added/removed/repointed a video (which would leave `videos_json` — and the
 * embedded `video{i}` groups — stale relative to the rewritten frames table).
 * The caller builds the on-disk side from the videos it parsed on open, and the
 * expected side (via {@link buildExpectedSidecars}) from the current labels.
 */
declare function buildVideoSignatures(videos: Video[]): string[];
/** The five mutable label tables as `number[][]` matrices (shared row builder). */
interface LabelTableRows {
    frames: number[][];
    instances: number[][];
    points: number[][];
    predPoints: number[][];
    negativeFrames: number[][];
}
/**
 * Build the `frames`/`instances`/`points`/`pred_points`/`negative_frames` row
 * matrices from `labels`, exactly as the eager writer would serialize them.
 *
 * Shared by {@link writeLabeledFrames} (the full save path) and
 * {@link buildLabelTableUpdate} (the in-place save path) so both emit
 * byte-identical columns using the same field-name constants. Contains no HDF5
 * I/O — pure `Labels` → `number[][]`.
 *
 * Content loaded with `format3: "view"` (the labels, or any frame, instance or
 * annotation) is refused, since a caller may build an in-place update from
 * these rows by hand. Unlabelled points are written as absent; for the
 * `unlabeledAs` rule and the metadata warning, use {@link buildLabelTableUpdate}.
 *
 * @throws {SlpViewOnlyError} For view-only labels or records.
 */
declare function buildLabelTableRows(labels: Labels): LabelTableRows;
/** One label table as logical rows + its column (field) names. */
interface LabelTable {
    fields: string[];
    rows: number[][];
}
/**
 * The small, mutable structure of a `.pkg.slp`, ready to patch in place. Each
 * table is `{ fields, rows }` (logical `number[][]`, layout-agnostic — the writer
 * packs it into whatever on-disk layout the target dataset uses). `metadataJson`
 * is set only when metadata actually changed (caller decides) so a value-only
 * pose edit leaves the `/metadata` attribute untouched.
 */
interface LabelTableUpdate {
    frames: LabelTable;
    instances: LabelTable;
    points: LabelTable;
    predPoints: LabelTable;
    negativeFrames?: LabelTable;
    metadataJson?: string;
    /**
     * The new text of the `/skeletons_json` dataset (see
     * {@link buildSkeletonsJson}), set only when the skeletons changed. Written
     * only into a file that has the dataset, over its value in place (h5wasm
     * cannot delete a dataset): the dataset keeps its byte size and the text is
     * padded with NUL bytes, so text longer than the dataset can't be written
     * (see {@link checkInPlaceWritable}). A file without the dataset keeps its
     * skeletons in the `/metadata` attribute, which {@link metadataJson} carries.
     */
    skeletonsJson?: string;
    /**
     * The `sourceFormat` of the labels the update was built from (see
     * `Labels.sourceFormat`). A view-only source is refused by every in-place
     * function; labels loaded from a 3.0 file with `format3: "edit"` build a
     * 2.x update, which never patches their 3.0 file.
     */
    sourceFormat?: SlpSourceFormat | null;
    /**
     * The layout of the update: absent or `"v2"` for the 2.x tables
     * (`fields` as the 2.x columns, plus `negativeFrames`), `"v3"` for format
     * 3.0 (`fields` as the 3.0 columns of each pose table, `is_negative` in
     * `frames`, and {@link metadata}). A 3.0 update patches a 3.0 file column by
     * column.
     */
    layout?: SlpLayout;
    /**
     * Why `"auto"` chose format 3.0 for the update, when the labels' content
     * decided it (for example occluded points): named by
     * {@link checkInPlaceWritable} when a 2.x file can't take the update.
     */
    layoutReasons?: string[];
    /**
     * Format 3.0: the record metadata of `/instances` and `/frames`, and the
     * per-point metadata of `/points` and `/pred_points` (which an in-place
     * save does not patch: labels holding any go to a full save).
     */
    metadata?: {
        instances: Record<string, MetadataColumn>;
        frames: Record<string, MetadataColumn>;
        points?: Record<string, MetadataColumn>;
        pred_points?: Record<string, MetadataColumn>;
    };
    /**
     * Format 3.0: `false` when the labels carry unknown columns of the pose
     * tables whose rows no longer line up with the records (see
     * column-carry.ts); the file then needs a full save, which drops them.
     */
    unknownColumnsAligned?: boolean;
}
/**
 * Build a {@link LabelTableUpdate} from `labels` — the in-place counterpart to
 * the eager writer. Reuses {@link buildLabelTableRows} so the columns are
 * byte-identical to a full save. `negativeFrames` is always included (possibly
 * with 0 rows) so an in-place save can also empty an existing `negative_frames`
 * table when the user removed all negative frames. Pass `opts.metadataJson`
 * (e.g. from {@link buildMetadataJson}) only when metadata changed, and
 * `opts.skeletonsJson` (from {@link buildSkeletonsJson}) only when the
 * skeletons of a file with the `/skeletons_json` dataset changed.
 *
 * The layout follows `opts.slpVersion` (default `"auto"`, decided without a
 * warning, see {@link resolveSlpVersion}): labels loaded from a format 3.0 file
 * (without `format3: "edit"`) build a 3.0 update, patched into their file
 * column by column. An update of lazy labels materializes them (in either
 * layout: the update holds every row).
 *
 * @returns The update. Lazy labels are materialized first
 *   (`labels.materialize()`), so they are eager afterwards.
 * @throws {SlpViewOnlyError} For labels loaded with `format3: "view"`.
 * @throws {Error} For unlabelled points with `unlabeledAs: "error"` (see
 *   {@link UnlabeledAs}), in the 2.x layout.
 */
declare function buildLabelTableUpdate(labels: Labels, opts?: {
    metadataJson?: string;
    skeletonsJson?: string;
    unlabeledAs?: UnlabeledAs;
    slpVersion?: SlpVersion;
}): LabelTableUpdate;
/** One on-disk compound member's identity (for the writability gate). */
interface OnDiskMember {
    name: string;
    /** HDF5 datatype class id (`H5Tget_class`): 0=int, 1=float, 8=enum. */
    typeClass: number;
    /** Member size in bytes. */
    size?: number;
    /** Whether the integer member is signed (h5wasm reports float as unsigned). */
    signed?: boolean;
    /** Rows of the column (`layout: "columns"` only). */
    rows?: number;
    /** For an enum member, its members' names and values. */
    enumMembers?: Record<string, number>;
}
/** On-disk shape/layout of one label table, as seen by the writability gate. */
interface OnDiskTable {
    /** Current row count (axis-0 extent). */
    rows: number;
    /** Column count (matrix width, or compound member count). */
    cols: number;
    /**
     * Storage layout: a 2-D numeric matrix, a 1-D compound record dataset, or
     * (format 3.0) a group of 1-D columns.
     */
    layout: "flat" | "compound" | "columns";
    /** Whether the dataset is chunked (⇒ resizable on axis 0). */
    chunked?: boolean;
    /**
     * Compound members (`layout: "compound"`), or the group's columns
     * (`layout: "columns"`).
     */
    members?: OnDiskMember[];
    /**
     * Format 3.0: the record metadata on disk, by key (the kind of its
     * `values`, and whether it has a `present` column).
     */
    metadata?: Record<string, {
        kind: MetadataKind | null;
        present: boolean;
    }>;
}
/** The on-disk state of the label tables the gate inspects. */
interface OnDiskTables {
    frames?: OnDiskTable;
    instances?: OnDiskTable;
    points?: OnDiskTable;
    predPoints?: OnDiskTable;
    negativeFrames?: OnDiskTable;
}
/** Result of {@link checkInPlaceWritable}. */
type InPlaceWritable = {
    ok: true;
} | {
    ok: false;
    reason: string;
};
/** Minimal `getDatasetMeta` shape consumed by {@link onDiskTableFromMeta}. */
interface DatasetMetaLike {
    shape?: number[];
    metadata?: {
        chunks?: unknown;
        compound_type?: {
            members?: Array<{
                name: string;
                type: number;
                size?: number;
                signed?: boolean;
                enum_type?: {
                    members?: Record<string, number>;
                } | null;
            }>;
        };
    };
}
/**
 * Convert a `getDatasetMeta` result (from the streaming reader) into an
 * {@link OnDiskTable} for the writability gate. Returns `undefined` when the
 * dataset is absent. Detects compound vs flat from the presence of
 * `compound_type.members`, and resizability from the presence of `chunks`.
 */
declare function onDiskTableFromMeta(meta: DatasetMetaLike | null | undefined): OnDiskTable | undefined;
/**
 * Describe a format 3.0 table (a group of 1-D columns) for the writability
 * gate, from the `getDatasetMeta` result of each column (the worker's, or
 * h5wasm's `{ shape, metadata }`) and, for `/instances` and `/frames`, of each
 * metadata key's `values` (with its `kind` attribute, if any) and whether it
 * has `present`.
 */
declare function onDiskColumnTableFromMeta(columns: Readonly<Record<string, DatasetMetaLike>>, metadata?: Readonly<Record<string, {
    values: DatasetMetaLike;
    kindAttr?: unknown;
    present: boolean;
}>>): OnDiskTable;
/**
 * Describe the label tables of an open h5wasm file for the writability gate,
 * in whichever layout each is stored (see {@link onDiskTableFromMeta} and
 * {@link onDiskColumnTableFromMeta}).
 */
declare function onDiskTablesFromFile(file: any): OnDiskTables;
/**
 * The JSON sidecar datasets/attribute that the in-place writer does NOT rewrite
 * but which the label tables reference by index — so an edit that changed any of
 * them would leave the (rewritten) tables pointing into stale sidecar data. The
 * gate compares these to prove the save is confined to the label tables (+ the
 * `/metadata` json attr). `tracks_json` / `suggestions_json` are the on-disk
 * per-element JSON string arrays; `metadataJson` is the `/metadata` `json`
 * attribute string. `null` means the dataset/attr is absent.
 *
 * The video SET is covered SEMANTICALLY via `videos` (per-video signatures, see
 * {@link buildVideoSignatures}) rather than a byte-exact `videos_json` compare.
 *
 * The category catalog (`/categories/name` and `meta_*`) is covered: an edit
 * of `Labels.categories` refuses, so the caller re-saves the whole file.
 * `expected` must come from {@link buildExpectedSidecars}; `onDisk` may give
 * `categories` (build it with `buildExpectedSidecars` from the labels as
 * loaded), and otherwise the catalog the labels were read with is used.
 *
 * The instances' identity and category links (`/identity/links`,
 * `/categories/links`) are covered by `linksChanged` on the expected side: an
 * instance whose category, identity or their scores differ from what was read
 * or last marked saved to the source (see model/loaded-links.ts) refuses.
 *
 * NOT covered here (the in-place path is only safe for edits that leave these
 * unchanged; the caller must guarantee it, and the app's post-write verify is the
 * final backstop): `identities_json`, `sessions_json`, the links of detections
 * other than instances, and the annotation datasets
 * (rois/masks/bboxes/centroids/label_images) — their serializers are complex
 * and reproducing them risks spurious refusals. Extending the gate to those is
 * a follow-up.
 */
interface OnDiskSidecars {
    tracksJson: string[] | null;
    suggestionsJson: string[] | null;
    metadataJson: string | null;
    /**
     * The text of the `/skeletons_json` dataset, without trailing NUL padding;
     * `null` (or absent) when the file has no such dataset, which means its
     * skeletons are in {@link metadataJson}. On the expected side,
     * {@link buildExpectedSidecars} sets it to {@link buildSkeletonsJson}. See
     * {@link onDiskSkeletonsJson} to read both fields from an open file.
     */
    skeletonsJson?: string | null;
    /**
     * On the on-disk side: the byte size of the `/skeletons_json` dataset
     * (its `S<n>`), the most text an in-place save can write into it. When
     * absent, the UTF-8 length of {@link skeletonsJson} is used.
     */
    skeletonsJsonBytes?: number;
    /** Per-video signatures (see {@link buildVideoSignatures}). */
    videos: string[] | null;
    /**
     * The category catalog (`Labels.categories`, names and metadata) as JSON,
     * `null` when empty. Optional on the on-disk side: without it, the check
     * uses the expected side's {@link loadedCategories}.
     */
    categories?: string | null;
    /**
     * Set by {@link buildExpectedSidecars} on the expected side: the catalog
     * as the labels read it from their file (or as a full save marked as
     * written to it recorded it, see {@link markSavedToSource}). Used when the
     * on-disk side gives no `categories`.
     */
    loadedCategories?: string | null;
    /**
     * Set by {@link buildExpectedSidecars} on the expected side: whether an
     * instance's identity or category link changed since it was read or last
     * saved. An in-place save does not rewrite `/identity/links` or
     * `/categories/links`, so the check refuses then.
     */
    linksChanged?: boolean;
    /**
     * Set by {@link buildExpectedSidecars} on the expected side: whether any
     * instance has an identity or category link. Then a change of the number
     * of `/instances` rows refuses too, since the links index rows.
     */
    hasInstanceLinks?: boolean;
    /**
     * Set by {@link buildExpectedSidecars} when the labels' source file was
     * last written from lazy labels with links, whose links on disk are not
     * known (see `markSavedToSource`): the check refuses.
     */
    linksUnknown?: boolean;
}
/**
 * Serialize the sidecars a `labels` would write, for exact comparison against
 * {@link OnDiskSidecars} in {@link checkInPlaceWritable}. Reuses the same
 * serializers the full writer uses ({@link buildTracksJson},
 * {@link buildSuggestionsJson}, {@link buildMetadataJson}) so the comparison is
 * byte-exact.
 */
declare function buildExpectedSidecars(labels: Labels): OnDiskSidecars;
/**
 * Decide whether `update` can be written into `onDisk` IN PLACE, or whether the
 * caller must fall back to a full re-save. NOT writable when:
 *  - any table's compound members include an HDF5 enum/bool (typeClass 8) —
 *    Python-written points store `visible`/`complete` this way and h5wasm cannot
 *    write them; OR
 *  - a table's row count changes (structural edit) but the on-disk dataset is
 *    contiguous (not chunked ⇒ not resizable) — an old file written before the
 *    chunked-table change (value-only edits are fine on contiguous); OR
 *  - the track set/order or the suggestions changed — the in-place writer does
 *    NOT rewrite `tracks_json` / `suggestions_json`, so the (rewritten) instances
 *    table's `track` indices would point into a STALE `tracks_json` → silent
 *    track/suggestion corruption on reload (the HIGH bug this guards); OR
 *  - the VIDEO SET changed (a video was added/removed/repointed) — the in-place
 *    writer does NOT rewrite `videos_json` or the embedded `video{i}` groups, so
 *    the (rewritten) frames table's `video` indices would point into a stale
 *    video list. Compared semantically via per-video signatures
 *    ({@link buildVideoSignatures}), not a byte-exact `videos_json` diff; OR
 *  - the `/metadata` json changed (e.g. a skeleton or provenance edit) but
 *    `update.metadataJson` was not set to carry that change into the attr.
 *
 * A pose/point/visibility/score/track-membership-preserving edit still passes.
 *
 * CALLER CONTRACT:
 *  - `onDisk` MUST describe every label table that actually exists on disk
 *    (frames/instances/points/pred_points/negative_frames) — an omitted table
 *    skips its resizability check here; the post-resize assertion inside
 *    {@link writeLabelTablesInPlace} is the loud backstop if one is missed.
 *  - This gate proves confinement for the label tables + tracks + suggestions +
 *    videos + metadata ONLY. It does NOT check `identities_json`, `sessions_json`,
 *    or the annotation datasets (rois/masks/bboxes/centroids/label_images). The
 *    in-place path therefore ASSUMES those are unchanged; the caller (app) MUST
 *    NOT route an edit that touches them to in-place (route it to a full re-save),
 *    and its post-write verify is the final backstop.
 * Pure function (no I/O): the caller reads `sidecars.onDisk` from the file (the
 * videos it parsed on open) and builds `sidecars.expected` via
 * {@link buildExpectedSidecars}.
 */
declare function checkInPlaceWritable(update: LabelTableUpdate, onDisk: OnDiskTables, sidecars: {
    onDisk: OnDiskSidecars;
    expected: OnDiskSidecars;
}): InPlaceWritable;
/**
 * Read the `/skeletons_json` sidecar of an open h5wasm file for
 * {@link OnDiskSidecars}: its text without NUL padding and its stored byte
 * size, or `{ skeletonsJson: null }` when the file has no such dataset (its
 * skeletons are then in the `/metadata` attribute).
 */
declare function onDiskSkeletonsJson(file: any): {
    skeletonsJson: string | null;
    skeletonsJsonBytes?: number;
};
/**
 * Patch the label tables of an ALREADY-OPEN, writable h5wasm `File` (opened r+ /
 * mode `"a"`) in place from `update`, then (if `update.metadataJson` is set)
 * replace the `/metadata` `json` attribute. Works on any open h5wasm File —
 * Node FS, MEMFS, or the bridged write device (the streaming worker).
 *
 * DATA SAFETY: only the frames/instances/points/pred_points/negative_frames
 * datasets and the `/metadata` attribute are ever referenced — the embedded
 * `video{i}/video` groups are never opened, read, or written. The caller is
 * responsible for having gated with {@link checkInPlaceWritable} (and, ideally,
 * a post-write verify) before calling this: the gate proves the edit is confined
 * to these tables (tracks/suggestions/metadata unchanged or carried). As a
 * backstop for an incomplete gate, each per-table resize is asserted to have
 * actually taken effect (h5wasm silently no-ops resize on a non-resizable
 * dataset) — a resize that can't happen THROWS here rather than writing ghost
 * rows, so the caller falls back to a full re-save.
 *
 * IF THIS THROWS, THE FILE MAY BE PARTLY WRITTEN: checks run before the first
 * write catch what they can, but a failure after it (an I/O error, the
 * read-back check of HDF5 booleans, a resize the gate did not see) leaves
 * some tables patched. The caller must then do a full save to the same
 * target.
 *
 * Does NOT flush or close the file — the caller owns the file lifecycle.
 */
declare function writeLabelTablesInPlace(file: any, update: LabelTableUpdate): void;
/**
 * Serializable projection of one raw-copyable {@link EmbedPlanEntry}, safe to
 * pass across a Web Worker boundary via `structuredClone` (Task 1.1 of the
 * streaming pkg.slp writer). Contains only plain data — no `Video`/backend
 * instances, functions, or open file handles — so a worker holding ONLY this
 * entry plus read access to the SOURCE file (via
 * {@link SerializableEmbedPlan.sourcePath}) can locate and copy the video's
 * stored embedded images into the destination file without ever touching the
 * live `Labels` graph.
 */
type SerializableEmbedEntry = {
    /**
     * Destination video index — this video's position in `labels.videos` of the
     * file being WRITTEN. NOT assumed to equal the video's index in the SOURCE
     * file (videos can be added/removed/reordered between load and save); the
     * actual source location is carried separately in `sourceDataset`/
     * `sourceGroup` below.
     */
    videoIndex: number;
    /**
     * The SOURCE file's HDF5 dataset path holding the raw encoded blobs (e.g.
     * `"video0/video"`), read directly off the live backend's `dataset`
     * property (`VideoBackend.dataset`) — the same path `Hdf5VideoBackend` /
     * `StreamingHdf5VideoBackend` use internally for `getFrameBuffer`
     * (delegated through `CropVideoBackend` for a cropped video). This is the
     * authoritative source location; it is never derived from `videoIndex`.
     */
    sourceDataset: string;
    /**
     * The SOURCE file's HDF5 GROUP containing `sourceDataset` and its sibling
     * `frame_numbers` / `frame_sizes` / `source_video` datasets/group — derived
     * by stripping a trailing `"/video"` from `sourceDataset` (mirrors
     * `StreamingHdf5VideoBackend.ensureLoaded`'s `groupPath` derivation). The
     * worker reads `{sourceGroup}/frame_numbers` etc. from the SOURCE file and
     * writes the copy under `video{videoIndex}` in the destination.
     */
    sourceGroup: string;
    /** Stored image format (`VideoBackend.embeddedFormat`), e.g. "png"/"jpg". */
    format: string;
    /**
     * Stored channel order (`VideoBackend.embeddedChannelOrder`), e.g.
     * "RGB"/"BGR".
     */
    channelOrder: string;
    /**
     * The FULL stored source frame numbers being preserved, in storage order
     * (the raw path always copies the entire stored set regardless of embed
     * mode — semantics A; see {@link planEmbedding}). Always non-empty:
     * `planEmbedding` skips 0-frame videos before they can reach this builder.
     */
    frameNumbers: number[];
    /**
     * Plain-object `source_video` lineage (from {@link sourceVideoDict}), or
     * `null` when this video has no separate source to record. The worker
     * writes this into the destination's `{group}/source_video` HDF5 group
     * using the same JSON/attr logic as {@link writeSourceVideoJson}, without
     * needing the live `Labels`/`Video` object.
     */
    sourceVideoJson: Record<string, unknown> | null;
    /**
     * The source dimensions to record on the copied dataset, as Python (see
     * {@link EmbeddedVideoAttrs}). Optional: an older plan without it writes no
     * dimension attributes.
     */
    videoAttrs?: EmbeddedVideoAttrs;
};
/**
 * Serializable projection of one "encode" {@link EmbedPlanEntry}: a video
 * whose frames are read on the main thread and encoded + appended by the
 * streaming writer's worker (see {@link appendEncodedVideos}). That is a new
 * embed of a continuous video (e.g. an mp4), or, with `imageFormat`, an
 * already-embedded video converted to that format (its stored images are
 * read as stored). Only returned when {@link buildSerializableEmbedPlan} is
 * called with `allowEncode`.
 */
type SerializableEncodeEntry = {
    /** This video's position in `labels.videos` (and its `video{i}` group). */
    videoIndex: number;
    /** Source frame numbers to embed, sorted. Empty for an empty embedded video. */
    frameNumbers: number[];
    /**
     * Stored image format of every frame: `"png"`, or the `imageFormat` the
     * plan was built with (`"png"` / `"jpg"`).
     */
    format: string;
    /**
     * True when the format was chosen with `imageFormat`: frames already
     * encoded in it are stored verbatim, the rest are encoded in it, and a
     * grayscale video's frames keep one channel (see `encodeFrameAs`).
     * Absent or false: every frame is a PNG, as before the option existed.
     */
    formatChosen?: boolean;
    /**
     * JPEG quality / PNG compression level for encoded frames (`imageQuality`),
     * or null/absent for the encoder default.
     */
    quality?: number | null;
    /** Channel order recorded for the stored images, e.g. "RGB". */
    channelOrder: string;
    /** Plain-object `source_video` lineage, or `null` (see the raw entry). */
    sourceVideoJson: Record<string, unknown> | null;
    /** The source dimensions to record on the dataset, as Python. */
    videoAttrs: EmbeddedVideoAttrs;
};
/**
 * Fully `structuredClone`-safe embed plan handed to the streaming writer's Web
 * Worker (Task 1.1): raw-copy `entries` for already-embedded videos, plus
 * (opt-in) `encodeEntries` for new embeds of continuous videos — see
 * {@link buildSerializableEmbedPlan}.
 */
type SerializableEmbedPlan = {
    /**
     * On-disk path of the SOURCE pkg.slp that every entry's `sourceDataset` /
     * `sourceGroup` are relative to. A single shared path is sufficient because
     * this task's scope is re-saving ONE already-embedded file; a future
     * "merge multiple pkg.slp sources into one" scenario would need to move
     * this onto each entry instead.
     */
    sourcePath: string;
    entries: SerializableEmbedEntry[];
    /**
     * New embeds of continuous videos, written by `appendEncodedVideos`.
     * Always empty unless {@link buildSerializableEmbedPlan} was called with
     * `allowEncode`.
     */
    encodeEntries: SerializableEncodeEntry[];
};
/**
 * Project a `planEmbedding` result into a worker-transportable
 * {@link SerializableEmbedPlan} (Task 1.1 of the streaming pkg.slp writer).
 * Reuses `planEmbedding` for video
 * selection/frameNumbers (no re-derivation of that logic), then strips each
 * raw entry down to plain data a worker can act on without the live `Labels`/
 * `Video`/backend objects.
 *
 * By default, throws if `planEmbedding` selected a `kind: "encode"` entry for
 * any video: a new embed of a continuous video, or, with an `imageFormat`, an
 * already-embedded video stored in another format, which is converted. So a
 * raw-copy re-save that passes `imageFormat` needs `allowEncode` whenever a
 * video converts. With `allowEncode`, those are returned as `encodeEntries`
 * instead (planned without reading any frame), for `appendEncodedVideos`
 * (stream-embed.ts) to read, encode and append.
 *
 * @param labels Labels to save (already-open embedded video backends).
 * @param embedMode Same `embed` option as `saveSlpToBytes`/`planEmbedding`.
 * @param sourcePath On-disk path of the SOURCE pkg.slp; the worker opens it
 *   via its own read bridge to copy the embedded groups from. Unused when
 *   there are no raw entries.
 * @throws Error if any selected video would use the "encode" path (a new
 *   embed, or a conversion to `imageFormat`) without `allowEncode`, or a
 *   raw-copyable video's backend exposes no
 *   `dataset` to locate its source embedded group by.
 */
declare function buildSerializableEmbedPlan(labels: Labels, embedMode: EmbedOption, sourcePath: string, options?: {
    /**
     * Also plan new embeds of continuous videos, and conversions of
     * already-embedded videos to `imageFormat` (`encodeEntries`), instead of
     * throwing, without reading their frames. Use with the same `embed`,
     * `embedAllVideos` and image options as the structure write, so the two
     * agree.
     */
    allowEncode?: boolean;
    /** As {@link SlpWriteOptions.embedAllVideos}; only with `allowEncode`. */
    embedAllVideos?: boolean;
    /**
     * As {@link SlpWriteOptions.imageFormat}: the format `encodeEntries` are
     * stored in. An already-embedded video stored in another format becomes
     * an encode entry (a conversion), which needs `allowEncode`. Use the same
     * as the structure write.
     */
    imageFormat?: SlpWriteOptions["imageFormat"];
    /** As {@link SlpWriteOptions.imageQuality}. */
    imageQuality?: number | null;
}): Promise<SerializableEmbedPlan>;
/**
 * The source video's dimensions recorded on an embedded video dataset, as
 * Python sleap-io's `frames`/`height`/`width`/`channels`/`fps` attributes: the
 * UNCROPPED frame for a cropped video (the embedded pixels are the full source
 * frame), and the channel-forced shape for a grayscale one. `null` when the
 * shape isn't known.
 */
type EmbeddedVideoAttrs = {
    frames: number;
    height: number;
    width: number;
    channels: number;
    fps: number | null;
} | null;

/**
 * Main-thread half of the streaming NEW-embed: read each frame a
 * {@link SerializableEncodeEntry} embeds and hand it to the streaming writer's
 * worker, which encodes it (PNG, or the entry's chosen format) and appends it
 * straight to the destination file
 * (`embed-encode-worker.ts`). The UI thread only reads frames (an mp4 already
 * decodes in its own worker) and passes them on, so a long export never holds
 * it, and only a few frames are ever in memory at once.
 *
 * Order of use: write the structure with `saveSlpStructureToBytes`, open the
 * written file with `StreamingH5Writer.openWrite` (or `openAppend` when raw
 * entries need copying too), then call {@link appendEncodedVideos} with the
 * `encodeEntries` of `buildSerializableEmbedPlan(..., { allowEncode: true })`.
 *
 * @module
 */

/** One frame handed to the worker. Its buffer or bitmap is transferred. */
type EncodeFramePayload = {
    kind: "bitmap";
    bitmap: ImageBitmap;
} | {
    kind: "pixels";
    data: Uint8Array;
    width: number;
    height: number;
    channels: number;
    /** RGBA by construction (an `ImageData`): the worker drops the alpha. */
    rgba: boolean;
}
/** Encoded bytes stored as they are: PNG, or JPEG for a "jpg" video. */
 | {
    kind: "png";
    bytes: Uint8Array;
} | {
    kind: "jpg";
    bytes: Uint8Array;
};
/** Where encoded videos are written; `StreamingH5Writer` implements it. */
interface EncodedVideoSink {
    beginEncodedVideo(entry: SerializableEncodeEntry, collapseToGray: boolean): Promise<void>;
    appendEncodedFrame(frameIdx: number, frame: EncodeFramePayload): Promise<void>;
    endEncodedVideo(): Promise<{
        framesWritten: number;
    }>;
}
type AppendEncodedVideosOptions = {
    /**
     * As {@link SlpWriteOptions.onProgress}: called with frames done of all
     * frames (`message` "Embedding frames"); return `false` to cancel, which
     * throws {@link ExportCancelled}.
     */
    onProgress?: SlpWriteOptions["onProgress"];
    /** Frames handed to the worker but not yet written (default 4). */
    maxInFlight?: number;
    /**
     * Supply a video's frames yourself — e.g. PNGs a native tool (ffmpeg) is
     * writing — instead of decoding them from its backend. Called once per video
     * with the frame numbers it will embed, in order; return a reader for them,
     * or null to decode from the backend. Encoded PNG bytes are stored as-is.
     */
    frameReader?: (video: Video, frameNumbers: readonly number[]) => Promise<ExternalFrameReader | null>;
};
/** Frames of one video from outside its backend (see `frameReader`). */
interface ExternalFrameReader {
    /**
     * The frame (e.g. PNG bytes), asked for in the order announced. Encoded
     * bytes and pixels must be in RGB channel order.
     */
    read(frameIdx: number): Promise<VideoFrame | null>;
    /** Called when the video is done, or the export fails or is cancelled. */
    close(): Promise<void> | void;
}
/**
 * Read, hand over and append every frame of each new-embed entry, one video at
 * a time, through `sink` (an open `StreamingH5Writer`). Throws if any frame
 * can't be read or written (the caller discards the partial file), and
 * {@link ExportCancelled} when `onProgress` returns `false`.
 */
declare function appendEncodedVideos(sink: EncodedVideoSink, labels: Labels, entries: SerializableEncodeEntry[], options?: AppendEncodedVideosOptions): Promise<void>;

/**
 * Streaming HDF5 file access via Web Worker.
 *
 * This module provides a high-level API for accessing remote HDF5 files
 * using HTTP range requests for efficient streaming. The actual HDF5
 * operations run in a Web Worker where synchronous XHR is allowed.
 *
 * @module
 */

/**
 * Options for opening a streaming HDF5 file.
 */
interface StreamingH5Options {
    /** URL to h5wasm IIFE bundle. Defaults to CDN. */
    h5wasmUrl?: string;
    /** Filename hint for the HDF5 file. */
    filenameHint?: string;
    /**
     * Extra HTTP request headers forwarded to the worker's `openUrl`. When
     * non-empty, the worker buffer-downloads the file (authenticated) instead of
     * using header-free `createLazyFile` range streaming.
     */
    headers?: Record<string, string>;
}
/**
 * A lazy random-access byte source backed by native reads (e.g. a Tauri
 * `read_range` command). The streaming Worker pulls slices on demand through a
 * SharedArrayBuffer + `Atomics` bridge (the "B-seam" range reader), so large
 * files are never fully materialized in WASM memory. `readRange` runs on the
 * MAIN thread (the Worker cannot do the native IPC itself).
 */
interface RangeSource {
    /** Total file size in bytes. */
    size: number;
    /** Read `[offset, offset + length)`; may return fewer bytes at EOF. */
    readRange: (offset: number, length: number) => Promise<Uint8Array>;
}
/** Type guard for {@link RangeSource}. */
declare function isRangeSource(source: unknown): source is RangeSource;
/**
 * Service one B-seam byte-request against the shared control/data buffers: read
 * `[offset, offset + length)` via `reader`, copy the bytes into `dataArea`
 * (clamped to BOTH the requested length and the data-area size), publish the
 * returned length in `control[1]` (RETLEN), then set `control[0]` = READY (`2`)
 * and `notify` — RETLEN is stored BEFORE the READY release so a Worker's
 * `Atomics.wait`/load (acquire) sees a consistent (length, data) pair. On a read
 * failure, publishes 0 bytes + READY so the Worker gets a clean short read / EOF
 * instead of hanging.
 *
 * Extracted from {@link StreamingH5File}'s Worker message handler so the
 * (otherwise Worker-gated) main-thread half of the protocol is unit-testable.
 * @internal
 */
declare function serviceRangeBridge(control: Int32Array, dataArea: Uint8Array, reader: (offset: number, length: number) => Promise<Uint8Array>, offset: number, length: number): Promise<void>;
/**
 * A random-access, disk-backed write target (e.g. a Tauri native file handle).
 * The write counterpart to {@link RangeSource}: a Worker's writable Emscripten
 * device pushes bytes through a SharedArrayBuffer + `Atomics` bridge (the
 * "write B-seam"), and `writeAt`/`truncate`/`close` run on the MAIN thread
 * (the Worker cannot do the native IPC itself). `readAt` supports read-modify
 * writes against the same backing store (e.g. re-reading a partially written
 * region) without opening a second handle.
 */
interface RangeSink {
    /** Write `bytes` at `[offset, offset + bytes.length)`. */
    writeAt(offset: number, bytes: Uint8Array): Promise<void>;
    /** Read `[offset, offset + length)`; may return fewer bytes at EOF. */
    readAt(offset: number, length: number): Promise<Uint8Array>;
    /** Truncate (or extend) the backing store to exactly `length` bytes. */
    truncate(length: number): Promise<void>;
    /** Flush and release the underlying handle. */
    close(): Promise<void>;
}
/**
 * Service one B-seam write request against the shared control buffer and data
 * area: copy `[0, length)` out of `dataArea` (the bytes the Worker staged
 * there), write them to `sink` at `offset`, publish the outcome in
 * `control[1]` (RESULT: `0` = ok, `-1` = error), then set `control[0]` = READY
 * (`2`) and `notify` — RESULT is stored BEFORE the READY release so a
 * Worker's `Atomics.wait`/load (acquire) sees a consistent result. On a write
 * failure, publishes RESULT = -1 + READY so the Worker gets a clean error
 * instead of hanging.
 *
 * Extracted (mirroring {@link serviceRangeBridge}) so the (otherwise
 * Worker-gated) main-thread half of the write protocol is unit-testable.
 * @internal
 */
declare function serviceWriteBridge(control: Int32Array, dataArea: Uint8Array, sink: RangeSink, offset: number, length: number): Promise<void>;
/**
 * Service one B-seam truncate request against the shared control buffer:
 * `truncate` the sink to `length`, publish the outcome in `control[1]`
 * (RESULT: `0` = ok, `-1` = error) BEFORE setting `control[0]` = READY (`2`)
 * and `notify`ing, mirroring {@link serviceWriteBridge}'s ordering so the
 * Worker's acquire load always sees a consistent result.
 *
 * Extracted so the main-thread half of the truncate protocol is
 * unit-testable without a Worker.
 * @internal
 */
declare function serviceTruncateBridge(control: Int32Array, sink: RangeSink, length: number): Promise<void>;
/**
 * Source types supported by the streaming HDF5 file.
 */
type StreamingH5Source = string | ArrayBuffer | Uint8Array | File | RangeSource;
/**
 * A streaming HDF5 file handle that uses a Web Worker for range request access.
 *
 * This class provides an API similar to h5wasm.File but operates via message
 * passing to a worker where createLazyFile enables HTTP range requests.
 */
declare class StreamingH5File {
    private worker;
    private messageId;
    private pendingMessages;
    private _keys;
    private _isOpen;
    private rangeReader?;
    private rangeControl?;
    private rangeData?;
    constructor();
    private handleMessage;
    private handleError;
    private send;
    /**
     * Initialize the h5wasm module in the worker.
     */
    init(options?: StreamingH5Options): Promise<void>;
    /**
     * Open a remote HDF5 file for streaming access via URL.
     *
     * The scheme is resolved on the MAIN thread (the worker cannot import the
     * scheme gate): `gs://`/`gcs://` are mapped to `storage.googleapis.com`, and
     * `s3://`/`az://`/`abfs://` fail fast with a redacted {@link RemoteIOError}.
     * Google Drive is NOT supported on the streaming worker path (Drive requires a
     * buffered, interstitial-following download, not range streaming); a Drive URL
     * throws a redacted {@link RemoteIOError} directing the caller to the
     * non-streaming reader. The worker only ever fetches an already-resolved
     * http(s) URL.
     *
     * @param url - URL to the HDF5 file (must support HTTP range requests)
     * @param options - Optional settings
     */
    open(url: string, options?: StreamingH5Options): Promise<void>;
    /**
     * Open a local File object using WORKERFS (zero-copy).
     *
     * @param file - File object from file input or drag-and-drop
     * @param options - Optional settings
     */
    openLocal(file: File, options?: StreamingH5Options): Promise<void>;
    /**
     * Open an HDF5 file from an ArrayBuffer or Uint8Array.
     *
     * @param buffer - ArrayBuffer or Uint8Array containing the HDF5 file data
     * @param options - Optional settings
     */
    openBuffer(buffer: ArrayBuffer | Uint8Array, options?: StreamingH5Options): Promise<void>;
    /**
     * Open an HDF5 file from a lazy {@link RangeSource} via the B-seam bridge.
     *
     * The Worker registers a custom Emscripten device whose synchronous `read`
     * blocks on `Atomics.wait` over a SharedArrayBuffer; this main thread services
     * each request by calling `readRange` and waking the Worker. Requires
     * cross-origin isolation (SharedArrayBuffer / COOP+COEP).
     */
    openRange(source: RangeSource, options?: StreamingH5Options): Promise<void>;
    /**
     * Service a Worker byte-request: read via the app's `readRange`, copy the
     * bytes into the shared data area, then wake the (blocked) Worker. STATE is
     * stored last (release) so the Worker's `Atomics.wait` return (acquire) sees
     * the data + returned length.
     */
    private serviceRangeRequest;
    /**
     * Open an HDF5 file from any supported source.
     *
     * @param source - URL string, File, ArrayBuffer, Uint8Array, or RangeSource
     * @param options - Optional settings
     */
    openAny(source: StreamingH5Source, options?: StreamingH5Options): Promise<void>;
    /**
     * Whether a file is currently open.
     */
    get isOpen(): boolean;
    /**
     * Get the root-level keys in the file.
     */
    keys(): string[];
    /**
     * Get the keys (children) at a given path.
     */
    getKeys(path: string): Promise<string[]>;
    /**
     * Get an attribute value.
     */
    getAttr(path: string, name: string): Promise<unknown>;
    /**
     * Get all attributes at a path.
     */
    getAttrs(path: string): Promise<Record<string, unknown>>;
    /**
     * Get dataset metadata (shape, dtype, and the raw h5wasm `metadata`) without
     * reading values. `metadata` carries the layout details the in-place
     * writability gate needs — `compound_type.members` (per-member dtype class,
     * used to detect Python's non-writable enum/bool columns) and `chunks` (⇒
     * resizable). Pass this straight to `onDiskTableFromMeta`.
     */
    getDatasetMeta(path: string): Promise<{
        shape: number[];
        dtype: string;
        metadata?: Record<string, unknown>;
    }>;
    /**
     * Read a dataset's value.
     *
     * @param path - Path to the dataset
     * @param slice - Optional slice specification (array of [start, end] pairs)
     */
    getDatasetValue(path: string, slice?: Array<[number, number] | []>): Promise<{
        value: unknown;
        shape: number[];
        dtype: string;
    }>;
    /**
     * Close the file and terminate the worker.
     */
    close(): Promise<void>;
}
/**
 * A streaming HDF5 file WRITER that uses a Web Worker's writable Emscripten
 * device (the write B-seam) to stream bytes to a {@link RangeSink} instead of
 * materializing the file in WASM MEMFS. Mirrors {@link StreamingH5File}'s
 * worker plumbing (message correlation, `send`, error handling), but its
 * Worker registers a writable device whose `read`/`write`/`setattr`
 * (ftruncate) block on the SAB bridge — so `handleMessage` must service THREE
 * Worker->main request types (range reads for read-modify-write, writes, and
 * truncates) ahead of the id-correlated response branch.
 */
declare class StreamingH5Writer {
    private worker;
    private messageId;
    private pendingMessages;
    private appendProgressCb?;
    private destSink?;
    private sourceReader?;
    private control?;
    private data?;
    constructor();
    private handleMessage;
    private handleError;
    private send;
    /**
     * Initialize the h5wasm module in the worker.
     */
    init(h5wasmUrl?: string): Promise<void>;
    /**
     * DUAL-BRIDGE FOUNDATION: open TWO h5wasm files at once in the Worker through
     * ONE SharedArrayBuffer bridge — a read-only SOURCE (backed by `source`, a
     * {@link RangeSource}) and a read+write DEST (backed by `destSink`, a
     * {@link RangeSink}, opened in h5wasm append mode `"a"`). Every bridged
     * request is tagged `target: 'source' | 'dest'` by the Worker so
     * {@link handleMessage} can route it to the right reader/sink (see there).
     *
     * The caller is responsible for having already opened `destPath` on the
     * native side in APPEND mode (no truncate — e.g. via a `write_open_append`-
     * style command) so `destSize`'s pre-existing bytes are actually present on
     * disk; this method does not create or truncate the destination file itself.
     * `destSize` seeds the Worker's writable device with the dest file's REAL
     * current size (rather than 0) so h5wasm's file-size probe can see — and
     * read — the pre-existing content instead of treating the file as empty.
     *
     * Requires cross-origin isolation (SharedArrayBuffer / COOP+COEP).
     */
    openAppend(destSink: RangeSink, destPath: string, destSize: number, source: RangeSource, sourceFilename: string, h5wasmUrl?: string): Promise<void>;
    /**
     * Worker port of `writeEmbeddedVideoData` (write.ts) for the RAW path ONLY:
     * copies each {@link SerializableEmbedEntry}'s stored embedded-image blobs
     * from the open SOURCE file into a new `video{videoIndex}` group in the open
     * DEST file (both opened via {@link openAppend}), streamed in bounded byte
     * windows so peak JS memory stays ~one window rather than the whole
     * concatenated video. Mirrors the real writer's create-empty -> resize ->
     * write_slice pattern and its #213 backstop (throws rather than writing a
     * file with dropped images).
     *
     * Does NOT close either file — call {@link close} afterward (which sends
     * the Worker's `close` message, tearing down both the source and dest
     * mounts via `closeAppendFiles`).
     */
    appendEmbeddedVideos(entries: SerializableEmbedEntry[], onProgress?: (done: number, total: number) => void): Promise<H5WorkerResponse>;
    /**
     * Streaming new-embed (see `appendEncodedVideos`): start writing
     * `entry`'s `video{i}` group in the open DEST file. `collapseToGray` makes
     * the worker keep one channel of each frame, as a grayscale video's reads.
     */
    beginEncodedVideo(entry: SerializableEncodeEntry, collapseToGray: boolean): Promise<void>;
    /**
     * Encode (in the worker: PNG, or the entry's chosen format) and append one
     * frame of the video begun with {@link beginEncodedVideo}. The frame's
     * bitmap or buffer is transferred, so the caller must not use it afterwards.
     */
    appendEncodedFrame(frameIdx: number, frame: EncodeFramePayload): Promise<void>;
    /** Finish the begun video: its frame index datasets and attributes. */
    endEncodedVideo(): Promise<{
        framesWritten: number;
    }>;
    /**
     * SINGLE-file write B-seam for the in-place label save: open ONLY the DEST
     * file (`destPath`, backed by `destSink`) in h5wasm append mode `"a"` (no
     * truncate), no source file. The counterpart to {@link openAppend} that
     * {@link updateLabelsInPlace} uses to patch the small label tables of an
     * existing `.pkg.slp` without re-copying its embedded video.
     *
     * The caller must have already opened `destPath` on the native side in a
     * NON-truncating mode so its pre-existing bytes are intact; `destSize` seeds
     * the Worker's writable device with the file's real current size. Requires
     * cross-origin isolation (SharedArrayBuffer / COOP+COEP).
     */
    openWrite(destSink: RangeSink, destPath: string, destSize: number, h5wasmUrl?: string): Promise<void>;
    /**
     * Patch the open DEST file's label tables in place from `update` (see
     * {@link openWrite}). Each table's `number[][]` rows are pre-flattened to a
     * row-major `Float64Array` here and TRANSFERRED to the Worker (rather than
     * structured-cloning a nested array), which packs them into the on-disk layout
     * (flat matrix or compound record), overwrites `/skeletons_json` when
     * `update.skeletonsJson` is set and the file has it, and replaces the
     * `/metadata` json attr when `update.metadataJson` is set. Never touches any `video{i}/video` group.
     * If it rejects, the file may be partly written: do a full save to the
     * same target (see `writeLabelTablesInPlace`).
     */
    updateLabelsInPlace(update: LabelTableUpdate): Promise<H5WorkerResponse>;
    /**
     * SINGLE-file OPFS write B-seam (Scenario A — browser large save). Opens a DEST
     * file backed by an OPFS `FileSystemSyncAccessHandle` that the WORKER owns and
     * writes to synchronously. Unlike {@link openWrite}/{@link openAppend}, this
     * needs NO SharedArrayBuffer, NO Atomics bridge, and NO cross-origin isolation
     * (COOP/COEP) — the whole read/write/truncate loop runs in-thread against the
     * sync handle — so it works on plain static hosting (e.g. GitHub Pages).
     *
     * `destSize` 0 (default) creates a FRESH file; a non-zero size opens an existing
     * OPFS file non-truncating (append mode, for later re-embed). The caller drives
     * the SLP write against the opened dest file, then calls {@link close}.
     */
    openWriteOpfs(opfsPath: string, destSize?: number, h5wasmUrl?: string): Promise<void>;
    /**
     * DUAL OPFS append (browser re-save / Save As of an already-embedded pkg.slp).
     * Reads the SOURCE `sourceFile` (the file the user opened) on-demand via WORKERFS
     * and writes the DEST straight to the OPFS file at `destOpfsPath` via the
     * sync-handle device — both in-Worker, so NO SharedArrayBuffer / cross-origin
     * isolation. The dest is seeded with `structureBytes` (the small labels/metadata
     * structure from {@link saveSlpStructureToBytes}, WITHOUT embedded images) and
     * opened append-mode; call {@link appendEmbeddedVideos} afterwards to copy the
     * big `video{i}/video` datasets from source to dest, then {@link close}.
     */
    openAppendOpfs(destOpfsPath: string, sourceFile: File, structureBytes: Uint8Array, sourceFilename?: string, h5wasmUrl?: string): Promise<void>;
    /**
     * Close the file and terminate the worker. Best-effort: if the worker-side
     * close fails, the worker is still terminated so no handle is leaked.
     */
    close(): Promise<void>;
}
/**
 * Check if streaming via Web Worker is supported in the current environment.
 */
declare function isStreamingSupported(): boolean;
/**
 * Open a remote HDF5 file with streaming support.
 *
 * @param url - URL to the HDF5 file
 * @param options - Optional settings
 * @returns A StreamingH5File instance
 */
declare function openStreamingH5(url: string, options?: StreamingH5Options): Promise<StreamingH5File>;
/**
 * Open an HDF5 file from any supported source using a Web Worker.
 *
 * This is the recommended way to open HDF5 files in the browser as it
 * offloads all h5wasm operations to a Web Worker, avoiding main thread blocking.
 *
 * @param source - URL string, File object, ArrayBuffer, or Uint8Array
 * @param options - Optional settings
 * @returns A StreamingH5File instance
 *
 * @example
 * ```typescript
 * // From URL
 * const file = await openH5Worker("https://example.com/data.h5");
 *
 * // From File (file input)
 * const file = await openH5Worker(inputElement.files[0]);
 *
 * // From ArrayBuffer
 * const file = await openH5Worker(arrayBuffer);
 * ```
 */
declare function openH5Worker(source: StreamingH5Source, options?: StreamingH5Options): Promise<StreamingH5File>;

/**
 * Video backend for embedded images in HDF5 files accessed via streaming.
 *
 * This backend uses StreamingH5File (Web Worker + range requests) instead of
 * a synchronous h5wasm File object, making it suitable for browser environments
 * where the SLP file is loaded via HTTP range requests.
 *
 * Reads one frame at a time via hyperslab slicing (issue #135) rather than
 * loading and caching the entire per-video dataset. Supports 2D padded, 1D
 * concatenated (with `frame_sizes`), and variable-length (vlen) blob layouts;
 * see {@link readEmbeddedFrameBytes}.
 */
declare class StreamingHdf5VideoBackend implements VideoBackend {
    filename: string;
    dataset?: string | null;
    shape?: [number, number, number, number];
    fps?: number;
    /** Source frame numbers with a stored image (storage order). */
    frameNumbers: number[];
    private h5file;
    private datasetPath;
    private frameNumberToIndex;
    private format;
    private channelOrder;
    private frameSizes;
    private legacy;
    private metaCache;
    /**
     * Deferred (lazyVideoMetadata) backend: constructed WITHOUT per-video HDF5
     * reads. The first getFrame() reads frame_numbers/frame_sizes/attrs on demand
     * (ensureLoaded) so a many-video pkg.slp opens fast and pays the per-video
     * cost only for videos actually viewed.
     */
    private deferred;
    private loaded;
    private loadPromise;
    constructor(options: {
        filename: string;
        h5file: StreamingH5File;
        datasetPath: string;
        frameNumbers?: number[];
        frameSizes?: number[];
        format?: string;
        channelOrder?: string;
        shape?: [number, number, number, number];
        fps?: number;
        /** Build without per-video reads; ensureLoaded() fetches them on first use. */
        deferred?: boolean;
    });
    /** Whether a deferred backend has fetched its per-video metadata yet. */
    get isLoaded(): boolean;
    /**
     * Read the per-video HDF5 metadata skipped at load (lazyVideoMetadata):
     * frame_numbers (source→storage map + true source frame count), frame_sizes
     * (1D concatenated layout), and format/channel_order/dimensions from the
     * dataset attrs. Idempotent — the first getFrame() triggers it. Afterwards
     * `shape[0]` reflects the real source frame count, so the seekbar spans the
     * whole video (not just the embedded/labeled frames). No-op when not deferred.
     */
    ensureLoaded(): Promise<void>;
    getFrame(frameIndex: number): Promise<VideoFrame | null>;
    get embeddedFormat(): string;
    get embeddedChannelOrder(): string;
    getFrameBuffer(frameNumber: number): Promise<Uint8Array | null>;
    probeShape(sourceFrameCount?: number): Promise<void>;
    /**
     * Crop pushdown hook (Item 1 of JS issue #153). Always returns `null`: this
     * streaming embedded backend stores opaque encoded blobs (PNG/JPEG) or
     * per-frame-indexed raw rows, neither of which can be spatially hyperslabbed
     * without first decoding the whole frame. Pushdown is structurally impossible
     * here, so the crop wrapper falls back to full-decode + `cropFrame`. (A raw
     * rank-4 chunked HDF5 pixel-array backend, which COULD push down over the
     * worker's `dataset.slice`, does not exist in the JS port yet; see backend.ts
     * `readCrop` doc.) Short-circuits before any network read.
     */
    readCrop(): Promise<null>;
    /** Build a single-frame reader bound to the streaming worker file. */
    private buildReader;
    close(): void;
}

type ImageBytesReader = (path: string) => Promise<Uint8Array>;
/** Override the image-bytes reader. Pass `null` to fall back to the default. */
declare function setImageBytesReader(reader: ImageBytesReader | null): void;
/** The effective reader: explicit override if set, else the registered default. */
declare function getImageBytesReader(): ImageBytesReader | null;

/** A `[min, max]` intensity window mapped to 0..255 for display. */
type DisplayRange = [number, number];
/** Smallest and largest finite values (NaN/NaN when there are none). */
declare function pixelMinMax(data: PixelTypedArray): {
    min: number;
    max: number;
};
/** Options for {@link rawToRgba}. */
interface RawToRgbaOptions {
    /** Read channels 0-2 as RGB (else channel 0 as gray). */
    rgb: boolean;
    /** Invert after mapping (TIFF MinIsWhite). */
    invert?: boolean;
}
/**
 * Map native pixels to 8-bit RGBA with a display range: `range[0]` → 0,
 * `range[1]` → 255, linear and clamped; NaN → 0; alpha is always 255. A
 * degenerate range (`max <= min`) thresholds at `min`.
 */
declare function rawToRgba(raw: Pick<RawPixelFrame, "data" | "width" | "height" | "channels">, range: DisplayRange, opts: RawToRgbaOptions): Uint8ClampedArray<ArrayBuffer>;
/** Keep one channel of a raw frame (Python's `img[..., [c]]`). */
declare function selectRawChannel(raw: RawPixelFrame, channel: number): RawPixelFrame;
/**
 * Crop (and pad) a raw frame exactly like `cropFrame` crops an 8-bit one:
 * `crop` is `[x1, y1, x2, y2]` (x2/y2 exclusive, may exceed the frame), and
 * out-of-bounds pixels take `fill` (scalar, or one value per channel) in
 * native units.
 */
declare function cropRawFrame(raw: RawPixelFrame, crop: CropRect, fill?: Fill): RawPixelFrame;

/**
 * Image-sequence frame extensions (parity with Python `ImageVideo.EXTS`): one
 * image per frame. PNG/JPEG/BMP decode in both a browser (`createImageBitmap`)
 * and Node (`skia-canvas`); TIFF decodes everywhere with the built-in TIFF
 * reader.
 */
declare const IMAGE_EXTENSIONS: string[];
/**
 * Order of the frames of a `File[]` image sequence:
 *
 * - `"name"` (default): by file name, character by character, as Python
 *   sleap-io orders the images of a folder (`img1`, `img10`, `img2`). Labels
 *   refer to frames by index, so a folder labeled there must come in the same
 *   order here.
 * - `"natural"`: by file name with numbers compared as numbers (`img1`,
 *   `img2`, `img10`).
 * - `"given"`: the order of the list.
 */
type ImageFileOrder = "name" | "natural" | "given";
/**
 * The image files among `files`, as the frames of an image sequence. A browser
 * hands over picked or dropped files in arbitrary order, along with any others
 * in the folder, so files without an image extension ({@link IMAGE_EXTENSIONS})
 * and hidden files are dropped, and the rest sorted (by path within the picked
 * folder, when there is one). A list in which no file has an image extension,
 * or with nameless `Blob`s, is returned as it is: there is nothing to go by.
 */
declare function selectImageFiles(files: Blob[], order?: ImageFileOrder): Blob[];
interface ImageVideoOptions {
    /**
     * Image paths, one per frame (used as names when `files` is given; defaults
     * to the `File` names, or `image_<i>` for a nameless `Blob`).
     */
    filename?: string[];
    /**
     * The image files themselves (`File[]` / `Blob[]`), so that no reader is
     * needed. Alone, they are filtered to images and sorted by name (see
     * {@link selectImageFiles} and `fileOrder`); with `filename`, frame i is
     * `files[i]`, as given.
     */
    files?: Blob[];
    /** Order of `files` given without `filename` (default `"name"`). */
    fileOrder?: ImageFileOrder;
    /** Byte reader; defaults to the globally-injected reader (`image-source`). */
    reader?: ImageBytesReader;
    /**
     * Optional `[frames, H, W, C]` from `.slp` metadata. When given, H/W/C are
     * trusted (frame count is always `filename.length`) and the first frame is
     * not decoded up front.
     */
    shape?: [number, number, number, number];
    /** Byte budget for the raw-bytes cache tier (default 128 MB). */
    bytesCacheBytes?: number;
    /** Byte budget for the decoded-frame cache tier (default 64 MB). */
    decodedCacheBytes?: number;
    /** Max concurrent prefetch reads (default 6). */
    prefetchConcurrency?: number;
    /** Frames to read ahead in the direction of travel (default 8; 0 disables). */
    prefetchAhead?: number;
    /** Frames to read behind the direction of travel (default 2). */
    prefetchBehind?: number;
    /**
     * Display range for TIFF frames deeper than 8 bits (see
     * {@link ImageVideoBackend.displayRange}).
     */
    displayRange?: DisplayRange;
    /** Memory budget shared with other backends' frame caches. */
    cacheBudget?: FrameCacheBudget;
}
/**
 * Indices to prefetch around `current`, biased ahead in the direction of travel
 * (`current` vs the previous index `last`). Reading is the dominant cost, so we
 * read ahead where the user is most likely to go next, plus a couple behind for
 * back-stepping. Clamped to `[0, length)` and excludes `current`. Pure.
 */
declare function computePrefetchWindow(current: number, last: number | null, length: number, ahead: number, behind: number): number[];
declare class ImageVideoBackend implements VideoBackend {
    filename: string[];
    shape: [number, number, number, number];
    private reader;
    private files;
    private _dtype;
    private explicitRange;
    private autoRange;
    private autoRangePromise;
    /** Bumped by the `displayRange` setter (frames decoded before are stale). */
    private rangeGen;
    private bytesCache;
    private decodedCache;
    private inflight;
    private prefetchConcurrency;
    private prefetchAhead;
    private prefetchBehind;
    private lastIndex;
    private prefetchGen;
    /**
     * The in-flight auto-prefetch promise from the most recent `getFrame`. Resolves
     * when that window finishes (or is superseded). Exposed for coordination/tests;
     * callers normally ignore it.
     */
    lastPrefetch: Promise<void>;
    /** This backend's part of a shared {@link FrameCacheBudget}, if any. */
    private share;
    private constructor();
    /**
     * Build a backend, inferring `shape` by decoding `filename[0]` once (cached)
     * when no `shape` is supplied — parity with Python `VideoBackend.img_shape`
     * (`read_test_frame` -> `_read_frame(0)`; index 0, not "first available").
     */
    static create(opts: ImageVideoOptions): Promise<ImageVideoBackend>;
    /**
     * Native sample type: `"uint8"` for PNG/JPEG/BMP, or the TIFF's own type
     * (e.g. `"uint16"`). Known once a frame has been read (frame 0 is read at
     * construction unless a `shape` was given).
     */
    get dtype(): PixelDtype | undefined;
    /**
     * Display range for TIFF frames deeper than 8 bits: `[min, max]` mapped to
     * 0..255, the same for every frame (no flicker). Defaults to the min/max
     * of the first frame that can be read and is not blank; assign a range to
     * override, or `null` to go back to the default. 8-bit images are shown as stored unless a range is set.
     */
    get displayRange(): DisplayRange | null;
    set displayRange(range: DisplayRange | null);
    /** Decode frame bytes: TIFF via the built-in reader, else `decodeEncoded`. */
    private decodeFrame;
    /** Display range of a deep TIFF sequence, estimated once. */
    private tiffAutoRange;
    /**
     * Min/max of the first deep TIFF frame that can be read and is not blank
     * (one single value), else of the first blank one; null when no frame has a
     * finite value. Looks at the leading frames, then at `frameIndex` (already
     * decoded to `raw`).
     */
    private estimateRange;
    /**
     * Frame `frameIndex` in native units: a TIFF's own samples (e.g. uint16),
     * or 8-bit pixels for PNG/JPEG/BMP (1 channel when the video is
     * grayscale, else RGB). `null` past the last frame or when aborted.
     */
    getRawFrame(frameIndex: number, opts?: GetRawFrameOptions): Promise<RawPixelFrame | null>;
    getFrame(frameIndex: number, opts?: GetFrameOptions): Promise<VideoFrame | null>;
    /**
     * The image file's own encoded bytes for `frameIndex` (PNG, JPEG, ...), as
     * read from disk, without decoding them; `null` past the last frame. Used to
     * embed a frame verbatim when it is already in the stored format.
     */
    getEncodedBytes(frameIndex: number): Promise<Uint8Array | null>;
    /**
     * Read a frame's encoded bytes, serving from the bytes tier when present (no
     * network) and coalescing concurrent reads of the same frame via `inflight` so
     * a getFrame and a prefetch never read the same file twice.
     */
    private startRead;
    /**
     * Read a window of frames' bytes into the bytes tier, concurrency-capped, and
     * cancellable: a later prefetch (or a jump) bumps the generation so in-flight
     * workers stop pulling new frames. Resolves when this window finishes or is
     * superseded. Frames already cached or in flight are skipped.
     */
    prefetch(indices: number[]): Promise<void>;
    /** Compute and launch the read-ahead window for `frameIndex` (fire-and-forget). */
    private triggerPrefetch;
    /**
     * Cheap liveness probe: attempt to read frame 0's ENCODED bytes (no decode),
     * serving from / seeding the bytes cache. Resolves `true` when the read
     * succeeds, `false` when it throws (missing file, unreadable path, injected
     * reader that rejects). Never throws.
     *
     * When {@link create} is given a `shape` it skips the up-front frame-0 decode,
     * so the returned backend can look healthy while pointing at media that isn't
     * there (issue #213). This lets the SLP loader — or any consumer that opens a
     * backend from stored metadata — confirm the first frame is reachable and drop
     * the backend if not.
     */
    probeFirstFrame(): Promise<boolean>;
    /**
     * Drop both cache tiers (read bytes and decoded frames), keeping the file
     * list and reader (see {@link VideoBackend.clearCache}). Read-ahead stops
     * starting new reads; reads already in flight still land in the bytes tier.
     * Frames returned earlier stay usable (`ImageData` is never closed).
     */
    clearCache(): void;
    /**
     * Change `bytesCacheBytes`, `decodedCacheBytes`, `prefetchAhead` and/or
     * `prefetchBehind` (see {@link VideoBackend.setCacheOptions}); other
     * options are ignored. A smaller tier evicts its least recently used
     * entries at once; read-ahead sizes apply from the next `getFrame`.
     */
    setCacheOptions(options: VideoCacheOptions): void;
    /**
     * Evict for the shared budget: decoded frames first (rebuilt from the bytes
     * tier without a read), then read bytes, least recently used first.
     * `ImageData` is never closed, so frames returned earlier stay usable.
     */
    private evictForBudget;
    close(): void;
}

/**
 * A path decomposed for cross-platform reasoning: backslashes normalized to `/`,
 * a Windows `drive` letter (`"C:"`, no slash) split out, and the remaining
 * segments in `parts` (with `.` and empty segments dropped, `..` preserved).
 */
interface PosixPath {
    /** Whether the path is rooted (leading `/`, a UNC `//`, or a `drive` + `/`). */
    absolute: boolean;
    /** Windows drive prefix like `"C:"` (no trailing slash), or `null`. */
    drive: string | null;
    /**
     * A UNC / network-share root (leading `\\` or `//`, e.g. `\\server\share`).
     * Tracked separately so it round-trips as `//…` and is not collapsed to a
     * single-slash POSIX root — which on Windows would silently re-root the path
     * to the current drive and lose the share (issue #213).
     */
    unc: boolean;
    /** Path segments after the root/drive. */
    parts: string[];
}
/**
 * Parse a path string into a {@link PosixPath}. Handles UNC (`\\server\share`),
 * POSIX absolute (`/a/b`), Windows drive-absolute (`C:/a/b` or `C:\a\b`),
 * Windows drive-relative (`C:a`), and relative (`a/b`) forms. Never throws.
 */
declare function parsePath(p: string): PosixPath;
/** Render a {@link PosixPath} back to a forward-slash string. Inverse of {@link parsePath}. */
declare function formatPath(pp: PosixPath): string;
/** Final path segment (cross-platform), or `""` for a rootless empty path. */
declare function posixBasename(p: string): string;
/** Directory portion of a path (cross-platform), preserving root/drive. */
declare function posixDirname(p: string): string;
/** Join `tail` (treated as a relative segment) onto directory `dir`. */
declare function posixJoin(dir: string, tail: string): string;
/**
 * Reconstruct a candidate by grafting the stored path's tail onto the labels dir
 * at their longest shared "anchor": the longest suffix of the labels-dir
 * segments that also occurs contiguously within the stored path's directory
 * segments. The stored directory portion AFTER that anchor (plus the basename)
 * is appended to the FULL labels dir.
 *
 * Example — labels dir `L:/code/proj/2026-mars`, stored
 * `/home/u/code/proj/2026-mars/raw/img_0.jpg`: the anchor is
 * `code/proj/2026-mars`, so the candidate is
 * `L:/code/proj/2026-mars/raw/img_0.jpg`.
 *
 * Returns `null` when there is no shared anchor.
 */
declare function anchorCandidate(storedPath: string, labelsDir: string): string | null;
/**
 * Ordered, de-duplicated candidate paths for a single stored source path,
 * resolved against `labelsDir`. The first entry is always the verbatim
 * (normalized) stored path. Later entries require a non-empty `labelsDir`.
 * The trailing-tail grafts are emitted MOST-SPECIFIC-FIRST (deepest tail before
 * basename) so the first existing match is the least ambiguous.
 */
declare function videoPathCandidates(storedPath: string, labelsDir: string, maxDepth?: number): string[];
/**
 * A leading-prefix substitution derived from how the first frame resolved:
 * replace the `old` leading segment (root + parts) of a path with the `new` one,
 * preserving the shared `suffixLen` trailing segments. Applied to every path in
 * an image sequence so the whole list is remapped from one resolution probe.
 */
interface PrefixSwap {
    old: PosixPath;
    new: PosixPath;
    suffixLen: number;
}
/**
 * Derive the {@link PrefixSwap} that turns `firstStored` into `firstResolved` by
 * keeping their longest common trailing segments and swapping everything before.
 */
declare function derivePrefixSwap(firstStored: string, firstResolved: string): PrefixSwap;
/**
 * Apply a {@link PrefixSwap} to `path`: if `path` starts with the swap's `old`
 * leading prefix (same root/drive and leading segments), replace that prefix
 * with `new`; otherwise return `path` normalized and unchanged (paths in the
 * list that don't share the first frame's prefix are left as-is).
 */
declare function applyPrefixSwap(path: string, swap: PrefixSwap): string;
/**
 * First candidate that {@link FsResolver.exists} confirms, or `null` if none do.
 * A resolver that throws on a candidate is treated as "does not exist" for that
 * candidate (the scan continues) — matching the conservative degrade elsewhere.
 */
declare function resolveFirstExisting(candidates: string[], fs: FsResolver): Promise<string | null>;
/** Result of resolving a video source against the labels directory. */
interface ResolvedVideoSource {
    /**
     * The source remapped to on-disk paths where resolution succeeded, or the
     * original source unchanged when it resolved verbatim / could not be located.
     * Same shape as the input (string vs string[]).
     */
    filename: string | string[];
    /**
     * `true` IFF the resolver was consulted and the first frame/file could NOT be
     * located at ANY candidate — the signal for callers to withhold an unreadable
     * backend and record a "missing" reason.
     */
    firstMissing: boolean;
}
/**
 * Resolve a stored video source (single file or `ImageVideo` list) against the
 * labels-file directory using `fs` for existence checks.
 *
 * Only the first frame of a list is probed; the winning candidate yields one
 * prefix-swap applied to the whole list. Returns the original source unchanged
 * on a verbatim hit (no churn) or when nothing could be located (`firstMissing`
 * then flags the miss). Callers MUST only invoke this when an `FsResolver` is
 * available; with none, degrade to the stored source directly.
 */
declare function resolveVideoSource(source: string | string[], labelsDir: string, fs: FsResolver): Promise<ResolvedVideoSource>;

/**
 * Random-access reader over the bytes of a file. Implementations: a `Blob`
 * ({@link BlobByteSource}), a {@link RangeSource} ({@link RangeByteSource}), an
 * HTTP URL ({@link UrlByteSource}) and, on Node, a file descriptor (registered
 * by `byte-source-node.ts`).
 */
interface ByteSource {
    /** Total size of the source in bytes. */
    size(): Promise<number>;
    /** Read `length` bytes starting at `offset` (clamped to EOF). */
    read(offset: number, length: number): Promise<Uint8Array>;
    /** Release any underlying handle. */
    close(): void;
}
/** `Blob`/`File`-backed byte source (browser-safe). */
declare class BlobByteSource implements ByteSource {
    private blob;
    constructor(blob: Blob);
    size(): Promise<number>;
    read(offset: number, length: number): Promise<Uint8Array>;
    close(): void;
}
/** Byte source over bytes already in memory. */
declare class MemoryByteSource implements ByteSource {
    private readonly bytes;
    constructor(bytes: Uint8Array);
    size(): Promise<number>;
    read(offset: number, length: number): Promise<Uint8Array>;
    close(): void;
}
/**
 * Byte source over a {@link RangeSource}. Reads are clamped to `size`. The
 * range source is owned by the caller; `close()` calls its optional `close`
 * when it has one.
 */
declare class RangeByteSource implements ByteSource {
    private src;
    constructor(src: RangeSource$1);
    size(): Promise<number>;
    read(offset: number, length: number): Promise<Uint8Array>;
    close(): void;
}
/**
 * Byte source over an HTTP(S) URL. {@link UrlByteSource.open} probes with
 * `Range: bytes=0-0`; a `206` whose `Content-Range` gives the file size enables
 * ranged reads. Otherwise the whole file is downloaded once and served from
 * memory: from the probe itself when the server ignored `Range` (`200`), or
 * with a second request when it honored it but the size cannot be read (no
 * `Content-Range`, e.g. a cross-origin server that does not list it in
 * `Access-Control-Expose-Headers`).
 */
declare class UrlByteSource implements ByteSource {
    private readonly url;
    private readonly headers;
    private readonly total;
    private blob;
    private constructor();
    /** Probe the server and build a source. Throws `RemoteIOError` on HTTP errors. */
    static open(url: string, headers?: Record<string, string>): Promise<UrlByteSource>;
    /** Download the whole file (no `Range`) and serve it from memory. */
    private static download;
    /** Throw for an HTTP error or an HTML page instead of the file. */
    private static checkResponse;
    size(): Promise<number>;
    read(offset: number, length: number): Promise<Uint8Array>;
    private static slice;
    close(): void;
}
/** Factory for a file-path byte source; registered by the Node entry point. */
type FileByteSourceFactory = (path: string) => ByteSource;
/**
 * Register the file-path byte source factory (the Node entry point registers a
 * `node:fs` one, see `byte-source-node.ts`). A desktop app can register its own
 * (e.g. backed by a native range-read command). `null` unregisters.
 */
declare function setFileByteSourceFactory(factory: FileByteSourceFactory | null): void;
/** Whether a file-path byte source factory is registered. */
declare function hasFileByteSourceFactory(): boolean;
/**
 * Open a byte source for a local file path through the registered factory.
 *
 * @throws If no factory is registered (browser entry without one).
 */
declare function createFileByteSource(path: string): ByteSource;
/** Inputs {@link openByteSource} accepts. */
type ByteSourceInput = string | Blob | RangeSource$1 | ByteSource;
/**
 * Open a {@link ByteSource} for any supported input: a `File`/`Blob`, a
 * {@link RangeSource}, an existing `ByteSource` (returned as is), an `http(s)`
 * URL (ranged reads), or a local path (registered factory).
 *
 * @param isUrl Predicate deciding whether a string is a URL (callers pass the
 *   shared `isUrl` from `io/remote.ts`, after any scheme rewriting).
 */
declare function openByteSource(input: ByteSourceInput, opts?: {
    headers?: Record<string, string>;
    isUrl?: boolean;
}): Promise<ByteSource>;

/** Parsed header of a Norpix `.seq` file (port of Python `SeqHeader`). */
declare class SeqHeader {
    magic: number;
    name: string;
    version: number;
    headerSize: number;
    description: string;
    width: number;
    height: number;
    bitDepth: number;
    bitDepthReal: number;
    imageSizeBytes: number;
    imageFormat: number;
    numFrames: number;
    trueImageSize: number;
    fps: number;
    codec: string;
    /** Human-readable codec name (e.g. `"monoraw"`). */
    get codecName(): string;
    /** Whether frames use variable-length compression (JPEG/PNG). */
    get isCompressed(): boolean;
    /** Number of color channels (`bitDepth / bitDepthReal`). */
    get numChannels(): number;
    /**
     * Parse the 1024-byte header from a byte buffer.
     *
     * @throws If the buffer is too small or has an invalid magic number.
     */
    static fromBytes(raw: Uint8Array): SeqHeader;
}
/** Frame seek index for a `.seq` file (port of Python `SeqIndex`). */
declare class SeqIndex {
    offsets: number[];
    numFrames: number;
    /** Per-frame timestamp size in bytes (6 for version < 5, else 8). */
    timestampSize: number;
    constructor(offsets: number[], numFrames: number, timestampSize: number);
    /** Byte offset for a frame. @throws If out of range. */
    frameOffset(frame: number): number;
    /** Build the index for uncompressed formats (constant frame stride). */
    static buildUncompressed(header: SeqHeader): SeqIndex;
    /**
     * Build the index for compressed formats by scanning the file.
     *
     * Compressed frames are variable-length, so the file is scanned sequentially:
     * each frame begins with a uint32 size; the next frame is located by probing
     * for the next `size + magic` past the timestamp, allowing small even padding.
     */
    static buildCompressed(source: ByteSource, header: SeqHeader): Promise<SeqIndex>;
}
/**
 * Video backend for reading Norpix `.seq` files.
 *
 * Supported codecs: `monoraw` (grayscale raw), `raw` (BGR raw → RGB),
 * `monojpg`/`jpg` (JPEG), `monopng`/`png` (PNG). Bayer codecs are unsupported.
 *
 * Construct via {@link SeqVideoBackend.create} (async; parses the header, builds
 * the seek index, and computes FPS from timestamps).
 */
declare class SeqVideoBackend implements VideoBackend {
    filename: string;
    dataset?: string | null;
    shape: [number, number, number, number];
    fps?: number;
    private source;
    private headerData;
    private index;
    private constructor();
    /**
     * Open a `.seq` file from a path (Node), a `File`/`Blob` (browser), or a
     * {@link RangeSource} (lazy ranged reads; `filename` names it).
     */
    static create(source: string | File | Blob | RangeSource$1, options?: {
        filename?: string;
    }): Promise<SeqVideoBackend>;
    /** The parsed `.seq` header. */
    get header(): SeqHeader;
    /** Number of frames in the video. */
    get numFrames(): number;
    getFrame(frameIndex: number): Promise<VideoFrame | null>;
    /**
     * Absolute per-frame timestamps as seconds since the Unix epoch (Python
     * `get_timestamps` parity).
     */
    getTimestamps(): Promise<number[]>;
    /** Absolute timestamp (seconds since epoch) for a single frame. */
    getTimestamp(frameIndex: number): Promise<number>;
    /**
     * Presentation times in seconds relative to the first frame (consistent with
     * the other backends' {@link VideoBackend.getFrameTimes}). For absolute
     * timestamps use {@link getTimestamps}.
     */
    getFrameTimes(): Promise<number[] | null>;
    close(): void;
}

/** A resolved page (image file directory) of a TIFF file. */
interface TiffPage {
    /** Page index in the file (0-based). */
    index: number;
    width: number;
    height: number;
    samplesPerPixel: number;
    bitsPerSample: number;
    /** 1 = unsigned int, 2 = signed int, 3 = IEEE float. */
    sampleFormat: number;
    compression: number;
    /** 0 MinIsWhite, 1 MinIsBlack, 2 RGB, 3 Palette. */
    photometric: number;
    /** 1 = chunky (interleaved), 2 = planar (separate planes). */
    planarConfig: number;
    predictor: number;
    rowsPerStrip: number;
    tiled: boolean;
    tileWidth: number;
    tileLength: number;
    /** Strip or tile offsets. */
    offsets: number[];
    /** Strip or tile byte counts. */
    byteCounts: number[];
    /** Palette (3 * 2^bits values: all red, then green, then blue), or null. */
    colormap: Uint16Array | null;
    extraSamples: number[];
    /** Decoded sample type. */
    dtype: PixelDtype;
    /** ImageDescription (tag 270), when it was requested. */
    description?: string;
}
/** A decoded page: chunky (row-major HWS) samples in native units. */
interface DecodedPage {
    data: PixelTypedArray;
    width: number;
    height: number;
    /** Samples per pixel. */
    samples: number;
    dtype: PixelDtype;
}
/** Options for {@link TiffFile.open}. */
interface TiffOpenOptions {
    /** Name for error messages. */
    name?: string;
}
/**
 * Lazy TIFF file. Construct with {@link TiffFile.open}; pages are resolved
 * and decoded on demand.
 */
declare class TiffFile {
    /** Name used in error messages. */
    readonly name: string;
    readonly littleEndian: boolean;
    readonly bigTiff: boolean;
    /** File size in bytes. */
    readonly size: number;
    private readonly source;
    /** Known IFD offsets, in chain order. */
    private ifdOffsets;
    private ifdSeen;
    private chainEnded;
    /** Tail of the serialized IFD walk (see walkStep). */
    private walkTail;
    /** Evenly spaced IFDs: offset(k) = base + k * stride, for k < count. */
    private predicted;
    /** Computed pages: page k = page 0 with data shifted by k * pageBytes. */
    private virtual;
    /** Index of the first page whose dimensions differ from page 0's. */
    private firstMismatch;
    private page0Signature;
    private window;
    private chunk;
    /** Reads of the source made for IFDs, and those made to count pages. */
    private ifdReads;
    private countReads;
    private pageCache;
    private descRead;
    private constructor();
    /**
     * Open a TIFF: reads and validates the header only.
     *
     * @throws TiffFormatError if the bytes are not a TIFF.
     */
    static open(source: ByteSource, options?: TiffOpenOptions): Promise<TiffFile>;
    /** Release the byte source. */
    close(): void;
    /** Read raw bytes (used for page data). */
    read(offset: number, length: number): Promise<Uint8Array>;
    /** Bytes at `[offset, offset + length)` through the adaptive IFD window. */
    private windowRead;
    private parseIfd;
    /**
     * Width/height/samples/sample-type key of an IFD from its inline values
     * (out-of-line values, e.g. BitsPerSample of RGB pages, count as -1).
     */
    private signature;
    /** Record page `index`'s signature against page 0 (for series runs). */
    private noteSignature;
    /**
     * Walk one step down the chain. Returns false at the end of the chain.
     *
     * Steps are serialized: concurrent page lookups each await the step in
     * flight before starting their own, so two lookups never parse the same
     * IFD and mistake its `next` (already recorded by the other) for a cycle.
     */
    private walkStep;
    private walkStepNow;
    /** Offset of IFD `index`, walking the chain as needed; null past the end. */
    private ifdOffset;
    /**
     * Try to predict the page count of evenly spaced IFDs from the first few
     * (constant stride, same entry count): probe the predicted last IFD (its
     * `next` must be 0) and one in the middle. On success the remaining chain
     * is never walked.
     */
    private tryPredict;
    /** Drop a failed stride prediction and fall back to walking the chain. */
    private dropPrediction;
    /**
     * Declare pages `0..count-1` as one contiguous, uncompressed block starting
     * at page 0's data (page k's data = page 0's shifted by `k * pageBytes`).
     * Used for ImageJ stacks (`images=N`, possibly with only the first IFD) and
     * tifffile contiguous series. Returns false (and changes nothing) when page
     * 0 is not a single contiguous uncompressed block or the file is too short.
     */
    setContiguousPages(count: number): Promise<boolean>;
    /**
     * How many pages the file has room for if they follow page 0's data
     * back-to-back; 0 when page 0 is not one contiguous uncompressed block.
     */
    contiguousCapacity(): Promise<number>;
    /**
     * Whether the file lists pages `0..count-1` with contiguous data (see
     * {@link lastContiguousIfd}).
     */
    listsContiguousPages(count: number): Promise<boolean>;
    /**
     * Whether a page like page 0 follows the contiguous pages `0..count-1`; null
     * when the file does not list those (see {@link listsContiguousPages}).
     */
    contiguousPagesContinue(count: number): Promise<boolean | null>;
    /**
     * The IFD of page `count - 1` of a series with contiguous data, found without
     * walking to it: IFDs of such a series are evenly spaced after page 0's, so
     * the last one's place is predicted, and it must point at the last page's
     * data. Null when it is not there.
     */
    private lastContiguousIfd;
    /** Whether {@link setContiguousPages} is in effect. */
    get contiguous(): boolean;
    /**
     * Total number of pages. Uses computed/predicted counts when available;
     * otherwise walks the IFD chain (with adaptive windowed reads).
     */
    pageCount(): Promise<number>;
    /**
     * {@link pageCount} if it can be found in about `maxReads` reads of the
     * source, including those that earlier calls made for it, else null. (Reads, not IFDs: a compact IFD table of thousands of
     * pages takes a few, IFDs spread among the image data one each.)
     */
    pageCountWithin(maxReads: number): Promise<number | null>;
    /**
     * Number of leading pages with the same width/height/samples as page 0
     * (the first "series" of a generic file). Walks the chain like
     * {@link pageCount}; with a stride prediction, spot-checked pages share
     * page 0's dimensions, so all pages count.
     */
    uniformRunLength(): Promise<number>;
    /** {@link uniformRunLength} within `maxReads` (see {@link pageCountWithin}). */
    uniformRunWithin(maxReads: number): Promise<number | null>;
    /** Whether a page exists at `index` (walks at most to it). */
    hasPage(index: number): Promise<boolean>;
    private decodeNumbers;
    private entryBytes;
    private numbers;
    private number;
    private string;
    private resolvePage;
    /**
     * Resolve page `index` (tags only, no pixel data). `null` past the last
     * page.
     *
     * @param withDescription Also read the ImageDescription (tag 270).
     */
    page(index: number, withDescription?: boolean): Promise<TiffPage | null>;
    private cachePage;
    /**
     * Decode page `index` to chunky (HWS) samples in native units. Planar data
     * is interleaved; palette indices and MinIsWhite values are returned as
     * stored. `null` past the last page or when `signal` aborts.
     */
    readPage(index: number, signal?: AbortSignal): Promise<DecodedPage | null>;
    /** Decode a resolved page (see {@link readPage}). */
    decodePage(page: TiffPage, signal?: AbortSignal): Promise<DecodedPage | null>;
    /**
     * Bytes to read for each of a page's `total` strips/tiles (0 for one stored
     * without data), after checking that they lie inside the file and can hold
     * the `expected(i)` bytes of pixels they should.
     *
     * @param fullChunk Pixel bytes of a whole strip/tile (the last strip of a
     *   page may be shorter, but hold a whole one).
     */
    private dataRanges;
    /** Read the stored bytes of every strip/tile, merging adjacent ones. */
    private readChunks;
}
/** True when `bytes` start with a TIFF or BigTIFF header (either order). */
declare function isTiffBytes(bytes: Uint8Array): boolean;

/**
 * Frame layout of a TIFF video (Python `TiffVideo.format`):
 *
 * - `multi_page`: each page is a frame (also used for single-page files and
 *   for flattened ImageJ/OME hyperstacks, one plane per frame);
 * - `THW` / `THWC`: one array whose first axis is time;
 * - `HWT` / `CHWT`: one array whose LAST axis is time (every frame touches
 *   every page, so the whole array is decoded once and cached).
 */
type TiffLayout = "multi_page" | "HWT" | "THW" | "THWC" | "CHWT";
/** All {@link TiffLayout} values. */
declare const TIFF_LAYOUTS: readonly TiffLayout[];
/** Whether `value` is a {@link TiffLayout}. */
declare function isTiffLayout(value: unknown): value is TiffLayout;
/**
 * The first image series of a TIFF and its plane axes. For a hyperstack
 * (ImageJ/OME with Z slices and/or several non-RGB channels) frames are the
 * planes in file order; `sizeT`/`sizeZ`/`sizeC`/`order` say which (t, z, c)
 * each frame is, so a viewer can offer separate sliders.
 */
interface TiffSeriesInfo {
    /** Where the description came from. */
    kind: "shaped" | "imagej" | "ome" | "generic";
    /** Array shape of the series (tifffile convention; ImageJ/OME squeezed). */
    shape: number[];
    /** One letter per `shape` axis (`T`,`Z`,`C`,`Y`,`X`,`S`; `Q` unknown). */
    axes: string;
    /** First page of the series. */
    pageStart: number;
    /** Pages in the series. */
    pageCount: number;
    /** More pages follow the first series (Python's "multi-page" test). */
    multiSeries: boolean;
    /** Time points. */
    sizeT: number;
    /** Z slices. */
    sizeZ: number;
    /** Non-RGB channels stored as separate planes. */
    sizeC: number;
    /**
     * Order of the planes in the file, slowest axis first (e.g. `"TZC"` for
     * ImageJ: channel varies fastest, then slice, then time).
     */
    order: string;
    /** Samples per pixel of each page (3 for RGB). */
    samples: number;
    /**
     * The first axis of `shape` is the samples of the only page, stored one
     * plane after another, which are not color channels.
     */
    planesFirst?: boolean;
    /** Frame rate from metadata (ImageJ `fps`/`finterval`, OME TimeIncrement). */
    fps?: number;
}
/** What layout detection asks of the first page of a series. */
type LayoutPage = Pick<TiffPage, "height" | "width" | "samplesPerPixel">;
/**
 * Layout of a rank-3 array without axes, as Python sleap-io decides it: by its
 * shape, and where that does not say, by which of its axes the first `page`
 * holds. Without a page (or one that fits neither way), time comes first.
 *
 * Equal first axes are taken for a square frame with time last before the page
 * is looked at, so a stack with as many frames as rows is too: 480 frames of
 * 480 x 640 are `HWT`, 640 frames of 480 x 480. The two cannot be told apart.
 */
declare function detectRank3Format(shape: number[], page?: LayoutPage): "single_frame" | "HWT" | "THW";
/**
 * Layout of a rank-4 array without axes, as Python sleap-io decides it: 1 or 3
 * come first as channels (`CHWT`), unless each `page` holds the other three
 * axes (as rows, columns and samples), so that they count frames instead.
 */
declare function detectRank4Format(shape: number[], page?: LayoutPage): "CHWT" | "THWC";

/** Options for {@link TiffVideoBackend.create}. */
interface TiffVideoOptions {
    /**
     * Display name / `filename` (defaults to the path, URL, or `File.name`;
     * required to name a {@link RangeSource}).
     */
    filename?: string;
    /**
     * Frame layout to use instead of detecting it (e.g. the `format` stored in
     * a `.slp`). Detection still reads page 0 and the series metadata.
     */
    format?: TiffLayout;
    /**
     * `[frames, height, width, channels]` from saved metadata. Its frame count
     * is trusted for files whose page count would otherwise need an IFD walk.
     */
    shape?: [number, number, number, number];
    /** Frames per second (overrides metadata). */
    fps?: number;
    /** Extra HTTP headers for a URL source. */
    headers?: Record<string, string>;
    /** Initial display range (see {@link TiffVideoBackend.displayRange}). */
    displayRange?: DisplayRange;
    /** Byte budget of the decoded-frame cache (default 256 MB). */
    cacheBytes?: number;
    /** Frames to decode ahead of a `getFrame` in the direction of travel (default 1; 0 disables). */
    prefetchAhead?: number;
    /** Memory budget shared with other backends' frame caches. */
    cacheBudget?: FrameCacheBudget;
}
/** Inputs {@link TiffVideoBackend.create} accepts. */
type TiffSource = string | File | Blob | RangeSource$1 | ByteSource;
/**
 * Video backend for TIFF stacks (multi-page, ImageJ/OME hyperstacks,
 * tifffile shaped arrays, single images). Construct with
 * {@link TiffVideoBackend.create}.
 */
declare class TiffVideoBackend implements VideoBackend {
    filename: string;
    dataset: string | null;
    /**
     * `[frames, height, width, channels]`; channels is that of
     * {@link getRawFrame} (1 for gray, 3 for RGB, 4 for RGBA, ...).
     * A frame count that came from metadata and was too costly to check at open
     * is corrected when a read runs past the last page.
     */
    shape: [number, number, number, number];
    fps?: number;
    /** Frame layout (Python `TiffVideo.format`). */
    readonly format: TiffLayout;
    /** Native sample type of {@link getRawFrame}. */
    readonly dtype: PixelDtype;
    /** The first image series and its plane axes. */
    readonly series: TiffSeriesInfo;
    /** Serialized like Python's `keep_open` (the source stays open). */
    readonly keepOpen = true;
    /** Values per pixel in {@link getRawFrame} (e.g. 4 for RGBA). */
    readonly rawChannels: number;
    /** Channels that {@link getFrame} shows: 3 (color), or 1 (the first, gray). */
    readonly displayChannels: 1 | 3;
    /**
     * Promise of the most recent read-ahead (resolves when it finishes or is
     * superseded). For coordination/tests; callers normally ignore it.
     */
    lastPrefetch: Promise<void>;
    private file;
    private page0;
    private frameSource;
    private frameDims;
    private rgb;
    private invert;
    private rawCache;
    private rgbaCache;
    private inflight;
    private fullArray;
    /** Bytes of {@link fullArray} once it has been decoded and kept, else 0. */
    private fullArrayBytes;
    private fullArrayBudget;
    private explicitRange;
    private autoRange;
    private autoRangePromise;
    /** Bumped by the `displayRange` setter (frames mapped before are stale). */
    private rangeGen;
    private prefetchAhead;
    private prefetchGen;
    private lastIndex;
    private closed;
    /** This backend's part of a shared {@link FrameCacheBudget}, if any. */
    private share;
    private constructor();
    /**
     * Open a TIFF as a video: reads the header, page 0 and the series metadata
     * (and walks the IFD chain only when the page count is not known any other
     * way). Pixel data is read on demand.
     *
     * @param source A local path (Node, or any runtime with a registered file
     *   byte source), an `http(s)`/`gs://` URL (range requests), a `File`/`Blob`,
     *   a {@link RangeSource}, or a `ByteSource`.
     * @throws TiffFormatError / UnsupportedTiffError for invalid or unsupported
     *   files (the source is closed).
     */
    static create(source: TiffSource, options?: TiffVideoOptions): Promise<TiffVideoBackend>;
    private static build;
    /** Number of frames. */
    get numFrames(): number;
    /**
     * The intensity window `[min, max]` that {@link getFrame} maps to 0..255.
     * An explicitly set range wins; uint8 data defaults to `[0, 255]` (pixels
     * unchanged); deeper data uses an automatic range estimated ONCE from a few
     * sampled frames (first, middle, last) on the first read, so frames do not
     * flicker. `null` until that estimate exists (see
     * {@link getDisplayRange}). Assign `null` to go back to the automatic range.
     */
    get displayRange(): DisplayRange | null;
    set displayRange(range: DisplayRange | null);
    /** The display range in effect, computing the automatic one if needed. */
    getDisplayRange(): Promise<DisplayRange>;
    /**
     * Estimate (once) the automatic display range: the min/max of finite values
     * over the first, middle and last frames, skipping any that cannot be read;
     * when none of them has a value, of the first leading frame that does.
     * Failing that the result is `[0, 1]` and is NOT kept, so it is estimated
     * again next time.
     */
    computeAutoDisplayRange(): Promise<DisplayRange>;
    /**
     * Frame index of plane `(t, z, c)` of a hyperstack (see {@link series}).
     */
    planeIndex(t: number, z?: number, c?: number): number;
    /** `(t, z, c)` of frame `frameIndex` (inverse of {@link planeIndex}). */
    planeCoords(frameIndex: number): {
        t: number;
        z: number;
        c: number;
    };
    getFrame(frameIndex: number, opts?: GetFrameOptions): Promise<VideoFrame | null>;
    /**
     * Frame `frameIndex` in native units (palette images as 8-bit RGB). `null`
     * past the last frame or when aborted. The returned pixels are a copy that
     * the caller owns and may modify.
     */
    getRawFrame(frameIndex: number, opts?: GetRawFrameOptions): Promise<RawPixelFrame | null>;
    /** Cheap liveness probe: resolves page 0's tags (no pixel decode). */
    probeFirstFrame(): Promise<boolean>;
    /**
     * Drop the decoded frames (native and display tiers, and a whole-stack
     * array kept for HWT/CHWT layouts), keeping the open source, the parsed
     * page index and the display range (see {@link VideoBackend.clearCache}).
     * Read-ahead stops; decodes already in flight still land in the cache.
     * Frames returned earlier stay usable (`ImageData` is never closed).
     */
    clearCache(): void;
    /**
     * Change `cacheBytes` and/or `prefetchAhead` (see
     * {@link VideoBackend.setCacheOptions}); other options are ignored. A
     * smaller budget evicts the least recently used frames at once (and a kept
     * whole-stack array that no longer fits); `prefetchAhead` applies from the
     * next `getFrame`.
     */
    setCacheOptions(options: VideoCacheOptions): void;
    /** Forget the kept whole-stack array (a decode in flight keeps running). */
    private dropFullArray;
    /**
     * Evict for the shared budget: display frames first, then native frames,
     * least recently used first, then a kept whole-stack array. `ImageData`
     * and raw frames are never closed, so frames returned earlier stay usable.
     */
    private evictForBudget;
    /**
     * Release the source. Reads still in flight resolve `null` (like the
     * worker MP4 backend's pending reads) and cache nothing; later reads return
     * `null`.
     */
    close(): void;
    /**
     * Read (or reuse) frame `i` in native units. The decode is shared by every
     * caller of frame `i` (demand reads, prefetch, the auto display range), so
     * it takes no abort signal: callers check their own once it settles.
     * Resolves `null` when the backend is closed before it finishes.
     */
    private readRaw;
    private assemble;
    /**
     * A page that the metadata (or a saved shape) counts is not in the file:
     * shorten the video to the frames that are. Frames past the end read `null`.
     */
    private endOfFile;
    /** A frame cut out of the series array (slab / gather) as a raw frame. */
    private arrayFrame;
    /** Values of the series' page `k` in the order of the series array. */
    private readArrayPage;
    /** Decode the whole series once (HWT/CHWT); kept when within budget. */
    private getFullArray;
    /** Decode the next frame(s) in the direction of travel (fire-and-forget). */
    private triggerPrefetch;
}

/**
 * Thrown when a video file's container/codec cannot be decoded by any available
 * web backend (e.g. `.mpeg`, `.mpg`). This is a clean, catchable signal so
 * callers can show an actionable "unsupported format" message instead of
 * letting a backend fail opaquely mid-decode. Transcode to MP4 (H.264) first.
 */
declare class UnsupportedVideoFormatError extends Error {
    /** The offending file extension (without the leading dot), e.g. `"mpg"`. */
    readonly extension: string;
    /**
     * @param extension The offending extension, without the dot.
     * @param message Optional message replacing the default transcode advice
     *   (used by subclasses such as {@link UnsupportedTiffError}).
     */
    constructor(extension: string, message?: string);
}
/** Which part of a TIFF file the reader cannot decode. */
type UnsupportedTiffFeature = "compression" | "photometric" | "bitsPerSample" | "sampleFormat" | "fillOrder" | "layout";
/**
 * Thrown when a TIFF uses a feature the built-in reader does not decode (for
 * example JPEG-in-TIFF or CCITT compression, CMYK/YCbCr color, 12-bit or
 * 1-bit samples). Never returns garbage pixels instead.
 *
 * Extends {@link UnsupportedVideoFormatError} (with `extension` `"tif"`), so
 * code that already catches unsupported formats handles it too. `feature` and
 * `value` say exactly what is unsupported.
 */
declare class UnsupportedTiffError extends UnsupportedVideoFormatError {
    /** Which part of the file is unsupported. */
    readonly feature: UnsupportedTiffFeature;
    /** The offending value (e.g. compression code `7`). */
    readonly value: number | string;
    constructor(feature: UnsupportedTiffFeature, value: number | string, detail?: string);
}
/** Thrown when a file is not a valid TIFF or its structure is corrupt. */
declare class TiffFormatError extends Error {
    constructor(message: string);
}

/** Supported video backend identifiers for user selection. */
type VideoBackendType = "mp4box" | "mediabunny" | "media" | "avi";

/** Extensions a single source opens as a {@link TiffVideoBackend}. */
declare const TIFF_EXTENSIONS: string[];
/**
 * Every source {@link createVideoBackend} accepts: a path or URL, a list of
 * image paths, a `File`/`Blob`, a list of image `File`s/`Blob`s (an image
 * sequence), or a {@link RangeSource} (name it with
 * {@link CreateVideoBackendOptions.filename}).
 */
type VideoSource = string | string[] | File | Blob | File[] | Blob[] | RangeSource$1;
/**
 * Frame-cache settings {@link createVideoBackend} (and `loadVideo` /
 * `loadSlp`) hand to the backend they build: the sizes of
 * {@link VideoCacheOptions}, under the backends' own option names (each
 * backend takes the ones that apply to it), and a {@link FrameCacheBudget}
 * shared with other videos. Left out, every backend keeps its defaults.
 */
interface VideoBackendCacheOptions extends VideoCacheOptions {
    /** Memory budget shared with other videos' frame caches. */
    cacheBudget?: FrameCacheBudget;
}
interface CreateVideoBackendOptions extends VideoBackendCacheOptions {
    dataset?: string;
    embedded?: boolean;
    frameNumbers?: number[];
    frameSizes?: number[];
    /**
     * Embedded image format (`"png"`/`"jpg"`) for HDF5/`.slp` sources. For a
     * TIFF source a TIFF layout name here (`"multi_page"`, `"THW"`, ...) is
     * accepted too; prefer {@link tiffFormat}.
     */
    format?: string;
    /**
     * TIFF frame layout (Python `TiffVideo.format`) to use instead of
     * detecting it, e.g. the `format` of a saved `TiffVideo` entry.
     */
    tiffFormat?: TiffLayout;
    /**
     * Name of the source when it carries none (a {@link RangeSource}, or a
     * `Blob` without a name); its extension picks the backend. Without one, a
     * `RangeSource` is sniffed (TIFF, MP4/MOV, SEQ).
     */
    filename?: string;
    /**
     * Initial display range for sources deeper than 8 bits (TIFF); see
     * {@link TiffVideoBackend.displayRange}.
     */
    displayRange?: DisplayRange;
    /**
     * Frame order of a `File[]` image sequence (default `"name"`, as Python
     * sleap-io orders a folder; see {@link ImageFileOrder}). Files that are not
     * images are left out.
     */
    fileOrder?: ImageFileOrder;
    channelOrder?: string;
    shape?: [number, number, number, number];
    fps?: number;
    backend?: VideoBackendType;
    /**
     * Extra HTTP request headers (e.g. `{ Authorization: "Bearer …" }`) applied
     * to remote video byte fetches. Forwarded to {@link Mp4BoxVideoBackend} and
     * {@link MediaBunnyVideoBackend.fromUrl}. URL filenames are run through
     * {@link resolveUrl} (rejecting `s3://`/`az://`/`abfs://`).
     */
    headers?: Record<string, string>;
    /**
     * Whether to force (or autodetect) grayscale. Mirrors Python
     * `Video.from_filename(..., grayscale)`: `true` forces every frame to 1
     * channel, `false` forces the source's native channel count (never
     * collapses), `null` autodetects on the first frame read. Omitting this
     * option entirely (`undefined`) skips grayscale-wrapping altogether — the
     * returned backend reports whatever channel count it naturally decodes,
     * exactly as before this option existed.
     *
     * When set, the backend built below is wrapped in a
     * {@link GrayscaleVideoBackend}; see that class for the wrapping contract.
     */
    grayscale?: boolean | null;
}
/**
 * Build a {@link VideoBackend} for `source`, auto-selecting the concrete
 * backend by file extension/environment (see the branches below), then
 * optionally wrapping it in a {@link GrayscaleVideoBackend} when
 * `options.grayscale` is given (any value including `null` — `undefined`
 * skips wrapping).
 */
declare function createVideoBackend(source: VideoSource, options?: CreateVideoBackendOptions): Promise<VideoBackend>;

/** Options for {@link CropVideoBackend.wrap}. */
interface CropWrapOptions {
    /** The backend to wrap (may itself be a `CropVideoBackend`). */
    inner: VideoBackend;
    /** Outer crop region `[x1, y1, x2, y2]` (x2/y2 exclusive), in inner coords. */
    crop: CropRect;
    /** OOB pad value (scalar applied to all channels, or per-channel). Default 0. */
    fill?: Fill;
    /** Whether `close()` cascades to `inner.close()`. Default `true`. */
    ownsInner?: boolean;
}
/**
 * Virtual, axis-aligned, on-read crop of an inner {@link VideoBackend}.
 *
 * Implements the {@link VideoBackend} interface, reporting a cropped
 * `[F, h, w, c]` view: {@link getFrame} decodes the inner full frame, normalizes
 * it to readable pixels (rasterizing an opaque `ImageBitmap` / decoding
 * undecoded encoded bytes as needed), then applies the pure {@link cropFrame}
 * primitive. The frame count is unchanged (a crop is spatial).
 *
 * Always construct via {@link CropVideoBackend.wrap} (never the raw constructor)
 * so the "inner is never a crop" invariant and the fill-aware flatten law hold
 * by construction.
 */
declare class CropVideoBackend implements VideoBackend {
    /** Derived from `inner.filename`. */
    filename: string | string[];
    /**
     * The wrapped source backend. Decodes full frames; this wrapper crops them.
     * Invariant: `inner` is never itself a `CropVideoBackend` (enforced by
     * {@link wrap}).
     */
    readonly inner: VideoBackend;
    /** Crop region `[x1, y1, x2, y2]`, x2/y2 exclusive (source px, may be OOB). */
    readonly crop: CropRect;
    /** Fill value for out-of-bounds regions, forwarded to `cropFrame`. */
    readonly fill: Fill;
    /**
     * Whether this wrapper owns the inner backend's decode handle. When `true`
     * (the default), {@link close} cascades to `inner.close()`; when `false` (a
     * shared-decode mosaic tile), it does not, so closing one tile does not tear
     * down siblings sharing the inner.
     */
    readonly ownsInner: boolean;
    /**
     * Native-unit frame read, present only when the inner backend has one: the
     * inner raw frame cropped/padded exactly like {@link getFrame} (same clamp
     * arithmetic; out-of-bounds pixels take `fill` in native units).
     */
    getRawFrame?: (frameIndex: number, opts?: GetRawFrameOptions) => Promise<RawPixelFrame | null>;
    /**
     * Private-by-convention constructor: prefer {@link CropVideoBackend.wrap},
     * which enforces the flatten law and the "inner is never a crop" invariant.
     */
    private constructor();
    /** Inner backend's native sample type (delegated; a crop is spatial). */
    get dtype(): PixelDtype | undefined;
    /**
     * Wrap `inner` in a crop view, flattening crop-of-crop when safe.
     *
     * Flattens (composes into a single wrapper) ONLY when `inner` is itself a
     * `CropVideoBackend`, the fills agree, AND the outer crop lies fully within
     * the inner cropped frame `[0, iw] x [0, ih]` (`iw = ix2 - ix1`,
     * `ih = iy2 - iy1`). Otherwise it nests, preserving byte-parity:
     *
     * - Different fills: the inner crop's materialized pad of value `inner.fill`
     *   would be silently replaced after a flatten.
     * - Outer crop exceeds the inner frame: a flatten would read real source
     *   pixels where the nested view pads with `fill`.
     *
     * The flatten composition law expresses the outer rect in source coordinates:
     * `(ix1 + ox1, iy1 + oy1, ix1 + ox2, iy1 + oy2)`. A flattened `inner` is
     * always unwrapped to `inner.inner` so the "inner is never a crop" invariant
     * holds.
     */
    static wrap(options: CropWrapOptions): CropVideoBackend;
    /** Inner backend's dataset name (delegated; `null`/`undefined` if absent). */
    get dataset(): string | null | undefined;
    /** Inner backend's frame rate (delegated). */
    get fps(): number | undefined;
    /**
     * Inner backend's embedded frame numbers (delegated). A crop is spatial and
     * frame-preserving, so the embedded set is exactly the inner's. Without this,
     * a cropped `pkg.slp` would report no embedded set (see {@link VideoBackend.frameNumbers}).
     */
    get frameNumbers(): number[] | undefined;
    /** Inner backend's edit-list-hidden frame count (delegated; #274). */
    get hiddenLeadingFrames(): number | undefined;
    /** Inner backend's embedded blob format (delegated; a crop is spatial). */
    get embeddedFormat(): string | undefined;
    /** Inner backend's embedded blob channel order (delegated). */
    get embeddedChannelOrder(): string | undefined;
    /**
     * Raw stored blob for `frameNumber`, delegated to the inner backend. The
     * stored blobs are the uncropped inner frames (the crop rides `/video_crops`),
     * so re-embedding copies the inner blobs verbatim.
     */
    getFrameBuffer(frameNumber: number): Promise<Uint8Array | null>;
    /** Deferred-metadata load, delegated to the inner backend (no-op if absent). */
    ensureLoaded(): Promise<void>;
    /**
     * Cropped frame shape `[F, h, w, c]`.
     *
     * Frame count and channel count come from the inner (a crop is spatial and
     * channel-preserving); height/width are the crop extents. Returns `undefined`
     * only when the inner has no resolved shape.
     */
    get shape(): [number, number, number, number] | undefined;
    /**
     * Read a single cropped frame.
     *
     * First attempts crop pushdown: if the inner backend implements the optional
     * {@link VideoBackend.readCrop} hook (Item 1 of JS issue #153, mirroring
     * Python `_source_frame`, `video_reading.py:2392`) it is given the chance to
     * read only the crop region directly from storage. A non-null result is
     * already cropped/padded and is byte-identical to the fallback, so it is
     * returned as-is. `null` (the default for every shipping backend — encoded
     * blobs / per-frame rows cannot be spatially hyperslabbed) means fall back.
     *
     * Fallback: decode the inner full frame, normalize it to readable RGB pixels
     * (rasterizing an opaque `ImageBitmap`, decoding undecoded encoded bytes, or
     * wrapping raw pixel bytes, in the inner's `embeddedChannelOrder`), then
     * apply {@link cropFrame} with this wrapper's crop/fill. Returns `null` when
     * the inner returns `null` (no such frame).
     */
    getFrame(frameIndex: number, opts?: GetFrameOptions): Promise<VideoFrame | null>;
    /** Inner backend's per-frame presentation times (delegated; a crop is spatial). */
    getFrameTimes(): Promise<number[] | null>;
    /**
     * Map source-frame `(x, y)` coordinates into the cropped frame.
     *
     * Translates by `-(x1, y1)` (copy-based, NaN-preserving). Accepts a flat
     * interleaved buffer or an array of `[x, y]` pairs and returns the same kind.
     */
    toCropCoords<T extends FlatPoints>(points: T): T;
    toCropCoords(points: PointPairs): [number, number][];
    /**
     * Map cropped-frame `(x, y)` coordinates back to source coordinates.
     *
     * Inverse of {@link toCropCoords}: translates by `+(x1, y1)` (copy-based,
     * NaN-preserving).
     */
    toSourceCoords<T extends FlatPoints>(points: T): T;
    toSourceCoords(points: PointPairs): [number, number][];
    /**
     * Forward to the wrapped backend's `clearCache` (a no-op when it has
     * none). An inner shared by several crops (`shareDecode`) is cleared for
     * all of them.
     */
    clearCache(): void;
    /**
     * Forward to the wrapped backend's `setCacheOptions` (a no-op when it has
     * none).
     */
    setCacheOptions(options: VideoCacheOptions): void;
    /**
     * Release this wrapper's handle and the inner's, if owned.
     *
     * Cascades to `inner.close()` only when {@link ownsInner} (a shared-decode
     * mosaic tile leaves the shared inner open for its siblings).
     */
    close(): void;
}

/** Options for {@link GrayscaleVideoBackend.wrap}. */
interface GrayscaleWrapOptions {
    /**
     * The backend to wrap (may itself be a `CropVideoBackend`; never itself a
     * `GrayscaleVideoBackend` — {@link GrayscaleVideoBackend.wrap} unwraps and
     * replaces an existing grayscale layer instead of nesting).
     */
    inner: VideoBackend;
    /**
     * `true` forces every frame to 1 channel; `false` forces the inner's native
     * channel count (never collapses, even if the source is genuinely
     * grayscale); `null` autodetects on the first `getFrame` call and caches the
     * resolved value on {@link GrayscaleVideoBackend.grayscale}. Tri-state,
     * matching Python's `grayscale: bool | None` exactly.
     */
    grayscale: boolean | null;
}
/**
 * Virtual, on-read grayscale-forcing view of an inner {@link VideoBackend}.
 *
 * Implements the {@link VideoBackend} interface, reporting a channel-forced
 * `[F, H, W, 1]` shape once `grayscale` has resolved `true`: {@link getFrame}
 * decodes the inner frame, normalizes it to readable pixels via
 * {@link toReadableFrame} (rasterizing an opaque `ImageBitmap` / decoding
 * undecoded encoded bytes as needed — the same normalization
 * {@link "./crop-backend.js".CropVideoBackend} performs before cropping),
 * autodetects on first read when unresolved, then applies the pure
 * {@link grayscaleFrame} slice. The frame count and spatial dimensions are
 * unchanged (grayscale-forcing is a channel operation, not spatial or
 * temporal).
 *
 * Always construct via {@link GrayscaleVideoBackend.wrap} (never the raw
 * constructor) so the "inner is never a GrayscaleVideoBackend" invariant holds
 * by construction.
 *
 * Note on `grayscale: null` (autodetect): because `shape` is a synchronous
 * getter and JS has no equivalent of Python's blocking `img_shape` property
 * (which decodes a test frame inline), the autodetect resolution only happens
 * on the first `getFrame()` call — `shape`/`grayscale` read as "unresolved"
 * (the inner's native channel count) until then. This is the same general
 * async-vs-sync characteristic already present elsewhere in this port (e.g.
 * `ImageVideoBackend.create()` decodes frame 0 up front precisely so `shape`
 * is resolved by construction time when no `shape` is supplied).
 */
declare class GrayscaleVideoBackend implements VideoBackend {
    /** Derived from `inner.filename`. */
    filename: string | string[];
    /**
     * The wrapped source backend. Decodes full frames; this wrapper collapses
     * their channels. Invariant: `inner` is never itself a
     * `GrayscaleVideoBackend` (enforced by {@link wrap}).
     */
    readonly inner: VideoBackend;
    /**
     * Resolved/requested grayscale state. `true`/`false` are fixed at
     * construction; `null` (autodetect) is mutated in place to the resolved
     * value by the first {@link getFrame} call — mirrors Python's
     * `self.grayscale` being written by `detect_grayscale()`.
     */
    grayscale: boolean | null;
    /**
     * Native-unit frame read, present only when the inner backend has one.
     * With `grayscale === true` a multi-channel frame keeps its first channel
     * (Python's `img[..., [0]]`, values untouched); otherwise the inner raw
     * frame is returned as is (while `grayscale` is still unresolved, `null`,
     * that matches the inner's own shape).
     */
    getRawFrame?: (frameIndex: number, opts?: GetRawFrameOptions) => Promise<RawPixelFrame | null>;
    /**
     * Private-by-convention constructor: prefer {@link GrayscaleVideoBackend.wrap},
     * which enforces the "inner is never a GrayscaleVideoBackend" invariant.
     */
    private constructor();
    /** Inner backend's native sample type (delegated; channel selection keeps it). */
    get dtype(): PixelDtype | undefined;
    /**
     * Wrap `inner` in a grayscale-forcing view.
     *
     * If `inner` is already a `GrayscaleVideoBackend`, it is unwrapped first —
     * the new `grayscale` setting replaces the old one outright (any previously
     * resolved autodetect result is intentionally dropped in favor of the new
     * request), so wrapping never nests and always reflects the latest call.
     */
    static wrap(options: GrayscaleWrapOptions): GrayscaleVideoBackend;
    /** Inner backend's dataset name (delegated; a grayscale wrapper is channel-only). */
    get dataset(): string | null | undefined;
    /** Inner backend's frame rate (delegated). */
    get fps(): number | undefined;
    /** Inner backend's embedded frame numbers (delegated; channel-forcing is frame-preserving). */
    get frameNumbers(): number[] | undefined;
    /** Inner backend's edit-list-hidden frame count (delegated; #274). */
    get hiddenLeadingFrames(): number | undefined;
    /** Inner backend's embedded blob format (delegated). */
    get embeddedFormat(): string | undefined;
    /** Inner backend's embedded blob channel order (delegated). */
    get embeddedChannelOrder(): string | undefined;
    /**
     * Raw stored blob for `frameNumber`, delegated to the inner backend
     * verbatim. The stored blob is the inner's un-collapsed encoding; a raw byte
     * consumer (e.g. re-embedding) is expected to decode it itself, same as for
     * an unwrapped backend.
     */
    getFrameBuffer(frameNumber: number): Promise<Uint8Array | null>;
    /** Deferred-metadata load, delegated to the inner backend (no-op if absent). */
    ensureLoaded(): Promise<void>;
    /** Inner backend's per-frame presentation times (delegated; channel-only wrapper). */
    getFrameTimes(): Promise<number[] | null>;
    /** Inner backend's first-frame liveness probe (delegated; defaults to `true` if absent). */
    probeFirstFrame(): Promise<boolean>;
    /**
     * Channel-forced shape `[F, H, W, C]`: `C` is `1` once `grayscale` has
     * resolved `true`, `3` when explicitly `false` and the inner declares itself
     * 1-channel, and the inner's own declared channel count otherwise, also when
     * unresolved (`null` — see the class-level note
     * on autodetect timing).
     *
     * Like Python `VideoBackend.img_shape`, which sets `channels = 1` for
     * `grayscale is True` and `channels = 3` for `grayscale is False` (but a
     * source of, say, RGBA frames keeps its 4).
     * This matters because `false` must positively override an inner that
     * independently declares itself 1-channel (e.g. `ImageVideoBackend`'s own
     * construction-time autodetection): `Video.grayscale`'s getter is
     * shape-driven (`shape[-1] === 1`), so without this override, setting
     * `grayscale = false` on such a video would still read back as grayscale.
     *
     * Returns `undefined` only when the inner has no resolved shape.
     */
    get shape(): [number, number, number, number] | undefined;
    /**
     * Read a single frame, forcing or autodetecting grayscale.
     *
     * - `grayscale === false`: never collapse — the inner frame is returned
     *   untouched (no decode/normalize overhead).
     * - `grayscale === true`: always collapse to 1 channel via
     *   {@link grayscaleFrame}.
     * - `grayscale === null`: autodetect via {@link resolveAutodetect}, CACHE
     *   the resolved value onto `this.grayscale`, then collapse only if it
     *   resolved `true` — mirrors Python's `get_frame`:
     *   `if self.grayscale is None: self.detect_grayscale(img)`.
     *
     * Returns `null` when the inner returns `null` (no such frame).
     */
    getFrame(frameIndex: number, opts?: GetFrameOptions): Promise<VideoFrame | null>;
    /**
     * Resolve the `null` (autodetect) case for frame `frameIndex`.
     *
     * When `inner` is a {@link CropVideoBackend}, detection is run on the
     * FULL, UNCROPPED first frame (`inner.inner`, not `inner` itself) — a
     * degenerate or unusual crop region (e.g. a 1px-wide slice, or a region
     * that happens to look grayscale in isolation on an otherwise-color source)
     * must never skew the result. This mirrors Python's
     * `CropVideoBackend.detect_grayscale`, which explicitly "resolves grayscale
     * from the inner, ignoring any passed cropped image." For any other inner,
     * detection runs on `frameSrc` (already decoded by the caller) directly.
     */
    private resolveAutodetect;
    /**
     * Forward to the wrapped backend's `clearCache` (a no-op when it has
     * none).
     */
    clearCache(): void;
    /**
     * Forward to the wrapped backend's `setCacheOptions` (a no-op when it has
     * none).
     */
    setCacheOptions(options: VideoCacheOptions): void;
    /** Release this wrapper's handle by releasing the inner's (always cascades). */
    close(): void;
}

type SlpSource = string | ArrayBuffer | Uint8Array | File | FileSystemFileHandle;
type StreamMode = "auto" | "range" | "download";
type OpenH5Options = {
    /**
     * Streaming mode for remote files:
     * - "auto": Try range requests, fall back to download
     * - "range": Use HTTP range requests (requires Worker support in browser)
     * - "download": Always download the entire file
     */
    stream?: StreamMode;
    /** Filename hint for the HDF5 file */
    filenameHint?: string;
    /**
     * Extra HTTP request headers (e.g. `{ Authorization: "Bearer …" }`) applied to
     * every remote byte fetch for this file AND persisted onto embedded-video
     * backends so later reopens/probes stay authenticated. Header NAMES are
     * case-insensitive; `"Accept-Encoding"` is always overridden to `"identity"`
     * on range requests. Ignored for Google Drive URLs (credentials are stripped).
     *
     * Limitation: `createLazyFile` (Emscripten synchronous XHR) cannot carry
     * custom headers, so authenticated remote `.slp` is downloaded in full;
     * range streaming with custom headers is not yet supported on the main thread.
     */
    headers?: Record<string, string>;
    /**
     * URL to the h5wasm IIFE bundle loaded by the streaming Worker (via
     * `importScripts`). Defaults to a CDN. Set this to a **same-origin** URL when
     * the page is cross-origin-isolated (COOP/COEP), since COEP blocks the
     * cross-origin CDN `importScripts` — e.g. a desktop app that serves its own
     * bundled `h5wasm.js`. Serve h5wasm 0.11 or newer (`dist/iife/h5wasm.js`):
     * older builds can't read LZF-compressed variable-length columns.
     */
    h5wasmUrl?: string;
};

/**
 * SLEAP Analysis HDF5 format I/O (v3-bridge).
 *
 * A portable, zero-dependency HDF5 format for exporting pose-tracking
 * predictions and the full SLP 3.0 data model as dense numpy arrays and clean
 * columnar tables (no HDF5 compound datasets). This is a 1:1 TypeScript port of
 * `sleap_io/io/analysis_h5.py` (`read_labels` / `write_labels` /
 * `is_analysis_h5_file`) together with the occupancy/location array builder
 * `to_analysis_arrays` from `sleap_io/codecs/numpy.py`.
 *
 * Format features:
 * - Configurable axis ordering via presets ("matlab" default, "standard") or
 *   explicit dimension positions.
 * - Gzip-compressed storage.
 * - Self-documenting: dimension names stored as the dataset `dims` attribute
 *   (a JSON array string, matching Python's `json.dumps`).
 * - Full SLP 3.0 parity: point states (`UNLABELED`/`OCCLUDED`/`VISIBLE`/`ABSENT`),
 *   `include_occluded`, `point_labeled`, `point_verified`, `instance_is_predicted`,
 *   `frame_is_negative`, `first_frame`, record metadata (`/frame_metadata`,
 *   `/instance_metadata`, `/bboxes/metadata`), identities & categories, standalone
 *   modalities (`/centroids`, `/bboxes`, `/rois` GeoJSON, `/masks` + score maps,
 *   `/label_images` + objects + score maps), 3D / `RecordingSession` (`/cameras`
 *   + `*_3d`), opt-in `/embeddings`, and pose-free projects.
 *
 * Canonical internal shape for `tracks` is `(frame, track, node, xy)`; other
 * arrays drop trailing dims: `point_scores` `(frame, track, node)`,
 * `instance_scores`/`tracking_scores`/`track_occupancy` `(frame, track)`.
 *
 * Reading works in both Node and the browser (via `openH5File`). Writing is
 * browser-safe too: `writeLabelsToBytes` builds the file in an h5wasm in-memory
 * virtual FS and returns the bytes. `writeLabels` wraps it to write those bytes
 * to disk through the Node filesystem ops registered by `h5-node.ts` — the only
 * Node-only step — so this module stays free of Node-only imports and the
 * browser bundle stays clean.
 */

/**
 * Check whether a file is a SLEAP Analysis HDF5 file.
 *
 * True iff the file opens as HDF5 and either carries root attribute
 * `format === "analysis"` (covering pose-free v3-bridge files) OR contains a
 * `track_occupancy` dataset (covering legacy Analysis HDF5 files).
 * Returns false on any error.
 */
declare function isAnalysisH5File(source: string | ArrayBuffer | Uint8Array): Promise<boolean>;
/** Options for {@link readLabels}. */
interface ReadLabelsOptions {
    /** Video to associate with the data. Video object or path string. */
    video?: Video | string;
}
/** Options for {@link writeLabels} and {@link writeLabelsToBytes}. */
interface WriteLabelsOptions {
    /** Video to export. Video object or integer index. Defaults to videos[0]. */
    video?: Video | number;
    /** Source labels path (stored as metadata). */
    labelsPath?: string;
    /** Include all frames from 0 to the last labeled frame. Default true. */
    allFrames?: boolean;
    /** Minimum track occupancy ratio (0-1) to keep. Default 0. */
    minOccupancy?: number;
    /** Axis ordering preset ("matlab" default, "standard"). */
    preset?: string;
    /** Explicit frame dimension position (mutually exclusive with preset). */
    frameDim?: number;
    /** Explicit track dimension position (mutually exclusive with preset). */
    trackDim?: number;
    /** Explicit node dimension position (mutually exclusive with preset). */
    nodeDim?: number;
    /** Explicit xy dimension position (mutually exclusive with preset). */
    xyDim?: number;
    /** Store extended metadata for full round-trip. Default true. */
    saveMetadata?: boolean;
    /**
     * Include estimated (x, y) coordinates of OCCLUDED points in `tracks`.
     * When false (default), `tracks` holds NaN for all non-visible points.
     * When true, OCCLUDED points (`!visible && labeled && finite(xy)`) keep their
     * coordinates in `tracks`.
     */
    includeOccluded?: boolean;
    /** Opt-in: write `/embeddings` group when any exported detections carry embeddings. Default false. */
    saveEmbeddingVectors?: boolean;
    /** Inclusive start frame index (overrides `allFrames` start if specified). */
    startFrame?: number;
    /** Exclusive end frame index (restricts exported range to `< endFrame`). */
    endFrame?: number;
    /** Include score datasets (`point_scores`, `instance_scores`, `tracking_scores`, 3D scores). Default true. */
    includeScores?: boolean;
}

/** How TIFF pages map onto LabelImage frames. Mirrors Python `pages_as`. */
type PagesAs = "auto" | "time" | "classes";
interface LoadLabelImagesOptions {
    /** Page→frame mapping. Default `"auto"` (parity with Python). */
    pagesAs?: PagesAs;
    /**
     * Auto-create one Track per unique non-zero label ID (shared across frames).
     * Default `false` — pure-segmentation parity with `LabelImage.fromArray`
     * (PR #387). Ignored in `classes` mode (matches Python). Time mode only.
     */
    createTracks?: boolean;
    /** Explicit Track assignment by label ID (`Map`) or positional (`Track[]`). Time mode. */
    tracks?: Map<number, Track> | Track[] | null;
    /**
     * Explicit category assignment. `Map<id,string>` (by label ID) in time mode;
     * `string[]` (positional, one per class) in classes mode.
     */
    categories?: Map<number, string> | string[] | null;
    /** Decode only this subset of pages (0-based), in order. Default: all pages. */
    frames?: number[] | null;
    /** Source string stored on each LabelImage. Defaults to filename / blob name. */
    source?: string;
}
/**
 * Reader for a `.tif`/`.tiff` path (Node only). Returns the file bytes, or a
 * list of per-file byte arrays for a directory. Registered by
 * `label-images-node.ts`; absent in the browser graph (issue #70).
 */
type LabelImageFileReader = (path: string) => Promise<Uint8Array | {
    files: Uint8Array[];
}>;
/** Register the Node `node:fs`-backed TIFF path reader. */
declare function setLabelImageFileReader(fn: LabelImageFileReader | null): void;
/**
 * Load dense integer label images from a TIFF file (or a directory of TIFFs on
 * Node). Mirrors Python `read_label_images`.
 *
 * @param source Node: a path string (file or directory). Browser: a `File`/`Blob`.
 * @returns One `UserLabelImage` per page in `time`/`auto`(→time) mode, or a
 *   single-element array in `classes` mode.
 */
declare function loadLabelImages(source: string | File | Blob, options?: LoadLabelImagesOptions): Promise<UserLabelImage[]>;

/**
 * NWB (Neurodata Without Borders / ndx-pose) top-level dispatcher.
 *
 * - {@link isNwbFile} sniffs whether a source opens as an NWB HDF5 file.
 * - {@link readNwb} opens the file, detects predictions (`PoseEstimation`) vs
 *   annotations (`PoseTraining`), and delegates. Predictions →
 *   {@link readNwbPredictions}; annotations → {@link readNwbAnnotations};
 *   neither → throws.
 *
 * Mirrors the structure of `analysis-h5.ts` (`isAnalysisH5File` + `readLabels`).
 * Browser-safe: no Node-only imports.
 */

/** Source types accepted by the NWB readers (subset of `openH5File`). */
type NwbSource = string | ArrayBuffer | Uint8Array;
/**
 * Check whether a source is an NWB file.
 *
 * True iff it opens as HDF5 and looks like NWB: the root carries a
 * `neurodata_type`/`nwb_version` attribute, or contains a `general` or
 * `specifications` group, or any top-level group carries a `neurodata_type`
 * attribute. Lenient enough for cross-writer files, but not a false positive on
 * an arbitrary (non-NWB) HDF5 file. Returns false on any error.
 */
declare function isNwbFile(source: NwbSource): Promise<boolean>;
/**
 * Load an NWB (ndx-pose) file into a {@link Labels} object.
 *
 * Detects predictions (`PoseEstimation`) vs annotations (`PoseTraining`) by
 * walking `/processing/*`. Predictions are delegated to
 * {@link readNwbPredictions}, annotations to {@link readNwbAnnotations}. A file
 * with neither throws. A file with both prefers predictions.
 *
 * @param source - Path/bytes accepted by `openH5File`.
 */
declare function readNwb(source: NwbSource): Promise<Labels>;

/**
 * SLEAP Analysis CSV export.
 *
 * Writes `Labels` to the "SLEAP Analysis" CSV format — one row per instance per
 * frame with columns `track, frame_idx, instance.score, {node}.score,
 * {node}.x, {node}.y, ...` (node columns sorted alphabetically). A faithful
 * port of the `format="sleap"` path of Python `sleap_io.io.csv.write_labels`
 * (`_write_sleap` + `_transform_to_sleap_format`) over the instances-DataFrame
 * builder in `sleap_io.codecs.dataframe` (`_to_instances_df`).
 *
 * One row per animal per frame (sleap-io PR #591): a prediction that a user
 * instance replaced — linked by `fromPredicted`, or on the same track — is not
 * written, and in a single-instance project any user instance replaces the
 * frame's predictions. This is the Analysis HDF5 export's selection; see
 * {@link CsvExportOptions.preferUserInstances}. Points marked not visible are
 * written as empty x/y cells (sleap-io PR #564).
 *
 * With `includeEmpty`, frames without instances are emitted as NaN rows and each
 * video's range is padded up to its full length — the fix from sleap-io PR #480
 * (matching the numpy / Analysis-HDF5 export, which already spans the whole
 * video).
 *
 * {@link labelsToCsv} is pure (browser-safe) and returns the CSV text;
 * {@link saveLabelsCsv} writes it to disk via the Node fs writer registered by
 * `h5-node.ts`, so this module stays free of Node-only imports.
 */

interface CsvExportOptions {
    /** Restrict output to one video (a `Video` or its index). Default: all videos. */
    video?: Video | number | null;
    /** Include per-node and instance confidence scores. Default `true`. */
    includeScore?: boolean;
    /**
     * Emit NaN-filled rows for frames with no instances, padding each video's
     * range up to its full length (falling back to last labeled frame + 1 when
     * the length is unknown). Default `false`. Mirrors sleap-io PR #480.
     */
    includeEmpty?: boolean;
    /**
     * First frame index (inclusive). Default: `0` when `includeEmpty`, else the
     * first labeled frame.
     */
    startFrame?: number | null;
    /**
     * End frame index (exclusive). Default: the full video length when known,
     * else last labeled frame + 1.
     */
    endFrame?: number | null;
    /**
     * Write one row per animal per frame, the way the Analysis HDF5 export does:
     * skip a predicted instance that a user instance in the same frame replaced
     * (linked by `fromPredicted`, or on the same track); in a single-instance
     * project any user instance replaces the frame's predictions. Default `true`,
     * matching Python `sleap_io.save_csv(..., format="sleap")`, which always turns
     * on `prefer_user_instances` (sleap-io PR #591). Set `false` to write every
     * user and predicted instance.
     */
    preferUserInstances?: boolean;
}
/**
 * Build the SLEAP Analysis CSV text for `labels`.
 *
 * Pure and browser-safe. See {@link saveLabelsCsv} to write it to disk.
 */
declare function labelsToCsv(labels: Labels, options?: CsvExportOptions): string;
/**
 * Write `labels` to a SLEAP Analysis CSV file. Node-only (disk I/O); use
 * {@link labelsToCsv} for the browser-safe string.
 */
declare function saveLabelsCsv(labels: Labels, filename: string, options?: CsvExportOptions): Promise<void>;

/**
 * Load a SLEAP labels file (.slp).
 *
 * Automatically selects the best loading strategy:
 * - Browser with Worker support: uses streaming reader via Web Worker. The
 *   streaming reader does not read ROIs, masks, label images, or links and
 *   embeddings of detections other than instances, centroids and bounding
 *   boxes. In the default `"auto"`
 *   stream mode, a file in SLP format 3.0 that holds any of those is read with
 *   the standard reader on the main thread instead, so nothing is lost: the
 *   whole file is read into memory (a URL is downloaded whole, a `File` read
 *   whole), which blocks the page while it reads. Pass `h5: { stream: "range" }`
 *   to keep streaming; the file's `format3` summary then lists what is not
 *   read. Files before 3.0 always take the streaming route, which skips that
 *   content in them without a summary (the lite `loadSlpMetadata`'s
 *   `streamingUnreadTables` says whether a file holds any).
 * - Node.js or fallback: uses standard HDF5 reader
 *
 * @param source - Path to .slp file, ArrayBuffer, Uint8Array, File, or FileSystemFileHandle
 * @param options - Loading options
 * @param options.openVideos - Whether to open video backends (default: true)
 * @param options.h5 - HDF5 opening options (stream mode, filename hint)
 * @param options.lazy - If true, use lazy loading for on-demand frame materialization (default: false)
 * @param options.onProgress - Optional callback fired as loading advances through
 *   its stages: (current, total, message?), where current/total count completed
 *   stages and message labels the stage about to run. Emitted by all reader
 *   paths (streaming, eager, and lazy); the final call is (total, total,
 *   "Finalizing"). Stage counts differ by path (streaming is finer-grained).
 * @param options.format3 - What a later save may do with a file in SLP format
 *   3.0. `"keep"` (the default): load it editable, and saves keep format
 *   3.0; without the option, a file holding what this version does not read
 *   throws as `"ask"` does, since a save would drop it.
 *   `"view"` loads it read-only (every writer refuses the labels), `"edit"`
 *   lets a save write the 2.x layout and drop what it cannot store, and
 *   `"ask"` throws `SlpFormat3ChoiceError`, whose `summary` lists what an
 *   edit would drop. That error comes after the pose tables have been read; to
 *   avoid reading a large or remote file twice, ask with the lite
 *   `loadSlpMetadata` first.
 * @param options.cleanLegacyPoints - Whether to clean up the points of a file
 *   older than SLP format 3.0, as Python sleap-io does (default `true`): hidden
 *   points lose their stale coordinates and stay labelled (absent), and
 *   visible points without coordinates become hidden. `false` keeps the
 *   stored points as they are. Files in format 3.0 are never changed.
 * @param options.legacyHidden - How hidden points in a file older than 3.0
 *   are read: `"absent"` (default: labelled, NaN coordinates) or
 *   `"unlabeled"` (not labelled, NaN coordinates). Can't be combined with
 *   `cleanLegacyPoints: false`.
 * @throws {TypeError} For an invalid `format3`, `cleanLegacyPoints` or
 *   `legacyHidden`, or `cleanLegacyPoints: false` with
 *   `legacyHidden: "unlabeled"`, before anything is read.
 * @returns Loaded Labels object
 */
declare function loadSlp(source: SlpSource, options?: {
    openVideos?: boolean;
    h5?: OpenH5Options;
    lazy?: boolean;
    /**
     * Recover files whose instance point spans don't match their skeleton's
     * node count (written by older sleap-io.js versions) instead of throwing
     * `SlpPointSpanError`, when that's provably safe. Default `false`. See
     * `readSlp`.
     */
    repairPointSpans?: boolean;
    onProgress?: (current: number, total: number, message?: string) => void;
    format3?: Format3Option;
    /**
     * Frame-cache sizes and a shared `FrameCacheBudget` for the video
     * backends `loadSlp` opens itself (see `VideoBackendCacheOptions`). The
     * browser streaming reader opens only embedded videos, which keep no
     * decoded-frame cache, so there it has no effect.
     */
    videoCache?: VideoBackendCacheOptions;
    /**
     * Open a large format 3.0 file from its small tables and read the points
     * in the background (`labels.pointsLoader`); see
     * `StreamingSlpOptions.deferPoints`. Applies where the streaming reader
     * reads the file (a browser with Worker support) and `lazy` is off;
     * ignored otherwise, and the points are read in full. Default `false`.
     */
    deferPoints?: boolean | {
        minRows?: number;
    };
} & LegacyPointsOptions): Promise<Labels>;
/**
 * Save labels to a SLEAP labels file (.slp).
 *
 * @param labels - Labels object to save
 * @param filename - Output file path
 * @param options - Save options
 * @param options.embed - Embed video frames: true/"all", "user", "suggestions", "user+suggestions", "all+suggestions", "source", or a list of `[video, frameIdx]` pairs
 * @param options.restoreOriginalVideos - Restore source video paths on save (default: true)
 * @param options.embedAllVideos - When embedding, also turn videos with no
 *   frames to embed into empty embedded videos (default: true); see
 *   `SlpWriteOptions.embedAllVideos`.
 * @param options.onProgress - Progress callback while embedding; return
 *   `false` to cancel (throws `ExportCancelled`); see
 *   `SlpWriteOptions.onProgress`.
 * @param options.imageFormat - Image format for embedded frames: "png" or
 *   "jpg" ("jpeg" is stored as "jpg"); see `SlpWriteOptions.imageFormat`.
 * @param options.imageQuality - JPEG quality (0-100) or PNG compression level
 *   (0-9), with an explicit `imageFormat`.
 * @param options.unlabeledAs - How the 2.x layout saves unlabelled points,
 *   which it cannot store (see `SlpWriteOptions.unlabeledAs`).
 * @param options.slpVersion - The layout: `"auto"` (default) writes the 2.x
 *   layout unless the labels need format 3.0, `"v2"` always the 2.x layout,
 *   `"v3"` always format 3.0 (see `resolveSlpVersion`).
 * @throws {SlpViewOnlyError} For labels loaded with `format3: "view"`.
 * @throws {TypeError} For an invalid `slpVersion`, before anything is written.
 */
declare function saveSlp(labels: Labels, filename: string, options?: {
    embed?: EmbedOption;
    restoreOriginalVideos?: boolean;
    embedAllVideos?: boolean;
    onProgress?: SlpWriteOptions["onProgress"];
    imageFormat?: SlpWriteOptions["imageFormat"];
    imageQuality?: number | null;
    unlabeledAs?: UnlabeledAs;
    slpVersion?: SlpVersion;
    preview?: PreviewOption;
    /**
     * `filename` is the file the labels were read from: record the written
     * layout (`sourceFormatId`, remembered layout) and the catalog and links
     * written, for later `"auto"` and in-place saves (see
     * `SlpWriteOptions.savedToSource`). Leave unset for copies.
     */
    savedToSource?: boolean;
}): Promise<void>;

/**
 * Load a SLEAP Analysis HDF5 file (.h5).
 *
 * Mirrors Python's `load_analysis_h5`. The axis ordering is detected from the
 * stored `dims` attributes, and extended metadata (skeleton symmetries, video
 * backend metadata) is used to reconstruct the full Labels context when present.
 *
 * @param filename - Path or bytes accepted by `openH5File`
 * @param options - Loading options
 * @param options.video - Video to associate with the data. If omitted, uses the
 *   `video_path` stored in the file. Can be a Video object or path string.
 * @returns Loaded Labels object
 */
declare function loadAnalysisH5(filename: string | ArrayBuffer | Uint8Array, options?: ReadLabelsOptions): Promise<Labels>;
/**
 * Save labels to a SLEAP Analysis HDF5 file (.h5).
 *
 * Mirrors Python's `save_analysis_h5`. Node-only for disk I/O.
 *
 * @param labels - Labels object to save
 * @param filename - Output file path
 * @param options - Save options
 * @param options.video - Video to export. If omitted, uses the first video. Can
 *   be a Video object or an integer index.
 * @param options.labelsPath - Source labels path (stored as metadata)
 * @param options.allFrames - Include all frames from 0 to last labeled frame (default: true)
 * @param options.minOccupancy - Minimum track occupancy ratio (0-1) to keep (default: 0)
 * @param options.preset - Axis ordering preset ("matlab" default, "standard"); mutually exclusive with explicit dims
 * @param options.frameDim - Explicit position of the frame dimension (0-3)
 * @param options.trackDim - Explicit position of the track dimension (0-3)
 * @param options.nodeDim - Explicit position of the node dimension (0-3)
 * @param options.xyDim - Explicit position of the xy dimension (0-3)
 * @param options.saveMetadata - Store extended metadata for full round-trip (default: true)
 * @param options.includeOccluded - Keep estimated (x, y) coords of OCCLUDED points in `tracks` (default: false)
 * @param options.saveEmbeddingVectors - Opt-in `/embeddings` group export (default: false)
 * @param options.startFrame - Inclusive start frame index
 * @param options.endFrame - Exclusive end frame index
 * @param options.includeScores - Include score arrays (`point_scores`, `instance_scores`, `tracking_scores`, 3D scores) (default: true)
 */
declare function saveAnalysisH5(labels: Labels, filename: string, options?: WriteLabelsOptions): Promise<void>;
/**
 * Build SLEAP Analysis HDF5 (.h5) bytes from labels, in memory.
 *
 * Browser-safe counterpart to {@link saveAnalysisH5} (which writes to disk):
 * assembles the file in an h5wasm in-memory virtual FS and returns the bytes, so
 * callers in the browser or the Tauri WebView can save them however they like
 * (native dialog, download, etc.). Mirrors {@link saveSlpToBytes}.
 *
 * @param labels - Labels object to export
 * @param options - Same options as {@link saveAnalysisH5} (minus the filename)
 * @returns The `.h5` file contents
 */
declare function saveAnalysisH5ToBytes(labels: Labels, options?: WriteLabelsOptions): Promise<Uint8Array>;

/**
 * Load an NWB (ndx-pose) file into a {@link Labels} object.
 *
 * Mirrors {@link loadAnalysisH5}: bytes-accepting public wrapper over
 * {@link readNwb}. Reads both ndx-pose flavors — `PoseEstimation` (predictions),
 * recovering track identity (from the `track={name}` container names) and integer
 * frame indices (from each series' timestamps / `starting_time`); and
 * `PoseTraining` (user annotations), reading the explicit
 * `source_video_frame_index` and per-instance track `id`.
 *
 * @param filename - Path or bytes accepted by `openH5File`.
 */
declare function loadNwb(filename: string | ArrayBuffer | Uint8Array): Promise<Labels>;

/**
 * Load multiple SLP files in parallel.
 *
 * Accepts either an array of file paths (keys default to filenames) or a
 * record mapping custom keys to file paths.
 *
 * Note: Uses Promise.all internally — if any single file fails to load,
 * the entire operation fails.
 *
 * @param sources - Array of file paths or record mapping keys to paths
 * @param options - Loading options (forwarded to loadSlp)
 * @returns LabelsSet containing all loaded labels
 */
declare function loadSlpSet(sources: string[] | Record<string, string>, options?: {
    openVideos?: boolean;
    h5?: OpenH5Options;
    format3?: Format3Option;
    /** See `loadSlp`: one budget passed here is shared by every file's videos. */
    videoCache?: VideoBackendCacheOptions;
} & LegacyPointsOptions): Promise<LabelsSet>;
/**
 * Save all labels in a LabelsSet to their respective file paths.
 *
 * Each key in the set is used as the output filename, so keys should be
 * valid file paths.
 *
 * The files share one layout, decided once before any is written: with
 * `slpVersion: "auto"` (the default), format 3.0 if any of them needs it, with
 * one warning (see `resolveSlpVersion`).
 *
 * @param labelsSet - LabelsSet to save
 * @param options - Save options (forwarded to saveSlp)
 * @throws {SlpViewOnlyError} If any of the labels were loaded with
 *   `format3: "view"`; checked before any file is written.
 * @throws Error If `imageFormat` / `imageQuality` are invalid; checked before
 *   any file is written.
 * @throws {TypeError} For an invalid `slpVersion`, before any file is written.
 */
declare function saveSlpSet(labelsSet: LabelsSet, options?: {
    embed?: boolean | string;
    restoreOriginalVideos?: boolean;
    imageFormat?: SlpWriteOptions["imageFormat"];
    imageQuality?: number | null;
    unlabeledAs?: UnlabeledAs;
    slpVersion?: SlpVersion;
    /**
     * Each file is the one its labels were read from (see `saveSlp`'s
     * `savedToSource`). Leave unset for copies.
     */
    savedToSource?: boolean;
}): Promise<void>;
/**
 * Options for {@link loadVideo}. The frame-cache sizes and `cacheBudget` of
 * {@link VideoBackendCacheOptions} are forwarded to the backend.
 */
interface LoadVideoOptions extends VideoBackendCacheOptions {
    /** HDF5 dataset path for embedded videos. */
    dataset?: string;
    /** Whether to open the backend (default: true). */
    openBackend?: boolean;
    /** Explicit backend selection (MP4/WebM/AVI sources). */
    backend?: VideoBackendType;
    /**
     * Name of a source that carries none (a {@link RangeSource}, or a nameless
     * `Blob`); its extension picks the backend and it becomes the
     * `Video.filename`.
     */
    filename?: string;
    /** TIFF frame layout to use instead of detecting it. */
    tiffFormat?: TiffLayout;
    /** `[frames, height, width, channels]` from saved metadata, if known. */
    shape?: [number, number, number, number];
    /** Frames per second, when the file does not record it. */
    fps?: number;
    /** Initial display range for sources deeper than 8 bits (TIFF). */
    displayRange?: DisplayRange;
    /**
     * Frame order of a `File[]` image sequence: by file name as Python sleap-io
     * orders a folder (`"name"`, the default), by file name with numbers compared
     * as numbers (`"natural"`), or as given (`"given"`).
     */
    fileOrder?: ImageFileOrder;
    /** Force (`true`/`false`) or autodetect (`null`) grayscale. */
    grayscale?: boolean | null;
    /** Extra HTTP headers for URL sources. */
    headers?: Record<string, string>;
}
/**
 * Load a video file and create a Video object with an active backend.
 *
 * @param source - A path or URL, a browser `File`/`Blob`, a list of image
 *   paths or image `File`s (an image sequence; files that are not images are
 *   left out and the rest sorted by name, see `options.fileOrder`), or a
 *   `RangeSource` (set `options.filename`). A `.tif`/`.tiff` opens as a `TiffVideoBackend`.
 * @param options - Video loading options ({@link LoadVideoOptions}).
 * @returns Video object with backend
 */
declare function loadVideo(source: VideoSource, options?: LoadVideoOptions): Promise<Video>;

/**
 * Remote-loading helpers: URL/scheme resolution, credential redaction, a typed
 * {@link RemoteIOError}, retry/backoff, header transforms, and a non-throwing
 * existence probe.
 *
 * This is the browser+Node-portable subset of Python sleap-io's `_remote.py`
 * (PRs #439/#445). It threads auth headers end-to-end and guarantees that no
 * thrown error or log line leaks credentials (userinfo / sensitive query
 * params). See {@link redactUrl} and {@link RemoteIOError}.
 *
 * @module
 */
/** URL schemes recognized as remote (vs. a local path). Port of Python `URL_SCHEMES`. */
declare const URL_SCHEMES: Set<string>;
/** Cloud schemes that need a provider SDK (not available in the browser). */
declare const CLOUD_SCHEMES: Set<string>;
/** Hosts handled by the Google Drive resolver. */
declare const GDRIVE_HOSTS: Set<string>;
/**
 * Headers dropped on a cross-origin redirect and never sent to Google Drive
 * hosts. Lowercase for case-insensitive matching.
 */
declare const SENSITIVE_HEADERS: Set<string>;
/**
 * Query-param names (lowercased) whose VALUE is masked to `***` in
 * {@link redactUrl}. Other params are left untouched.
 */
declare const SENSITIVE_QUERY_PARAMS: Set<string>;
/** HTTP status codes that {@link withRetries} treats as retryable. */
declare const RETRYABLE_STATUSES: Set<number>;
/**
 * Whether `value` looks like a remote URL (one of {@link URL_SCHEMES}).
 *
 * Port of Python `_is_url`. The `scheme.length > 1` guard is mandatory so a
 * Windows drive letter (`C:\...`) is not misread as a URL.
 */
declare function isUrl(value: unknown): boolean;
/**
 * Whether `value` is a Google Drive share URL. Port of Python `_is_gdrive_url`.
 * Never throws on malformed input.
 */
declare function isGdriveUrl(value: unknown): boolean;
/**
 * Mask credentials in a URL: userinfo becomes `***:***@host`, and the VALUES of
 * sensitive query params ({@link SENSITIVE_QUERY_PARAMS}) become `***`
 * (serialized percent-encoded as `%2A%2A%2A`, matching Python). Other params are
 * left intact. On parse failure the input is returned unchanged.
 *
 * Port of Python `_redact_url`.
 */
declare function redactUrl(url: string): string;
/**
 * A short, credential-scrubbed one-line summary of an arbitrary error, suitable
 * for logging and for the `cause=` segment of {@link RemoteIOError}. Any URL
 * tokens embedded in the message are run through {@link redactUrl}.
 *
 * Port of Python `_redacted_cause_summary`.
 */
declare function redactedCauseSummary(e: unknown): string;
/**
 * Typed error for every remote-loading failure. The `url` is ALWAYS stored
 * redacted (redaction happens in the constructor from the RAW url passed in),
 * and the raw transport error is NEVER chained as `.cause` — only a redacted
 * {@link redactedCauseSummary} is kept, so credentials cannot leak through a
 * re-throw or `.cause` inspection.
 *
 * Port of Python `RemoteIOError`.
 */
declare class RemoteIOError extends Error {
    readonly status: number | null;
    /** ALWAYS redacted. */
    readonly url: string;
    readonly causeSummary?: string;
    /**
     * Delay (ms) hinted by a `Retry-After` response header, threaded to
     * {@link withRetries}. Not part of Python; a JS-side channel so the retry
     * loop can honor server backoff without re-issuing the failed request.
     */
    retryAfterMs?: number;
    constructor(opts: {
        message: string;
        url: string;
        status?: number | null;
        cause?: unknown;
    });
}
/** Result of {@link resolveUrl}. */
interface ResolvedUrl {
    /** Fetchable HTTPS URL (passthrough for http(s); mapped for gs/gcs). */
    url: string;
    /** When true, the caller must route through the Google Drive resolver. */
    gdrive: boolean;
}
/**
 * Turn any user-supplied URL into a fetchable HTTPS URL (or flag it for Google
 * Drive). The single public scheme gate.
 *
 * - `http(s)://` (non-Drive host): passthrough, `gdrive: false`.
 * - Google Drive host: `gdrive: true` (caller routes to `openGdrive`).
 * - `gs://<bucket>/<obj>` / `gcs://...`: mapped to
 *   `https://storage.googleapis.com/<bucket>/<obj>` (object path + query
 *   preserved verbatim). NOTE: this only resolves PUBLIC objects without auth;
 *   private buckets still need a presigned HTTPS URL — no signing is attempted.
 * - `s3://` / `az://` / `abfs://`: throws {@link RemoteIOError} (no in-browser
 *   SDK) directing the user to a presigned `https://` URL.
 * - non-URL input: throws {@link RemoteIOError} (`resolveUrl` only acts on URLs).
 *
 * Port of Python's scheme handling.
 */
declare function resolveUrl(url: string): ResolvedUrl;
/**
 * Map an HTTP status to a short human message. Port of Python's `_raise_remote`
 * table.
 */
declare function statusToMessage(status: number): string;
/**
 * Build and throw a {@link RemoteIOError} from a transport-level failure (no
 * `response`). Classifies fetch network errors / aborts. Port of Python's
 * fetch-level classification in `_raise_remote`.
 *
 * @param url Raw URL (redacted by the error constructor).
 * @param e The thrown transport error.
 * @param status Optional HTTP status when a response was received.
 */
declare function raiseRemote(url: string, e: unknown, status?: number | null): never;
/**
 * Copy `headers`, force `Accept-Encoding: identity`, and drop any user-supplied
 * `Accept-Encoding` (case-insensitive) so it cannot be overridden. Apply to
 * every ranged request. Port of Python `_identity_headers`.
 */
declare function identityHeaders(headers?: Record<string, string>): Record<string, string>;
/**
 * Drop sensitive headers ({@link SENSITIVE_HEADERS}) when `toUrl` is a different
 * origin than `fromUrl`; otherwise return `headers` unchanged. Port of Python
 * `_strip_cross_origin_headers`. Invoked only where WE follow redirects
 * manually (Node range reader, Drive); the browser strips `Authorization`
 * cross-origin natively.
 */
declare function stripCrossOriginHeaders(headers: Record<string, string>, fromUrl: string, toUrl: string): Record<string, string>;
/**
 * Run `fn`, retrying on retryable {@link RemoteIOError}s (retryable status or a
 * connection-error classification) with exponential backoff, honoring a
 * `Retry-After` hint when present.
 *
 * Backoff: `min(200 * 2**attempt, 30000)` ms (attempt 0-indexed). Port of
 * Python `_open_with_retries` / `_retry_sleep_seconds`.
 */
declare function withRetries<T>(fn: () => Promise<T>, options?: {
    retries?: number;
}): Promise<T>;
/**
 * Parse a `Retry-After` header into milliseconds. Only the integer-seconds form
 * is honored; the HTTP-date form is ignored (returns undefined → computed
 * backoff). Used by fetch wrappers to attach `retryAfterMs` to a thrown error.
 */
declare function parseRetryAfterMs(value: string | null): number | undefined;
/**
 * `fetch` wrapped in {@link withRetries}: every remote byte fetch goes through
 * here so transient failures are retried with backoff (mirrors Python's
 * `_open_with_retries`, which wraps every remote open).
 *
 * Retries on:
 * - transient network errors (`raiseRemote` classifies a `TypeError` →
 *   "connection error" / an `AbortError` → "timeout" as a retryable
 *   {@link RemoteIOError} with `status === null`), and
 * - retryable HTTP statuses ({@link RETRYABLE_STATUSES}: 429/500/502/503/504),
 *   honoring a `Retry-After` header via {@link parseRetryAfterMs}.
 *
 * For a NON-retryable status (e.g. 206/404/redirect) the `Response` is returned
 * unchanged so the caller applies its own handling. Every thrown error is the
 * redacted typed {@link RemoteIOError}; the raw transport error never escapes.
 *
 * @param url Resolved fetch URL (raw; redacted by the error constructor).
 * @param init `RequestInit` (headers, method, Range, etc.).
 * @param options `retries` forwarded to {@link withRetries}.
 */
declare function fetchRetrying(url: string, init?: RequestInit, options?: {
    retries?: number;
}): Promise<Response>;
/**
 * Non-throwing existence probe for a URL. Tries HEAD, falling back to a
 * `Range: bytes=0-0` GET when HEAD is unavailable. ALWAYS returns a boolean
 * (any thrown error → `false`). Port of Python `_head_or_range_probe`.
 *
 * For Google Drive, HEAD is rejected by Google, so success is approximated by
 * whether a file id can be parsed from the URL (no network).
 */
declare function headOrRangeProbe(url: string, options?: {
    headers?: Record<string, string>;
}): Promise<boolean>;

/**
 * Google Drive share-link resolver (browser + Node portable).
 *
 * Ports the realistic subset of Python sleap-io's `_gdrive.py` (PRs #441/#445):
 * parse a Drive file id from any share-link shape, scrape the virus-scan
 * interstitial to a real download URL, enforce a host allowlist (SSRF guard),
 * and buffer-download the file capped at a maximum in-memory size. Credentials
 * are stripped before any request and never sent to Google hosts.
 *
 * @module
 */
/** Default cap for a buffered Drive download: 8 GiB. */
declare const DEFAULT_MAX_BYTES: number;
/**
 * Extract a Google Drive file id from any share-link shape.
 *
 * Order matters: folders are rejected first, then an `id=` query param, then the
 * `/file/d/<ID>/...` path form. Throws (with a redacted url) for folder URLs,
 * trailing-segment URLs, and anything else unparsable. Port of `_parse_gdrive`.
 */
declare function parseGdrive(url: string): string;
/**
 * Scrape the next download URL out of a Drive confirmation page. Tries, in EXACT
 * precedence order: small-file href, large-file `#download-form`, JSON
 * `downloadUrl`, then an error caption (→ throws). Port of `_url_from_confirmation`.
 *
 * @param html The interstitial HTML.
 * @param url The originating URL (for redacted error context).
 */
declare function urlFromConfirmation(html: string, url?: string): string;
/**
 * SSRF guard: allow only http(s) URLs whose host is in the Drive allowlist or
 * ends with `.googleusercontent.com`. Throws a redacted {@link RemoteIOError}
 * otherwise. Call before EVERY cookie-carrying GET. Port of `_check_download_host`.
 */
declare function checkDownloadHost(url: string): void;
/**
 * Resolve a Google Drive share link and buffer-download the file.
 *
 * Strips sensitive headers, sends a browser User-Agent, follows the virus-scan
 * interstitial through up to {@link MAX_HOPS} hops (enforcing the host
 * allowlist on each), and caps the in-memory download at `maxBytes`. Port of
 * `_resolve_and_fetch`.
 *
 * Drive is always download-mode; `streamMode`/range options do not apply. Drive
 * VIDEO is unsupported (the SLP caller rejects it before reaching here).
 *
 * @returns The downloaded file bytes.
 */
declare function openGdrive(url: string, options?: {
    headers?: Record<string, string>;
    maxBytes?: number;
}): Promise<Uint8Array>;

/** GeoJSON Feature type */
interface GeoJSONFeature {
    type: "Feature";
    geometry: Geometry;
    properties?: Record<string, unknown>;
}
/** GeoJSON FeatureCollection type */
interface GeoJSONFeatureCollection {
    type: "FeatureCollection";
    features: GeoJSONFeature[];
}
/**
 * Convert ROIs to a GeoJSON FeatureCollection object.
 */
declare function roisToGeoJSON(rois: ROI[]): GeoJSONFeatureCollection;
/**
 * Parse a GeoJSON object into ROIs.
 * Accepts either a FeatureCollection or a single Feature.
 */
declare function roisFromGeoJSON(geojson: GeoJSONFeatureCollection | GeoJSONFeature): ROI[];
/**
 * Serialize ROIs to a GeoJSON string.
 */
declare function writeGeoJSON(rois: ROI[]): string;
/**
 * Parse a GeoJSON string into ROIs.
 */
declare function readGeoJSON(json: string): ROI[];

/**
 * COCO-style dataset reader (read path only).
 *
 * Port of the read path of `sleap_io/io/coco.py`. Supports both pose-estimation
 * datasets (keypoints) and detection-only datasets (bounding boxes and/or
 * segmentation as polygons or RLE), decoding them into a {@link Labels} object.
 *
 * This module is browser-safe: it never imports `fs`/`path` at the top level.
 * The path-based Node loader lives in `coco-node.ts`. The COCO *writing* path
 * (`convert_labels`, `write_labels`, panoptic) is intentionally NOT ported.
 */

/** A COCO category definition. */
interface CocoCategory {
    id: number;
    name?: string;
    supercategory?: string;
    keypoints?: string[];
    skeleton?: number[][];
}
/** A COCO image entry. */
interface CocoImage {
    id: number;
    file_name: string;
    height?: number;
    width?: number;
    [key: string]: unknown;
}
/** A COCO RLE segmentation dict. */
interface CocoRle {
    counts: number[] | string;
    size: [number, number];
}
/** A COCO segmentation field: polygon list, RLE dict, or null. */
type CocoSegmentation = number[][] | CocoRle | null | undefined;
/** A COCO annotation entry. */
interface CocoAnnotation {
    id?: number;
    image_id: number;
    category_id: number;
    keypoints?: number[];
    num_keypoints?: number;
    bbox?: number[];
    segmentation?: CocoSegmentation;
    area?: number;
    iscrowd?: number;
    score?: number | null;
    track_id?: number | string;
    instance_id?: number | string;
    attributes?: {
        object_id?: number | string;
        [key: string]: unknown;
    };
    [key: string]: unknown;
}
/** A parsed COCO annotation document. */
interface CocoJson {
    images: CocoImage[];
    annotations: CocoAnnotation[];
    categories: CocoCategory[];
    [key: string]: unknown;
}
/** Options for reading a COCO dataset. */
interface ReadCocoOptions {
    /** Root dir for resolving image paths. Node loader defaults to dirname(jsonPath). */
    datasetRoot?: string;
    /** false → 3 channels (RGB), true → 1 channel. Default false. */
    grayscale?: boolean;
    /** "mask" | "roi". Default "mask". Validated up front. */
    segmentationFormat?: "mask" | "roi";
    /** One shared Track per category name. Default false. */
    categoryAsTrack?: boolean;
    /**
     * Browser-safe image resolver. Given a COCO file_name and datasetRoot, return
     * the resolved path string, or null if unresolvable (→ image skipped). The
     * Node loader supplies a default fs-based resolver replicating Python's
     * resolve_image_path (direct + prefixes + recursive basename glob). If omitted
     * in the browser core, the resolver defaults to identity-join:
     *   datasetRoot ? `${datasetRoot}/${file_name}` : file_name  (never null).
     */
    resolveImage?: (fileName: string, datasetRoot: string | undefined) => string | null;
}
/**
 * Predicate mirroring Python `_is_coco_data`: true when the value is a non-array
 * object whose `images`, `annotations`, and `categories` fields are all arrays.
 */
declare function isCocoData(data: unknown): boolean;
/**
 * Parse a COCO JSON string-or-object and validate the required top-level fields.
 * Mirrors Python `parse_coco_json` (minus the file read, which is Node-only).
 */
declare function parseCocoJson(jsonOrObject: string | CocoJson): CocoJson;
/**
 * Create a {@link Skeleton} from a COCO category. Keypoint names become nodes;
 * 1-based skeleton connections become edges (out-of-range / non-pair entries are
 * skipped). Mirrors Python `create_skeleton_from_category`.
 */
declare function createSkeletonFromCategory(category: CocoCategory): Skeleton;
/**
 * Decode flat COCO `[x1,y1,v1,...]` keypoints into `(N, 3)` rows `[x, y, flag]`.
 * Visibility 0 → `[NaN, NaN, 0]` (not labeled); any other value → `[x, y, 1]`.
 * Mirrors Python `decode_keypoints`.
 */
declare function decodeKeypoints(keypoints: number[], numKeypoints: number, skeleton: Skeleton): number[][];
/**
 * Decode COCO compressed (LEB128 / pycocotools `frString`) RLE `counts` to a
 * list of run lengths. Each byte minus 48 yields 6 bits: low 5 bits are data,
 * `0x20` is the continuation flag, and `0x10` on the final byte marks a negative
 * value (sign-extended). Runs after index 2 are stored as a delta from the run
 * two positions earlier. Mirrors Python `_decode_compressed_rle_counts`.
 *
 * Note: JS bitwise ops are 32-bit signed. The shifts here are safe for run
 * lengths up to 2^31; very large masks (run > 2^31) could overflow, which is out
 * of scope for COCO fixtures.
 */
declare function decodeCompressedRleCounts(counts: string): number[];
/**
 * Decode COCO RLE `counts`/`size` to a row-major `H×W` boolean 2D array. COCO
 * RLE is column-major (Fortran); this transposes internally so the result is
 * row-major. Uncompressed (number[]) and compressed (string) counts are both
 * supported. Mirrors Python `_decode_coco_rle`.
 */
declare function decodeCocoRle(counts: number[] | string, size: [number, number]): boolean[][];
/** Metadata forwarded to created masks/ROIs/bboxes. */
interface DecodeKwargs {
    category?: string;
    instance?: Instance | null;
    track?: Track | null;
}
/**
 * Decode a COCO `segmentation` field into masks and/or ROIs. RLE always becomes
 * a {@link SegmentationMask} at its native size. Polygons rasterize to a mask in
 * `"mask"` mode (when image dims are positive) or stay as one ROI per ring in
 * `"roi"` mode (or `"mask"` mode without dims). A `score` selects predicted
 * variants. Mirrors Python `_decode_segmentation`.
 */
declare function decodeSegmentation(segmentation: CocoSegmentation, height: number, width: number, segmentationFormat: "mask" | "roi", kwargs: DecodeKwargs, score?: number | null): {
    masks: SegmentationMask[];
    rois: ROI[];
};
/**
 * Read a COCO dataset from a JSON string or parsed object into {@link Labels}.
 * Browser-safe core (no `fs`); image resolution is delegated to
 * `options.resolveImage` (defaults to identity-join). Mirrors Python
 * `read_labels` (read path).
 */
declare function readCoco(jsonOrObject: string | CocoJson, options?: ReadCocoOptions): Labels;
/**
 * Read multiple COCO splits (browser-safe core). Each split is read
 * independently with fresh track dicts. Mirrors Python `read_labels_set` minus
 * the directory glob (which lives in the Node loader). The provenance `split`
 * key is set per split.
 */
declare function readCocoSet(splits: Record<string, string | CocoJson>, options?: ReadCocoOptions): Record<string, Labels>;

/**
 * DeepLabCut (DLC) format I/O — browser-safe read core.
 *
 * TypeScript port of `sleap_io/io/dlc.py` (READ path only), adapted to the
 * JS/Node data model and runtime.
 *
 * In addition to reading a single DLC annotation CSV ({@link readDlc}), this
 * module can import an entire DLC *project* from its `config.yaml`
 * ({@link readDlcProject}). Recovering the train/test splits stored by
 * `create_training_dataset` (`loadDlcSplits`) lives in the Node-only
 * `dlc-node.ts` wrapper, because it decodes a Python pickle via `Buffer`.
 *
 * ## Format overview
 *
 * - **Single-animal (SADLC)** CSV: 3 header rows (`scorer` / `bodyparts` /
 *   `coords`) followed by one row per labeled image; each bodypart contributes
 *   an `x` and a `y` column.
 * - **Multi-animal (maDLC / MAUDLC)** CSV: 4 header rows (a leading `scorer`
 *   row, then `individuals` / `bodyparts` / `coords`); the `individuals` level
 *   names the animal each column belongs to. MAUDLC adds a `single` individual
 *   carrying unique (single-animal) bodyparts.
 * - Image paths appear either as a single column
 *   (`labeled-data/video/img000.png`) or split across three index columns
 *   (`labeled-data`, `video`, `img000.png`); the latter is joined with `/`.
 * - A project `config.yaml` supplies skeleton edges (the `skeleton:` list),
 *   the `scorer`/`Task`/`date`, and `video_sets` (source-video links + crops).
 *
 * When a config is available, the returned `Labels` gains skeleton edges and
 * per-video `Video.sourceVideo` links that link each `labeled-data/<video>/`
 * image folder back to its original video file (matched by filename stem).
 * DLC's `video_sets[...].crop` is a virtual read-time crop; its rect (DLC's
 * width-range-first `x1, x2, y1, y2` reordered to the sleap rect
 * `(x1, y1, x2, y2)`) is recorded under `provenance["dlc_crops"]`, keyed by
 * source-video path. No offset is ever applied to point coordinates.
 *
 * ## Browser-safe by construction
 *
 * DLC datasets are directory trees of many files (a project dir, per-image
 * folders). Rather than read them through the Node `fs`/`path` APIs directly
 * (which would pull `node:fs` into the browser bundle), this core takes an
 * injected {@link DlcFileSystem} — a small synchronous view over an already
 * enumerated directory tree — and uses an internal POSIX path helper. The
 * Node file-path wrappers (`loadDlc`/`loadDlcProject`/`loadDlcSplits` + the
 * pickle reader) live in `dlc-node.ts`, which supplies a real-`fs` adapter and
 * is exported only from the Node entry point. Mirrors the `coco.ts` /
 * `coco-node.ts` split.
 *
 * ## Divergences from Python `dlc.py`
 *
 * 1. **No crop view.** The JS `Video` has no `from_crop` / `is_cropped` /
 *    `crop_rect` / `to_source_coords`. Python links a `Video.from_crop` view
 *    when a non-identity crop's source video exists on disk; JS cannot, so
 *    `sourceVideo` is **always** a closed `Video` ({@link Video} with
 *    `openBackend: false`) and the crop lives only in
 *    `provenance["dlc_crops"]`. Point coordinates are unaffected either way.
 * 2. **Errors.** Python's `ValueError` / `FileNotFoundError` distinction
 *    collapses to a single `Error` with the same message text.
 * 3. **Warnings** are emitted via `console.warn` (vs Python `warnings.warn`);
 *    message text is preserved so callers / tests can match on substrings.
 * 4. **No `addEdges`.** Edges are added one pair at a time via
 *    `Skeleton.addEdge`, after validating both endpoints exist.
 * 5. **`**kwargs` ignored.** Python's forwarded loader kwargs (PR #488/#492) are
 *    modeled as an index signature on the options objects and ignored.
 */

/** Emit a warning. Centralized so messages can later be routed. */
declare function warn(msg: string): void;
/**
 * A minimal, **synchronous** view over an already-materialized directory tree.
 *
 * The DLC read core never touches a real filesystem: the caller supplies this
 * seam. In Node, `dlc-node.ts` backs it with `fs`; in the browser/Tauri, the
 * app pre-enumerates the picked directory and pre-reads the small text files
 * (config.yaml + CSVs) into an in-memory map, exposing image paths only through
 * {@link DlcFileSystem.exists} (their pixels are read lazily by the video
 * backend, never here). All paths are treated as POSIX-ish strings; the app is
 * responsible for rooting them consistently.
 */
interface DlcFileSystem {
    /** Whether a file or directory exists at `p`. */
    exists(p: string): boolean;
    /** Whether `p` exists and is a regular file. */
    isFile(p: string): boolean;
    /** Whether `p` exists and is a directory. */
    isDirectory(p: string): boolean;
    /** Read a text file (UTF-8). Only called for config.yaml + CSVs. */
    readTextFile(p: string): string;
    /** List the immediate entry names (not full paths) of directory `p`. */
    readDir(p: string): string[];
}
/**
 * Check whether raw CSV text looks like a DLC annotation CSV.
 *
 * Inspects the first four lines for DLC's characteristic header tokens. This is
 * the content-based sniff; the Node wrapper `isDlcFile(path)` reads a file and
 * delegates here.
 */
declare function isDlcData(text: string): boolean;
/**
 * Return whether a path refers to a DLC project (directory containing both
 * `config.yaml` and `labeled-data/`, or a `config.yaml` file validating as a
 * DLC project config).
 */
declare function isDlcProjectPath(filename: string, fsys: DlcFileSystem): boolean;
type Config = Record<string, unknown>;
/**
 * Read a DLC project `config.yaml` into a dictionary, or `null` if the file is
 * missing or does not parse to a mapping. A warning is emitted on failure so a
 * malformed/foreign config never breaks plain CSV loading.
 */
declare function readDlcConfig(p: string, fsys: DlcFileSystem): Config | null;
/** Return whether a parsed mapping looks like a DLC project config (>=2 keys). */
declare function looksLikeDlcConfig(cfg: unknown): boolean;
/**
 * Search upward from a CSV for a DLC project `config.yaml` (up to `maxLevels`
 * parent directories). Returns the path to a validated config, or `null`.
 */
declare function discoverConfig(csvPath: string, fsys: DlcFileSystem, maxLevels?: number): string | null;
/**
 * Resolve the `config` argument of {@link readDlc} to a parsed config dict.
 *
 * - `false` disables config entirely (strict legacy output).
 * - `null`/`undefined` auto-discovers `config.yaml` by walking up from the CSV.
 * - a string forces a specific config path.
 */
declare function resolveConfig(csvPath: string, config: string | false | null, fsys: DlcFileSystem): Config | null;
/**
 * Attach skeleton edges (and name) from a DLC config to a `Skeleton` in place.
 * Edges referencing bodyparts not present in the skeleton are dropped with a
 * warning. Resolution is strictly name-based.
 */
declare function attachConfigSkeleton(skeleton: Skeleton, cfg: Config): void;
/**
 * Parse a DLC `video_sets[...].crop` value into a sleap crop rect.
 *
 * DLC stores the crop width-range-first as `x1, x2, y1, y2` (string or list);
 * this is reordered to `(x1, y1, x2, y2)` with x2/y2 exclusive, 0-indexed.
 * Returns `null` when missing/empty/unparsable, wrong arity, inverted (warns),
 * or an identity crop at origin `(0, 0)`.
 */
declare function parseDlcCrop(crop: unknown): [number, number, number, number] | null;
type StemEntry = {
    original: string;
    rect: [number, number, number, number] | null;
};
/**
 * Map video filename stems to original paths and crop rects from config.
 * Windows backslash separators are normalized; placeholder entries are skipped.
 * Preserves config (object key) order.
 */
declare function videoSetsStemMap(cfg: Config): Map<string, StemEntry>;
/**
 * Link an image-folder `Video` back to its original source video. Returns
 * `{ path, rect }` for the linked source, or `null` on a stem mismatch.
 *
 * JS divergence: `video.sourceVideo` is always a closed `Video`
 * (`openBackend: false`); there is no crop view (see module banner).
 */
declare function setSourceVideo(video: Video, folderName: string, stemMap: Map<string, StemEntry>, fsys: DlcFileSystem, searchPaths?: string[]): {
    path: string;
    rect: [number, number, number, number] | null;
} | null;
type ColumnTuple = [string, string, string];
interface DlcDataframe {
    index: string[];
    columns: ColumnTuple[];
    /** rows[r][c] aligns to columns[c]; `null` means missing/NaN. */
    rows: Array<Array<number | null>>;
    isMultianimal: boolean;
}
/**
 * Read a DLC annotation CSV into a flattened-index multi-column table,
 * emulating pandas `read_csv` with multi-row headers.
 */
declare function readDlcDataframe(filename: string, fsys: DlcFileSystem): DlcDataframe;
/** Extract the last numeric run from an image filename stem (for sorting). */
declare function extractFrameIndex(imgPath: string): number;
interface ReadDlcOptions {
    /** The injected filesystem seam (required). */
    fs: DlcFileSystem;
    videoSearchPaths?: string[];
    /**
     * `null`/`undefined` = auto-discover `config.yaml` walking up from the CSV;
     * `false` = disable config entirely (legacy output, no edges/links/crops);
     * string = force this config path.
     */
    config?: string | false | null;
    /** Accepted-and-ignored (PR #488 parity): openVideos, lazy, etc. */
    [key: string]: unknown;
}
/**
 * Load DeepLabCut annotations from a single CSV file, reading through an
 * injected {@link DlcFileSystem}.
 *
 * @param filename Path to a DLC CSV file (within `options.fs`).
 * @param options Loader options ({@link ReadDlcOptions}); `fs` is required.
 * @returns A {@link Labels} object with the loaded data.
 */
declare function readDlc(filename: string, options: ReadDlcOptions): Labels;
interface ReadDlcProjectOptions {
    /** The injected filesystem seam (required). */
    fs: DlcFileSystem;
    videoSearchPaths?: string[];
    /** Accepted-and-ignored (PR #488 parity). */
    [key: string]: unknown;
}
/** Resolve a project argument to a `config.yaml` path. */
declare function resolveProjectConfigPath(config: string, fsys: DlcFileSystem): string;
/** Find per-video annotation CSVs under `labeled-data/`. */
declare function findProjectCsvs(projectDir: string, scorer: string | null, fsys: DlcFileSystem): Array<[string, string]>;
/**
 * Load an entire DeepLabCut project from its `config.yaml`, reading through an
 * injected {@link DlcFileSystem}.
 *
 * @param config Path to a `config.yaml`, or to a project directory with one.
 * @param options Loader options ({@link ReadDlcProjectOptions}); `fs` required.
 * @returns A {@link Labels} object with frames from every labeled video.
 */
declare function readDlcProject(config: string, options: ReadDlcProjectOptions): Labels;

/**
 * Convert labels to a dense `[frames, tracks, nodes, coords]` array.
 *
 * @param options.numFrames Optional explicit length of the output's frame
 *   dimension. Takes precedence over `video.shape[0]` (the inferred fallback).
 *   Useful when `video.shape` is null — for example, Mp4Box-backed browser
 *   videos — and you still want a video-length-sized array. If smaller than
 *   `maxLabeledFrame + 1`, it is clamped up so no labeled frames are dropped.
 *   Non-finite, non-positive, or fractional values are sanitized via
 *   `Math.floor` and ignored when `<= 0`.
 */
declare function toNumpy(labels: Labels, options?: {
    returnConfidence?: boolean;
    video?: Video;
    numFrames?: number;
}): number[][][][];
declare function fromNumpy(data: number[][][][], options: {
    video?: Video;
    videos?: Video[];
    skeleton?: Skeleton;
    skeletons?: Skeleton[] | Skeleton;
    returnConfidence?: boolean;
    trackNames?: string[];
    firstFrame?: number;
}): Labels;
declare function labelsFromNumpy(data: number[][][][], options: {
    video: Video;
    skeleton: Skeleton;
    trackNames?: string[];
    firstFrame?: number;
    returnConfidence?: boolean;
}): Labels;

declare function decodeYamlSkeleton(yamlData: string): Skeleton | Skeleton[];
declare function encodeYamlSkeleton(skeletons: Skeleton | Skeleton[]): string;

/**
 * Parse a skeleton from jsonpickle graph format (used in .json skeleton files
 * and training config files).
 *
 * The jsonpickle format uses py/object for first occurrences and py/id for
 * back-references. Two format variants exist:
 * - Shared-object: nodes use py/id refs across links (flies13 style)
 * - Duplicate-object: every link has fresh py/object nodes (fly32 style)
 *
 * We use separate ID registries for nodes and edge types to handle both.
 */
declare function readSkeletonJson(json: string | Record<string, unknown>): Skeleton;
/**
 * Serialize skeleton(s) to the jsonpickle graph format consumed by
 * {@link readSkeletonJson} and by PyQt SLEAP / Python `sleap_io`'s
 * `SkeletonDecoder`. Port of Python `sleap_io.io.skeleton.SkeletonEncoder`.
 *
 * Emits the "duplicate-object" variant: every link source/target is a fresh
 * py/object Node; the first occurrence of each edge type uses py/reduce, later
 * occurrences a py/id back-reference. A single Skeleton serializes to a bare
 * object; a list to a JSON array (matching the two standalone-file shapes).
 */
declare function writeSkeletonJson(skeletons: Skeleton | Skeleton[]): string;

/**
 * Extract skeleton(s) from a SLEAP training config JSON file.
 * Training configs embed skeleton definitions in data.labels.skeletons[].
 */
declare function readTrainingConfigSkeletons(json: string | Record<string, unknown>): Skeleton[];
/**
 * Extract the first skeleton from a SLEAP training config JSON file.
 */
declare function readTrainingConfigSkeleton(json: string | Record<string, unknown>): Skeleton;
/**
 * Detect whether a JSON object or string is a training config format.
 */
declare function isTrainingConfig(json: string | Record<string, unknown>): boolean;

/**
 * Context passed to pre/post render callbacks.
 */
declare class RenderContext {
    /** The 2D canvas rendering context */
    readonly canvas: CanvasRenderingContext2D;
    /** Current frame index (0 for single images) */
    readonly frameIdx: number;
    /** Original frame size [width, height] */
    readonly frameSize: [number, number];
    /** Instances in this frame */
    readonly instances: (Instance | PredictedInstance)[];
    /** Skeleton edge connectivity as [srcIdx, dstIdx] pairs */
    readonly skeletonEdges: [number, number][];
    /** Node names from skeleton */
    readonly nodeNames: string[];
    /** Current scale factor */
    readonly scale: number;
    /** Offset for cropped views [x, y] */
    readonly offset: [number, number];
    constructor(
    /** The 2D canvas rendering context */
    canvas: CanvasRenderingContext2D, 
    /** Current frame index (0 for single images) */
    frameIdx: number, 
    /** Original frame size [width, height] */
    frameSize: [number, number], 
    /** Instances in this frame */
    instances: (Instance | PredictedInstance)[], 
    /** Skeleton edge connectivity as [srcIdx, dstIdx] pairs */
    skeletonEdges: [number, number][], 
    /** Node names from skeleton */
    nodeNames: string[], 
    /** Current scale factor */
    scale?: number, 
    /** Offset for cropped views [x, y] */
    offset?: [number, number]);
    /**
     * Transform world coordinates to canvas coordinates.
     */
    worldToCanvas(x: number, y: number): [number, number];
}
/**
 * Context passed to per-instance callbacks.
 */
declare class InstanceContext {
    /** The 2D canvas rendering context */
    readonly canvas: CanvasRenderingContext2D;
    /** Index of this instance within the frame */
    readonly instanceIdx: number;
    /** Keypoint coordinates as [[x0, y0], [x1, y1], ...] */
    readonly points: number[][];
    /** Skeleton edge connectivity */
    readonly skeletonEdges: [number, number][];
    /** Node names */
    readonly nodeNames: string[];
    /** Track ID (index in tracks array) */
    readonly trackIdx: number | null;
    /** Track name if available */
    readonly trackName: string | null;
    /** Instance confidence score */
    readonly confidence: number | null;
    /** Current scale factor */
    readonly scale: number;
    /** Offset for cropped views */
    readonly offset: [number, number];
    constructor(
    /** The 2D canvas rendering context */
    canvas: CanvasRenderingContext2D, 
    /** Index of this instance within the frame */
    instanceIdx: number, 
    /** Keypoint coordinates as [[x0, y0], [x1, y1], ...] */
    points: number[][], 
    /** Skeleton edge connectivity */
    skeletonEdges: [number, number][], 
    /** Node names */
    nodeNames: string[], 
    /** Track ID (index in tracks array) */
    trackIdx?: number | null, 
    /** Track name if available */
    trackName?: string | null, 
    /** Instance confidence score */
    confidence?: number | null, 
    /** Current scale factor */
    scale?: number, 
    /** Offset for cropped views */
    offset?: [number, number]);
    /**
     * Transform world coordinates to canvas coordinates.
     */
    worldToCanvas(x: number, y: number): [number, number];
    /**
     * Get centroid of valid (non-NaN) points.
     */
    getCentroid(): [number, number] | null;
    /**
     * Get bounding box of valid points.
     * Returns [x1, y1, x2, y2] or null if no valid points.
     */
    getBbox(): [number, number, number, number] | null;
}

/** A minimal raw label-image overlay (no spatial-transform object wrapper). */
interface RawLabelImage {
    data: Int32Array;
    width: number;
    height: number;
    scale?: [number, number];
    offset?: [number, number];
}
/** Clamp a blend opacity to [0, 1]; non-finite inputs fall back to 0. */
declare function clampAlpha(alpha: number): number;
/**
 * Pick the per-item color for index `i`. When an explicit `colors` array is
 * shorter than the item list it cycles (`colors[i % colors.length]`) rather
 * than indexing out of bounds; an empty array falls back to `fallback`.
 */
declare function pickColor(colors: RGB[] | null, i: number, fallback: RGB): RGB;
/**
 * Draw segmentation masks as colored overlays on an image.
 *
 * For each mask, the masked pixels are alpha-blended toward the mask color.
 * Spatial transforms (scale/offset) are honored: the binary mask is resized
 * (nearest-neighbor) to its image extent, placed at its offset, and clipped to
 * the image bounds. Port of `draw_masks` (overlays.py L115-176).
 *
 * @param image - RGBA ImageData, mutated in place.
 * @param masks - Segmentation masks to draw.
 * @param opts - `color` (default [255,0,0]), per-mask `colors`, `alpha` (0.3).
 * @returns The same ImageData.
 */
declare function drawMasks(image: ImageData, masks: SegmentationMask[], opts?: {
    color?: RGB;
    colors?: RGB[];
    alpha?: number;
}): ImageData;
/**
 * Draw an integer label image as a colored overlay on an image.
 *
 * Builds a per-label color LUT (label_id -> palette[label_id % len]), blends
 * foreground pixels (label > 0) toward their color, and optionally draws region
 * outlines. Spatial transforms (scale/offset) are honored via nearest-neighbor
 * resize + offset placement + clip. Port of `draw_label_image` (overlays.py
 * L179-293).
 *
 * @param image - RGBA ImageData, mutated in place.
 * @param labels - A `LabelImage` or a raw `{ data, width, height, scale?, offset? }`.
 * @param opts - `alpha` (0.3), `palette` ("distinct"), `outline` (false),
 *   `outlineWidth` (1), `outlineColor` (null), plus optional `scale`/`offset`
 *   overrides for raw arrays.
 * @returns The same ImageData.
 */
declare function drawLabelImage(image: ImageData, labels: LabelImage | RawLabelImage, opts?: {
    alpha?: number;
    palette?: PaletteName | string;
    outline?: boolean;
    outlineWidth?: number;
    outlineColor?: RGB | null;
    scale?: [number, number];
    offset?: [number, number];
}): ImageData;

/**
 * A single-frame annotation overlay applied before poses are drawn.
 *
 * Mirrors Python `_apply_overlay` dispatch (core.py L473-566): a `LabelImage`
 * (or a raw `Int32Array`-backed object) routes to the label-image raster path;
 * a list of `SegmentationMask` / `ROI` / `BoundingBox` routes to the
 * corresponding draw function with per-item palette colors.
 */
type Overlay = LabelImage | RawLabelImage | SegmentationMask | ROI | BoundingBox | SegmentationMask[] | ROI[] | BoundingBox[];
/** RGB color as [r, g, b] with values 0-255 */
type RGB = [number, number, number];
/** RGBA color as [r, g, b, a] with values 0-255 */
type RGBA = [number, number, number, number];
/** Flexible color specification */
type ColorSpec = RGB | RGBA | string | number;
/** Available color schemes */
type ColorScheme = "track" | "instance" | "node" | "auto";
/** Built-in palette names */
type PaletteName = "standard" | "distinct" | "tableau10" | "viridis" | "rainbow" | "warm" | "cool" | "pastel" | "seaborn";
/** Marker shape types */
type MarkerShape = "circle" | "square" | "diamond" | "triangle" | "cross";
/** Render options for renderImage() */
interface RenderOptions {
    colorBy?: ColorScheme;
    palette?: PaletteName | string;
    markerShape?: MarkerShape;
    markerSize?: number;
    lineWidth?: number;
    alpha?: number;
    showNodes?: boolean;
    showEdges?: boolean;
    scale?: number;
    showTrails?: boolean;
    trailLength?: number;
    trailNode?: string | string[];
    trailWidth?: number;
    trailAlphaFade?: boolean;
    trailAlpha?: number;
    trailColor?: ColorSpec | null;
    /**
     * Advanced: temporal context for trails when `source` is a single
     * `LabeledFrame`. Pass all of the video's labeled frames (a `Map` keyed by
     * frame index is the efficient form; an array is also accepted). Auto-derived
     * when `source` is a `Labels`, and populated per video by `renderVideo`.
     */
    trailFrames?: LabeledFrame[] | Map<number, LabeledFrame>;
    /**
     * Advanced: canonical track list used to key and color trails (mirrors
     * Python keying off `Labels.tracks`). Auto-derived from `Labels.tracks` for a
     * `Labels` source; populated by `renderVideo` for a `Labels` source. Falls
     * back to the tracks discovered in `trailFrames` when omitted.
     */
    trailTracks?: Track[];
    /**
     * Advanced: shared cache mapping an instance to its extracted points, reused
     * across the overlapping trail windows of consecutive frames. Populated once
     * per render by `renderVideo` to avoid recomputing instance points.
     */
    trailPtsCache?: Map<Instance | PredictedInstance, number[][]>;
    /**
     * Advanced: global track -> index map used to color overlay elements
     * (masks / ROIs / bboxes) by track identity under `colorBy: "track"`, keyed
     * off the project's `Labels.tracks` (stable across frames). Populated by
     * `renderVideo` so a bare per-frame `LabeledFrame` still gets GLOBAL
     * track-identity overlay colors instead of per-frame positional colors
     * (mirrors Python render_video `_track_idx_map`, fixing JS #162 flicker).
     * For a `Labels` source this is derived automatically from `Labels.tracks`.
     */
    overlayTrackIndexMap?: Map<Track, number> | null;
    background?: "transparent" | ColorSpec;
    image?: ImageData | null;
    /**
     * Annotation overlay drawn behind the poses: a single `LabelImage` (or a raw
     * `Int32Array`-backed object), or a list of `SegmentationMask` / `ROI` /
     * `BoundingBox`. Overlay coordinates are in source pixels and are scaled to
     * match the poses (see `scale`). Default: undefined (no overlay).
     */
    overlay?: Overlay;
    overlayAlpha?: number;
    overlayPalette?: PaletteName | string;
    overlayOutline?: boolean;
    overlayOutlineWidth?: number;
    overlayOutlineColor?: RGB | null;
    width?: number;
    height?: number;
    preRenderCallback?: (ctx: RenderContext) => void;
    postRenderCallback?: (ctx: RenderContext) => void;
    perInstanceCallback?: (ctx: InstanceContext) => void;
}
/**
 * Per-frame overlay resolved for each rendered frame of a video.
 *
 * Mirrors Python render_video overlay dispatch (core.py L1719-1754):
 * - A static {@link Overlay} (single `LabelImage` or a list of masks/rois/bboxes)
 *   is applied to every frame.
 * - `LabelImage[]` is indexed by the position of the frame in the render
 *   sequence (one label image per frame); out-of-range frames get no overlay.
 * - A `Map<number, Overlay>` is keyed by the source frame index
 *   (`LabeledFrame.frameIdx`); missing keys get no overlay.
 * - A callable `(frameIdx) => Overlay | undefined` is invoked per frame with the
 *   source frame index, returning that frame's overlay (or `undefined`).
 */
type VideoOverlay = Overlay | LabelImage[] | Map<number, Overlay> | ((frameIdx: number) => Overlay | undefined);
/** Video rendering options (extends RenderOptions) */
interface VideoOptions extends Omit<RenderOptions, "overlay"> {
    /**
     * Per-frame annotation overlay. See {@link VideoOverlay}. A single static
     * overlay applies to every frame; a `LabelImage[]` is indexed by render
     * position; a `Map` is keyed by source frame index; a callable is invoked per
     * frame. Mirrors Python render_video (core.py L1719-1754).
     */
    overlay?: VideoOverlay;
    frameInds?: number[];
    start?: number;
    end?: number;
    fps?: number;
    codec?: string;
    crf?: number;
    preset?: string;
    onProgress?: (current: number, total: number) => void;
}

/** Named CSS colors */
declare const NAMED_COLORS: Record<string, RGB>;
/** Built-in color palettes (port from Python sleap_io/rendering/colors.py) */
declare const PALETTES: Record<PaletteName, RGB[]>;
/**
 * Get n colors from a named palette, cycling if needed.
 */
declare function getPalette(name: PaletteName | string, n: number): RGB[];
/**
 * Resolve flexible color specification to RGB tuple.
 */
declare function resolveColor(color: ColorSpec): RGB;
/**
 * Convert RGB to CSS color string.
 */
declare function rgbToCSS(rgb: RGB, alpha?: number): string;
/**
 * Determine color scheme based on context.
 * - If tracks available: 'track'
 * - Else if single image: 'instance'
 * - Else: 'node' (prevents flicker in video)
 */
declare function determineColorScheme(scheme: ColorScheme, hasTracks: boolean, isSingleImage: boolean): ColorScheme;

type DrawMarkerFn = (ctx: CanvasRenderingContext2D, x: number, y: number, size: number, fillColor: string, edgeColor?: string, edgeWidth?: number) => void;
/**
 * Draw a circle marker.
 */
declare function drawCircle(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, fillColor: string, edgeColor?: string, edgeWidth?: number): void;
/**
 * Draw a square marker.
 */
declare function drawSquare(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, fillColor: string, edgeColor?: string, edgeWidth?: number): void;
/**
 * Draw a diamond marker (rotated square).
 */
declare function drawDiamond(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, fillColor: string, edgeColor?: string, edgeWidth?: number): void;
/**
 * Draw a triangle marker (pointing up).
 */
declare function drawTriangle(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, fillColor: string, edgeColor?: string, edgeWidth?: number): void;
/**
 * Draw a cross/plus marker.
 */
declare function drawCross(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, fillColor: string, _edgeColor?: string, edgeWidth?: number): void;
/** Map of marker shape names to drawing functions */
declare const MARKER_FUNCTIONS: Record<MarkerShape, DrawMarkerFn>;
/**
 * Get the drawing function for a marker shape.
 */
declare function getMarkerFunction(shape: MarkerShape): DrawMarkerFn;
/** Options for {@link drawTrails}. */
interface DrawTrailsOptions {
    /** RGB color used when `colors` is not provided. Default `[0, 255, 0]`. */
    color?: RGB;
    /** Per-trail RGB colors. If set, must match `trails` in length; overrides `color`. */
    colors?: RGB[];
    /** Trail line width in pixels (before `scale`). Default `2`. */
    lineWidth?: number;
    /** Fade opacity from faint (oldest segment) to opaque (newest). Default `true`. */
    alphaFade?: boolean;
    /** Global opacity multiplier (0–1). Default `1`. */
    alpha?: number;
    /** Output scale factor applied to coordinates and line width. Default `1`. */
    scale?: number;
    /** `[ox, oy]` offset subtracted from coordinates (for cropped images). Default `[0, 0]`. */
    offset?: [number, number];
}
/**
 * Draw motion trails as fading polylines on a canvas.
 *
 * Each trail is a polyline tracing a node or centroid position across past
 * frames. Segments are drawn individually so opacity can fade from faint
 * (oldest) to opaque (newest); non-finite points break the line into gaps.
 *
 * Port of Python sleap-io `draw_trails` (PR #434). The Python version rasterizes
 * into a separate `kSrc` buffer so overlapping joints take the newest segment's
 * alpha instead of accumulating it. This canvas port instead strokes each
 * segment directly with per-segment alpha — the same approach the pose-edge
 * renderer already uses — so overlapping joints may blend slightly. The visual
 * difference is negligible for trails and keeps the implementation idiomatic.
 *
 * @param ctx - Canvas 2D context. Coordinates are drawn pre-scaled by `scale`.
 * @param trails - List of trails, each an array of `[x, y]` points ordered
 *   oldest → newest. `NaN` rows break the polyline so missing detections leave
 *   gaps.
 * @param options - See {@link DrawTrailsOptions}.
 * @throws If `colors` is provided and its length does not match `trails`.
 */
declare function drawTrails(ctx: CanvasRenderingContext2D, trails: Array<Array<[number, number] | number[]>>, options?: DrawTrailsOptions): void;

/**
 * A resolved trail target: `null` means the instance centroid, a number is a
 * node index into the instance's points.
 */
type TrailTarget = number | null;
/** A single trail: `[x, y]` points ordered oldest → newest. `NaN` marks gaps. */
type Trail = Array<[number, number]>;
/**
 * Resolve a `trailNode` specification to a list of trail targets.
 *
 * Mirrors Python `_resolve_trail_node`.
 *
 * @param trailNode - `"centroid"`, a node name, or a list of node names (one
 *   trail per node). Matching of `"centroid"` is case-insensitive.
 * @param skeleton - Skeleton used to resolve node names to indices.
 * @returns One target per requested node — `null` (centroid) or a node index.
 * @throws If a node name is not present in the skeleton.
 */
declare function resolveTrailNode(trailNode: string | string[], skeleton: Skeleton): TrailTarget[];
/**
 * Number of palette colors needed for motion trails.
 *
 * Mirrors Python `_n_trail_palette_colors`. Trails are colored by track when
 * tracks are present, otherwise by instance position index; in the latter case
 * the palette is sized to the largest instance count over the frames so the
 * coloring stays stable across a render.
 *
 * @param hasTracks - Whether the data has track assignments.
 * @param nTracks - Total number of tracks (used when `hasTracks` is true).
 * @param frames - Frames to scan for the peak instance count (used when
 *   `hasTracks` is false).
 * @returns The palette size, always at least 1.
 */
declare function nTrailPaletteColors(hasTracks: boolean, nTracks: number, frames: Iterable<LabeledFrame>): number;
/**
 * Collect the distinct tracks appearing across the given frames, in first-
 * appearance order.
 *
 * Used as the canonical track list for a `LabeledFrame` source (e.g. inside
 * `renderVideo`) when the project's `Labels.tracks` list is not directly
 * available. For a `Labels` source the renderer uses `Labels.tracks` instead,
 * matching how Python keys trails off `source.tracks`.
 */
declare function collectTracks(frames: Iterable<LabeledFrame>): Track[];
/**
 * Compute motion-trail polylines ending at a given frame.
 *
 * Mirrors Python `_compute_trails`. Trails are keyed by track (tracked data) or
 * instance position index (untracked) and colored from `paletteColors`.
 *
 * @param opts.frameIdx - Current frame index (the trail ends here).
 * @param opts.frameIdxToLf - Map from frame index to LabeledFrame.
 * @param opts.trailLength - Number of past frames behind the current frame. The
 *   trail spans frames `[frameIdx - trailLength, frameIdx]` inclusive.
 * @param opts.trailTargets - Targets from {@link resolveTrailNode}.
 * @param opts.trackIndexMap - Track → index map, used to key trails by track
 *   and to assign colors.
 * @param opts.paletteColors - Color palette indexed by track index (tracked) or
 *   instance index (untracked).
 * @param opts.hasTracks - Whether the data has track assignments. When false,
 *   trails are keyed by instance position index instead of track.
 * @param opts.ptsCache - Optional cache from instance to its extracted points,
 *   reused across the overlapping trail windows of consecutive frames.
 * @returns `{ trails, colors }` parallel arrays. Each trail has
 *   `trailLength + 1` points (oldest → newest, `NaN` for missing positions).
 */
declare function computeTrails(opts: {
    frameIdx: number;
    frameIdxToLf: Map<number, LabeledFrame>;
    trailLength: number;
    trailTargets: TrailTarget[];
    trackIndexMap: Map<Track, number>;
    paletteColors: RGB[];
    hasTracks: boolean;
    ptsCache?: Map<Instance | PredictedInstance, number[][]>;
}): {
    trails: Trail[];
    colors: RGB[];
};

/**
 * Options for streaming SLP file loading.
 */
interface StreamingSlpOptions extends LegacyPointsOptions {
    /** URL hint for h5wasm CDN */
    h5wasmUrl?: string;
    /** Filename hint for the HDF5 file */
    filenameHint?: string;
    /**
     * Extra HTTP request headers (e.g. `{ Authorization: "Bearer …" }`) forwarded
     * to the streaming worker. When non-empty, the worker downloads the file in a
     * buffer (authenticated) rather than using header-free range streaming.
     */
    headers?: Record<string, string>;
    /** Whether to open video backends for embedded videos (default: false) */
    openVideos?: boolean;
    /**
     * Capture the verbatim, deep-cloned `sessions_json` dict onto each
     * `RecordingSession.rawJson` (deprecated, transitional). Default `false`. See
     * `RecordingSession.rawJson`.
     */
    rawSessions?: boolean;
    /**
     * Defer frame materialization. When `true`, the pose tables are wrapped in a
     * `LazyDataStore`/`LazyFrameList` and individual `LabeledFrame`/`Instance`
     * objects are built only on first access (via `labels.frameAt(i)` /
     * `labels.materialize()`), instead of eagerly building the full object graph.
     * Bounds peak memory for very large prediction files. Default `false`.
     */
    lazy?: boolean;
    /**
     * Defer per-video metadata reads. When `true`, embedded videos are built from
     * `videos_json` ALONE — skipping the per-video HDF5 reads (dataset lookup,
     * `getAttrs`, `frame_numbers`, `frame_sizes`, `source_video`) that dominate
     * open time on many-video `pkg.slp` files read over high-latency storage
     * (hundreds of videos × several serial reads each). Shape/channel_order come
     * from JSON (with the `format_id` default fallback), so the videos panel still
     * shows dimensions; backends are NOT built — the caller opens them on demand
     * (e.g. on first view). Default `false`. Independent of `openVideos`; when
     * set, embedded backends are always deferred. Frames render blank until the
     * caller builds a backend on demand.
     */
    lazyVideoMetadata?: boolean;
    /**
     * Read only user (ground-truth) instances. Predicted instances are skipped and
     * the `pred_points` table is never read: in a predictions file that table is
     * most of the file, so a caller that only needs the labels (skeleton, videos,
     * user-labeled frames), reading over a slow link, avoids downloading it.
     * Frames whose only instances were predictions are dropped; frames that had
     * no instances to begin with (e.g. negative frames) are kept. A user
     * instance's `fromPredicted` link is left unset, and recording sessions
     * (multi-camera groupings) aren't read. Default `false`. Can't be combined
     * with `lazy`, and a file in SLP format 3.0 opens with it only with
     * `format3: "view"` (a save would lose what the filter skipped).
     */
    userInstancesOnly?: boolean;
    /**
     * When an instance's point span doesn't match its skeleton's node count,
     * the read throws `SlpPointSpanError` (like Python sleap-io). Set this to
     * recover files older sleap-io.js versions wrote: shifted spans are rebuilt
     * when that's provably exact (the point rows are intact: no gaps or
     * overlaps, one row per node), and an instance whose rows are provably its
     * own but sit under the wrong skeleton is loaded as stored, with a
     * `console.warn`. Anything else still throws. Default `false`. See #230.
     */
    repairPointSpans?: boolean;
    /**
     * Optional progress callback fired as loading advances through its stages.
     * `current` counts completed stages out of `total`; `message` labels the
     * stage about to run. Matches the (current, total, message?) convention used
     * elsewhere in the library (Labels.merge, RenderOptions.onProgress).
     */
    onProgress?: (current: number, total: number, message?: string) => void;
    /**
     * What a later save may do with a file in SLP format 3.0: `"keep"` (saves
     * keep format 3.0; also the default, unless the file holds what this
     * reader does not read, which then throws as `"ask"`), `"view"` (read-only, every SLP writer
     * refuses the labels), `"edit"` (a save writes the 2.x layout and drops what
     * it cannot store) or `"ask"` (throw `SlpFormat3ChoiceError`). See
     * `readSlp`.
     */
    format3?: Format3Option;
    /**
     * Open from the small tables and read the points in the background. The
     * frames and instances are all built before this returns, with empty points
     * (`NaN`, not visible); `labels.pointsLoader` then fills them in, the
     * frames it is asked for first (see `DeferredPointLoader`), and the SLP
     * writers refuse the labels until `labels.pointsLoader.done` resolves. For
     * predictions files, whose points are nearly all of the file, this opens in
     * the time it takes to read a few megabytes, and uses a third of the memory
     * (the points are held once, in their stored types).
     *
     * Applies to point tables in the format 3.0 layout with at least
     * `minRows` rows (default 500,000) and no per-point metadata or unknown
     * columns; other tables are read in full as always, and `pointsLoader`
     * stays `null` when no table is deferred. The file's format 3.0 summary
     * counts no unlabelled points for a deferred table. Can't be combined with
     * `lazy` or `userInstancesOnly`. Default `false`.
     */
    deferPoints?: boolean | {
        minRows?: number;
    };
    /**
     * For a file in SLP format 3.0: throw {@link StreamingIncompleteError},
     * before reading any table, when it holds content this reader does not read
     * (ROIs, masks, label images, links and embeddings of detections other than
     * instances), so the caller can use the in-memory reader instead. `loadSlp`
     * does that in its default (`"auto"`) mode. Default `false`: such content is
     * not read, and the file's summary lists it as something an edit drops.
     * Files before 3.0 are read as always (this reader skips that content in
     * them too, without a summary).
     */
    failIfIncomplete?: boolean;
}
/**
 * Thrown by the streaming reader, when asked (`failIfIncomplete`), for a file
 * that holds content it does not read. `unread` lists it, as paths.
 */
declare class StreamingIncompleteError extends Error {
    readonly unread: string[];
    constructor(labelsPath: string, unread: string[]);
}
declare function readSlpStreaming(source: StreamingH5Source, options?: StreamingSlpOptions): Promise<Labels>;

/**
 * Read-side check of instance point spans (issue #230).
 *
 * Each row of the `instances` table points at its coordinates with
 * `point_id_start:point_id_end` — a slice of `points` (user instances) or
 * `pred_points` (predicted instances). Points are positional: row `k` of the
 * slice is node `k` of the instance's skeleton. So a span whose length differs
 * from the skeleton's node count can't be read correctly. Before this check the
 * readers built such instances anyway, which silently put coordinates on the
 * wrong nodes.
 *
 * Older sleap-io.js writers produced two kinds of such files:
 *  - shifted boundaries: spans of 16 and 18 for a 17-node skeleton, with the
 *    point rows themselves intact. #230 first blamed a ≤0.5.4 span off-by-one;
 *    #231 traced its example file to the `instances` table being written as
 *    float32 (point ids above 2^24 rounded to even numbers).
 *  - an instance whose skeleton wasn't in `labels.skeletons` was saved with
 *    skeleton id 0, so its own (correct) rows sit under a skeleton with a
 *    different node count. The writer now refuses to save that.
 *
 * Python sleap-io refuses all such files (talmolab/sleap-io#551), so by default
 * we do too — with an error that says which instance, frame and video is wrong.
 * With `repair`, {@link checkPointSpans} rebuilds shifted boundaries when that
 * is provably exact, keeps the stored spans (with a warning) for the
 * skeleton-id case, and still refuses anything else (see `planRepair`).
 */

/** One instance whose span length differs from its skeleton's node count. */
interface PointSpanMismatch {
    /** Row of the instance in the `instances` table. */
    instanceRow: number;
    /** `"user"` (rows of `points`) or `"predicted"` (rows of `pred_points`). */
    instanceType: "user" | "predicted";
    /** `point_id_start` as stored. */
    pointStart: number;
    /** `point_id_end` as stored. */
    pointEnd: number;
    /** `point_id_end - point_id_start`. */
    span: number;
    /** Number of nodes in the instance's skeleton. */
    nodeCount: number;
    /** Skeleton name, when it has one. */
    skeletonName?: string;
    /** Frame index in the video, or `null` when no frame row owns the instance. */
    frameIdx: number | null;
    /** Index into `labels.videos`, or `null` when unknown. */
    videoIndex: number | null;
    /** Video filename, when known. */
    videoFilename?: string;
}
/**
 * Thrown when an SLP file's instance point spans don't match their skeletons'
 * node counts. Reading such a file would put coordinates on the wrong nodes.
 *
 * `mismatchCount` counts the affected instances; `first` describes the first
 * one. When the caller asked for `repairPointSpans` and the repair was refused,
 * `repairRefusedReason` says why.
 */
declare class SlpPointSpanError extends Error {
    readonly mismatchCount: number;
    readonly instanceCount: number;
    readonly first: PointSpanMismatch;
    readonly repairRefusedReason?: string;
    constructor(options: {
        message: string;
        mismatchCount: number;
        instanceCount: number;
        first: PointSpanMismatch;
        repairRefusedReason?: string;
    });
}

/**
 * The open-time choice for a format 3.0 file, carried by its records.
 *
 * A file in SLP format 3.0 is opened to be kept in format 3.0 (the default,
 * `"keep"`), viewed (`format3: "view"`) or edited in the 2.x layout
 * (`"edit"`); see `codecs/slp/format3.ts`. The choice must hold wherever the file's content
 * goes, not only on the `Labels` it was loaded into: frames merged into other
 * labels, frames handed to `new Labels(...)` or to a streaming writer. So the
 * readers mark every labeled frame, instance and annotation they load from a
 * 3.0 file, and every place that copies a record copies its mark. Writers then
 * decide per record (see `write.ts`).
 *
 * Marks live in a module-level `WeakMap`, so records gain no property and are
 * released as usual. Every record of one file shares that file's frozen
 * `SlpSourceFormat`; {@link setSourceAccess} changes the choice afterwards.
 *
 * An application that rebuilds records itself (undo snapshots, its own copies,
 * `fromDict(toDict(...))`) carries the choice with {@link copySourceMark}.
 */

/** The source format a record was loaded with, if it came from a 3.0 file. */
declare function sourceMarkOf(record: object | null | undefined): SlpSourceFormat | undefined;
/** Give `to` the mark of `from` (a copy of a record keeps its source). */
declare function copySourceMark(from: object | null | undefined, to: object | null | undefined): void;
/**
 * Switch the format 3.0 choice of every record `labels` hold that carries
 * one, whatever file it came from, and of `labels.sourceFormat` if set, to
 * `access`. For example, let the user edit a file first opened view-only
 * (`setSourceAccess(labels, "edit")`), or content of such a file that has
 * since been merged into a project of the user's own.
 *
 * `labels.sourceFormat` and the marks are frozen, so this is the way to change
 * the choice after loading. It switches what `labels` hold now: their frames
 * and every instance and annotation in them, their static ROIs, the frame
 * groups and instance groups of their sessions, and for lazy
 * labels their store, its annotations and the frames materialized and still
 * cached. Records held elsewhere keep the choice they had: copies in other
 * labels (switch those labels too), and a lazy frame the caller released from
 * the cache and still holds (materialize it again). A lazy copy shares its
 * annotation records with the labels it was copied from, so switching either
 * switches those annotations for both.
 *
 * @returns The number of records whose choice changed (`labels.sourceFormat`
 *   and a lazy store not counted).
 * @throws {TypeError} If `access` is not `"keep"`, `"view"` or `"edit"`.
 */
declare function setSourceAccess(labels: Labels, access: SlpSourceFormat["access"]): number;

export { detectRank4Format as $, SeqHeader as A, SeqIndex as B, type Config as C, type DlcFileSystem as D, BlobByteSource as E, RangeByteSource as F, openByteSource as G, setFileByteSourceFactory as H, type ImageBytesReader as I, hasFileByteSourceFactory as J, createFileByteSource as K, LibavH264Decoder as L, MemoryByteSource as M, type ByteSource as N, type ByteSourceInput as O, type PaletteName as P, type FileByteSourceFactory as Q, type ReadCocoOptions as R, SeqVideoBackend as S, TiffVideoBackend as T, UrlByteSource as U, type VideoOptions as V, type TiffVideoOptions as W, type TiffSource as X, TIFF_LAYOUTS as Y, isTiffLayout as Z, detectRank3Format as _, type RenderOptions as a, findKeyframeBefore as a$, type TiffLayout as a0, type TiffSeriesInfo as a1, TiffFile as a2, isTiffBytes as a3, type TiffPage as a4, type DecodedPage as a5, UnsupportedVideoFormatError as a6, UnsupportedTiffError as a7, TiffFormatError as a8, type UnsupportedTiffFeature as a9, StreamingH5Writer as aA, openStreamingH5 as aB, openH5Worker as aC, isStreamingSupported as aD, isRangeSource as aE, serviceRangeBridge as aF, serviceWriteBridge as aG, serviceTruncateBridge as aH, type StreamingH5Source as aI, type RangeSource as aJ, type RangeSink as aK, readSlpStreaming as aL, StreamingIncompleteError as aM, SlpPointSpanError as aN, type PointSpanMismatch as aO, copySourceMark as aP, sourceMarkOf as aQ, setSourceAccess as aR, type EditListEntry as aS, editListStartTime as aT, countHiddenLeadingSamples as aU, Mp4BoxVideoBackend as aV, type Mp4Sample as aW, type SerializableDecoderConfig as aX, type Mp4ParseResult as aY, type FeedEntry as aZ, type ReadRegion as a_, rawToRgba as aa, pixelMinMax as ab, cropRawFrame as ac, selectRawChannel as ad, type DisplayRange as ae, type RawToRgbaOptions as af, createVideoBackend as ag, IMAGE_EXTENSIONS as ah, TIFF_EXTENSIONS as ai, type VideoBackendType as aj, type VideoSource as ak, type CreateVideoBackendOptions as al, type VideoBackendCacheOptions as am, CropVideoBackend as an, type CropWrapOptions as ao, GrayscaleVideoBackend as ap, type GrayscaleWrapOptions as aq, FrameCacheBudget as ar, FrameCacheShare as as, type FrameCacheBudgetMember as at, parseGdrive as au, urlFromConfirmation as av, checkDownloadHost as aw, openGdrive as ax, DEFAULT_MAX_BYTES as ay, StreamingH5File as az, type RGB as b, EMBED_IMAGE_FORMATS as b$, planDecodeRange as b0, CACHE_WINDOW_BEHIND as b1, viewedFrameCapacity as b2, computeCacheWindow as b3, markViewed as b4, trimViewed as b5, pickEvictionVictim as b6, selectFeedSamples as b7, planReadRegions as b8, readSamplesByDecodeOrder as b9, loadSlp as bA, saveSlp as bB, loadAnalysisH5 as bC, saveAnalysisH5 as bD, saveAnalysisH5ToBytes as bE, loadNwb as bF, loadSlpSet as bG, saveSlpSet as bH, type LoadVideoOptions as bI, loadVideo as bJ, loadLabelImages as bK, setLabelImageFileReader as bL, type PagesAs as bM, type LoadLabelImagesOptions as bN, type LabelImageFileReader as bO, saveSlpToBytes as bP, resolveSlpVersion as bQ, setV3Defaults as bR, getV3Defaults as bS, V3_DEFAULTS_ENV as bT, type SlpVersion as bU, type SlpLayout as bV, ExportCancelled as bW, type EmbedOption as bX, type SlpWriteOptions as bY, type PreviewOption as bZ, checkEmbedImageFormat as b_, nextUncached as ba, shouldDecodeAhead as bb, type ByteSourceDescriptor as bc, type WorkerInMessage as bd, type WorkerOutMessage as be, MP4_DECODE_WORKER_CODE as bf, createDecodeWorker as bg, isWorkerDecodeAvailable as bh, type WorkerLike as bi, type WorkerBackendParams as bj, WorkerMp4BoxBackend as bk, type MediaBunnyOptions as bl, MediaBunnyVideoBackend as bm, type WebDemuxerConfig as bn, configureWebDemuxer as bo, isWebDemuxerConfigured as bp, type AviVideoOptions as bq, AviVideoBackend as br, StreamingHdf5VideoBackend as bs, type ImageFileOrder as bt, selectImageFiles as bu, type ImageVideoOptions as bv, computePrefetchWindow as bw, ImageVideoBackend as bx, type ReadLabelsOptions as by, type WriteLabelsOptions as bz, type RawLabelImage as c, resolveUrl as c$, type EmbedImageFormat as c0, saveSlpStructureToBytes as c1, openSlpWriter as c2, SlpStreamWriter as c3, saveSlpMergedFromStores as c4, saveSlpMergedToSink as c5, type SlpWriteHeader as c6, type AppendStoreOptions as c7, type SlpWriteSink as c8, type MergeStoresOptions as c9, type LabelTableRows as cA, type LabelTableUpdate as cB, type MarkSavedToSourceOptions as cC, type OnDiskMember as cD, type OnDiskTable as cE, type OnDiskTables as cF, type OnDiskSidecars as cG, type InPlaceWritable as cH, type DatasetMetaLike as cI, isAnalysisH5File as cJ, readNwb as cK, isNwbFile as cL, labelsToCsv as cM, saveLabelsCsv as cN, type CsvExportOptions as cO, URL_SCHEMES as cP, CLOUD_SCHEMES as cQ, GDRIVE_HOSTS as cR, SENSITIVE_HEADERS as cS, SENSITIVE_QUERY_PARAMS as cT, RETRYABLE_STATUSES as cU, isUrl as cV, isGdriveUrl as cW, redactUrl as cX, redactedCauseSummary as cY, RemoteIOError as cZ, type ResolvedUrl as c_, buildSerializableEmbedPlan as ca, type EmbeddedVideoAttrs as cb, type SerializableEmbedEntry as cc, type SerializableEncodeEntry as cd, type SerializableEmbedPlan as ce, appendEncodedVideos as cf, type AppendEncodedVideosOptions as cg, type EncodeFramePayload as ch, type EncodedVideoSink as ci, type ExternalFrameReader as cj, buildLabelTableRows as ck, buildLabelTableUpdate as cl, buildMetadataJson as cm, buildSkeletonsJson as cn, buildTracksJson as co, buildSuggestionsJson as cp, buildVideoSignatures as cq, buildExpectedSidecars as cr, checkInPlaceWritable as cs, markSavedToSource as ct, onDiskTableFromMeta as cu, onDiskColumnTableFromMeta as cv, onDiskTablesFromFile as cw, onDiskSkeletonsJson as cx, writeLabelTablesInPlace as cy, type LabelTable as cz, configureLibavDecoder as d, PALETTES as d$, statusToMessage as d0, raiseRemote as d1, identityHeaders as d2, stripCrossOriginHeaders as d3, withRetries as d4, parseRetryAfterMs as d5, fetchRetrying as d6, headOrRangeProbe as d7, type GeoJSONFeature as d8, type GeoJSONFeatureCollection as d9, videoSetsStemMap as dA, extractFrameIndex as dB, resolveConfig as dC, setSourceVideo as dD, findProjectCsvs as dE, resolveProjectConfigPath as dF, readDlcDataframe as dG, type ReadDlcOptions as dH, type ReadDlcProjectOptions as dI, type DlcDataframe as dJ, toNumpy as dK, fromNumpy as dL, labelsFromNumpy as dM, decodeYamlSkeleton as dN, encodeYamlSkeleton as dO, readSkeletonJson as dP, writeSkeletonJson as dQ, readTrainingConfigSkeletons as dR, readTrainingConfigSkeleton as dS, isTrainingConfig as dT, type RGBA as dU, type ColorSpec as dV, type ColorScheme as dW, type MarkerShape as dX, type Overlay as dY, type VideoOverlay as dZ, NAMED_COLORS as d_, roisToGeoJSON as da, roisFromGeoJSON as db, writeGeoJSON as dc, readGeoJSON as dd, type CocoCategory as de, type CocoImage as df, type CocoRle as dg, type CocoSegmentation as dh, type CocoAnnotation as di, type CocoJson as dj, isCocoData as dk, parseCocoJson as dl, createSkeletonFromCategory as dm, decodeKeypoints as dn, decodeCompressedRleCounts as dp, decodeCocoRle as dq, decodeSegmentation as dr, readCoco as ds, readCocoSet as dt, readDlc as du, readDlcProject as dv, isDlcData as dw, parseDlcCrop as dx, looksLikeDlcConfig as dy, attachConfigSkeleton as dz, ensureNativeH264Probe as e, getPalette as e0, resolveColor as e1, rgbToCSS as e2, determineColorScheme as e3, drawCircle as e4, drawSquare as e5, drawDiamond as e6, drawTriangle as e7, drawCross as e8, drawTrails as e9, getMarkerFunction as ea, MARKER_FUNCTIONS as eb, type DrawTrailsOptions as ec, resolveTrailNode as ed, computeTrails as ee, nTrailPaletteColors as ef, collectTracks as eg, type TrailTarget as eh, type Trail as ei, RenderContext as ej, InstanceContext as ek, drawMasks as el, drawLabelImage as em, warn as en, isDlcProjectPath as eo, readDlcConfig as ep, discoverConfig as eq, clampAlpha as er, pickColor as es, type LibavDecoderConfig as f, getImageBytesReader as g, resolveVideoSource as h, isLibavDecoderConfigured as i, anchorCandidate as j, derivePrefixSwap as k, applyPrefixSwap as l, resolveFirstExisting as m, nativeH264DecodableSync as n, overrideNativeH264Decodable as o, parsePath as p, formatPath as q, registerLibavH264Decoder as r, setImageBytesReader as s, posixDirname as t, posixBasename as u, videoPathCandidates as v, posixJoin as w, type PosixPath as x, type PrefixSwap as y, type ResolvedVideoSource as z };
