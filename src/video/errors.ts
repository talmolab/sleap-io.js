// src/video/errors.ts
//
// Typed, catchable errors raised when a video source cannot be decoded. Lives in
// its own module (re-exported by `factory.ts`) so backends can extend these
// without importing the factory (which imports every backend).

/**
 * Thrown when a video file's container/codec cannot be decoded by any available
 * web backend (e.g. `.mpeg`, `.mpg`). This is a clean, catchable signal so
 * callers can show an actionable "unsupported format" message instead of
 * letting a backend fail opaquely mid-decode. Transcode to MP4 (H.264) first.
 */
export class UnsupportedVideoFormatError extends Error {
  /** The offending file extension (without the leading dot), e.g. `"mpg"`. */
  readonly extension: string;

  /**
   * @param extension The offending extension, without the dot.
   * @param message Optional message replacing the default transcode advice
   *   (used by subclasses such as {@link UnsupportedTiffError}).
   */
  constructor(extension: string, message?: string) {
    super(
      message ??
        `Unsupported video format ".${extension}". MPEG program streams ` +
          `cannot be decoded in the browser or desktop app. Transcode to MP4 (H.264) ` +
          `first, e.g. \`ffmpeg -i input.${extension} -c:v libx264 output.mp4\`.`,
    );
    this.name = "UnsupportedVideoFormatError";
    this.extension = extension;
    // Restore the prototype chain so `instanceof` holds even under older
    // transpile targets (matches MergeError/SkeletonMismatchError convention).
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Which part of a TIFF file the reader cannot decode. */
export type UnsupportedTiffFeature =
  | "compression"
  | "photometric"
  | "bitsPerSample"
  | "sampleFormat"
  | "fillOrder"
  | "layout";

/** Human-readable names of TIFF compression codes, for error messages. */
const COMPRESSION_NAMES: Record<number, string> = {
  2: "CCITT RLE",
  3: "CCITT Group 3 fax",
  4: "CCITT Group 4 fax",
  6: "old-style JPEG",
  7: "JPEG",
  9: "JBIG",
  10: "JBIG",
  34661: "JBIG",
  32809: "ThunderScan",
  32895: "IT8 CT",
  32896: "IT8 LW",
  32897: "IT8 MP",
  32898: "IT8 BL",
  32908: "PixarFilm",
  32909: "PixarLog",
  32947: "DCS",
  34676: "SGILog",
  34677: "SGILog24",
  34712: "JPEG 2000",
  34887: "LERC",
  34925: "LZMA",
  34933: "PNG",
  34934: "JPEG XR",
  50000: "Zstandard",
  50001: "WebP",
  50002: "JPEG XL",
  52546: "JPEG XL",
};

/** Name of a TIFF compression code (`"JPEG (7)"`), or just the number. */
export function tiffCompressionName(code: number | string): string {
  if (typeof code === "string") return code;
  const name = COMPRESSION_NAMES[code];
  return name ? `${name} (${code})` : String(code);
}

/**
 * Thrown when a TIFF uses a feature the built-in reader does not decode (for
 * example JPEG-in-TIFF or CCITT compression, CMYK/YCbCr color, 12-bit or
 * 1-bit samples). Never returns garbage pixels instead.
 *
 * Extends {@link UnsupportedVideoFormatError} (with `extension` `"tif"`), so
 * code that already catches unsupported formats handles it too. `feature` and
 * `value` say exactly what is unsupported.
 */
export class UnsupportedTiffError extends UnsupportedVideoFormatError {
  /** Which part of the file is unsupported. */
  readonly feature: UnsupportedTiffFeature;
  /** The offending value (e.g. compression code `7`). */
  readonly value: number | string;

  constructor(
    feature: UnsupportedTiffFeature,
    value: number | string,
    detail?: string,
  ) {
    const what =
      feature === "compression"
        ? `compression ${tiffCompressionName(value)}`
        : `${feature} ${value}`;
    super(
      "tif",
      `Unsupported TIFF ${what}${detail ? ` ${detail}` : ""}. sleap-io.js ` +
        "decodes uncompressed, LZW, Deflate/zlib and PackBits TIFFs with " +
        "8/16/32-bit integer or 32/64-bit float samples (grayscale, RGB or " +
        "palette color). Re-save the file in one of those, e.g. in Fiji " +
        "(File > Save As > Tiff...) or with Python: " +
        "`tifffile.imwrite(out, tifffile.imread(src), compression='zlib')`.",
    );
    this.name = "UnsupportedTiffError";
    this.feature = feature;
    this.value = value;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Thrown when a file is not a valid TIFF or its structure is corrupt. */
export class TiffFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TiffFormatError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
