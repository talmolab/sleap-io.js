/**
 * LZF decompression for the lite (jsfive) reader, which has no HDF5 plugins.
 * Decodes the chunks of HDF5 filter 32000 as h5py's LZF filter writes them:
 * the raw LibLZF format, with the chunk's uncompressed size in `cd_values[2]`.
 */

/** Thrown when an LZF chunk does not decode. */
export class LzfDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LzfDecodeError";
  }
}

/**
 * Decompress one LZF block. `size` is the expected output size (a hint: the
 * buffer grows if the data is longer).
 */
export function lzfDecompress(input: Uint8Array, size: number): Uint8Array {
  let out = new Uint8Array(Math.max(size, 1));
  let op = 0;
  let ip = 0;
  const need = (n: number) => {
    if (op + n <= out.length) return;
    const grown = new Uint8Array(Math.max(out.length * 2, op + n));
    grown.set(out);
    out = grown;
  };
  while (ip < input.length) {
    const ctrl = input[ip++];
    if (ctrl < 32) {
      // A run of ctrl + 1 literal bytes.
      const n = ctrl + 1;
      if (ip + n > input.length) throw new LzfDecodeError("truncated literal");
      need(n);
      out.set(input.subarray(ip, ip + n), op);
      ip += n;
      op += n;
    } else {
      // A back reference: length (ctrl >> 5) + 2, offset from the low bits.
      let len = ctrl >> 5;
      if (len === 7) {
        if (ip >= input.length) throw new LzfDecodeError("truncated length");
        len += input[ip++];
      }
      if (ip >= input.length) throw new LzfDecodeError("truncated reference");
      let ref = op - ((ctrl & 0x1f) << 8) - 1 - input[ip++];
      if (ref < 0) throw new LzfDecodeError("reference before the start");
      len += 2;
      need(len);
      // Byte by byte: the reference may overlap the output.
      for (let i = 0; i < len; i += 1) out[op++] = out[ref++];
    }
  }
  return out.subarray(0, op);
}

/**
 * jsfive filter function for LZF (`Filters.set(32000, lzfFilter)`): chunk
 * bytes in, decompressed bytes out.
 */
export function lzfFilter(
  buf: ArrayBuffer,
  _itemsize: number,
  clientData?: ArrayLike<number>,
): ArrayBuffer {
  const expected = Number(clientData?.[2] ?? 0);
  const out = lzfDecompress(
    new Uint8Array(buf),
    expected || buf.byteLength * 4,
  );
  // A chunk decodes to at least its stated size (more for variable-length
  // data, whose stated size is too small); less means it is damaged.
  if (out.length < expected) {
    throw new LzfDecodeError(
      `chunk decoded to ${out.length} of ${expected} bytes`,
    );
  }
  return out.slice().buffer;
}
