// src/video/lru-cache.ts
//
// A least-recently-used cache bounded by a BYTE budget (not entry count),
// because the entries it holds vary in size — raw jpg bytes (~100 KB) in one
// tier, decoded frames (~5 MB) in another. Recency order is the `Map` insertion
// order: `get`/`set` move a key to the end (most-recently-used); eviction drops
// from the front (least-recently-used) until back under budget.

export class LruCache<K, V> {
  private map = new Map<K, { value: V; size: number }>();
  private bytes = 0;

  /**
   * @param maxBytes Soft byte budget. Eviction runs after each `set` until the
   *   total is within budget — except the entry just set is never evicted, so a
   *   single oversized entry is kept (you still need it to render).
   * @param sizeOf Byte size of a value. Must be deterministic for a given value.
   * @param onBytesChange Called with every change of {@link totalBytes}
   *   (positive when an entry is added, negative when one is removed), e.g. to
   *   report to a shared budget.
   */
  constructor(
    private maxBytes: number,
    private readonly sizeOf: (value: V) => number,
    private readonly onBytesChange?: (delta: number) => void,
  ) {}

  /** The byte budget. */
  get budget(): number {
    return this.maxBytes;
  }

  /**
   * Change the byte budget, evicting least-recently-used entries at once until
   * the total fits. Unlike eviction on {@link set}, no entry is spared: one
   * larger than the new budget is evicted too.
   */
  setMaxBytes(maxBytes: number): void {
    this.maxBytes = maxBytes;
    while (this.bytes > this.maxBytes && this.map.size > 0) this.evictOldest();
  }

  /** Evict the least-recently-used entry; returns its size (0 when empty). */
  evictOldest(): number {
    const oldest = this.map.keys().next();
    if (oldest.done) return 0;
    const entry = this.map.get(oldest.value);
    if (!entry) return 0;
    this.map.delete(oldest.value);
    this.account(-entry.size);
    return entry.size;
  }

  get size(): number {
    return this.map.size;
  }

  get totalBytes(): number {
    return this.bytes;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    // Move to most-recently-used (re-insert at the end of the Map).
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V): void {
    const existing = this.map.get(key);
    if (existing) {
      this.map.delete(key);
      this.account(-existing.size);
    }
    const size = this.sizeOf(value);
    this.map.set(key, { value, size });
    this.bytes += size;
    // Evict first, then report the new entry: a shared budget then sees the
    // net growth and does not evict elsewhere for bytes freed here.
    this.evict();
    this.onBytesChange?.(size);
  }

  delete(key: K): boolean {
    const entry = this.map.get(key);
    if (!entry) return false;
    this.map.delete(key);
    this.account(-entry.size);
    return true;
  }

  clear(): void {
    const bytes = this.bytes;
    this.map.clear();
    this.account(-bytes);
  }

  keys(): IterableIterator<K> {
    return this.map.keys();
  }

  private account(delta: number): void {
    if (delta === 0) return;
    this.bytes += delta;
    this.onBytesChange?.(delta);
  }

  private evict(): void {
    // Drop least-recently-used (front of the Map) until within budget, but never
    // the most-recently-set entry — a single entry larger than the whole budget
    // is kept rather than looping forever.
    while (this.bytes > this.maxBytes && this.map.size > 1) this.evictOldest();
  }
}
