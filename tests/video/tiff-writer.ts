/**
 * Minimal in-test TIFF writer for the TIFF backend tests (not a test file).
 *
 * Writes classic TIFF or BigTIFF, either byte order, strips or tiles, chunky
 * or planar, uncompressed / Deflate (pako) / PackBits, predictor 2 or 3, any
 * dtype the reader supports, palette/RGB/gray/MinIsWhite photometrics, an
 * optional ImageDescription, and three layouts: IFD after each page's data
 * ("interleaved", like libtiff), all IFDs after all data ("table", like
 * tifffile), or only page 0's IFD with every page's data contiguous
 * ("singleIfd", like ImageJ's large-stack writer).
 *
 * LZW is not written here; LZW decoding is checked against tifffile-written
 * fixtures (tests/data/tiff/gen_codec_fixtures.py).
 */
import { deflate } from "pako";

export type Dtype =
  | "uint8"
  | "int8"
  | "uint16"
  | "int16"
  | "uint32"
  | "int32"
  | "float32"
  | "float64";

export interface PageSpec {
  width: number;
  height: number;
  /** Samples per pixel (default 1). */
  samples?: number;
  dtype: Dtype;
  /** Chunky (row-major H, W, S) sample values. */
  data: ArrayLike<number>;
  /** Default: RGB for 3+ samples, else MinIsBlack. */
  photometric?: number;
  /** 1 (default), 8 (Deflate), 32773 (PackBits), or any code (raw bytes). */
  compression?: number;
  predictor?: 1 | 2 | 3;
  planar?: boolean;
  /** Tile `[width, length]` (multiples of 16). */
  tile?: [number, number];
  rowsPerStrip?: number;
  /** Palette: 3 * 2^bits values (all R, then G, then B). */
  colormap?: number[];
  extraSamples?: number[];
  description?: string;
}

export interface TiffOptions {
  bigTiff?: boolean;
  littleEndian?: boolean;
  layout?: "interleaved" | "table" | "singleIfd";
}

const SIZE: Record<Dtype, number> = {
  uint8: 1,
  int8: 1,
  uint16: 2,
  int16: 2,
  uint32: 4,
  int32: 4,
  float32: 4,
  float64: 8,
};

function sampleFormat(d: Dtype): number {
  if (d.startsWith("float")) return 3;
  if (d.startsWith("int")) return 2;
  return 1;
}

/** Values to bytes in the file's byte order. */
function toBytes(values: number[], d: Dtype, le: boolean): Uint8Array {
  const size = SIZE[d];
  const out = new Uint8Array(values.length * size);
  const dv = new DataView(out.buffer);
  values.forEach((v, i) => {
    const o = i * size;
    switch (d) {
      case "uint8":
        dv.setUint8(o, v);
        break;
      case "int8":
        dv.setInt8(o, v);
        break;
      case "uint16":
        dv.setUint16(o, v, le);
        break;
      case "int16":
        dv.setInt16(o, v, le);
        break;
      case "uint32":
        dv.setUint32(o, v, le);
        break;
      case "int32":
        dv.setInt32(o, v, le);
        break;
      case "float32":
        dv.setFloat32(o, v, le);
        break;
      case "float64":
        dv.setFloat64(o, v, le);
        break;
    }
  });
  return out;
}

/** Simple PackBits encoder (runs of 2+ repeated bytes, else literals). */
export function packBits(src: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < src.length) {
    let j = i + 1;
    while (j < src.length && j - i < 128 && src[j] === src[i]) j++;
    if (j - i >= 2) {
      out.push((1 - (j - i)) & 0xff, src[i]);
      i = j;
      continue;
    }
    const start = i;
    while (
      i < src.length &&
      i - start < 128 &&
      !(i + 1 < src.length && src[i] === src[i + 1])
    ) {
      i++;
    }
    out.push(i - start - 1, ...src.subarray(start, i));
  }
  return Uint8Array.from(out);
}

/** Predictor 2: horizontal differencing on unsigned bit patterns per row. */
function predict2(
  bytes: Uint8Array,
  d: Dtype,
  le: boolean,
  rows: number,
  cols: number,
  stride: number,
): void {
  const size = SIZE[d];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const get = (i: number): number =>
    size === 1
      ? dv.getUint8(i)
      : size === 2
        ? dv.getUint16(i * 2, le)
        : dv.getUint32(i * 4, le);
  const set = (i: number, v: number): void => {
    if (size === 1) dv.setUint8(i, v & 0xff);
    else if (size === 2) dv.setUint16(i * 2, v & 0xffff, le);
    else dv.setUint32(i * 4, v >>> 0, le);
  };
  const rowLen = cols * stride;
  for (let r = 0; r < rows; r++) {
    for (let i = rowLen - 1; i >= stride; i--) {
      const a = r * rowLen + i;
      set(a, get(a) - get(a - stride));
    }
  }
}

/** Predictor 3: byte planes (MSB first) + byte differencing per row. */
function predict3(
  values: number[],
  d: Dtype,
  rows: number,
  cols: number,
  stride: number,
): Uint8Array {
  const size = SIZE[d];
  const wc = cols * stride;
  const rowBytes = wc * size;
  const be = toBytes(values, d, false);
  const out = new Uint8Array(rows * rowBytes);
  for (let r = 0; r < rows; r++) {
    const base = r * rowBytes;
    for (let v = 0; v < wc; v++) {
      for (let b = 0; b < size; b++) {
        out[base + b * wc + v] = be[base + v * size + b];
      }
    }
    for (let i = rowBytes - 1; i >= stride; i--) {
      out[base + i] = (out[base + i] - out[base + i - stride]) & 0xff;
    }
  }
  return out;
}

interface Chunk {
  bytes: Uint8Array;
}

/** Encode a page's strips/tiles. */
function encodeChunks(p: PageSpec, le: boolean): Chunk[] {
  const S = p.samples ?? 1;
  const planes = p.planar ? S : 1;
  const spc = p.planar ? 1 : S;
  const cw = p.tile ? p.tile[0] : p.width;
  const ch = p.tile ? p.tile[1] : (p.rowsPerStrip ?? p.height);
  const across = Math.ceil(p.width / cw);
  const down = Math.ceil(p.height / ch);
  const chunks: Chunk[] = [];
  for (let plane = 0; plane < planes; plane++) {
    for (let ty = 0; ty < down; ty++) {
      for (let tx = 0; tx < across; tx++) {
        const rows = p.tile ? ch : Math.min(ch, p.height - ty * ch);
        const values: number[] = [];
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cw; c++) {
            const y = ty * ch + r;
            const x = tx * cw + c;
            for (let s = 0; s < spc; s++) {
              const sample = p.planar ? plane : s;
              values.push(
                y < p.height && x < p.width
                  ? Number(p.data[(y * p.width + x) * S + sample])
                  : 0,
              );
            }
          }
        }
        let bytes: Uint8Array;
        if (p.predictor === 3) {
          bytes = predict3(values, p.dtype, rows, cw, spc);
        } else {
          bytes = toBytes(values, p.dtype, le);
          if (p.predictor === 2) predict2(bytes, p.dtype, le, rows, cw, spc);
        }
        const comp = p.compression ?? 1;
        if (comp === 8) bytes = deflate(bytes);
        else if (comp === 32773) bytes = packBits(bytes);
        chunks.push({ bytes });
      }
    }
  }
  return chunks;
}

interface Entry {
  tag: number;
  type: number; // 2 ASCII, 3 SHORT, 4 LONG, 16 LONG8
  values: number[] | Uint8Array;
}

const TYPE_BYTES: Record<number, number> = { 2: 1, 3: 2, 4: 4, 16: 8 };

class Buf {
  bytes = new Uint8Array(1 << 16);
  len = 0;
  constructor(readonly le: boolean) {}
  ensure(n: number): void {
    if (this.len + n <= this.bytes.length) return;
    let cap = this.bytes.length;
    while (cap < this.len + n) cap *= 2;
    const b = new Uint8Array(cap);
    b.set(this.bytes.subarray(0, this.len));
    this.bytes = b;
  }
  put(b: Uint8Array): number {
    this.ensure(b.length);
    const at = this.len;
    this.bytes.set(b, at);
    this.len += b.length;
    return at;
  }
  pad(): void {
    if (this.len % 2) this.put(new Uint8Array(1));
  }
  setUint(at: number, size: number, v: number): void {
    const dv = new DataView(this.bytes.buffer);
    if (size === 2) dv.setUint16(at, v, this.le);
    else if (size === 4) dv.setUint32(at, v, this.le);
    else dv.setBigUint64(at, BigInt(v), this.le);
  }
}

function encodeValues(
  e: Entry,
  le: boolean,
): { bytes: Uint8Array; count: number } {
  if (e.values instanceof Uint8Array) {
    return { bytes: e.values, count: e.values.length };
  }
  const size = TYPE_BYTES[e.type];
  const out = new Uint8Array(e.values.length * size);
  const dv = new DataView(out.buffer);
  e.values.forEach((v, i) => {
    if (size === 2) dv.setUint16(i * 2, v, le);
    else if (size === 4) dv.setUint32(i * 4, v, le);
    else dv.setBigUint64(i * 8, BigInt(v), le);
  });
  return { bytes: out, count: e.values.length };
}

/** Write one IFD at the end of `buf`; returns its offset and next-slot. */
function writeIfd(
  buf: Buf,
  entries: Entry[],
  big: boolean,
): { offset: number; nextSlot: number } {
  entries.sort((a, b) => a.tag - b.tag);
  const fieldSize = big ? 8 : 4;
  const entrySize = big ? 20 : 12;
  const countSize = big ? 8 : 2;
  const encoded = entries.map((e) => encodeValues(e, buf.le));
  // Out-of-line values first, then the IFD itself.
  const valueOffsets = encoded.map((enc) => {
    if (enc.bytes.length <= fieldSize) return -1;
    buf.pad();
    return buf.put(enc.bytes);
  });
  buf.pad();
  const total = countSize + entries.length * entrySize + fieldSize;
  const offset = buf.put(new Uint8Array(total));
  buf.setUint(offset, countSize, entries.length);
  entries.forEach((e, i) => {
    const p = offset + countSize + i * entrySize;
    buf.setUint(p, 2, e.tag);
    buf.setUint(p + 2, 2, e.type);
    buf.setUint(p + 4, big ? 8 : 4, encoded[i].count);
    const vp = p + (big ? 12 : 8);
    if (valueOffsets[i] < 0) buf.bytes.set(encoded[i].bytes, vp);
    else buf.setUint(vp, fieldSize, valueOffsets[i]);
  });
  return { offset, nextSlot: offset + total - fieldSize };
}

function pageEntries(
  p: PageSpec,
  offsets: number[],
  counts: number[],
  big: boolean,
): Entry[] {
  const S = p.samples ?? 1;
  const bits = SIZE[p.dtype] * 8;
  const offType = big ? 16 : 4;
  const entries: Entry[] = [
    { tag: 256, type: 4, values: [p.width] },
    { tag: 257, type: 4, values: [p.height] },
    { tag: 258, type: 3, values: new Array(S).fill(bits) },
    { tag: 259, type: 3, values: [p.compression ?? 1] },
    {
      tag: 262,
      type: 3,
      values: [p.photometric ?? (S >= 3 ? 2 : 1)],
    },
    { tag: 277, type: 3, values: [S] },
    { tag: 284, type: 3, values: [p.planar ? 2 : 1] },
    { tag: 339, type: 3, values: new Array(S).fill(sampleFormat(p.dtype)) },
  ];
  if (p.tile) {
    entries.push({ tag: 322, type: 3, values: [p.tile[0]] });
    entries.push({ tag: 323, type: 3, values: [p.tile[1]] });
    entries.push({ tag: 324, type: offType, values: offsets });
    entries.push({ tag: 325, type: offType, values: counts });
  } else {
    entries.push({ tag: 273, type: offType, values: offsets });
    entries.push({
      tag: 278,
      type: 4,
      values: [p.rowsPerStrip ?? p.height],
    });
    entries.push({ tag: 279, type: offType, values: counts });
  }
  if (p.predictor && p.predictor !== 1) {
    entries.push({ tag: 317, type: 3, values: [p.predictor] });
  }
  if (p.colormap) entries.push({ tag: 320, type: 3, values: p.colormap });
  if (p.extraSamples) {
    entries.push({ tag: 338, type: 3, values: p.extraSamples });
  }
  if (p.description !== undefined) {
    const text = new TextEncoder().encode(`${p.description}\0`);
    entries.push({ tag: 270, type: 2, values: text });
  }
  return entries;
}

/** Build a TIFF file from page specs. */
export function makeTiff(
  pages: PageSpec[],
  opts: TiffOptions = {},
): Uint8Array {
  const le = opts.littleEndian ?? true;
  const big = opts.bigTiff ?? false;
  const layout = opts.layout ?? "interleaved";
  const buf = new Buf(le);
  // Header.
  if (big) {
    buf.put(new Uint8Array(16));
    buf.bytes.set(le ? [0x49, 0x49] : [0x4d, 0x4d], 0);
    buf.setUint(2, 2, 43);
    buf.setUint(4, 2, 8);
  } else {
    buf.put(new Uint8Array(8));
    buf.bytes.set(le ? [0x49, 0x49] : [0x4d, 0x4d], 0);
    buf.setUint(2, 2, 42);
  }
  const firstSlot = big ? 8 : 4;
  const fieldSize = big ? 8 : 4;
  let prevSlot = firstSlot;
  const link = (offset: number): void => {
    buf.setUint(prevSlot, fieldSize, offset);
  };
  const encodedPages = pages.map((p) => encodeChunks(p, le));
  const placed: { offsets: number[]; counts: number[] }[] = [];

  for (let i = 0; i < pages.length; i++) {
    if (layout !== "singleIfd") buf.pad();
    const offsets: number[] = [];
    const counts: number[] = [];
    for (const c of encodedPages[i]) {
      offsets.push(buf.put(c.bytes));
      counts.push(c.bytes.length);
    }
    placed.push({ offsets, counts });
    if (layout === "interleaved") {
      const { offset, nextSlot } = writeIfd(
        buf,
        pageEntries(pages[i], offsets, counts, big),
        big,
      );
      link(offset);
      prevSlot = nextSlot;
    }
  }
  if (layout === "table" || layout === "singleIfd") {
    const n = layout === "singleIfd" ? 1 : pages.length;
    for (let i = 0; i < n; i++) {
      const { offset, nextSlot } = writeIfd(
        buf,
        pageEntries(pages[i], placed[i].offsets, placed[i].counts, big),
        big,
      );
      link(offset);
      prevSlot = nextSlot;
    }
  }
  return buf.bytes.slice(0, buf.len);
}

/** A RangeSource over bytes that counts what is read. */
export function countingRangeSource(bytes: Uint8Array): {
  size: number;
  readRange: (offset: number, length: number) => Promise<Uint8Array>;
  reads: number;
  bytesRead: number;
} {
  const src = {
    size: bytes.length,
    reads: 0,
    bytesRead: 0,
    readRange: async (offset: number, length: number) => {
      const out = bytes.slice(offset, Math.min(bytes.length, offset + length));
      src.reads += 1;
      src.bytesRead += out.length;
      return out;
    },
  };
  return src;
}

/** `n` values from `f(i)`. */
export function fill(n: number, f: (i: number) => number): number[] {
  return Array.from({ length: n }, (_, i) => f(i));
}
