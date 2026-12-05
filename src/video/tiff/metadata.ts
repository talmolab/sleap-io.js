// src/video/tiff/metadata.ts
//
// Parsers for the ImageDescription (tag 270) conventions that describe how the
// pages of a TIFF form an N-d array:
//
//   - tifffile "shaped" JSON: `{"shape": [128, 128, 8]}` (optionally `"axes"`);
//   - ImageJ: `ImageJ=1.x\nimages=N\nchannels=C\nslices=Z\nframes=T\n...`;
//   - OME-XML: `<OME ...><Image><Pixels SizeC= SizeZ= SizeT= DimensionOrder=`.
//
// Pure string parsing; browser- and Node-safe.

/** tifffile "shaped" series description. */
export interface ShapedDescription {
  /** Full array shape, e.g. `[128, 128, 8]`. */
  shape: number[];
  /** tifffile axes string when written (e.g. `"TYX"`), else undefined. */
  axes?: string;
}

/** Parse a tifffile shaped JSON description, or `null`. */
export function parseShapedDescription(
  desc: string | undefined,
): ShapedDescription | null {
  if (!desc) return null;
  const trimmed = desc.trim();
  if (!trimmed.startsWith("{") || !trimmed.includes('"shape"')) return null;
  try {
    const obj = JSON.parse(trimmed.replace(/\0+$/, ""));
    const shape = obj?.shape;
    if (
      !Array.isArray(shape) ||
      shape.length === 0 ||
      !shape.every((v: unknown) => Number.isInteger(v) && (v as number) >= 0)
    ) {
      return null;
    }
    const axes = typeof obj.axes === "string" ? obj.axes : undefined;
    return { shape: shape as number[], axes };
  } catch {
    return null;
  }
}

/** ImageJ hyperstack description. */
export interface ImageJDescription {
  /** Total planes (`images=`), when present. */
  images?: number;
  channels: number;
  slices: number;
  frames: number;
  hyperstack: boolean;
  /** Frames per second, from `fps=` or `finterval=` (seconds). */
  fps?: number;
}

function readKey(desc: string, key: string): string | undefined {
  const m = desc.match(new RegExp(`(?:^|\\n)\\s*${key}\\s*=\\s*([^\\n\\r]*)`));
  return m ? m[1].trim() : undefined;
}

function readPositiveInt(desc: string, key: string): number | undefined {
  const v = readKey(desc, key);
  if (v === undefined) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function readPositiveFloat(desc: string, key: string): number | undefined {
  const v = readKey(desc, key);
  if (v === undefined) return undefined;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Seconds per unit for common time-unit spellings (default seconds). */
function secondsPerUnit(unit: string | undefined): number {
  switch ((unit ?? "s").trim().toLowerCase()) {
    case "ms":
    case "msec":
    case "millisecond":
    case "milliseconds":
      return 1e-3;
    case "us":
    case "µs":
    case "μs":
    case "usec":
    case "microsecond":
    case "microseconds":
      return 1e-6;
    case "ns":
      return 1e-9;
    case "min":
    case "minute":
    case "minutes":
      return 60;
    case "h":
    case "hr":
    case "hour":
    case "hours":
      return 3600;
    default:
      return 1;
  }
}

/** Parse an ImageJ ImageDescription, or `null` if it isn't one. */
export function parseImageJDescription(
  desc: string | undefined,
): ImageJDescription | null {
  if (!desc || !/(^|\n)\s*ImageJ\s*=/.test(desc)) return null;
  const fpsKey = readPositiveFloat(desc, "fps");
  const finterval = readPositiveFloat(desc, "finterval");
  let fps = fpsKey;
  if (fps === undefined && finterval !== undefined) {
    const sec = finterval * secondsPerUnit(readKey(desc, "tunit"));
    if (sec > 0) fps = 1 / sec;
  }
  return {
    images: readPositiveInt(desc, "images"),
    channels: readPositiveInt(desc, "channels") ?? 1,
    slices: readPositiveInt(desc, "slices") ?? 1,
    frames: readPositiveInt(desc, "frames") ?? 1,
    hyperstack: readKey(desc, "hyperstack") === "true",
    fps,
  };
}

/** First `<Image>`'s `<Pixels>` of an OME-XML description. */
export interface OmeDescription {
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  /** Channel count as written (`SizeC`), counting RGB samples. */
  sizeC: number;
  sizeT: number;
  /** `XYZCT`, `XYCZT`, ... (fastest first). */
  dimensionOrder: string;
  /** Samples per pixel of the first channel (3 for RGB), default 1. */
  samplesPerPixel: number;
  /** IFD of the first plane (`<TiffData IFD=...>`), default 0. */
  firstIfd: number;
  /** Frames per second from `TimeIncrement` (+ unit), when present. */
  fps?: number;
  /** Number of `<Image>` elements (series) in the document. */
  imageCount: number;
}

function xmlAttr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`));
  return m ? m[1] : undefined;
}

/** Parse an OME-XML ImageDescription, or `null` if it isn't one. */
export function parseOmeDescription(
  desc: string | undefined,
): OmeDescription | null {
  if (!desc || !/<\s*(\w+:)?OME[\s>]/.test(desc)) return null;
  const imageCount = (desc.match(/<\s*(\w+:)?Image[\s>]/g) ?? []).length;
  const pixelsMatch = desc.match(/<\s*(\w+:)?Pixels\b[^>]*>/);
  if (!pixelsMatch) return null;
  const pixels = pixelsMatch[0];
  const int = (name: string, fallback: number): number => {
    const v = xmlAttr(pixels, name);
    const n = v === undefined ? NaN : Number.parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  // Elements following this <Pixels> up to its end tag.
  const pixelsStart = pixelsMatch.index ?? 0;
  const pixelsEndIdx = desc.indexOf("Pixels>", pixelsStart + pixels.length);
  const body = desc.slice(
    pixelsStart,
    pixelsEndIdx > 0 ? pixelsEndIdx : undefined,
  );
  const channel = body.match(/<\s*(\w+:)?Channel\b[^>]*>/);
  const spp = channel ? xmlAttr(channel[0], "SamplesPerPixel") : undefined;
  const tiffData = body.match(/<\s*(\w+:)?TiffData\b[^>]*>/);
  const ifdAttr = tiffData ? xmlAttr(tiffData[0], "IFD") : undefined;
  const ti = xmlAttr(pixels, "TimeIncrement");
  let fps: number | undefined;
  if (ti !== undefined) {
    const sec =
      Number.parseFloat(ti) *
      secondsPerUnit(xmlAttr(pixels, "TimeIncrementUnit"));
    if (Number.isFinite(sec) && sec > 0) fps = 1 / sec;
  }
  const order = (xmlAttr(pixels, "DimensionOrder") ?? "XYZCT").toUpperCase();
  return {
    sizeX: int("SizeX", 0),
    sizeY: int("SizeY", 0),
    sizeZ: int("SizeZ", 1),
    sizeC: int("SizeC", 1),
    sizeT: int("SizeT", 1),
    dimensionOrder: /^XY[ZCT]{3}$/.test(order) ? order : "XYZCT",
    samplesPerPixel: spp ? Math.max(1, Number.parseInt(spp, 10) || 1) : 1,
    firstIfd: ifdAttr ? Math.max(0, Number.parseInt(ifdAttr, 10) || 0) : 0,
    fps,
    imageCount: Math.max(1, imageCount),
  };
}
