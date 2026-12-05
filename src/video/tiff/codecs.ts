// src/video/tiff/codecs.ts
//
// TIFF strip/tile decompressors and predictors, in plain TypeScript (Deflate
// uses `pako`, already a dependency). Browser- and Node-safe.
//
//   - LZW (compression 5): MSB-first codes, 9-12 bits, "early change" as in
//     libtiff. Old-style (LSB-first, pre-TIFF 6) streams are rejected.
//   - Deflate / zlib (8, and the legacy code 32946).
//   - PackBits (32773).
//   - Predictor 2 (horizontal differencing) on 8/16/32/64-bit samples and
//     predictor 3 (floating-point byte-plane differencing, libtiff `fpAcc`).

import { inflate, inflateRaw } from "pako";
import { TiffFormatError, UnsupportedTiffError } from "../errors.js";

/**
 * Decode one PackBits-compressed chunk. Output is truncated or zero-padded to
 * `expected` bytes.
 */
export function decodePackBits(src: Uint8Array, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  let i = 0;
  let o = 0;
  while (i < src.length && o < expected) {
    const n = (src[i++] << 24) >> 24; // signed byte
    if (n >= 0) {
      const count = Math.min(n + 1, expected - o, src.length - i);
      out.set(src.subarray(i, i + count), o);
      i += n + 1;
      o += count;
    } else if (n !== -128) {
      const count = Math.min(1 - n, expected - o);
      if (i >= src.length) break;
      out.fill(src[i++], o, o + count);
      o += count;
    }
  }
  return out;
}

/**
 * Decode one TIFF LZW-compressed chunk (MSB-first, early change). Output is
 * truncated or zero-padded to `expected` bytes.
 *
 * @throws UnsupportedTiffError for old-style (LSB-first) LZW streams.
 * @throws TiffFormatError for a corrupt code stream.
 */
export function decodeLzw(src: Uint8Array, expected: number): Uint8Array {
  if (src.length >= 2 && src[0] === 0 && (src[1] & 1) === 1) {
    throw new UnsupportedTiffError(
      "compression",
      "old-style LZW (LSB-first, pre-TIFF 6.0)",
    );
  }
  const CLEAR = 256;
  const EOI = 257;
  // Every table string already appeared in the output, so a code is stored
  // as (start, length) into `out` and decoding is a forward copy.
  const start = new Int32Array(4096);
  const length = new Int32Array(4096).fill(1, 0, 256);
  const out = new Uint8Array(expected);
  let o = 0;
  let next = 258;
  let nbits = 9;
  let old = -1;
  let oldStart = 0;
  let pos = 0; // next unread byte of `src`
  let buf = 0; // bit buffer (MSB-first)
  let bufBits = 0;
  const n = src.length;

  while (o < expected) {
    while (bufBits < nbits) {
      if (pos >= n) return out;
      buf = ((buf << 8) | src[pos++]) >>> 0;
      bufBits += 8;
    }
    const code = (buf >>> (bufBits - nbits)) & ((1 << nbits) - 1);
    bufBits -= nbits;
    buf &= (1 << bufBits) - 1;

    if (code === EOI) break;
    if (code === CLEAR) {
      next = 258;
      nbits = 9;
      old = -1;
      continue;
    }
    const at = o;
    if (code < 256) {
      out[o++] = code;
    } else if (code < next) {
      const s0 = start[code];
      const end = Math.min(o + length[code], expected);
      for (let k = s0; o < end; k++) out[o++] = out[k];
    } else if (code === next && old !== -1) {
      // KwKwK: old string + its own first byte (overlapping forward copy).
      const end = Math.min(o + length[old] + 1, expected);
      for (let k = oldStart; o < end; k++) out[o++] = out[k];
    } else {
      throw new TiffFormatError(
        `Corrupt LZW stream (code ${code} > next ${next})`,
      );
    }
    if (old !== -1 && next < 4096) {
      start[next] = oldStart;
      length[next] = length[old] + 1;
      next++;
      // Early change: widen one code before the table fills the width.
      if (next >= (1 << nbits) - 1 && nbits < 12) nbits++;
    }
    old = code;
    oldStart = at;
  }
  return out;
}

/**
 * Decode one Deflate/zlib-compressed chunk (zlib wrapper expected; raw
 * deflate accepted as a fallback). Output is truncated or zero-padded to
 * `expected` bytes.
 */
export function decodeDeflate(src: Uint8Array, expected: number): Uint8Array {
  let raw: Uint8Array;
  try {
    raw = inflate(src);
  } catch {
    try {
      raw = inflateRaw(src);
    } catch (err) {
      throw new TiffFormatError(
        `Corrupt Deflate data: ${(err as Error)?.message ?? err}`,
      );
    }
  }
  if (raw.length === expected) return raw;
  const out = new Uint8Array(expected);
  out.set(raw.subarray(0, Math.min(expected, raw.length)));
  return out;
}

/**
 * Decompress one strip/tile.
 *
 * @throws UnsupportedTiffError for compression codes other than 1, 5, 8,
 *   32946 and 32773.
 */
export function decompress(
  compression: number,
  src: Uint8Array,
  expected: number,
): Uint8Array {
  switch (compression) {
    case 1: {
      if (src.length === expected) return src;
      const out = new Uint8Array(expected);
      out.set(src.subarray(0, Math.min(expected, src.length)));
      return out;
    }
    case 5:
      return decodeLzw(src, expected);
    case 8:
    case 32946:
      return decodeDeflate(src, expected);
    case 32773:
      return decodePackBits(src, expected);
    default:
      throw new UnsupportedTiffError("compression", compression);
  }
}

/**
 * Undo predictor 2 (horizontal differencing) in place on decoded samples of
 * one chunk: `rows` rows of `cols` pixels with `stride` interleaved samples.
 * Integer wrap-around follows the array type (pass an unsigned view of float
 * data to accumulate bit patterns, as libtiff does).
 */
export function undoHorizontalPredictor(
  data: Uint8Array | Uint16Array | Uint32Array | BigUint64Array,
  rows: number,
  cols: number,
  stride: number,
): void {
  const rowLen = cols * stride;
  if (data instanceof BigUint64Array) {
    for (let r = 0; r < rows; r++) {
      const base = r * rowLen;
      for (let i = stride; i < rowLen; i++) {
        data[base + i] = BigInt.asUintN(
          64,
          data[base + i] + data[base + i - stride],
        );
      }
    }
    return;
  }
  for (let r = 0; r < rows; r++) {
    const base = r * rowLen;
    for (let i = stride; i < rowLen; i++) {
      // Typed-array stores wrap modulo 2^bits.
      data[base + i] += data[base + i - stride];
    }
  }
}

/**
 * Undo predictor 3 (floating-point) for one chunk, returning the samples as
 * big-endian bytes (MSB first per value), whatever the file byte order — the
 * byte-plane layout is fixed by the predictor (libtiff `fpAcc`).
 *
 * @param bytes Decompressed chunk (modified in place).
 * @param rows Rows in the chunk.
 * @param cols Pixels per row.
 * @param stride Samples per pixel in the chunk (1 for planar data).
 * @param bytesPerSample 2, 4 or 8.
 */
export function undoFloatPredictor(
  bytes: Uint8Array,
  rows: number,
  cols: number,
  stride: number,
  bytesPerSample: number,
): Uint8Array {
  const wc = cols * stride; // values per row
  const rowBytes = wc * bytesPerSample;
  const out = new Uint8Array(rows * rowBytes);
  for (let r = 0; r < rows; r++) {
    const base = r * rowBytes;
    for (let i = stride; i < rowBytes; i++) {
      bytes[base + i] = (bytes[base + i] + bytes[base + i - stride]) & 0xff;
    }
    // Byte plane b (0 = most significant) holds byte b of every value.
    for (let v = 0; v < wc; v++) {
      const dst = base + v * bytesPerSample;
      for (let b = 0; b < bytesPerSample; b++) {
        out[dst + b] = bytes[base + b * wc + v];
      }
    }
  }
  return out;
}
