// src/video/tiff/tiff-file.ts
//
// Lazy, random-access TIFF reader (classic TIFF and BigTIFF, either byte
// order). Reads only what a request needs through a `ByteSource`: the header,
// the IFDs, and the strips/tiles of the requested page — never the whole file.
//
// IFD indexing is on demand and scales to stacks with tens of thousands of
// pages:
//   - the IFD chain is walked lazily (only as far as the requested page);
//   - IFD reads go through an adaptive window, so a contiguous IFD table (as
//     written by tifffile and ImageJ) costs a handful of large reads instead of
//     one tiny read per IFD;
//   - for evenly spaced IFDs (one IFD + data per page, as many writers do) the
//     page count is predicted from the stride and spot-checked instead of
//     walking every IFD (falls back to walking if a check fails);
//   - contiguous uncompressed series described by metadata (ImageJ
//     `images=N`, including files holding only the first IFD, and tifffile
//     shaped series) get computed page offsets, no IFD walk at all.
//
// Browser- and Node-safe; decoding uses `codecs.ts` (pako for Deflate).

import type { ByteSource } from "../byte-source.js";
import type { PixelDtype, PixelTypedArray } from "../backend.js";
import {
  decompress,
  maxDecodedBytes,
  undoFloatPredictor,
  undoHorizontalPredictor,
} from "./codecs.js";
import { TiffFormatError, UnsupportedTiffError } from "../errors.js";
import { allocPixels } from "../raw-frame.js";

/** Byte size of each TIFF field type. */
const TYPE_SIZES: Record<number, number> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8, // DOUBLE
  13: 4, // IFD
  16: 8, // LONG8
  17: 8, // SLONG8
  18: 8, // IFD8
};

/** TIFF tags used by the reader. */
export const TAG = {
  NewSubfileType: 254,
  ImageWidth: 256,
  ImageLength: 257,
  BitsPerSample: 258,
  Compression: 259,
  Photometric: 262,
  FillOrder: 266,
  ImageDescription: 270,
  StripOffsets: 273,
  SamplesPerPixel: 277,
  RowsPerStrip: 278,
  StripByteCounts: 279,
  PlanarConfig: 284,
  Predictor: 317,
  ColorMap: 320,
  TileWidth: 322,
  TileLength: 323,
  TileOffsets: 324,
  TileByteCounts: 325,
  ExtraSamples: 338,
  SampleFormat: 339,
} as const;

/** One IFD entry: where its value lives. */
interface IfdEntry {
  tag: number;
  type: number;
  count: number;
  /** Absolute file offset of out-of-line values (unused when `inline`). */
  valueOffset: number;
  /** Value bytes stored inside the IFD entry, or null when out of line. */
  inline: Uint8Array | null;
}

/** A parsed (but not yet resolved) IFD. */
interface RawIfd {
  offset: number;
  entries: Map<number, IfdEntry>;
  next: number;
}

/** Sample type as stored (`float16` is widened to `float32` on decode). */
type StoredDtype = PixelDtype | "float16";

/** A resolved page (image file directory) of a TIFF file. */
export interface TiffPage {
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
export interface DecodedPage {
  data: PixelTypedArray;
  width: number;
  height: number;
  /** Samples per pixel. */
  samples: number;
  dtype: PixelDtype;
}

const HOST_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * Largest page the reader allocates, as decoded samples or as the 8-bit RGBA
 * image it is displayed as: 1 GiB (e.g. 16384 x 16384 pixels). Far beyond any
 * video frame; a page past it is treated as a corrupt (or hostile) file. It is
 * checked from the tags alone, before anything is allocated.
 */
export const MAX_PAGE_BYTES = 2 ** 30;

/**
 * Largest array the reader decodes whole, for the layouts whose frames touch
 * every page (`HWT` / `CHWT`): 2 GiB.
 */
export const MAX_ARRAY_BYTES = 2 ** 31;

function bytesPerStored(dtype: StoredDtype): number {
  switch (dtype) {
    case "uint8":
    case "int8":
      return 1;
    case "uint16":
    case "int16":
    case "float16":
      return 2;
    case "uint32":
    case "int32":
    case "float32":
      return 4;
    case "float64":
      return 8;
  }
}

/** Typed array over a byte copy, swapped to host order when needed. */
function bytesToTyped(
  raw: Uint8Array,
  dtype: StoredDtype,
  littleEndian: boolean,
  n: number,
): PixelTypedArray | Uint16Array {
  const size = bytesPerStored(dtype);
  const copy = new Uint8Array(n * size);
  copy.set(raw.subarray(0, Math.min(raw.length, n * size)));
  if (size > 1 && littleEndian !== HOST_LE) {
    for (let i = 0; i < copy.length; i += size) {
      for (let a = i, b = i + size - 1; a < b; a++, b--) {
        const t = copy[a];
        copy[a] = copy[b];
        copy[b] = t;
      }
    }
  }
  const buf = copy.buffer;
  switch (dtype) {
    case "uint8":
      return copy;
    case "int8":
      return new Int8Array(buf);
    case "uint16":
    case "float16":
      return new Uint16Array(buf);
    case "int16":
      return new Int16Array(buf);
    case "uint32":
      return new Uint32Array(buf);
    case "int32":
      return new Int32Array(buf);
    case "float32":
      return new Float32Array(buf);
    case "float64":
      return new Float64Array(buf);
  }
}

/** Unsigned integer view of the same bits (for predictor 2). */
function unsignedView(
  a: PixelTypedArray | Uint16Array,
): Uint8Array | Uint16Array | Uint32Array | BigUint64Array {
  const { buffer, byteOffset, byteLength } = a;
  switch (a.BYTES_PER_ELEMENT) {
    case 1:
      return new Uint8Array(buffer, byteOffset, byteLength);
    case 2:
      return new Uint16Array(buffer, byteOffset, byteLength / 2);
    case 4:
      return new Uint32Array(buffer, byteOffset, byteLength / 4);
    default:
      return new BigUint64Array(buffer, byteOffset, byteLength / 8);
  }
}

/** IEEE half-precision bits to float32 values. */
function halfToFloat(src: Uint16Array): Float32Array {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const h = src[i];
    const s = h & 0x8000 ? -1 : 1;
    const e = (h >> 10) & 0x1f;
    const f = h & 0x3ff;
    if (e === 0) out[i] = s * 2 ** -14 * (f / 1024);
    else if (e === 31) out[i] = f ? NaN : s * Infinity;
    else out[i] = s * 2 ** (e - 15) * (1 + f / 1024);
  }
  return out;
}

function storedDtypeOf(
  sampleFormat: number,
  bits: number,
  pageIndex: number,
): StoredDtype {
  const fmt = sampleFormat === 4 ? 1 : sampleFormat; // 4 = "void" → uint
  if (fmt === 1) {
    if (bits === 8) return "uint8";
    if (bits === 16) return "uint16";
    if (bits === 32) return "uint32";
  } else if (fmt === 2) {
    if (bits === 8) return "int8";
    if (bits === 16) return "int16";
    if (bits === 32) return "int32";
  } else if (fmt === 3) {
    if (bits === 16) return "float16";
    if (bits === 32) return "float32";
    if (bits === 64) return "float64";
  } else {
    throw new UnsupportedTiffError(
      "sampleFormat",
      sampleFormat,
      `in page ${pageIndex}`,
    );
  }
  throw new UnsupportedTiffError(
    "bitsPerSample",
    bits,
    `(${fmt === 3 ? "float" : fmt === 2 ? "signed" : "unsigned"} samples) in page ${pageIndex}`,
  );
}

/** Bytes of one decoded sample (16-bit floats are widened to 32). */
export function decodedSampleBytes(p: TiffPage): number {
  return p.dtype === "float32" ? 4 : p.bitsPerSample / 8;
}

/** Bytes of a page's samples as stored uncompressed. */
export function pageDataBytes(p: TiffPage): number {
  return p.width * p.height * p.samplesPerPixel * (p.bitsPerSample / 8);
}

/** Options for {@link TiffFile.open}. */
export interface TiffOpenOptions {
  /** Name for error messages. */
  name?: string;
}

/**
 * Lazy TIFF file. Construct with {@link TiffFile.open}; pages are resolved
 * and decoded on demand.
 */
export class TiffFile {
  /** Name used in error messages. */
  readonly name: string;
  readonly littleEndian: boolean;
  readonly bigTiff: boolean;
  /** File size in bytes. */
  readonly size: number;

  private readonly source: ByteSource;
  /** Known IFD offsets, in chain order. */
  private ifdOffsets: number[];
  private ifdSeen: Set<number>;
  private chainEnded = false;
  /** Tail of the serialized IFD walk (see walkStep). */
  private walkTail: Promise<unknown> = Promise.resolve();
  /** Evenly spaced IFDs: offset(k) = base + k * stride, for k < count. */
  private predicted: {
    base: number;
    stride: number;
    count: number;
    entryCount: number;
  } | null = null;
  /** Computed pages: page k = page 0 with data shifted by k * pageBytes. */
  private virtual: { pageBytes: number; count: number } | null = null;
  /** Index of the first page whose dimensions differ from page 0's. */
  private firstMismatch: number | null = null;
  private page0Signature: string | null = null;
  private window: { start: number; bytes: Uint8Array } | null = null;
  private chunk = 4096;
  /** Reads of the source made for IFDs, and those made to count pages. */
  private ifdReads = 0;
  private countReads = 0;
  private pageCache = new Map<number, TiffPage>();
  private descRead = new Set<number>();

  private constructor(
    source: ByteSource,
    name: string,
    littleEndian: boolean,
    bigTiff: boolean,
    size: number,
    firstIfd: number,
  ) {
    this.source = source;
    this.name = name;
    this.littleEndian = littleEndian;
    this.bigTiff = bigTiff;
    this.size = size;
    this.ifdOffsets = [firstIfd];
    this.ifdSeen = new Set([firstIfd]);
  }

  /**
   * Open a TIFF: reads and validates the header only.
   *
   * @throws TiffFormatError if the bytes are not a TIFF.
   */
  static async open(
    source: ByteSource,
    options: TiffOpenOptions = {},
  ): Promise<TiffFile> {
    const name = options.name ?? "TIFF";
    const size = await source.size();
    const head = await source.read(0, 16);
    if (head.length < 8) {
      throw new TiffFormatError(`"${name}" is too small to be a TIFF file.`);
    }
    let le: boolean;
    if (head[0] === 0x49 && head[1] === 0x49) le = true;
    else if (head[0] === 0x4d && head[1] === 0x4d) le = false;
    else throw new TiffFormatError(`"${name}" is not a TIFF file.`);
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const magic = dv.getUint16(2, le);
    let big = false;
    let first: number;
    if (magic === 42) {
      first = dv.getUint32(4, le);
    } else if (magic === 43) {
      if (head.length < 16 || dv.getUint16(4, le) !== 8) {
        throw new TiffFormatError(`"${name}" has an invalid BigTIFF header.`);
      }
      big = true;
      first = Number(dv.getBigUint64(8, le));
    } else {
      throw new TiffFormatError(`"${name}" is not a TIFF file.`);
    }
    if (first <= 0 || first >= size) {
      throw new TiffFormatError(`"${name}" has no image directory.`);
    }
    return new TiffFile(source, name, le, big, size, first);
  }

  /** Release the byte source. */
  close(): void {
    this.window = null;
    this.pageCache.clear();
    this.source.close();
  }

  /** Read raw bytes (used for page data). */
  read(offset: number, length: number): Promise<Uint8Array> {
    return this.source.read(offset, length);
  }

  // ---------------------------------------------------------------------------
  // IFD walking
  // ---------------------------------------------------------------------------

  /** Bytes at `[offset, offset + length)` through the adaptive IFD window. */
  private async windowRead(
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    const w = this.window;
    if (w && offset >= w.start && offset + length <= w.start + w.bytes.length) {
      return w.bytes.subarray(offset - w.start, offset - w.start + length);
    }
    const len = Math.min(Math.max(length, this.chunk), this.size - offset);
    this.ifdReads++;
    const bytes = await this.source.read(offset, len);
    this.window = { start: offset, bytes };
    if (bytes.length < length) {
      throw new TiffFormatError(
        `"${this.name}" is truncated (IFD at ${offset} runs past the end).`,
      );
    }
    return bytes.subarray(0, length);
  }

  private async parseIfd(offset: number): Promise<RawIfd> {
    if (offset <= 0 || offset >= this.size) {
      throw new TiffFormatError(
        `"${this.name}" has an IFD offset (${offset}) outside the file.`,
      );
    }
    const le = this.littleEndian;
    const countSize = this.bigTiff ? 8 : 2;
    const entrySize = this.bigTiff ? 20 : 12;
    const fieldSize = this.bigTiff ? 8 : 4;
    const head = await this.windowRead(offset, countSize);
    const hdv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const n = this.bigTiff
      ? Number(hdv.getBigUint64(0, le))
      : hdv.getUint16(0, le);
    if (n === 0 || n > 4096) {
      throw new TiffFormatError(
        `"${this.name}" has a corrupt IFD at ${offset} (${n} entries).`,
      );
    }
    const total = countSize + n * entrySize + fieldSize;
    const bytes = await this.windowRead(offset, total);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const entries = new Map<number, IfdEntry>();
    for (let i = 0; i < n; i++) {
      const p = countSize + i * entrySize;
      const tag = dv.getUint16(p, le);
      const type = dv.getUint16(p + 2, le);
      const count = this.bigTiff
        ? Number(dv.getBigUint64(p + 4, le))
        : dv.getUint32(p + 4, le);
      const valuePos = p + (this.bigTiff ? 12 : 8);
      const typeSize = TYPE_SIZES[type];
      if (!typeSize) continue; // unknown type: skip the entry
      const nbytes = typeSize * count;
      if (nbytes <= fieldSize) {
        entries.set(tag, {
          tag,
          type,
          count,
          valueOffset: 0,
          inline: bytes.slice(valuePos, valuePos + nbytes),
        });
      } else {
        const valueOffset = this.bigTiff
          ? Number(dv.getBigUint64(valuePos, le))
          : dv.getUint32(valuePos, le);
        entries.set(tag, { tag, type, count, valueOffset, inline: null });
      }
    }
    const nextPos = countSize + n * entrySize;
    const next = this.bigTiff
      ? Number(dv.getBigUint64(nextPos, le))
      : dv.getUint32(nextPos, le);
    return { offset, entries, next };
  }

  /**
   * Width/height/samples/sample-type key of an IFD from its inline values
   * (out-of-line values, e.g. BitsPerSample of RGB pages, count as -1).
   */
  private signature(ifd: RawIfd): string {
    const inl = (tag: number, fallback = -1): number => {
      const e = ifd.entries.get(tag);
      if (!e) return fallback;
      if (!e.inline || e.count < 1) return -1;
      return this.decodeNumbers(e.type, e.inline, 1)[0] ?? -1;
    };
    const spp = inl(TAG.SamplesPerPixel, 1);
    const bits = inl(TAG.BitsPerSample, 1);
    const fmt = inl(TAG.SampleFormat, 1);
    return `${inl(TAG.ImageWidth)}x${inl(TAG.ImageLength)}x${spp}:${bits}:${fmt}`;
  }

  /** Record page `index`'s signature against page 0 (for series runs). */
  private noteSignature(index: number, ifd: RawIfd): void {
    const sig = this.signature(ifd);
    if (index === 0) this.page0Signature = sig;
    else if (
      this.firstMismatch === null &&
      this.page0Signature !== null &&
      sig !== this.page0Signature
    ) {
      this.firstMismatch = index;
    }
  }

  /**
   * Walk one step down the chain. Returns false at the end of the chain.
   *
   * Steps are serialized: concurrent page lookups each await the step in
   * flight before starting their own, so two lookups never parse the same
   * IFD and mistake its `next` (already recorded by the other) for a cycle.
   */
  private walkStep(): Promise<boolean> {
    const step = this.walkTail.then(() => this.walkStepNow());
    this.walkTail = step.catch(() => undefined);
    return step;
  }

  private async walkStepNow(): Promise<boolean> {
    if (this.chainEnded) return false;
    const offs = this.ifdOffsets;
    const k = offs.length - 1;
    const offset = offs[k];
    const ifd = await this.parseIfd(offset);
    // A dropped stride prediction replaced the chain meanwhile: re-step.
    if (this.ifdOffsets !== offs || offs.length - 1 !== k) {
      return !this.chainEnded;
    }
    this.noteSignature(k, ifd);
    const next = ifd.next;
    // Grow the window while IFDs sit back-to-back (a contiguous IFD table);
    // shrink it back for IFDs interleaved with image data.
    const w = this.window;
    const inWindow =
      w !== null && next >= w.start && next < w.start + w.bytes.length;
    if (inWindow || (next > offset && next - offset <= 4096)) {
      this.chunk = Math.min(this.chunk * 4, 1 << 20);
    } else {
      this.chunk = 4096;
    }
    if (next === 0 || next >= this.size) {
      this.chainEnded = true;
      return false;
    }
    if (this.ifdSeen.has(next)) {
      throw new TiffFormatError(`"${this.name}" has a cyclic IFD chain.`);
    }
    this.ifdSeen.add(next);
    this.ifdOffsets.push(next);
    return true;
  }

  /** Offset of IFD `index`, walking the chain as needed; null past the end. */
  private async ifdOffset(index: number): Promise<number | null> {
    for (;;) {
      // Re-checked every step: a concurrent pageCount() may have predicted
      // the remaining chain (which also ends the walk).
      if (this.predicted) {
        return index < this.predicted.count
          ? this.predicted.base + index * this.predicted.stride
          : null;
      }
      if (index < this.ifdOffsets.length) return this.ifdOffsets[index];
      if (!(await this.walkStep()) && !this.predicted) return null;
    }
  }

  /**
   * Try to predict the page count of evenly spaced IFDs from the first few
   * (constant stride, same entry count): probe the predicted last IFD (its
   * `next` must be 0) and one in the middle. On success the remaining chain
   * is never walked.
   */
  private async tryPredict(): Promise<boolean> {
    const offs = this.ifdOffsets;
    if (offs.length < 4) return false;
    const base = offs[0];
    const stride = offs[1] - offs[0];
    if (stride <= 4096) return false; // dense tables are cheap to walk
    for (let i = 2; i < offs.length; i++) {
      if (offs[i] - offs[i - 1] !== stride) return false;
    }
    const first = await this.parseIfd(base);
    const entryCount = first.entries.size;
    const ifdBytes =
      (this.bigTiff ? 16 : 6) + entryCount * (this.bigTiff ? 20 : 12);
    const kmax = Math.floor((this.size - ifdBytes - base) / stride);
    if (kmax < offs.length) return false;
    const check = async (
      k: number,
      wantNext: number | null,
    ): Promise<boolean> => {
      try {
        const ifd = await this.parseIfd(base + k * stride);
        if (ifd.entries.size !== entryCount) return false;
        if (this.signature(ifd) !== this.page0Signature) return false;
        return wantNext === null || ifd.next === wantNext;
      } catch {
        return false;
      }
    };
    let last = -1;
    for (let k = kmax; k >= Math.max(offs.length, kmax - 2); k--) {
      if (await check(k, 0)) {
        last = k;
        break;
      }
    }
    if (last < 0) return false;
    const mid = Math.floor(last / 2);
    if (mid >= offs.length && !(await check(mid, base + (mid + 1) * stride))) {
      return false;
    }
    if (!(await check(last - 1, base + last * stride))) return false;
    this.predicted = { base, stride, count: last + 1, entryCount };
    this.chainEnded = true;
    return true;
  }

  /** Drop a failed stride prediction and fall back to walking the chain. */
  private dropPrediction(): void {
    this.predicted = null;
    this.chainEnded = false;
    this.ifdOffsets = this.ifdOffsets.slice(0, 4);
    this.ifdSeen = new Set(this.ifdOffsets);
  }

  /**
   * Declare pages `0..count-1` as one contiguous, uncompressed block starting
   * at page 0's data (page k's data = page 0's shifted by `k * pageBytes`).
   * Used for ImageJ stacks (`images=N`, possibly with only the first IFD) and
   * tifffile contiguous series. Returns false (and changes nothing) when page
   * 0 is not a single contiguous uncompressed block or the file is too short.
   */
  async setContiguousPages(count: number): Promise<boolean> {
    if (count < 1 || count > (await this.contiguousCapacity())) return false;
    const p0 = (await this.page(0))!;
    this.virtual = { pageBytes: pageDataBytes(p0), count };
    return true;
  }

  /**
   * How many pages the file has room for if they follow page 0's data
   * back-to-back; 0 when page 0 is not one contiguous uncompressed block.
   */
  async contiguousCapacity(): Promise<number> {
    const p0 = await this.page(0);
    if (p0?.compression !== 1 || p0.tiled) return 0;
    const pageBytes = pageDataBytes(p0);
    // Strips must be back-to-back and cover the page exactly.
    let pos = p0.offsets[0];
    let total = 0;
    for (let i = 0; i < p0.offsets.length; i++) {
      if (p0.offsets[i] !== pos) return 0;
      pos += p0.byteCounts[i];
      total += p0.byteCounts[i];
    }
    if (total !== pageBytes) return 0;
    return Math.max(0, Math.floor((this.size - p0.offsets[0]) / pageBytes));
  }

  /**
   * Whether the file lists pages `0..count-1` with contiguous data (see
   * {@link lastContiguousIfd}).
   */
  async listsContiguousPages(count: number): Promise<boolean> {
    return (await this.lastContiguousIfd(count)) !== null;
  }

  /**
   * Whether a page like page 0 follows the contiguous pages `0..count-1`; null
   * when the file does not list those (see {@link listsContiguousPages}).
   */
  async contiguousPagesContinue(count: number): Promise<boolean | null> {
    if ((await this.contiguousCapacity()) < count) return null;
    const last = await this.lastContiguousIfd(count);
    if (!last) return null;
    if (last.next === 0 || last.next >= this.size) return false;
    try {
      const next = await this.parseIfd(last.next);
      return this.signature(next) === this.page0Signature;
    } catch {
      return false;
    }
  }

  /**
   * The IFD of page `count - 1` of a series with contiguous data, found without
   * walking to it: IFDs of such a series are evenly spaced after page 0's, so
   * the last one's place is predicted, and it must point at the last page's
   * data. Null when it is not there.
   */
  private async lastContiguousIfd(count: number): Promise<RawIfd | null> {
    const p0 = await this.page(0);
    const ifd1 = await this.ifdOffset(1);
    if (!p0 || ifd1 === null) return null;
    const ifd2 = count > 2 ? await this.ifdOffset(2) : ifd1;
    if (ifd2 === null) return null;
    try {
      const at = ifd1 + (count - 2) * (ifd2 - ifd1);
      const ifd = await this.parseIfd(at);
      if (this.signature(ifd) !== this.page0Signature) return null;
      const offsets = await this.numbers(ifd, TAG.StripOffsets);
      const want = p0.offsets[0] + (count - 1) * pageDataBytes(p0);
      return offsets?.[0] === want ? ifd : null;
    } catch {
      return null;
    }
  }

  /** Whether {@link setContiguousPages} is in effect. */
  get contiguous(): boolean {
    return this.virtual !== null;
  }

  /**
   * Total number of pages. Uses computed/predicted counts when available;
   * otherwise walks the IFD chain (with adaptive windowed reads).
   */
  async pageCount(): Promise<number> {
    return (await this.pageCountWithin(Infinity))!;
  }

  /**
   * {@link pageCount} if it can be found in about `maxReads` reads of the
   * source, including those that earlier calls made for it, else null. (Reads, not IFDs: a compact IFD table of thousands of
   * pages takes a few, IFDs spread among the image data one each.)
   */
  async pageCountWithin(maxReads: number): Promise<number | null> {
    if (this.virtual) return this.virtual.count;
    if (this.predicted) return this.predicted.count;
    while (!this.chainEnded) {
      if (this.countReads >= maxReads) return null;
      const before = this.ifdReads;
      const more = await this.walkStep();
      this.countReads += this.ifdReads - before;
      if (!more) break;
      if (this.ifdOffsets.length === 4 && (await this.tryPredict())) {
        return this.predicted!.count;
      }
    }
    // A concurrent caller may have predicted the count meanwhile.
    const late = this.predicted as { count: number } | null;
    if (late) return late.count;
    return this.ifdOffsets.length;
  }

  /**
   * Number of leading pages with the same width/height/samples as page 0
   * (the first "series" of a generic file). Walks the chain like
   * {@link pageCount}; with a stride prediction, spot-checked pages share
   * page 0's dimensions, so all pages count.
   */
  async uniformRunLength(): Promise<number> {
    return (await this.uniformRunWithin(Infinity))!;
  }

  /** {@link uniformRunLength} within `maxReads` (see {@link pageCountWithin}). */
  async uniformRunWithin(maxReads: number): Promise<number | null> {
    const n = await this.pageCountWithin(maxReads);
    if (this.predicted || this.virtual) return n;
    return this.firstMismatch ?? n;
  }

  /** Whether a page exists at `index` (walks at most to it). */
  async hasPage(index: number): Promise<boolean> {
    if (index < 0) return false;
    if (this.virtual) return index < this.virtual.count;
    return (await this.ifdOffset(index)) !== null;
  }

  // ---------------------------------------------------------------------------
  // Tag values
  // ---------------------------------------------------------------------------

  private decodeNumbers(type: number, bytes: Uint8Array, count: number) {
    const le = this.littleEndian;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out: number[] = new Array(count);
    for (let i = 0; i < count; i++) {
      switch (type) {
        case 1:
        case 2:
        case 7:
          out[i] = dv.getUint8(i);
          break;
        case 6:
          out[i] = dv.getInt8(i);
          break;
        case 3:
          out[i] = dv.getUint16(i * 2, le);
          break;
        case 8:
          out[i] = dv.getInt16(i * 2, le);
          break;
        case 4:
        case 13:
          out[i] = dv.getUint32(i * 4, le);
          break;
        case 9:
          out[i] = dv.getInt32(i * 4, le);
          break;
        case 5: {
          const d = dv.getUint32(i * 8 + 4, le);
          out[i] = d ? dv.getUint32(i * 8, le) / d : 0;
          break;
        }
        case 10: {
          const d = dv.getInt32(i * 8 + 4, le);
          out[i] = d ? dv.getInt32(i * 8, le) / d : 0;
          break;
        }
        case 11:
          out[i] = dv.getFloat32(i * 4, le);
          break;
        case 12:
          out[i] = dv.getFloat64(i * 8, le);
          break;
        case 16:
        case 18:
          out[i] = Number(dv.getBigUint64(i * 8, le));
          break;
        case 17:
          out[i] = Number(dv.getBigInt64(i * 8, le));
          break;
        default:
          out[i] = 0;
      }
    }
    return out;
  }

  private async entryBytes(e: IfdEntry): Promise<Uint8Array> {
    if (e.inline) return e.inline;
    const n = TYPE_SIZES[e.type] * e.count;
    // Checked before reading: a corrupt count must not become a huge read.
    if (e.valueOffset + n > this.size) {
      throw new TiffFormatError(
        `"${this.name}" is truncated or corrupt (tag ${e.tag} lists ` +
          `${e.count} values that run past the end of the file).`,
      );
    }
    const bytes = await this.source.read(e.valueOffset, n);
    if (bytes.length < n) {
      throw new TiffFormatError(
        `"${this.name}" is truncated (tag ${e.tag} values run past the end).`,
      );
    }
    return bytes;
  }

  private async numbers(
    ifd: RawIfd,
    tag: number,
  ): Promise<number[] | undefined> {
    const e = ifd.entries.get(tag);
    if (!e) return undefined;
    return this.decodeNumbers(e.type, await this.entryBytes(e), e.count);
  }

  private async number(
    ifd: RawIfd,
    tag: number,
    fallback: number,
  ): Promise<number> {
    const v = await this.numbers(ifd, tag);
    return v && v.length > 0 ? v[0] : fallback;
  }

  private async string(ifd: RawIfd, tag: number): Promise<string | undefined> {
    const e = ifd.entries.get(tag);
    if (!e) return undefined;
    const bytes = await this.entryBytes(e);
    let end = bytes.length;
    while (end > 0 && bytes[end - 1] === 0) end--;
    const body = bytes.subarray(0, end);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch {
      return new TextDecoder("latin1").decode(body);
    }
  }

  // ---------------------------------------------------------------------------
  // Pages
  // ---------------------------------------------------------------------------

  private async resolvePage(
    index: number,
    ifd: RawIfd,
    withDescription: boolean,
  ): Promise<TiffPage> {
    const width = await this.number(ifd, TAG.ImageWidth, 0);
    const height = await this.number(ifd, TAG.ImageLength, 0);
    if (
      !(Number.isInteger(width) && width > 0) ||
      !(Number.isInteger(height) && height > 0)
    ) {
      throw new TiffFormatError(
        `"${this.name}" page ${index} has no image dimensions.`,
      );
    }
    const spp = await this.number(ifd, TAG.SamplesPerPixel, 1);
    if (!(Number.isInteger(spp) && spp > 0)) {
      throw new TiffFormatError(
        `"${this.name}" page ${index} has ${spp} samples per pixel.`,
      );
    }
    const bpsList = (await this.numbers(ifd, TAG.BitsPerSample)) ?? [1];
    const bits = bpsList[0];
    if (bpsList.some((b) => b !== bits)) {
      throw new UnsupportedTiffError(
        "bitsPerSample",
        bpsList.join(","),
        `(mixed per-sample bit depths) in page ${index}`,
      );
    }
    const fmtList = (await this.numbers(ifd, TAG.SampleFormat)) ?? [1];
    const sampleFormat = fmtList[0];
    const compression = await this.number(ifd, TAG.Compression, 1);
    const photometric = await this.number(
      ifd,
      TAG.Photometric,
      spp >= 3 ? 2 : 1,
    );
    const planarConfig = await this.number(ifd, TAG.PlanarConfig, 1);
    const predictor = await this.number(ifd, TAG.Predictor, 1);
    const fillOrder = await this.number(ifd, TAG.FillOrder, 1);
    const tiled = ifd.entries.has(TAG.TileWidth);
    let rowsPerStrip = await this.number(ifd, TAG.RowsPerStrip, height);
    if (!Number.isInteger(rowsPerStrip)) {
      throw new TiffFormatError(
        `"${this.name}" page ${index} has ${rowsPerStrip} rows per strip.`,
      );
    }
    if (rowsPerStrip <= 0 || rowsPerStrip > height) rowsPerStrip = height;
    const tileWidth = tiled ? await this.number(ifd, TAG.TileWidth, 0) : 0;
    const tileLength = tiled ? await this.number(ifd, TAG.TileLength, 0) : 0;
    const offsets =
      (await this.numbers(ifd, tiled ? TAG.TileOffsets : TAG.StripOffsets)) ??
      [];
    // Checked against the file size when the page is read (see dataRanges).
    let byteCounts = await this.numbers(
      ifd,
      tiled ? TAG.TileByteCounts : TAG.StripByteCounts,
    );
    const colormap =
      photometric === 3
        ? Uint16Array.from((await this.numbers(ifd, TAG.ColorMap)) ?? [])
        : null;
    const extraSamples = (await this.numbers(ifd, TAG.ExtraSamples)) ?? [];
    const description = withDescription
      ? await this.string(ifd, TAG.ImageDescription)
      : undefined;

    // Validate what the decoder supports; anything else fails loudly.
    if (![1, 5, 8, 32946, 32773].includes(compression)) {
      throw new UnsupportedTiffError(
        "compression",
        compression,
        `in page ${index} of "${this.name}"`,
      );
    }
    if (![0, 1, 2, 3].includes(photometric)) {
      const names: Record<number, string> = {
        4: "transparency mask",
        5: "CMYK/separated",
        6: "YCbCr",
        8: "CIELab",
        9: "ICCLab",
        10: "ITULab",
        32803: "CFA (raw Bayer)",
        32844: "LogL",
        32845: "LogLuv",
        34892: "LinearRaw",
      };
      throw new UnsupportedTiffError(
        "photometric",
        names[photometric]
          ? `${names[photometric]} (${photometric})`
          : photometric,
        `in page ${index} of "${this.name}"`,
      );
    }
    if (fillOrder === 2) {
      throw new UnsupportedTiffError(
        "fillOrder",
        2,
        `(bit-reversed bytes) in page ${index} of "${this.name}"`,
      );
    }
    if (bits % 8 !== 0) {
      throw new UnsupportedTiffError(
        "bitsPerSample",
        bits,
        `in page ${index} of "${this.name}"`,
      );
    }
    const stored = storedDtypeOf(sampleFormat, bits, index);
    if (photometric === 3 && stored !== "uint8" && stored !== "uint16") {
      throw new UnsupportedTiffError(
        "bitsPerSample",
        bits,
        `(palette images must be 8- or 16-bit) in page ${index}`,
      );
    }
    const paletteSize = 3 * 2 ** bits;
    if (colormap && colormap.length < paletteSize) {
      throw new TiffFormatError(
        `"${this.name}" page ${index} is a palette image, but ` +
          (colormap.length === 0
            ? "it has no ColorMap."
            : `its ColorMap has ${colormap.length} of ${paletteSize} values.`),
      );
    }
    if (photometric === 2 && spp < 3) {
      throw new UnsupportedTiffError(
        "layout",
        `RGB with ${spp} sample(s)`,
        `in page ${index}`,
      );
    }
    if (![1, 2, 3].includes(predictor)) {
      throw new UnsupportedTiffError(
        "layout",
        `predictor ${predictor}`,
        `in page ${index}`,
      );
    }
    if (
      tiled &&
      !(
        Number.isInteger(tileWidth) &&
        tileWidth > 0 &&
        Number.isInteger(tileLength) &&
        tileLength > 0
      )
    ) {
      throw new TiffFormatError(`"${this.name}" page ${index} has bad tiles.`);
    }
    if (!byteCounts) {
      // Some writers omit StripByteCounts for uncompressed data.
      if (compression !== 1) {
        throw new TiffFormatError(
          `"${this.name}" page ${index} has no strip/tile byte counts.`,
        );
      }
      const perPixel = (planarConfig === 2 ? 1 : spp) * (bits / 8);
      byteCounts = offsets.map((_, i) => {
        if (tiled) return tileWidth * tileLength * perPixel;
        const strip = i % Math.ceil(height / rowsPerStrip);
        const rows = Math.min(rowsPerStrip, height - strip * rowsPerStrip);
        return rows * width * perPixel;
      });
    }
    // Sanity-check the sizes before anything allocates pixel buffers.
    const decodedPer = stored === "float16" ? 4 : bits / 8;
    const pageBytes = width * height * Math.max(4, spp * decodedPer);
    const chunkBytes = tiled
      ? tileWidth * tileLength * (planarConfig === 2 ? 1 : spp) * decodedPer
      : 0;
    if (pageBytes > MAX_PAGE_BYTES || chunkBytes > MAX_PAGE_BYTES) {
      throw new TiffFormatError(
        `"${this.name}" page ${index} is ${width} x ${height} with ${spp} ` +
          `sample(s) of ${bits} bits${tiled ? ` (tiles ${tileWidth} x ${tileLength})` : ""}: ` +
          `over the reader's limit of ${MAX_PAGE_BYTES} bytes per decoded ` +
          "page or tile (corrupt file?).",
      );
    }
    if (compression === 1 && width * height * spp * (bits / 8) > this.size) {
      throw new TiffFormatError(
        `"${this.name}" page ${index} is ${width} x ${height} with ${spp} ` +
          `uncompressed sample(s) of ${bits} bits, more data than the whole ` +
          `file holds (${this.size} bytes): the file is corrupt.`,
      );
    }
    return {
      index,
      width,
      height,
      samplesPerPixel: spp,
      bitsPerSample: bits,
      sampleFormat,
      compression,
      photometric,
      planarConfig,
      predictor,
      rowsPerStrip,
      tiled,
      tileWidth,
      tileLength,
      offsets,
      byteCounts,
      colormap,
      extraSamples,
      dtype: stored === "float16" ? "float32" : stored,
      description,
    };
  }

  /**
   * Resolve page `index` (tags only, no pixel data). `null` past the last
   * page.
   *
   * @param withDescription Also read the ImageDescription (tag 270).
   */
  async page(index: number, withDescription = false): Promise<TiffPage | null> {
    if (index < 0) return null;
    const cached = this.pageCache.get(index);
    if (cached && (!withDescription || this.descRead.has(index))) {
      return cached;
    }
    if (this.virtual && index > 0) {
      if (index >= this.virtual.count) return null;
      const p0 = (await this.page(0))!;
      const shift = index * this.virtual.pageBytes;
      const page: TiffPage = {
        ...p0,
        index,
        offsets: p0.offsets.map((o) => o + shift),
        description: undefined,
      };
      return this.cachePage(page);
    }
    const offset = await this.ifdOffset(index);
    if (offset === null) return null;
    const ifd = await this.parseIfd(offset);
    if (this.predicted) {
      const want =
        index === this.predicted.count - 1
          ? 0
          : this.predicted.base + (index + 1) * this.predicted.stride;
      if (ifd.entries.size !== this.predicted.entryCount || ifd.next !== want) {
        // The file is not evenly spaced after all: walk it properly.
        this.dropPrediction();
        return this.page(index, withDescription);
      }
    }
    if (index === 0) this.noteSignature(0, ifd);
    const page = await this.resolvePage(index, ifd, withDescription);
    if (withDescription) this.descRead.add(index);
    return this.cachePage(page);
  }

  private cachePage(page: TiffPage): TiffPage {
    // Page 0 stays cached (series metadata and computed pages derive from it).
    this.pageCache.delete(page.index);
    this.pageCache.set(page.index, page);
    if (this.pageCache.size > 256) {
      for (const key of this.pageCache.keys()) {
        if (key !== 0) {
          this.pageCache.delete(key);
          break;
        }
      }
    }
    return page;
  }

  /**
   * Decode page `index` to chunky (HWS) samples in native units. Planar data
   * is interleaved; palette indices and MinIsWhite values are returned as
   * stored. `null` past the last page or when `signal` aborts.
   */
  async readPage(
    index: number,
    signal?: AbortSignal,
  ): Promise<DecodedPage | null> {
    const page = await this.page(index);
    if (!page || signal?.aborted) return null;
    return this.decodePage(page, signal);
  }

  /** Decode a resolved page (see {@link readPage}). */
  async decodePage(
    page: TiffPage,
    signal?: AbortSignal,
  ): Promise<DecodedPage | null> {
    const W = page.width;
    const H = page.height;
    const S = page.samplesPerPixel;
    const stored = storedDtypeOf(page.sampleFormat, page.bitsPerSample, 0);
    const bytesPer = bytesPerStored(stored);
    const planes = page.planarConfig === 2 ? S : 1;
    const spc = page.planarConfig === 2 ? 1 : S;
    const chunkW = page.tiled ? page.tileWidth : W;
    const chunkH = page.tiled ? page.tileLength : page.rowsPerStrip;
    const across = page.tiled ? Math.ceil(W / chunkW) : 1;
    const down = Math.ceil(H / chunkH);
    const perPlane = across * down;
    const total = perPlane * planes;
    if (page.offsets.length < total || page.byteCounts.length < total) {
      throw new TiffFormatError(
        `"${this.name}" page ${page.index} lists ${page.offsets.length} ` +
          `strips/tiles; ${total} expected.`,
      );
    }
    // Refuse strips/tiles that cannot hold the pixels they claim before
    // reading them or allocating those pixels.
    const fullChunk = chunkH * chunkW * spc * bytesPer;
    const counts = this.dataRanges(page, total, fullChunk, (ci) => {
      const row = Math.floor((ci % perPlane) / across);
      const rows = page.tiled ? chunkH : Math.min(chunkH, H - row * chunkH);
      return rows * chunkW * spc * bytesPer;
    });
    const chunks = await this.readChunks(page, counts, signal);
    if (!chunks) return null;

    const out = allocPixels(page.dtype, W * H * S);
    for (let p = 0; p < planes; p++) {
      for (let j = 0; j < perPlane; j++) {
        const ci = p * perPlane + j;
        const cy = Math.floor(j / across);
        const cx = j % across;
        const y0 = cy * chunkH;
        const x0 = cx * chunkW;
        const rows = page.tiled ? chunkH : Math.min(chunkH, H - y0);
        const cols = chunkW;
        const n = rows * cols * spc;
        const expected = n * bytesPer;
        const src = chunks[ci];
        // A strip/tile without data ("sparse") is zeros, as `out` already is.
        if (src.length === 0) continue;
        const raw = decompress(page.compression, src, expected, fullChunk);
        let vals: PixelTypedArray | Uint16Array;
        if (page.predictor === 3) {
          if (page.sampleFormat !== 3) {
            throw new UnsupportedTiffError(
              "layout",
              "predictor 3 on integer samples",
              `in page ${page.index}`,
            );
          }
          const be = undoFloatPredictor(
            raw === src ? raw.slice() : raw,
            rows,
            cols,
            spc,
            bytesPer,
          );
          vals = bytesToTyped(be, stored, false, n);
        } else {
          vals = bytesToTyped(raw, stored, this.littleEndian, n);
          if (page.predictor === 2) {
            undoHorizontalPredictor(unsignedView(vals), rows, cols, spc);
          }
        }
        if (stored === "float16") vals = halfToFloat(vals as Uint16Array);
        // Copy the chunk's valid region into the page.
        const xCount = Math.min(cols, W - x0);
        for (let r = 0; r < rows; r++) {
          const y = y0 + r;
          if (y >= H) break;
          if (planes === 1) {
            const s0 = r * cols * S;
            out.set(
              (vals as PixelTypedArray).subarray(s0, s0 + xCount * S) as never,
              (y * W + x0) * S,
            );
          } else {
            const rowBase = r * cols;
            const dstBase = (y * W + x0) * S + p;
            for (let x = 0; x < xCount; x++) {
              out[dstBase + x * S] = vals[rowBase + x];
            }
          }
        }
      }
    }
    return { data: out, width: W, height: H, samples: S, dtype: page.dtype };
  }

  /**
   * Bytes to read for each of a page's `total` strips/tiles (0 for one stored
   * without data), after checking that they lie inside the file and can hold
   * the `expected(i)` bytes of pixels they should.
   *
   * @param fullChunk Pixel bytes of a whole strip/tile (the last strip of a
   *   page may be shorter, but hold a whole one).
   */
  private dataRanges(
    page: TiffPage,
    total: number,
    fullChunk: number,
    expected: (i: number) => number,
  ): number[] {
    const counts: number[] = new Array(total);
    for (let i = 0; i < total; i++) {
      let count = page.byteCounts[i];
      const at = page.offsets[i];
      const want = expected(i);
      if (count === 0) {
        counts[i] = 0;
        continue;
      }
      // Never read more than the pixels need, whatever the count says. No
      // codec takes twice the bytes it decodes to, give or take a header.
      count = Math.min(
        count,
        page.compression === 1 ? want : 2 * fullChunk + 65536,
      );
      if (!(count > 0 && at >= 0 && at + count <= this.size)) {
        throw new TiffFormatError(
          `"${this.name}" is truncated or corrupt: page ${page.index}'s ` +
            `pixels (${count} bytes at ${at}) run past the end of the file ` +
            `(${this.size} bytes).`,
        );
      }
      if (
        page.compression !== 1 &&
        want > maxDecodedBytes(page.compression, count)
      ) {
        throw new TiffFormatError(
          `"${this.name}" page ${page.index}: strip or tile ${i} has ` +
            `${count} compressed bytes, too few for the ${want} bytes of ` +
            "pixels it should hold: the file is corrupt or truncated.",
        );
      }
      counts[i] = count;
    }
    return counts;
  }

  /** Read the stored bytes of every strip/tile, merging adjacent ones. */
  private async readChunks(
    page: TiffPage,
    counts: number[],
    signal?: AbortSignal,
  ): Promise<Uint8Array[] | null> {
    const total = counts.length;
    const order = Array.from({ length: total }, (_, i) => i).sort(
      (a, b) => page.offsets[a] - page.offsets[b],
    );
    const out: Uint8Array[] = new Array(total);
    const MAX_SPAN = 64 * 1024 * 1024;
    let i = 0;
    while (i < order.length) {
      if (signal?.aborted) return null;
      const startIdx = order[i];
      const start = page.offsets[startIdx];
      let end = start + counts[startIdx];
      let j = i + 1;
      while (j < order.length) {
        const k = order[j];
        const o = page.offsets[k];
        const e = o + counts[k];
        if (o > end || e - start > MAX_SPAN) break;
        end = Math.max(end, e);
        j++;
      }
      const span =
        end > start ? await this.source.read(start, end - start) : null;
      if (span && span.length < end - start) {
        throw new TiffFormatError(
          `"${this.name}" is truncated: page ${page.index}'s pixels end ` +
            `after ${span.length} of ${end - start} bytes at ${start}.`,
        );
      }
      for (let m = i; m < j; m++) {
        const k = order[m];
        const count = counts[k];
        if (!span || count === 0) {
          out[k] = new Uint8Array(0);
          continue;
        }
        const rel = page.offsets[k] - start;
        out[k] = span.subarray(rel, Math.min(span.length, rel + count));
      }
      i = j;
    }
    return out;
  }
}

/** True when `bytes` start with a TIFF or BigTIFF header (either order). */
export function isTiffBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const le = bytes[0] === 0x49 && bytes[1] === 0x49;
  const be = bytes[0] === 0x4d && bytes[1] === 0x4d;
  if (le) return (bytes[2] === 42 || bytes[2] === 43) && bytes[3] === 0;
  if (be) return bytes[2] === 0 && (bytes[3] === 42 || bytes[3] === 43);
  return false;
}
