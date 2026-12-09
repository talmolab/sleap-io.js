// src/video/frame-cache.ts
//
// Helpers shared by the backends that cache decoded frames as `ImageBitmap`s
// (mp4box, worker mp4, MediaBunny, AVI): what to do when their cache is
// emptied from outside (`clearCache`) while a read is still running.

/**
 * How many times a read whose frame was closed by a cache clear decodes it
 * again before giving up (resolving `null`). Bounds the work when clears keep
 * arriving faster than a decode finishes.
 */
export const MAX_REDECODES_AFTER_CLEAR = 2;

/**
 * Run `read` and, if the cache was cleared while it ran (`epoch()` changed)
 * and the frame it produced is no longer the cached one (it was closed or
 * never stored), run it again, at most {@link MAX_REDECODES_AFTER_CLEAR}
 * times. Frames read without a clear in between are returned unchanged, so a
 * backend that never clears behaves exactly as before.
 *
 * @param read One attempt of the backend's read.
 * @param epoch The backend's clear counter, bumped by every clear.
 * @param isCached Whether `frame` is still the backend's cached frame.
 * @param mayRetry Whether a new attempt is still wanted (not aborted, not
 *   superseded by a newer read).
 */
export async function readAcrossClears<T>(
  read: () => Promise<T | null>,
  epoch: () => number,
  isCached: (frame: T) => boolean,
  mayRetry: () => boolean,
): Promise<T | null> {
  for (let attempt = 0; ; attempt += 1) {
    const before = epoch();
    const frame = await read();
    if (epoch() === before) return frame;
    if (frame !== null && isCached(frame)) return frame;
    if (attempt >= MAX_REDECODES_AFTER_CLEAR || !mayRetry()) return null;
  }
}

/** Close an `ImageBitmap`, ignoring one that is already closed or detached. */
export function closeBitmap(bitmap: ImageBitmap | undefined): void {
  try {
    bitmap?.close();
  } catch {
    // ignore
  }
}
