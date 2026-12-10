/**
 * Turning a decoded `VideoFrame` into an `ImageBitmap` that really holds that
 * frame's pixels.
 *
 * `createImageBitmap(frame)` followed by `frame.close()` is the obvious way, and
 * on two engines it is wrong: the bitmap can end up showing a LATER frame, because
 * it still refers to the decoder's picture buffer when the decoder reuses it.
 *
 * - Chromium (measured on WebView2 158, Windows, hardware HEVC): on the main
 *   thread and in a worker, roughly 1 bitmap in 4 was pixel-identical to a frame
 *   decoded later. Hardware H.264 on the same machine was correct. Drawing the
 *   frame into a canvas and forcing the draw to execute (a 1x1 `getImageData`)
 *   before the frame is closed is correct in both places and costs about half a
 *   millisecond a frame at 1280x1024.
 * - WebKitGTK (measured on 2.54.3, the Linux desktop app's WebView; hardware and
 *   software H.264): in a worker roughly 3 bitmaps in 4 were wrong
 *   (talmolab/sleap-app#677); the main thread was correct. There the flushed
 *   canvas is still wrong and only a software (readback) canvas is correct, at
 *   roughly a third more decode time.
 *
 * Other engines (Safari / WKWebView, Firefox) are not measured and keep
 * `createImageBitmap`.
 *
 * The decode worker (`mp4box-decode-worker.ts`) cannot import, so it carries a
 * copy of this module's logic: KEEP IN LOCKSTEP.
 *
 * @module
 */

/**
 * - `"bitmap"`: `createImageBitmap(frame)`.
 * - `"flushed-canvas"`: draw into a canvas, force the draw to run, snapshot.
 * - `"software-canvas"`: the same through a CPU-backed canvas.
 */
export type FrameSnapshotStrategy =
  | "bitmap"
  | "flushed-canvas"
  | "software-canvas";

/**
 * Pick the snapshot strategy for an engine. The WebKitGTK user agent carries no
 * WebKitGTK version (`AppleWebKit/605.1.15` is frozen), so the choice cannot be
 * narrowed to the affected releases.
 */
export function frameSnapshotStrategy(
  userAgent: string | null | undefined,
  inWorker: boolean,
): FrameSnapshotStrategy {
  if (!userAgent) return "bitmap";
  // Chrome, Edge / WebView2, Opera and Android Chrome. (Chrome on iOS is WebKit
  // and says "CriOS", so it is not matched.)
  if (/Chrome\/|Chromium\//.test(userAgent)) return "flushed-canvas";
  const webKitGtk =
    /AppleWebKit\//.test(userAgent) &&
    /Linux|X11/.test(userAgent) &&
    !/Android/.test(userAgent);
  return webKitGtk && inWorker ? "software-canvas" : "bitmap";
}

/** Resolves to an `ImageBitmap` holding the frame's pixels. */
export type FrameSnapshotter = (frame: VideoFrame) => Promise<ImageBitmap>;

/**
 * Build a function that snapshots a frame with the given strategy. For the
 * canvas strategies the pixels are copied synchronously, so the caller may close
 * the frame as soon as the call returns; for `"bitmap"` it must wait for the
 * promise, as before. If the canvas cannot be used (no `OffscreenCanvas`, no 2d
 * context, a draw that throws) it falls back to `createImageBitmap` for good: a
 * possibly-late bitmap beats no video at all.
 */
export function createFrameSnapshotter(
  strategy: FrameSnapshotStrategy,
): FrameSnapshotter {
  let useCanvas =
    strategy !== "bitmap" && typeof OffscreenCanvas !== "undefined";
  let canvas: OffscreenCanvas | null = null;
  let ctx: OffscreenCanvasRenderingContext2D | null = null;

  const viaCanvas = (frame: VideoFrame): ImageBitmap => {
    const w = frame.displayWidth;
    const h = frame.displayHeight;
    if (!canvas || !ctx) {
      canvas = new OffscreenCanvas(w, h);
      ctx = canvas.getContext(
        "2d",
        strategy === "software-canvas" ? { willReadFrequently: true } : {},
      );
      if (!ctx) throw new Error("no 2d context");
    } else if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.drawImage(frame, 0, 0, w, h);
    // A GPU canvas only records the draw; reading a pixel makes it run now,
    // while the frame's picture buffer still holds this frame.
    if (strategy === "flushed-canvas") ctx.getImageData(0, 0, 1, 1);
    return canvas.transferToImageBitmap();
  };

  return (frame) => {
    if (useCanvas) {
      try {
        return Promise.resolve(viaCanvas(frame));
      } catch {
        useCanvas = false;
        canvas = null;
        ctx = null;
      }
    }
    return createImageBitmap(frame);
  };
}
