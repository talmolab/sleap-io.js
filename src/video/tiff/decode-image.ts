// src/video/tiff/decode-image.ts
//
// Whole-buffer TIFF decoding for image sequences and `decodeEncoded`: decode
// page 0 (or any page) of TIFF bytes already in memory to a native-unit raw
// frame, or to 8-bit RGBA `ImageData`. Browser- and Node-safe.

import type { RawPixelFrame } from "../backend.js";
import { MemoryByteSource } from "../byte-source.js";
import {
  type DisplayRange,
  makeImageData,
  makeRawFrame,
  rawToRgba,
} from "../raw-frame.js";
import { type DecodedPage, TiffFile, type TiffPage } from "./tiff-file.js";
import { TiffFormatError } from "../errors.js";

/**
 * A decoded page as a raw frame. Palette images are expanded to 8-bit RGB
 * (16-bit colormaps scaled down; 8-bit colormaps used as is); everything else
 * keeps its stored values and samples.
 */
export function decodedPageToRaw(
  page: DecodedPage,
  info: TiffPage,
): RawPixelFrame {
  if (info.photometric === 3 && info.colormap) {
    const cmap = info.colormap;
    const size = 1 << info.bitsPerSample;
    let maxv = 0;
    for (let i = 0; i < cmap.length; i++) if (cmap[i] > maxv) maxv = cmap[i];
    const shift = maxv > 255 ? 8 : 0;
    const n = page.width * page.height;
    const out = new Uint8Array(n * 3);
    const S = page.samples;
    for (let p = 0; p < n; p++) {
      const idx = Math.min(page.data[p * S], size - 1);
      out[p * 3] = cmap[idx] >> shift;
      out[p * 3 + 1] = cmap[size + idx] >> shift;
      out[p * 3 + 2] = cmap[2 * size + idx] >> shift;
    }
    return makeRawFrame(out, page.width, page.height, 3, "uint8");
  }
  return makeRawFrame(
    page.data,
    page.width,
    page.height,
    page.samples,
    page.dtype,
  );
}

/** How a raw TIFF frame should be shown. */
export interface TiffDisplayHints {
  /** Show channels 0-2 as RGB (else channel 0 as gray). */
  rgb: boolean;
  /** MinIsWhite: invert after mapping. */
  invert: boolean;
}

/** Display hints for a page decoded to `raw`. */
export function displayHints(
  info: TiffPage,
  raw: RawPixelFrame,
): TiffDisplayHints {
  return {
    rgb:
      raw.channels === 3 ||
      (raw.channels > 3 && (info.photometric === 2 || info.photometric === 3)),
    invert: info.photometric === 0,
  };
}

/**
 * Decode one page of TIFF bytes held in memory.
 *
 * @throws TiffFormatError / UnsupportedTiffError.
 */
export async function decodeTiffImage(
  bytes: Uint8Array,
  pageIndex = 0,
): Promise<{ raw: RawPixelFrame; hints: TiffDisplayHints }> {
  const file = await TiffFile.open(new MemoryByteSource(bytes));
  try {
    const info = await file.page(pageIndex);
    if (!info) {
      throw new TiffFormatError(`TIFF has no page ${pageIndex}.`);
    }
    const page = (await file.decodePage(info))!;
    const raw = decodedPageToRaw(page, info);
    return { raw, hints: displayHints(info, raw) };
  } finally {
    file.close();
  }
}

/**
 * Decode page 0 of TIFF bytes to 8-bit RGBA `ImageData`. uint8 data is shown
 * as stored; deeper data is mapped with `range`, else with this image's own
 * min/max.
 */
export async function decodeTiffToImageData(
  bytes: Uint8Array,
  range?: DisplayRange,
): Promise<ImageData> {
  const { raw, hints } = await decodeTiffImage(bytes);
  const r: DisplayRange =
    range ??
    (raw.dtype === "uint8"
      ? [0, 255]
      : Number.isNaN(raw.min)
        ? [0, 1]
        : [raw.min, raw.max > raw.min ? raw.max : raw.min + 1]);
  return makeImageData(rawToRgba(raw, r, hints), raw.width, raw.height);
}
