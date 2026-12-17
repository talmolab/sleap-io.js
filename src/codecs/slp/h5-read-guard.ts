/**
 * Set up an h5wasm module for reading SLP files: failed reads throw, and LZF
 * compressed datasets can be read.
 *
 * h5wasm ignores the status of its low-level reads, so a dataset it can't read
 * (a compression filter this build lacks, a damaged chunk, a failed remote
 * read) comes back as whatever was in the wasm heap. {@link guardH5Reads}
 * wraps the two read calls once per module so a failed read throws
 * {@link SlpReadError} instead. h5wasm's own `.value`/`.slice()` and our direct
 * reads (`h5-compound.ts`, `embedded-frame.ts`) all go through them.
 *
 * Python sleap-io can save tables with `compression="lzf"`, a filter that
 * ships with h5py, not with HDF5. The LZF plugin of h5wasm-plugins is embedded
 * (`lzf-plugin.generated.ts`) and registered once per module. The streaming
 * worker has its own copy of this code in `h5-worker.ts` (keep in lockstep).
 *
 * Browser-safe: no Node imports. The Node provider (`h5-node.ts`) writes the
 * plugin to a real directory instead, since h5wasm/node reads the host
 * filesystem.
 */

import {
  BUILTIN_HDF5_FILTERS,
  hdfFilterName,
  SlpReadError,
  type HdfFilterInfo,
} from "./format-check.js";
import { LZF_PLUGIN_BASE64 } from "./lzf-plugin.generated.js";
import {
  ERRNO_MODULE_FILE,
  errnoModuleBytes,
  withNeededLibrary,
} from "./h5-plugin-link.js";

/** HDF5 filter id of LZF. */
export const LZF_FILTER_ID = 32000;

/** HDF5 datatype class of variable-length sequences. */
const H5T_VLEN = 9;

/** File name of the LZF plugin in a plugin directory. */
export const LZF_PLUGIN_FILE = "libH5Zlzf.so";

/** In-memory plugin directory used by the browser and worker builds. */
export const MEMFS_PLUGIN_DIR = "/sleap-io-h5plugins";

/** The low-level h5wasm calls used here. */
interface GuardModule {
  get_dataset_data: (...args: any[]) => number;
  get_attribute_data?: (...args: any[]) => number;
  get_dataset_filters?: (
    fileId: unknown,
    path: string,
  ) => Array<{ id: number; name?: string }>;
  get_dataset_metadata?: (
    fileId: unknown,
    path: string,
  ) => { size?: number; total_size?: number };
  get_attribute_metadata?: (
    fileId: unknown,
    path: string,
    name: string,
  ) => { size?: number; total_size?: number };
  HEAPU8?: Uint8Array;
}

interface PluginModule {
  FS?: {
    mkdirTree?: (path: string) => void;
    writeFile: (path: string, data: Uint8Array) => void;
    createPreloadedFile?: (
      parent: string,
      name: string,
      data: Uint8Array,
      canRead: boolean,
      canWrite: boolean,
      onload: () => void,
      onerror: (e: unknown) => void,
    ) => void;
  };
  insert_plugin_search_path?: (path: string, index: number) => number;
  get_plugin_search_paths?: () => string[];
}

/** Per module: which filters registered here are usable. */
const guarded = new WeakMap<object, Set<number>>();

/** Modules the LZF plugin is registered with (in-memory filesystems). */
const memfsRegistered = new WeakSet<object>();

/**
 * The files to put in plugin directory `dir`: the LZF plugin, linked to the
 * companion module that supplies `__errno_location` (see h5-plugin-link.ts).
 */
export function lzfPluginFiles(
  dir: string,
): Array<{ name: string; bytes: Uint8Array }> {
  return [
    { name: ERRNO_MODULE_FILE, bytes: errnoModuleBytes() },
    {
      name: LZF_PLUGIN_FILE,
      bytes: withNeededLibrary(lzfPluginBytes(), `${dir}/${ERRNO_MODULE_FILE}`),
    },
  ];
}

/** The embedded LZF plugin bytes, as shipped by h5wasm-plugins. */
export function lzfPluginBytes(): Uint8Array {
  const text = atob(LZF_PLUGIN_BASE64);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i);
  return out;
}

/**
 * Make failed reads of `module` throw {@link SlpReadError}. Safe to call more
 * than once; only the first call wraps.
 */
export function guardH5Reads(module: unknown): void {
  const m = module as GuardModule | null;
  if (!m || guarded.has(m) || typeof m.get_dataset_data !== "function") return;
  const extra = new Set<number>();
  guarded.set(m, extra);

  const readDataset = m.get_dataset_data;
  m.get_dataset_data = (fileId, path, count, offset, strides, ptr) => {
    const fail = () => {
      // Zero the buffer so h5wasm's vlen reclaim in `finally` frees nothing.
      zeroBuffer(m, ptr, () => {
        const md = m.get_dataset_metadata?.(fileId, path);
        const n = Array.isArray(count)
          ? count.reduce((a: number, c: unknown) => a * Number(c), 1)
          : Number(md?.total_size ?? 0);
        return Number(md?.size ?? 0) * n;
      });
      return filterOf(m, fileId, String(path), extra);
    };
    let status: number;
    try {
      status = readDataset(fileId, path, count, offset, strides, ptr);
    } catch (e) {
      // A plugin that fails on bad data can throw from inside the read: the
      // LZF plugin then calls `__errno_location`, which h5wasm doesn't export.
      const filter = fail();
      if (!filter.filter) throw e;
      throw new SlpReadError({ datasetPath: String(path), ...filter });
    }
    if (typeof status === "number" && status < 0) {
      throw new SlpReadError({ datasetPath: String(path), ...fail() });
    }
    return status;
  };

  const readAttribute = m.get_attribute_data;
  if (typeof readAttribute === "function") {
    m.get_attribute_data = (fileId, path, name, ptr) => {
      const status = readAttribute(fileId, path, name, ptr);
      if (typeof status === "number" && status < 0) {
        zeroBuffer(m, ptr, () => {
          const md = m.get_attribute_metadata?.(fileId, path, name);
          return Number(md?.size ?? 0) * Number(md?.total_size ?? 0);
        });
        throw new SlpReadError({
          datasetPath: String(path),
          attribute: String(name),
        });
      }
      return status;
    };
  }
}

/** Mark `filterId` usable on a guarded module (its plugin is registered). */
export function markFilterRegistered(module: unknown, filterId: number): void {
  guarded.get(module as object)?.add(filterId);
}

function zeroBuffer(m: GuardModule, ptr: unknown, nbytes: () => number): void {
  try {
    const start = Number(ptr);
    const n = nbytes();
    if (m.HEAPU8 && start > 0 && n > 0) m.HEAPU8.fill(0, start, start + n);
  } catch {
    // Best effort: the read already failed and is reported below.
  }
}

/** The dataset's filter that isn't built into HDF5, if any. */
function filterOf(
  m: GuardModule,
  fileId: unknown,
  path: string,
  registered: Set<number>,
): {
  filter?: HdfFilterInfo;
  filterMissing?: boolean;
  variableLength?: boolean;
} {
  let filters: Array<{ id: number; name?: string }> = [];
  try {
    filters = m.get_dataset_filters?.(fileId, path) ?? [];
  } catch {
    return {};
  }
  const extra = filters.filter((f) => !BUILTIN_HDF5_FILTERS.has(Number(f.id)));
  const missing = extra.find((f) => !registered.has(Number(f.id)));
  const pick = missing ?? extra[0];
  if (!pick) return {};
  const id = Number(pick.id);
  let variableLength = false;
  try {
    const md = m.get_dataset_metadata?.(fileId, path) as
      | { vlen?: boolean; type?: number }
      | undefined;
    variableLength = md?.vlen === true || md?.type === H5T_VLEN;
  } catch {
    // Only refines the message.
  }
  return {
    filter: { id, name: hdfFilterName(id, pick.name) },
    filterMissing: !!missing,
    variableLength,
  };
}

/**
 * Register the embedded LZF plugin with an h5wasm module whose filesystem is
 * in memory (the browser and worker builds). The plugin is compiled
 * asynchronously up front (`createPreloadedFile`), so HDF5's later `dlopen`
 * doesn't compile WebAssembly synchronously on the main thread. Returns
 * whether it was registered; a failure leaves the module as it was, and LZF
 * datasets then fail with a clear {@link SlpReadError}.
 */
export async function registerLzfPluginMemfs(
  module: unknown,
): Promise<boolean> {
  const m = module as PluginModule | null;
  const fs = m?.FS;
  if (!fs || typeof m?.insert_plugin_search_path !== "function") return false;
  if (memfsRegistered.has(m)) return true;
  try {
    fs.mkdirTree?.(MEMFS_PLUGIN_DIR);
    const [errno, plugin] = lzfPluginFiles(MEMFS_PLUGIN_DIR);
    // The companion first: loading the plugin loads it.
    fs.writeFile(`${MEMFS_PLUGIN_DIR}/${errno.name}`, errno.bytes);
    const bytes = plugin.bytes;
    if (typeof fs.createPreloadedFile === "function") {
      await new Promise<void>((resolve, reject) =>
        fs.createPreloadedFile!(
          MEMFS_PLUGIN_DIR,
          LZF_PLUGIN_FILE,
          bytes,
          true,
          false,
          resolve,
          reject,
        ),
      );
    } else {
      fs.writeFile(`${MEMFS_PLUGIN_DIR}/${LZF_PLUGIN_FILE}`, bytes);
    }
    if (!addPluginPath(m, MEMFS_PLUGIN_DIR)) return false;
    memfsRegistered.add(m);
    return true;
  } catch (e) {
    console.warn("[sleap-io] Could not register the HDF5 LZF filter:", e);
    return false;
  }
}

/** Put `dir` first on the module's plugin search path (once). */
export function addPluginPath(module: unknown, dir: string): boolean {
  const m = module as PluginModule;
  const paths = m.get_plugin_search_paths?.() ?? [];
  if (paths.includes(dir)) return true;
  return m.insert_plugin_search_path!(dir, 0) >= 0;
}

/**
 * Set up an h5wasm module with an in-memory filesystem (the browser build):
 * guard its reads and register the LZF plugin. Called once per module.
 */
export async function prepareH5ModuleMemfs(module: unknown): Promise<void> {
  guardH5Reads(module);
  if (await registerLzfPluginMemfs(module)) {
    markFilterRegistered(module, LZF_FILTER_ID);
  }
}
