/**
 * Supply the C symbol the LZF plugin needs and h5wasm doesn't export.
 *
 * The LZF plugin (h5wasm-plugins) imports `__errno_location`, which no h5wasm
 * build exports (checked: 0.10.2 and 0.11.1, node/esm/iife). It is called when
 * LZF decompression fails, so a failed read threw from inside HDF5 instead of
 * returning an error, and the unwinding leaked the module's stack.
 *
 * Emscripten loads a side module's `NEEDED` libraries (dylink.0) first, into
 * the same symbol scope. So the plugin is given a `NEEDED` entry naming a tiny
 * companion side module, built here, that exports `__errno_location` (a
 * pointer to its own 4 bytes). This works with both h5wasm versions.
 *
 * It doesn't make every LZF column readable on 0.10: variable-length columns
 * (strings) need h5wasm 0.11, whose HDF5 gives the filter a large enough
 * buffer. On 0.10 those reads fail with a clean error.
 */

/** File name of the companion module. Not `lib*.so`, so HDF5's plugin scan skips it. */
export const ERRNO_MODULE_FILE = "sleap-io-errno.wasm";

const enc = new TextEncoder();

/** `\0asm`, version 1. */
const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

function leb(n: number): number[] {
  const out: number[] = [];
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n) byte |= 0x80;
    out.push(byte);
  } while (n);
  return out;
}

function name(s: string): number[] {
  const bytes = Array.from(enc.encode(s));
  return [...leb(bytes.length), ...bytes];
}

function section(id: number, payload: number[]): number[] {
  return [id, ...leb(payload.length), ...payload];
}

/**
 * The companion side module: `int *__errno_location(void)` returning
 * `__memory_base`, where the loader reserves its 4 bytes of memory.
 */
export function errnoModuleBytes(): Uint8Array {
  const i32 = 0x7f;
  return new Uint8Array([
    ...WASM_HEADER,
    // dylink.0: memory size 4, alignment 2^2, no table.
    ...section(0, [...name("dylink.0"), 1, 4, 4, 2, 0, 0]),
    // type 0: () -> i32
    ...section(1, [1, 0x60, 0, 1, i32]),
    // import env.__memory_base (immutable i32 global)
    ...section(2, [1, ...name("env"), ...name("__memory_base"), 3, i32, 0]),
    ...section(3, [1, 0]),
    ...section(7, [1, ...name("__errno_location"), 0, 0]),
    // global.get 0; end
    ...section(10, [1, 4, 0, 0x23, 0, 0x0b]),
  ]);
}

/**
 * `plugin` (a side module) with `neededPath` added to the `NEEDED` list of its
 * dylink.0 section, so the loader loads that module first.
 */
export function withNeededLibrary(
  plugin: Uint8Array,
  neededPath: string,
): Uint8Array {
  let at = 8;
  const readLeb = (): number => {
    let value = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = plugin[at++];
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    return value;
  };
  if (plugin[at++] !== 0) throw new Error("plugin has no dylink.0 section");
  const size = readLeb();
  const start = at;
  const end = start + size;
  const sectionName = new TextDecoder().decode(
    plugin.subarray(at + 1, at + 1 + plugin[at]),
  );
  if (sectionName !== "dylink.0") throw new Error("plugin has no dylink.0");
  at += 1 + plugin[at];
  const subsections: number[] = [];
  let inserted = false;
  while (at < end) {
    const type = plugin[at++];
    const len = readLeb();
    const body = Array.from(plugin.subarray(at, at + len));
    at += len;
    if (type === 2) throw new Error("plugin already lists needed libraries");
    subsections.push(type, ...leb(len), ...body);
    if (type === 1 && !inserted) {
      const needed = [1, ...name(neededPath)];
      subsections.push(2, ...leb(needed.length), ...needed);
      inserted = true;
    }
  }
  if (!inserted) throw new Error("plugin has no memory info");
  const payload = [
    ...Array.from(plugin.subarray(start, start + 1 + plugin[start])),
    ...subsections,
  ];
  const head = [...Array.from(plugin.subarray(0, 8)), ...section(0, payload)];
  const out = new Uint8Array(head.length + plugin.length - end);
  out.set(head);
  out.set(plugin.subarray(end), head.length);
  return out;
}

/** Bytes as base64 (for the worker code string). */
export function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 1) {
    text += String.fromCharCode(bytes[i]);
  }
  return btoa(text);
}
