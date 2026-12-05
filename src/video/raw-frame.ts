// src/video/raw-frame.ts
//
// Helpers for native-unit frames (`RawPixelFrame`, see backend.ts): min/max,
// mapping to 8-bit RGBA with a display range, cropping and channel selection.
// Browser- and Node-safe (ImageData construction falls back to skia-canvas or
// a duck-typed object outside a browser, like `seq-video.ts`).

import type { PixelDtype, PixelTypedArray, RawPixelFrame } from "./backend.js";
import type { CropRect } from "../transform/points.js";
import type { Fill } from "../transform/frame.js";

/** A `[min, max]` intensity window mapped to 0..255 for display. */
export type DisplayRange = [number, number];

/** Allocate a typed array for `dtype`. */
export function allocPixels(dtype: PixelDtype, n: number): PixelTypedArray {
  switch (dtype) {
    case "uint8":
      return new Uint8Array(n);
    case "int8":
      return new Int8Array(n);
    case "uint16":
      return new Uint16Array(n);
    case "int16":
      return new Int16Array(n);
    case "uint32":
      return new Uint32Array(n);
    case "int32":
      return new Int32Array(n);
    case "float32":
      return new Float32Array(n);
    case "float64":
      return new Float64Array(n);
  }
}

/** Smallest and largest finite values (NaN/NaN when there are none). */
export function pixelMinMax(data: PixelTypedArray): {
  min: number;
  max: number;
} {
  let min = Infinity;
  let max = -Infinity;
  const isFloat = data instanceof Float32Array || data instanceof Float64Array;
  if (isFloat) {
    for (let i = 0; i < data.length; i++) {
      const v = data[i];
      if (v < min && Number.isFinite(v)) min = v;
      if (v > max && Number.isFinite(v)) max = v;
    }
  } else {
    for (let i = 0; i < data.length; i++) {
      const v = data[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  if (min === Infinity) return { min: NaN, max: NaN };
  return { min, max };
}

/** Build a {@link RawPixelFrame}, computing min/max. */
export function makeRawFrame(
  data: PixelTypedArray,
  width: number,
  height: number,
  channels: number,
  dtype: PixelDtype,
): RawPixelFrame {
  const { min, max } = pixelMinMax(data);
  return { data, width, height, channels, dtype, min, max };
}

const hasGlobalImageData =
  typeof globalThis !== "undefined" &&
  typeof (globalThis as { ImageData?: unknown }).ImageData !== "undefined";

/** Construct an `ImageData` from RGBA bytes, in browser or Node (skia-canvas). */
export async function makeImageData(
  rgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number,
): Promise<ImageData> {
  if (hasGlobalImageData) {
    return new ImageData(rgba, width, height);
  }
  try {
    const sc = await import("skia-canvas");
    return new (
      sc as unknown as {
        ImageData: new (
          d: Uint8ClampedArray<ArrayBuffer>,
          w: number,
          h: number,
        ) => ImageData;
      }
    ).ImageData(rgba, width, height);
  } catch {
    // Last-resort duck-typed frame: consumers only read width/height/data.
    return {
      data: rgba,
      width,
      height,
      colorSpace: "srgb",
    } as unknown as ImageData;
  }
}

/** Options for {@link rawToRgba}. */
export interface RawToRgbaOptions {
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
export function rawToRgba(
  raw: Pick<RawPixelFrame, "data" | "width" | "height" | "channels">,
  range: DisplayRange,
  opts: RawToRgbaOptions,
): Uint8ClampedArray<ArrayBuffer> {
  const { data, width, height, channels } = raw;
  const n = width * height;
  const out = new Uint8ClampedArray(n * 4);
  const [lo, hi] = range;
  const span = hi - lo;
  // Round half up; NaN stays NaN and is stored as 0 by the clamped array.
  const map = (v: number): number => {
    if (!(span > 0)) return v > lo ? 255 : 0;
    return Math.round(((v - lo) * 255) / span);
  };
  const invert = opts.invert === true;
  const rgb = opts.rgb && channels >= 3;

  // Lookup table for small integer types: one map() per possible value.
  let lut: Uint8ClampedArray | null = null;
  let lutOffset = 0;
  if (
    data instanceof Uint8Array ||
    data instanceof Int8Array ||
    data instanceof Uint16Array ||
    data instanceof Int16Array
  ) {
    const size = data.BYTES_PER_ELEMENT === 1 ? 256 : 65536;
    lutOffset =
      data instanceof Int8Array ? 128 : data instanceof Int16Array ? 32768 : 0;
    lut = new Uint8ClampedArray(size);
    for (let i = 0; i < size; i++) {
      const v = map(i - lutOffset);
      lut[i] = invert ? 255 - Math.min(255, Math.max(0, v)) : v;
    }
  }

  if (lut) {
    if (rgb) {
      for (let p = 0, i = 0, o = 0; p < n; p++, i += channels, o += 4) {
        out[o] = lut[data[i] + lutOffset];
        out[o + 1] = lut[data[i + 1] + lutOffset];
        out[o + 2] = lut[data[i + 2] + lutOffset];
        out[o + 3] = 255;
      }
    } else {
      for (let p = 0, i = 0, o = 0; p < n; p++, i += channels, o += 4) {
        const g = lut[data[i] + lutOffset];
        out[o] = g;
        out[o + 1] = g;
        out[o + 2] = g;
        out[o + 3] = 255;
      }
    }
    return out;
  }

  const conv = (v: number): number => {
    const m = map(v);
    if (!invert) return m;
    if (Number.isNaN(m)) return 255;
    return 255 - Math.min(255, Math.max(0, m));
  };
  for (let p = 0, i = 0, o = 0; p < n; p++, i += channels, o += 4) {
    if (rgb) {
      out[o] = conv(data[i]);
      out[o + 1] = conv(data[i + 1]);
      out[o + 2] = conv(data[i + 2]);
    } else {
      const g = conv(data[i]);
      out[o] = g;
      out[o + 1] = g;
      out[o + 2] = g;
    }
    out[o + 3] = 255;
  }
  return out;
}

/** Keep one channel of a raw frame (Python's `img[..., [c]]`). */
export function selectRawChannel(
  raw: RawPixelFrame,
  channel: number,
): RawPixelFrame {
  if (raw.channels === 1) return raw;
  const n = raw.width * raw.height;
  const out = allocPixels(raw.dtype, n);
  for (let p = 0, i = channel; p < n; p++, i += raw.channels) {
    out[p] = raw.data[i];
  }
  return makeRawFrame(out, raw.width, raw.height, 1, raw.dtype);
}

/**
 * Crop (and pad) a raw frame exactly like `cropFrame` crops an 8-bit one:
 * `crop` is `[x1, y1, x2, y2]` (x2/y2 exclusive, may exceed the frame), and
 * out-of-bounds pixels take `fill` (scalar, or one value per channel) in
 * native units.
 */
export function cropRawFrame(
  raw: RawPixelFrame,
  crop: CropRect,
  fill: Fill = 0,
): RawPixelFrame {
  const { width: w, height: h, channels: c, data } = raw;
  const [x1, y1, x2, y2] = crop;
  const cw = x2 - x1;
  const ch = y2 - y1;
  const out = allocPixels(raw.dtype, Math.max(0, cw * ch * c));
  const fills = Array.isArray(fill)
    ? Array.from({ length: c }, (_, k) => fill[k] ?? fill[fill.length - 1] ?? 0)
    : new Array(c).fill(fill);
  if (x1 < 0 || y1 < 0 || x2 > w || y2 > h) {
    for (let i = 0; i < out.length; i += c) {
      for (let k = 0; k < c; k++) out[i + k] = fills[k];
    }
  }
  const sx1 = Math.max(0, x1);
  const sy1 = Math.max(0, y1);
  const sx2 = Math.max(sx1, Math.min(w, x2));
  const sy2 = Math.max(sy1, Math.min(h, y2));
  const rowLen = (sx2 - sx1) * c;
  for (let y = sy1; y < sy2; y++) {
    const src = (y * w + sx1) * c;
    const dst = ((y - y1) * cw + (sx1 - x1)) * c;
    out.set(data.subarray(src, src + rowLen) as never, dst);
  }
  return makeRawFrame(out, Math.max(0, cw), Math.max(0, ch), c, raw.dtype);
}

/**
 * Wrap 8-bit RGBA `ImageData` as a uint8 raw frame with `channels` channels
 * (1 keeps red, 3 drops alpha, 4 keeps everything).
 */
export function imageDataToRawFrame(
  img: { data: Uint8ClampedArray | Uint8Array; width: number; height: number },
  channels: 1 | 3 | 4,
): RawPixelFrame {
  const n = img.width * img.height;
  const out = new Uint8Array(n * channels);
  for (let p = 0, i = 0, o = 0; p < n; p++, i += 4, o += channels) {
    for (let k = 0; k < channels; k++) out[o + k] = img.data[i + k];
  }
  return makeRawFrame(out, img.width, img.height, channels, "uint8");
}
