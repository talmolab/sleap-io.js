// src/video/frame-cache-budget.ts
//
// One memory budget shared by the decoded-frame caches of several video
// backends (#311). Each backend keeps its own cache and its own eviction
// order; the budget only counts the bytes each one holds and, when the total
// goes over, asks the least recently used videos to evict until it fits.

/**
 * What a backend gives a {@link FrameCacheBudget} when it joins: a way to free
 * its own cached data. Implemented by the backends; applications do not call
 * it.
 */
export interface FrameCacheBudgetMember {
  /**
   * Evict cached data until at least `bytes` are freed or nothing evictable
   * is left, in the backend's own eviction order, reporting each removal to
   * its {@link FrameCacheShare}. Must not evict the frame the backend's
   * `getFrame` returned last (callers may still be drawing it). Returns the
   * bytes freed.
   */
  evictForBudget(bytes: number): number;
}

interface MemberState {
  bytes: number;
  lastUsed: number;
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
 * Bytes counted: 4 per pixel for an `ImageBitmap` (its decoded size), the
 * buffer size of `ImageData`, decoded TIFF pixels and read image bytes.
 *
 * ```ts
 * const cacheBudget = new FrameCacheBudget(1024 ** 3); // 1 GiB for all videos
 * const a = await createVideoBackend(fileA, { cacheBudget });
 * const b = await createVideoBackend(fileB, { cacheBudget });
 * ```
 */
export class FrameCacheBudget {
  private max: number;
  private total = 0;
  private clock = 0;
  private enforcing = false;
  private readonly members = new Map<FrameCacheBudgetMember, MemberState>();

  /** @param maxBytes Total bytes the members may hold (finite, at least 0). */
  constructor(maxBytes: number) {
    this.max = checkBudget(maxBytes);
  }

  /** The budget in bytes. */
  get maxBytes(): number {
    return this.max;
  }

  /** Bytes currently held by all members together. */
  get totalBytes(): number {
    return this.total;
  }

  /** Number of backends sharing this budget (open, not yet closed). */
  get memberCount(): number {
    return this.members.size;
  }

  /**
   * Change the budget. A smaller one evicts at once, least recently used
   * video first (still sparing each video's most recently returned frame).
   */
  setMaxBytes(maxBytes: number): void {
    this.max = checkBudget(maxBytes);
    this.enforce(null);
  }

  /**
   * Add a backend. Called by the backends' constructors; the returned share
   * is how the backend reports what it holds.
   */
  join(member: FrameCacheBudgetMember): FrameCacheShare {
    this.members.set(member, { bytes: 0, lastUsed: 0 });
    return new FrameCacheShare(this, member);
  }

  /** @internal */
  _add(member: FrameCacheBudgetMember, bytes: number): void {
    const state = this.members.get(member);
    if (!state || bytes <= 0) return;
    state.bytes += bytes;
    this.total += bytes;
    this.enforce(member);
  }

  /** @internal */
  _remove(member: FrameCacheBudgetMember, bytes: number): void {
    const state = this.members.get(member);
    if (!state || bytes <= 0) return;
    const removed = Math.min(bytes, state.bytes);
    state.bytes -= removed;
    this.total -= removed;
  }

  /** @internal */
  _touch(member: FrameCacheBudgetMember): void {
    const state = this.members.get(member);
    if (state) state.lastUsed = ++this.clock;
  }

  /** @internal */
  _leave(member: FrameCacheBudgetMember): void {
    const state = this.members.get(member);
    if (!state) return;
    this.total -= state.bytes;
    this.members.delete(member);
  }

  /** @internal */
  _bytesOf(member: FrameCacheBudgetMember): number {
    return this.members.get(member)?.bytes ?? 0;
  }

  /**
   * While over budget, ask members other than `adding`, least recently used
   * first, to evict the excess.
   */
  private enforce(adding: FrameCacheBudgetMember | null): void {
    if (this.enforcing || this.total <= this.max) return;
    this.enforcing = true;
    try {
      const order = [...this.members]
        .filter(([member, state]) => member !== adding && state.bytes > 0)
        .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      for (const [member] of order) {
        if (this.total <= this.max) break;
        member.evictForBudget(this.total - this.max);
      }
    } finally {
      this.enforcing = false;
    }
  }
}

/**
 * One backend's handle on a {@link FrameCacheBudget}: it reports the bytes it
 * caches and when it is used, and leaves the budget when closed. Every method
 * is a no-op after {@link leave}.
 */
export class FrameCacheShare {
  private left = false;

  constructor(
    private readonly budget: FrameCacheBudget,
    private readonly member: FrameCacheBudgetMember,
  ) {}

  /** Bytes this backend holds, as reported. */
  get bytes(): number {
    return this.left ? 0 : this.budget._bytesOf(this.member);
  }

  /** Report `bytes` newly cached (may evict other members' frames). */
  add(bytes: number): void {
    if (!this.left) this.budget._add(this.member, bytes);
  }

  /** Report `bytes` no longer cached. */
  remove(bytes: number): void {
    if (!this.left) this.budget._remove(this.member, bytes);
  }

  /** Mark this backend as the most recently used. */
  touch(): void {
    if (!this.left) this.budget._touch(this.member);
  }

  /** Leave the budget (on close), giving back everything still counted. */
  leave(): void {
    if (this.left) return;
    this.left = true;
    this.budget._leave(this.member);
  }
}

/**
 * Await `run` (a backend's async setup after it joined a budget) and leave
 * the budget if it fails, so a backend that is never handed out does not stay
 * a member.
 */
export async function leaveOnFailure<T>(
  share: FrameCacheShare | null,
  run: Promise<T>,
): Promise<T> {
  try {
    return await run;
  } catch (err) {
    share?.leave();
    throw err;
  }
}

function checkBudget(maxBytes: number): number {
  if (
    typeof maxBytes !== "number" ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0
  ) {
    throw new RangeError(
      `FrameCacheBudget maxBytes must be a finite number of at least 0, got ${String(maxBytes)}.`,
    );
  }
  return maxBytes;
}

/**
 * A byte-change callback (as {@link LruCache} reports) that forwards to a
 * share: positive changes are added, negative ones removed.
 */
export function reportTo(
  share: () => FrameCacheShare | null,
): (delta: number) => void {
  return (delta) => {
    if (delta > 0) share()?.add(delta);
    else share()?.remove(-delta);
  };
}

/**
 * Decoded size of an `ImageBitmap` (4 bytes per pixel), falling back to
 * `width`/`height` when the bitmap reports none. Read it before closing the
 * bitmap: a closed one reports 0 x 0.
 */
export function bitmapBytes(
  bitmap: ImageBitmap,
  width = 0,
  height = 0,
): number {
  return (bitmap.width || width) * (bitmap.height || height) * 4;
}
