/**
 * Web Worker for streaming HDF5 file access via HTTP range requests.
 *
 * This worker runs h5wasm and uses Emscripten's createLazyFile which requires
 * synchronous XHR. Sync XHR is blocked in the main browser thread but allowed
 * in Web Workers, enabling efficient streaming of large HDF5 files.
 *
 * @module
 */

import { EMBED_ENCODE_WORKER_CODE } from "./embed-encode-worker.js";
import { lzfPluginFiles, MEMFS_PLUGIN_DIR } from "./h5-read-guard.js";
import { toBase64 } from "./h5-plugin-link.js";

/** The worker's plugin files (LZF linked to its errno companion), as base64. */
const WORKER_PLUGIN_FILES = JSON.stringify(
  lzfPluginFiles(MEMFS_PLUGIN_DIR).map((f) => ({
    name: f.name,
    base64: toBase64(f.bytes),
  })),
);

/**
 * Worker code as a string for inline blob creation.
 * This allows the worker to be bundled with the library without requiring
 * separate file hosting.
 */
export const H5_WORKER_CODE = `
// h5wasm streaming worker
// Handles all HDF5 operations in a Web Worker to avoid main thread blocking
// Supports: URL streaming (range requests), local files (WORKERFS), and ArrayBuffers

let h5wasmModule = null;
let FS = null;
let currentFile = null;
let mountPath = null;

// Inlined subset of ../../io/remote.ts (the worker runs in an isolated context
// via importScripts and cannot import the module). Keep in lockstep with
// RETRYABLE_STATUSES / withRetries / identityHeaders there.
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

// Force Accept-Encoding: identity (drop any user-supplied value, any case) so a
// gzip transfer-encoding cannot corrupt ranged reads. Applied to remote fetches
// here for parity with the main-thread ranged paths.
function identityHeadersWorker(headers) {
  const out = {};
  for (const k of Object.keys(headers || {})) {
    if (k.toLowerCase() === 'accept-encoding') continue;
    out[k] = headers[k];
  }
  out['Accept-Encoding'] = 'identity';
  return out;
}

function parseRetryAfterMsWorker(value) {
  if (!value) return undefined;
  const secs = parseInt(value, 10);
  if (!isFinite(secs) || String(secs) !== String(value).trim()) return undefined;
  return Math.min(secs * 1000, 30000);
}

// fetch wrapped in retry/backoff: retries transient network errors and
// retryable statuses (429/5xx), honoring Retry-After. Returns the Response for
// any non-retryable status so the caller handles it. Mirrors fetchRetrying in
// ../../io/remote.ts. Errors are NOT redacted here because the worker only ever
// sees URLs the main thread already resolved; the main thread re-wraps worker
// failures, and no token-bearing URL reaches this transport in the streaming
// path (Drive/headers route through the buffer download, not createLazyFile).
async function fetchRetryingWorker(url, init, retries) {
  const max = retries == null ? 3 : retries;
  let attempt = 0;
  while (true) {
    let response;
    let networkError = false;
    try {
      response = await fetch(url, init);
    } catch (e) {
      networkError = true;
    }
    if (!networkError && !RETRYABLE_STATUSES.has(response.status)) {
      return response;
    }
    if (attempt >= max) {
      if (networkError) throw new Error('Failed to fetch remote HDF5 file');
      return response;
    }
    let delayMs = Math.min(200 * Math.pow(2, attempt), 30000);
    if (!networkError) {
      const ra = parseRetryAfterMsWorker(
        response.headers && response.headers.get
          ? response.headers.get('Retry-After')
          : null,
      );
      if (ra != null) delayMs = Math.min(ra, 30000);
    }
    attempt += 1;
    await new Promise(function(r) { setTimeout(r, delayMs); });
  }
}
// Track how the current file was mounted so closeFile can clean up correctly:
// 'remote' = MEMFS dir + createLazyFile, 'local' = WORKERFS mount,
// 'buffer' = MEMFS dir + FS.writeFile. Required because FS.rmdir fails on
// non-empty dirs (errno 55) and on file paths (errno 54).
let mountType = null;
let currentFilename = null;

// Dual-bridge (write B-seam, append mode — openAppend/appendEmbeddedVideos): TWO
// h5wasm files open at once, a read-only SOURCE and a read+write DEST, both routed
// through the SAME rangeControl/rangeData/rangeMaxChunk below (the worker only ever
// blocks on one bridge op at a time, so sharing is safe) but distinguished by a
// 'source'/'dest' tag on every bridged request (see bridgeRead/bridgeWrite/
// bridgeTruncate). currentFile/mountPath/mountType above remain for the pre-existing
// SINGLE-file paths (openRangeFile/openLocalFile/etc); these dual-file
// globals are independent so the two families of open/close never collide.
let currentSourceFile = null;
let currentDestFile = null;
let sourceMountPath = null;
let sourceMountFilename = null;
let destMountPath = null;
let destMountFilename = null;

// OPFS write device (Scenario A — browser large save): the FileSystemSyncAccessHandle
// this Worker opens and writes to DIRECTLY (synchronously), with NO SharedArrayBuffer,
// NO Atomics, and NO main-thread bridge. This is what lets a >4GB save work on a
// non-cross-origin-isolated origin (e.g. GitHub Pages). Set by openWriteOpfs; flushed
// and closed by closeAppendFiles.
let currentOpfsHandle = null;

// True when the dual-bridge SOURCE was mounted via WORKERFS (a browser File), as in
// openAppendOpfs — its teardown needs FS.unmount, not FS.unlink.
let sourceMountIsWorkerfs = false;

// B-seam range bridge: SharedArrayBuffer views the custom device uses to request
// bytes from the main thread synchronously (Atomics.wait). Set by openRangeFile /
// openAppend (whichever ran most recently — only one bridge is
// active at a time). Control layout: Int32[0] = STATE (1=REQUEST pending, 2=READY),
// Int32[1] = RETLEN.
let rangeControl = null;
let rangeData = null;
let rangeMaxChunk = 0;

// Write half of the B-seam: current logical size of the writable range file
// (tracked here because MEMFS \`contents\` is not the source of truth — the
// bridge, not the wasm heap, holds the bytes). Set by createWriteRangeFile /
// updated by stream_ops.write and node_ops.setattr (ftruncate). In append mode
// (openAppend) this is SEEDED to the dest file's pre-existing on-disk size (passed
// in as destSize) rather than 0, so h5wasm's fstat/usedBytes-based file-size probe
// sees the real size of the already-written bytes instead of an empty file.
let writeFileSize = 0;

self.onmessage = async function(e) {
  const { type, payload, id } = e.data;

  try {
    switch (type) {
      case 'init':
        await initH5Wasm(payload?.h5wasmUrl);
        respond(id, { success: true });
        break;

      case 'openUrl':
        const urlResult = await openRemoteFile(payload.url, payload.filename, payload.headers);
        respond(id, urlResult);
        break;

      case 'openLocal':
        const localResult = await openLocalFile(payload.file, payload.filename);
        respond(id, localResult);
        break;

      case 'openBuffer':
        const bufferResult = await openBufferFile(payload.buffer, payload.filename);
        respond(id, bufferResult);
        break;

      case 'openRange':
        const rangeResult = openRangeFile(payload.sab, payload.size, payload.filename, payload.controlBytes);
        respond(id, rangeResult);
        break;

      case 'openAppend':
        const openAppendResult = openAppend(
          payload.sab,
          payload.controlBytes,
          payload.sourceFilename,
          payload.sourceSize,
          payload.destFilename,
          payload.destSize
        );
        respond(id, openAppendResult);
        break;

      case 'appendEmbeddedVideos':
        const appendResult = appendEmbeddedVideos(payload.entries);
        respond(id, appendResult);
        break;

      // Streaming new-embed (embed-encode-worker.ts): one video at a time,
      // begin -> appendEncodedFrame per frame -> end. Queued so frames are
      // encoded and appended strictly in arrival order even though encoding
      // awaits (this handler is async, so messages would otherwise interleave).
      case 'beginEncodedVideo':
        queueEncode(id, function() {
          if (!currentDestFile) throw new Error('beginEncodedVideo: no dest file open (call openWrite or openAppend first)');
          encodeState = beginEncodedVideoEnc(currentDestFile, payload.entry);
          encodeState.collapseToGray = !!payload.collapseToGray;
          return { success: true };
        });
        break;

      case 'appendEncodedFrame':
        queueEncode(id, async function() {
          if (!encodeState) throw new Error('appendEncodedFrame: no video begun (call beginEncodedVideo first)');
          var bytes = await encodeFrameEnc(payload.frame, encodeState.collapseToGray, encodeState.entry);
          appendEncodedBytesEnc(encodeState, payload.frameIdx, bytes);
          return { success: true };
        });
        break;

      case 'endEncodedVideo':
        queueEncode(id, function() {
          if (!encodeState) throw new Error('endEncodedVideo: no video begun (call beginEncodedVideo first)');
          var endResult = endEncodedVideoEnc(currentDestFile, encodeState);
          encodeState = null;
          return { success: true, framesWritten: endResult.framesWritten };
        });
        break;

      case 'openWrite':
        const openWriteResult = openWrite(
          payload.sab,
          payload.controlBytes,
          payload.destFilename,
          payload.destSize
        );
        respond(id, openWriteResult);
        break;

      case 'openWriteOpfs':
        const openWriteOpfsResult = await openWriteOpfs(payload.opfsPath, payload.destSize);
        respond(id, openWriteOpfsResult);
        break;

      case 'openAppendOpfs':
        const openAppendOpfsResult = await openAppendOpfs(
          payload.destOpfsPath,
          payload.sourceFile,
          payload.structureBytes,
          payload.sourceFilename
        );
        respond(id, openAppendOpfsResult);
        break;

      case 'updateLabelsInPlace':
        const updateResult = updateLabelsInPlace(payload);
        respond(id, updateResult);
        break;

      case 'getKeys':
        const keys = getKeys(payload.path);
        respond(id, { success: true, keys });
        break;

      case 'getAttr':
        const attr = getAttr(payload.path, payload.name);
        respond(id, { success: true, value: attr });
        break;

      case 'getAttrs':
        const attrs = getAttrs(payload.path);
        respond(id, { success: true, attrs });
        break;

      case 'getDatasetMeta':
        const meta = getDatasetMeta(payload.path);
        respond(id, { success: true, meta });
        break;

      case 'getDatasetValue':
        const data = getDatasetValue(payload.path, payload.slice);
        respond(id, { success: true, data }, data.transferables);
        break;

      case 'close':
        closeFile();
        respond(id, { success: true });
        break;

      default:
        respond(id, { success: false, error: 'Unknown message type: ' + type });
    }
  } catch (error) {
    // Robustly extract error message from various error types
    let errorMessage = 'Unknown error';
    if (error instanceof Error) {
      errorMessage = error.message;
    } else if (typeof error === 'string') {
      errorMessage = error;
    } else if (error && typeof error === 'object') {
      // Handle Emscripten errors which may be objects with various properties
      errorMessage = error.message || error.error || error.reason || JSON.stringify(error);
    }
    respond(id, { success: false, error: errorMessage, readError: error && error.readError });
  }
};

// Streaming new-embed state: the video being written, and the chain that
// serializes its queued messages.
let encodeState = null;
let encodeChain = Promise.resolve();

function queueEncode(id, fn) {
  encodeChain = encodeChain.then(fn).then(
    function(result) { respond(id, result); },
    function(error) {
      respond(id, { success: false, error: (error && error.message) || String(error), readError: error && error.readError });
    }
  );
}

function respond(id, data, transferables) {
  if (transferables) {
    self.postMessage({ id, ...data }, transferables);
  } else {
    self.postMessage({ id, ...data });
  }
}

// Failed reads throw, and LZF tables can be read. Worker copy of
// ./h5-read-guard.ts and SlpReadError's message (./format-check.ts) - KEEP IN
// LOCKSTEP. The main thread rebuilds the SlpReadError from \`readError\`.
var LZF_FILTER_ID = 32000;
var LZF_PLUGIN_FILE = 'libH5Zlzf.so';
var MEMFS_PLUGIN_DIR = '${MEMFS_PLUGIN_DIR}';
// [companion that supplies __errno_location, LZF plugin linked to it]
var LZF_PLUGIN_FILES = ${WORKER_PLUGIN_FILES};
var BUILTIN_HDF5_FILTERS = [1, 2, 3, 4, 5, 6];
var HDF5_FILTER_NAMES = {
  307: 'bzip2', 32000: 'LZF', 32001: 'Blosc', 32004: 'LZ4', 32008: 'Bitshuffle',
  32013: 'ZFP', 32015: 'Zstandard', 32017: 'SZ', 32026: 'Blosc2'
};
var registeredFilters = [];

function readErrorWorker(datasetPath, attribute, filter, filterMissing, variableLength) {
  var where = attribute ? "the attribute '" + attribute + "' of '" + datasetPath + "'" : "'" + datasetPath + "'";
  var hint = 'Re-save the file with Python sleap-io using compression="gzip" (or no compression) to open it here.';
  var message;
  if (filter && filterMissing) {
    message = "Can't read an HDF5 file: " + where + ' uses ' + filter.name + ' compression (HDF5 filter ' + filter.id + "), which sleap-io.js can't read. " + hint;
  } else if (filter && variableLength) {
    message = "Can't read an HDF5 file: reading " + where + ' failed. It holds variable-length values compressed with ' + filter.name + ', which needs h5wasm 0.11 or newer (or the file is damaged). ' + hint;
  } else if (filter) {
    message = "Can't read an HDF5 file: reading " + where + ' failed. It uses ' + filter.name + ' compression: the file may be damaged, or the ' + filter.name + ' filter failed to load. ' + hint;
  } else {
    message = "Can't read an HDF5 file: reading " + where + ' failed. The file may be damaged or truncated, or a remote read failed.';
  }
  var err = new Error(message);
  err.name = 'SlpReadError';
  err.readError = { datasetPath: datasetPath, attribute: attribute, filter: filter, filterMissing: !!(filter && filterMissing), variableLength: !!variableLength };
  return err;
}

function zeroBufferWorker(M, ptr, nbytes) {
  try {
    var start = Number(ptr);
    var n = nbytes();
    if (M.HEAPU8 && start > 0 && n > 0) M.HEAPU8.fill(0, start, start + n);
  } catch (e) { /* best effort */ }
}

function filterOfWorker(M, fileId, path) {
  var filters = [];
  try { filters = (M.get_dataset_filters && M.get_dataset_filters(fileId, path)) || []; } catch (e) { return { filter: null, missing: false }; }
  var extra = filters.filter(function(f) { return BUILTIN_HDF5_FILTERS.indexOf(Number(f.id)) < 0; });
  var missing = extra.find(function(f) { return registeredFilters.indexOf(Number(f.id)) < 0; });
  var pick = missing || extra[0];
  if (!pick) return { filter: null, missing: false };
  var id = Number(pick.id);
  var vlen = false;
  try {
    var md = M.get_dataset_metadata && M.get_dataset_metadata(fileId, path);
    vlen = !!md && (md.vlen === true || md.type === 9);
  } catch (e) { /* only refines the message */ }
  var stored = pick.name ? String(pick.name).trim() : '';
  return { filter: { id: id, name: HDF5_FILTER_NAMES[id] || stored || ('HDF5 filter ' + id) }, missing: !!missing, vlen: vlen };
}

function guardH5ReadsWorker(M) {
  if (!M || M.__sleapIoReadGuard || typeof M.get_dataset_data !== 'function') return;
  M.__sleapIoReadGuard = true;
  var readDataset = M.get_dataset_data;
  M.get_dataset_data = function(fileId, path, count, offset, strides, ptr) {
    var fail = function() {
      zeroBufferWorker(M, ptr, function() {
        var md = M.get_dataset_metadata && M.get_dataset_metadata(fileId, path);
        var n = Array.isArray(count)
          ? count.reduce(function(a, c) { return a * Number(c); }, 1)
          : Number((md && md.total_size) || 0);
        return Number((md && md.size) || 0) * n;
      });
      return filterOfWorker(M, fileId, String(path));
    };
    var status;
    try {
      status = readDataset(fileId, path, count, offset, strides, ptr);
    } catch (e) {
      // A plugin that fails on bad data can throw from inside the read: the
      // LZF plugin then calls __errno_location, which h5wasm doesn't export.
      var thrown = fail();
      if (!thrown.filter) throw e;
      throw readErrorWorker(String(path), null, thrown.filter, thrown.missing, thrown.vlen);
    }
    if (typeof status === 'number' && status < 0) {
      var f = fail();
      throw readErrorWorker(String(path), null, f.filter, f.missing, f.vlen);
    }
    return status;
  };
  var readAttribute = M.get_attribute_data;
  if (typeof readAttribute === 'function') {
    M.get_attribute_data = function(fileId, path, name, ptr) {
      var status = readAttribute(fileId, path, name, ptr);
      if (typeof status === 'number' && status < 0) {
        zeroBufferWorker(M, ptr, function() {
          var md = M.get_attribute_metadata && M.get_attribute_metadata(fileId, path, name);
          return Number((md && md.size) || 0) * Number((md && md.total_size) || 0);
        });
        throw readErrorWorker(String(path), String(name), null, false);
      }
      return status;
    };
  }
}

// Register the embedded LZF plugin (compiled asynchronously up front, so
// HDF5's later dlopen needs no synchronous WebAssembly compile). On failure the
// module is left as it was and LZF datasets fail with a clear SlpReadError.
async function registerLzfPluginWorker(M) {
  var fs = M && M.FS;
  if (!fs || typeof M.insert_plugin_search_path !== 'function') return false;
  try {
    if (fs.mkdirTree) fs.mkdirTree(MEMFS_PLUGIN_DIR);
    var files = LZF_PLUGIN_FILES.map(function(f) {
      var text = atob(f.base64);
      var b = new Uint8Array(text.length);
      for (var i = 0; i < text.length; i++) b[i] = text.charCodeAt(i);
      return b;
    });
    // The companion first: loading the plugin loads it.
    fs.writeFile(MEMFS_PLUGIN_DIR + '/' + LZF_PLUGIN_FILES[0].name, files[0]);
    var bytes = files[1];
    if (typeof fs.createPreloadedFile === 'function') {
      await new Promise(function(resolve, reject) {
        fs.createPreloadedFile(MEMFS_PLUGIN_DIR, LZF_PLUGIN_FILE, bytes, true, false, resolve, reject);
      });
    } else {
      fs.writeFile(MEMFS_PLUGIN_DIR + '/' + LZF_PLUGIN_FILE, bytes);
    }
    var paths = (M.get_plugin_search_paths && M.get_plugin_search_paths()) || [];
    if (paths.indexOf(MEMFS_PLUGIN_DIR) < 0 && M.insert_plugin_search_path(MEMFS_PLUGIN_DIR, 0) < 0) return false;
    return true;
  } catch (e) {
    console.warn('[sleap-io] Could not register the HDF5 LZF filter:', e);
    return false;
  }
}

async function initH5Wasm(h5wasmUrl) {
  if (h5wasmModule) return;

  // Default to CDN if no URL provided
  const url = h5wasmUrl || 'https://cdn.jsdelivr.net/npm/h5wasm@0.11.1/dist/iife/h5wasm.js';

  // Import h5wasm IIFE
  importScripts(url);

  // Wait for module to be ready
  const M = await h5wasm.ready;
  guardH5ReadsWorker(M);
  if (await registerLzfPluginWorker(M)) registeredFilters.push(LZF_FILTER_ID);
  h5wasmModule = h5wasm;
  // FS is exposed directly on h5wasm module after ready
  FS = h5wasm.FS;
}

async function openRemoteFile(url, filename = 'data.h5', headers) {
  if (!h5wasmModule) {
    throw new Error('h5wasm not initialized');
  }

  // Close any existing file
  closeFile();

  // createLazyFile (synchronous XHR) has NO header API. When custom headers are
  // present we cannot authenticate a range stream, so buffer-download the file
  // with the headers applied and mount it as a MEMFS buffer instead. Header-free
  // requests keep the efficient createLazyFile range streaming path.
  const hasHeaders = headers && typeof headers === 'object' && Object.keys(headers).length > 0;
  if (hasHeaders) {
    // Retried with backoff on transient failures / 429/5xx; identity encoding
    // forced so a gzip transfer-encoding can't corrupt the bytes.
    const response = await fetchRetryingWorker(url, { headers: identityHeadersWorker(headers) });
    if (!response.ok) {
      throw new Error('Failed to fetch remote HDF5 file: ' + response.status);
    }
    const data = new Uint8Array(await response.arrayBuffer());
    const basename = (filename.split('/').pop() || '').split('\\\\').pop() || 'data.h5';
    mountPath = '/remote-buffer-' + Date.now() + '/' + basename;
    mountType = 'buffer';
    currentFilename = basename;
    const dir = mountPath.substring(0, mountPath.lastIndexOf('/'));
    FS.mkdir(dir);
    FS.writeFile(mountPath, data);
    currentFile = new h5wasm.File(mountPath, 'r');
    return {
      success: true,
      path: currentFile.path,
      filename: currentFile.filename,
      keys: currentFile.keys()
    };
  }

  // Create mount point
  mountPath = '/remote-' + Date.now();
  mountType = 'remote';
  currentFilename = filename;
  FS.mkdir(mountPath);

  // Create lazy file - this enables range request streaming!
  FS.createLazyFile(mountPath, filename, url, true, false);

  // Open with h5wasm
  const filePath = mountPath + '/' + filename;
  currentFile = new h5wasm.File(filePath, 'r');

  return {
    success: true,
    path: currentFile.path,
    filename: currentFile.filename,
    keys: currentFile.keys()
  };
}

async function openLocalFile(file, filename) {
  if (!h5wasmModule) {
    throw new Error('h5wasm not initialized');
  }

  // Close any existing file
  closeFile();

  // Use provided filename or file.name
  const fname = filename || file.name || 'local.h5';

  // Create mount point for WORKERFS
  mountPath = '/local-' + Date.now();
  mountType = 'local';
  currentFilename = fname;
  FS.mkdir(mountPath);

  // Mount the file using WORKERFS (zero-copy access)
  FS.mount(FS.filesystems.WORKERFS, { files: [file] }, mountPath);

  // Open with h5wasm
  const filePath = mountPath + '/' + fname;
  currentFile = new h5wasm.File(filePath, 'r');

  return {
    success: true,
    path: currentFile.path,
    filename: currentFile.filename,
    keys: currentFile.keys()
  };
}

async function openBufferFile(buffer, filename = 'data.h5') {
  if (!h5wasmModule) {
    throw new Error('h5wasm not initialized');
  }

  // Close any existing file
  closeFile();

  // Write buffer to virtual filesystem
  const data = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  // Strip any directory components so MEMFS doesn't need recursive mkdir.
  const basename = (filename.split('/').pop() || '').split('\\\\').pop() || 'data.h5';
  mountPath = '/buffer-' + Date.now() + '/' + basename;
  mountType = 'buffer';
  currentFilename = basename;

  // Create parent directory
  const dir = mountPath.substring(0, mountPath.lastIndexOf('/'));
  FS.mkdir(dir);

  // Write file to virtual FS
  FS.writeFile(mountPath, data);

  // Open with h5wasm
  currentFile = new h5wasm.File(mountPath, 'r');

  return {
    success: true,
    path: currentFile.path,
    filename: currentFile.filename,
    keys: currentFile.keys()
  };
}

// B-seam: request [offset, offset+want) from the main thread and BLOCK the worker
// until it writes the bytes back into the shared data area and wakes us. Returns a
// view over the shared data area (valid only until the next bridgeRead) — callers
// copy immediately. \`want\` is capped to the data area size; the device loops.
// \`target\` ('source'|'dest'|undefined) is stamped onto the posted request so a
// dual-bridge main-thread listener (StreamingH5Writer.openAppend) can route the
// request to the right reader; the single-bridge paths (createRangeFile) pass no
// target, which is harmless — those listeners don't look at it.
function bridgeRead(offset, length, target) {
  var want = length < rangeMaxChunk ? length : rangeMaxChunk;
  Atomics.store(rangeControl, 0, 1);                                  // STATE = REQUEST
  self.postMessage({ type: 'rangeRequest', target: target, offset: offset, length: want });
  Atomics.wait(rangeControl, 0, 1);                                  // block until STATE != REQUEST
  var got = Atomics.load(rangeControl, 1);                           // RETLEN (acquire)
  return rangeData.subarray(0, got);
}

// Create a read-only Emscripten file node whose synchronous reads pull bytes via
// the bridge instead of XHR (mirrors FS.createLazyFile's node setup: forceLoadFile
// no-ops once \`contents\` is set, and usedBytes/fstat reads contents.length).
function createRangeFile(parent, name, size) {
  var contents = { length: size };
  var node = FS.createFile(parent, name, { isDevice: false, contents: contents }, true, false);
  node.contents = contents;
  Object.defineProperties(node, { usedBytes: { get: function() { return size; } } });
  var stream_ops = {};
  var origOps = node.stream_ops;
  for (var key in origOps) {
    (function(k, fn) {
      stream_ops[k] = function() { FS.forceLoadFile(node); return fn.apply(null, arguments); };
    })(key, origOps[key]);
  }
  stream_ops.read = function(stream, buffer, offset, length, position) {
    if (position >= size) return 0;
    var end = position + length;
    if (end > size) end = size;
    var got = 0;
    var pos = position;
    while (pos < end) {
      var chunk = bridgeRead(pos, end - pos);
      if (chunk.length === 0) break;                                  // short read / EOF
      buffer.set(chunk, offset + got);
      got += chunk.length;
      pos += chunk.length;
    }
    return got;
  };
  node.stream_ops = stream_ops;
  return node;
}

// Dual-bridge SOURCE device: identical to createRangeFile (read-only, fixed size)
// except its reads are tagged 'source' so a dual-bridge main-thread listener
// (StreamingH5Writer.openAppend) can route them to the source reader instead of
// the dest sink. Kept as a separate function (rather than parameterizing
// createRangeFile) so the already-shipped single-file read path is untouched.
function createSourceRangeFile(parent, name, size) {
  var contents = { length: size };
  var node = FS.createFile(parent, name, { isDevice: false, contents: contents }, true, false);
  node.contents = contents;
  Object.defineProperties(node, { usedBytes: { get: function() { return size; } } });
  var stream_ops = {};
  var origOps = node.stream_ops;
  for (var key in origOps) {
    (function(k, fn) {
      stream_ops[k] = function() { FS.forceLoadFile(node); return fn.apply(null, arguments); };
    })(key, origOps[key]);
  }
  stream_ops.read = function(stream, buffer, offset, length, position) {
    if (position >= size) return 0;
    var end = position + length;
    if (end > size) end = size;
    var got = 0;
    var pos = position;
    while (pos < end) {
      var chunk = bridgeRead(pos, end - pos, 'source');
      if (chunk.length === 0) break;                                  // short read / EOF
      buffer.set(chunk, offset + got);
      got += chunk.length;
      pos += chunk.length;
    }
    return got;
  };
  node.stream_ops = stream_ops;
  return node;
}

function openRangeFile(sab, size, filename, controlBytes) {
  if (!h5wasmModule) {
    throw new Error('h5wasm not initialized');
  }
  closeFile();
  rangeControl = new Int32Array(sab, 0, 8);
  rangeData = new Uint8Array(sab, controlBytes || 32);
  rangeMaxChunk = rangeData.length;
  // Strip directory components: filenameHint is often a full path (e.g. a native
  // .slp path with slashes), and MEMFS would treat it as nested dirs that don't
  // exist -> ENOENT. Mirror openBufferFile's basename handling.
  var fname = (((filename || 'data.h5').split('/').pop() || '').split('\\\\').pop()) || 'data.h5';
  mountPath = '/range-' + Date.now();
  mountType = 'range';
  currentFilename = fname;
  FS.mkdir(mountPath);
  createRangeFile(mountPath, fname, size);
  const filePath = mountPath + '/' + fname;
  currentFile = new h5wasm.File(filePath, 'r');
  return {
    success: true,
    path: currentFile.path,
    filename: currentFile.filename,
    keys: currentFile.keys()
  };
}

// Write half of the B-seam: copy the payload into the shared data area and BLOCK
// until the main thread has written it to disk and woken us. Loops for payloads
// larger than the data area. Throws on a signalled write error (result != 0).
// \`target\` is always 'dest' in practice (writes only ever go to the destination
// file) but is threaded through for symmetry with bridgeRead/bridgeTruncate.
function bridgeWrite(fileOffset, buffer, bufOffset, length, target) {
  var written = 0;
  while (written < length) {
    var want = (length - written) < rangeMaxChunk ? (length - written) : rangeMaxChunk;
    rangeData.set(buffer.subarray(bufOffset + written, bufOffset + written + want), 0);
    Atomics.store(rangeControl, 0, 3);                                   // STATE = WRITE_REQUEST
    self.postMessage({ type: 'writeRequest', target: target, offset: fileOffset + written, length: want });
    Atomics.wait(rangeControl, 0, 3);                                    // block until != WRITE_REQUEST
    if (Atomics.load(rangeControl, 1) !== 0) {
      throw new Error('bridgeWrite failed at offset ' + (fileOffset + written));
    }
    written += want;
  }
}

// Truncate/extend the backing file to len via the bridge; block until done.
// \`target\` is always 'dest' (only the destination file is ever truncated).
function bridgeTruncate(len, target) {
  Atomics.store(rangeControl, 0, 4);                                     // STATE = TRUNCATE_REQUEST
  self.postMessage({ type: 'truncateRequest', target: target, length: len });
  Atomics.wait(rangeControl, 0, 4);
  if (Atomics.load(rangeControl, 1) !== 0) throw new Error('bridgeTruncate failed at len ' + len);
}

// A WRITABLE Emscripten file node whose read/write/llseek/truncate are serviced
// by the bridge (Rust std::fs on the main thread) instead of MEMFS. Mirrors
// createRangeFile, but: canWrite=true, dynamic size (writeFileSize), and it
// overrides stream_ops.write + node_ops.setattr (ftruncate) on top of read.
//
// \`initialSize\` seeds writeFileSize (default 0). The dual-bridge APPEND case
// (openAppend) passes the dest file's actual pre-existing on-disk size here:
// h5wasm's file-size probe reads node.usedBytes (-> writeFileSize), so without
// this an existing non-empty file would appear to be 0 bytes and fail to open in
// 'a' mode. All bridge calls from this device are tagged 'dest' — this device only
// ever backs the destination file, never the source.
function createWriteRangeFile(parent, name, initialSize) {
  writeFileSize = initialSize || 0;
  var contents = { length: writeFileSize };
  var node = FS.createFile(parent, name, { isDevice: false, contents: contents }, true, true); // canRead, canWrite
  node.contents = contents;
  Object.defineProperties(node, { usedBytes: { get: function() { return writeFileSize; } } });

  // stream_ops: wrap defaults with forceLoadFile no-op (harmless; contents is set),
  // then override read (read-back of just-written metadata) and write.
  var stream_ops = {};
  var origStreamOps = node.stream_ops;
  for (var sk in origStreamOps) {
    (function(k, fn) {
      stream_ops[k] = function() { FS.forceLoadFile(node); return fn.apply(null, arguments); };
    })(sk, origStreamOps[sk]);
  }
  // Write-behind: consecutive writes (HDF5 appends chunk after chunk at the
  // end of the file) gather into one block of up to the bridge's transfer size
  // and cross the bridge as ONE request, instead of one blocking round-trip per
  // HDF5 write (a row-per-frame embedded video issues several small chunk
  // writes per frame). Flushed before any read, truncate or close, so the file
  // always reads back what was written.
  var pending = null;
  var pendingStart = 0;
  var pendingLen = 0;
  function flushPending() {
    if (pendingLen === 0) return;
    var len = pendingLen;
    pendingLen = 0;
    bridgeWrite(pendingStart, pending, 0, len, 'dest');
  }
  stream_ops.read = function(stream, buffer, offset, length, position) {
    flushPending();
    if (position >= writeFileSize) return 0;
    var end = position + length;
    if (end > writeFileSize) end = writeFileSize;
    var got = 0, pos = position;
    while (pos < end) {
      var chunk = bridgeRead(pos, end - pos, 'dest');
      if (chunk.length === 0) break;
      buffer.set(chunk, offset + got);
      got += chunk.length;
      pos += chunk.length;
    }
    return got;
  };
  stream_ops.write = function(stream, buffer, offset, length, position) {
    if (pending === null) pending = new Uint8Array(rangeMaxChunk);
    var contiguous = pendingLen > 0 && position === pendingStart + pendingLen;
    if (!contiguous || pendingLen + length > pending.length) flushPending();
    if (length >= pending.length) {
      bridgeWrite(position, buffer, offset, length, 'dest');
    } else {
      if (pendingLen === 0) pendingStart = position;
      pending.set(buffer.subarray(offset, offset + length), pendingLen);
      pendingLen += length;
    }
    if (position + length > writeFileSize) writeFileSize = position + length;
    return length;
  };
  var origClose = stream_ops.close;
  stream_ops.close = function(stream) {
    flushPending();
    if (origClose) return origClose.apply(null, arguments);
  };
  // llseek: rely on the wrapped default (SEEK_END uses node.usedBytes -> writeFileSize).
  node.stream_ops = stream_ops;
  node.flushPendingWrites = flushPending;

  // node_ops: override setattr so ftruncate is bridged (NOT written into MEMFS contents).
  var node_ops = {};
  var origNodeOps = node.node_ops;
  for (var nk in origNodeOps) node_ops[nk] = origNodeOps[nk];
  node_ops.setattr = function(n, attr) {
    if (attr.size !== undefined && attr.size !== null) {
      flushPending();
      bridgeTruncate(attr.size, 'dest');
      writeFileSize = attr.size;
    }
    if (attr.timestamp !== undefined) n.timestamp = attr.timestamp;
    // NOTE: deliberately do NOT call the default setattr (it would resize MEMFS contents).
  };
  node.node_ops = node_ops;
  return node;
}

// Dual-bridge foundation: open TWO h5wasm files at once through the ONE bridge
// (sab) — a read-only SOURCE (createSourceRangeFile, tag 'source') and a
// read+write DEST (createWriteRangeFile, tag 'dest') opened in h5wasm append mode
// ('a'). The Rust side of the dest file must already be open via write_open_append
// (no truncate) so its pre-existing bytes are intact on disk; \`destSize\` seeds
// writeFileSize so h5wasm sees the dest file's REAL current size instead of 0 (see
// createWriteRangeFile's doc comment) and can read its existing content.
function openAppend(sab, controlBytes, sourceFilename, sourceSize, destFilename, destSize) {
  if (!h5wasmModule) throw new Error('h5wasm not initialized');
  closeFile();

  rangeControl = new Int32Array(sab, 0, 8);
  rangeData = new Uint8Array(sab, controlBytes || 32);
  rangeMaxChunk = rangeData.length;

  var srcFname = (((sourceFilename || 'source.h5').split('/').pop() || '').split('\\\\').pop()) || 'source.h5';
  sourceMountPath = '/append-src-' + Date.now();
  sourceMountFilename = srcFname;
  FS.mkdir(sourceMountPath);
  createSourceRangeFile(sourceMountPath, srcFname, sourceSize);
  currentSourceFile = new h5wasm.File(sourceMountPath + '/' + srcFname, 'r');

  var dstFname = (((destFilename || 'dest.h5').split('/').pop() || '').split('\\\\').pop()) || 'dest.h5';
  destMountPath = '/append-dst-' + Date.now();
  destMountFilename = dstFname;
  FS.mkdir(destMountPath);
  createWriteRangeFile(destMountPath, dstFname, destSize);
  currentDestFile = new h5wasm.File(destMountPath + '/' + dstFname, 'a');

  return {
    success: true,
    sourceKeys: currentSourceFile.keys(),
    destKeys: currentDestFile.keys()
  };
}

// SINGLE-file write B-seam (in-place label save — openWrite/updateLabelsInPlace):
// open ONLY a read+write DEST file in h5wasm append mode ('a', non-truncating)
// backed by createWriteRangeFile (tag 'dest'), no source file. Reuses the same
// dual-bridge dest globals (currentDestFile/destMountPath) so closeFile ->
// closeAppendFiles tears it down. \`destSize\` seeds writeFileSize with the file's
// real on-disk size so h5wasm can read the existing bytes (same rationale as
// openAppend). The Rust side must already hold the file open in a non-truncating
// mode. Used to patch the small label tables in place (never the video groups).
function openWrite(sab, controlBytes, destFilename, destSize) {
  if (!h5wasmModule) throw new Error('h5wasm not initialized');
  closeFile();

  rangeControl = new Int32Array(sab, 0, 8);
  rangeData = new Uint8Array(sab, controlBytes || 32);
  rangeMaxChunk = rangeData.length;

  var dstFname = (((destFilename || 'dest.h5').split('/').pop() || '').split('\\\\').pop()) || 'dest.h5';
  destMountPath = '/write-dst-' + Date.now();
  destMountFilename = dstFname;
  FS.mkdir(destMountPath);
  createWriteRangeFile(destMountPath, dstFname, destSize);
  currentDestFile = new h5wasm.File(destMountPath + '/' + dstFname, 'a');

  return { success: true, destKeys: currentDestFile.keys() };
}

// --- OPFS write device (Scenario A: browser large save, no SAB) --------------
// Open (creating if needed) an OPFS file at opfsPath and return its
// FileSystemSyncAccessHandle. OPFS + createSyncAccessHandle are Worker-only and
// need only a secure context (HTTPS/localhost) -- NOT cross-origin isolation, so
// this works on plain static hosting (e.g. GitHub Pages).
async function openOpfsSyncHandle(opfsPath, create) {
  if (typeof navigator === 'undefined' || !navigator.storage || !navigator.storage.getDirectory) {
    throw new Error('OPFS unavailable (navigator.storage.getDirectory missing)');
  }
  var root = await navigator.storage.getDirectory();
  var parts = String(opfsPath || '').split('/').filter(function(p) { return p && p !== '.'; });
  var fname = parts.pop();
  if (!fname) throw new Error('invalid OPFS path: ' + opfsPath);
  var dir = root;
  for (var i = 0; i < parts.length; i++) {
    dir = await dir.getDirectoryHandle(parts[i], { create: !!create });
  }
  var fh = await dir.getFileHandle(fname, { create: !!create });
  if (typeof fh.createSyncAccessHandle !== 'function') {
    throw new Error('OPFS createSyncAccessHandle unavailable (Worker + secure context required)');
  }
  return await fh.createSyncAccessHandle();
}

// A WRITABLE Emscripten file node whose read/write/truncate are serviced by an
// OPFS sync access handle IN THIS WORKER -- the direct, synchronous analogue of
// createWriteRangeFile with NO bridge, NO Atomics, NO SharedArrayBuffer.
// initialSize seeds writeFileSize (0 for a fresh file). All handle ops are
// synchronous, so h5wasm's synchronous device calls resolve in-thread.
function createWriteOpfsFile(parent, name, initialSize, handle) {
  writeFileSize = initialSize || 0;
  var contents = { length: writeFileSize };
  var node = FS.createFile(parent, name, { isDevice: false, contents: contents }, true, true); // canRead, canWrite
  node.contents = contents;
  Object.defineProperties(node, { usedBytes: { get: function() { return writeFileSize; } } });

  var stream_ops = {};
  var origStreamOps = node.stream_ops;
  for (var sk in origStreamOps) {
    (function(k, fn) {
      stream_ops[k] = function() { FS.forceLoadFile(node); return fn.apply(null, arguments); };
    })(sk, origStreamOps[sk]);
  }
  stream_ops.read = function(stream, buffer, offset, length, position) {
    if (position >= writeFileSize) return 0;
    var end = position + length;
    if (end > writeFileSize) end = writeFileSize;
    var toRead = end - position;
    if (toRead <= 0) return 0;
    // Read straight from the OPFS handle into the wasm heap view (no bridge).
    return handle.read(buffer.subarray(offset, offset + toRead), { at: position });
  };
  stream_ops.write = function(stream, buffer, offset, length, position) {
    var wrote = handle.write(buffer.subarray(offset, offset + length), { at: position });
    if (position + wrote > writeFileSize) writeFileSize = position + wrote;
    return wrote;
  };
  node.stream_ops = stream_ops;

  var node_ops = {};
  var origNodeOps = node.node_ops;
  for (var nk in origNodeOps) node_ops[nk] = origNodeOps[nk];
  node_ops.setattr = function(n, attr) {
    if (attr.size !== undefined && attr.size !== null) {
      handle.truncate(attr.size);
      writeFileSize = attr.size;
    }
    if (attr.timestamp !== undefined) n.timestamp = attr.timestamp;
    // Deliberately do NOT call the default setattr (it would resize MEMFS contents).
  };
  node.node_ops = node_ops;
  return node;
}

// SINGLE-file OPFS write B-seam: open ONLY a read+write DEST file backed by an
// OPFS sync handle this Worker owns. destSize 0 opens a FRESH file (h5wasm mode
// 'w'); a non-zero destSize opens an existing OPFS file append-style ('a',
// non-truncating) for later re-embed work. Reuses the dest globals so
// closeFile -> closeAppendFiles tears it down and closes the handle.
async function openWriteOpfs(opfsPath, destSize) {
  if (!h5wasmModule) throw new Error('h5wasm not initialized');
  closeFile();

  var handle = await openOpfsSyncHandle(opfsPath, true);
  currentOpfsHandle = handle;
  var size = destSize || 0;
  // A fresh save starts from an empty file; a seeded size keeps existing bytes.
  if (!size) handle.truncate(0);

  var dstFname = (((opfsPath || 'dest.h5').split('/').pop() || '').split('\\\\').pop()) || 'dest.h5';
  destMountPath = '/opfs-dst-' + Date.now();
  destMountFilename = dstFname;
  FS.mkdir(destMountPath);
  createWriteOpfsFile(destMountPath, dstFname, size, handle);
  currentDestFile = new h5wasm.File(destMountPath + '/' + dstFname, size ? 'a' : 'w');

  return { success: true, destKeys: currentDestFile.keys() };
}

// DUAL OPFS append (browser re-save / Save As of an already-embedded pkg.slp, no
// SAB): read the SOURCE (the file the user opened) on-demand via WORKERFS, and
// write the DEST straight to an OPFS file via the sync-handle device. The dest is
// SEEDED with the caller's small structure bytes (labels/metadata, NO embedded
// images) and opened append-mode ('a'); a following appendEmbeddedVideos() copies
// the big image datasets SOURCE -> DEST in bounded windows. Both files live in this
// one Worker and read/write synchronously, so nothing needs SharedArrayBuffer /
// cross-origin isolation. Reuses the dest globals so closeFile -> closeAppendFiles
// tears everything down (unmounting WORKERFS + flush/closing the OPFS handle).
async function openAppendOpfs(destOpfsPath, sourceFile, structureBytes, sourceFilename) {
  if (!h5wasmModule) throw new Error('h5wasm not initialized');
  closeFile();

  // SOURCE: the user's opened file, read-only via WORKERFS (on-demand sync reads).
  var srcFname = (sourceFile && sourceFile.name) || sourceFilename || 'source.slp';
  srcFname = (((srcFname).split('/').pop() || '').split('\\\\').pop()) || 'source.slp';
  sourceMountPath = '/opfs-append-src-' + Date.now();
  sourceMountFilename = srcFname;
  sourceMountIsWorkerfs = true;
  FS.mkdir(sourceMountPath);
  FS.mount(FS.filesystems.WORKERFS, { files: [sourceFile] }, sourceMountPath);
  currentSourceFile = new h5wasm.File(sourceMountPath + '/' + srcFname, 'r');

  // DEST: seed the OPFS file with the structure bytes, then open it append-mode
  // over the OPFS write device.
  var handle = await openOpfsSyncHandle(destOpfsPath, true);
  currentOpfsHandle = handle;
  handle.truncate(0);
  var u8 = structureBytes instanceof Uint8Array
    ? structureBytes
    : new Uint8Array(structureBytes || 0);
  if (u8.length > 0) handle.write(u8, { at: 0 });
  handle.flush();
  var size = u8.length;

  var dstFname = (((destOpfsPath || 'dest.slp').split('/').pop() || '').split('\\\\').pop()) || 'dest.slp';
  destMountPath = '/opfs-append-dst-' + Date.now();
  destMountFilename = dstFname;
  FS.mkdir(destMountPath);
  createWriteOpfsFile(destMountPath, dstFname, size, handle);
  currentDestFile = new h5wasm.File(destMountPath + '/' + dstFname, 'a');

  return {
    success: true,
    sourceKeys: currentSourceFile.keys(),
    destKeys: currentDestFile.keys()
  };
}

// Reinterpret an h5wasm slice()/value read as a Uint8Array without copying when
// possible (mirrors asUint8Array in ../../video/embedded-frame.ts — KEEP IN
// LOCKSTEP). Crucially this reinterprets an Int8Array's (h5wasm dtype '<b')
// bytes as unsigned, matching how the image bytes were originally written.
function asUint8ArrayWorker(value) {
  if (value == null) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) return Uint8Array.from(value);
  return null;
}

// Per-sourceGroup cache for readSourceBlob: the classified storage layout, the
// live h5wasm video Dataset handle, and (when present) frame_sizes read ONCE
// as an Int32Array. Populated by getSourceBlobGroupInfo on first use per group.
var sourceBlobGroupCache = {};

// Classify + cache one embedded video group's layout/video-dataset/frame_sizes
// from the open SOURCE file. Mirrors classifyLayout in
// ../../video/embedded-frame.ts (KEEP IN LOCKSTEP) EXCEPT the 1-D vlen-vs-concat
// split is resolved from the dataset's own vlen METADATA (available directly
// here, since the worker holds the live h5wasm Dataset) rather than comparing
// shape[0] to a separately-known frame count.
function getSourceBlobGroupInfo(sourceGroup) {
  var info = sourceBlobGroupCache[sourceGroup];
  if (info) return info;
  if (!currentSourceFile) throw new Error('readSourceBlob: no source file open (call openAppend first)');
  var videoDs = currentSourceFile.get(sourceGroup + '/video');
  if (!videoDs) throw new Error('readSourceBlob: source dataset not found: ' + sourceGroup + '/video');
  var shape = videoDs.shape || [];
  var layout;
  if (shape.length >= 2) {
    layout = 'padded';
  } else {
    var M = h5wasmModule && h5wasmModule.Module;
    var md = videoDs.metadata;
    var vlenClass = (M && M.H5T_class_t && M.H5T_class_t.H5T_VLEN) ? M.H5T_class_t.H5T_VLEN.value : 9;
    var isVlen = !!(md && (md.vlen === true || md.type === vlenClass));
    layout = isVlen ? 'vlen' : 'concat';
  }
  var frameSizes = null;
  try {
    var fsDs = currentSourceFile.get(sourceGroup + '/frame_sizes');
    if (fsDs) {
      var raw = fsDs.value;
      frameSizes = raw instanceof Int32Array ? raw : Int32Array.from(raw);
    }
  } catch (e) { /* no frame_sizes dataset (legacy source) - leave null */ }
  info = { layout: layout, videoDs: videoDs, frameSizes: frameSizes, offsets: null };
  sourceBlobGroupCache[sourceGroup] = info;
  return info;
}

// Worker port of readEmbeddedFrameBytes (../../video/embedded-frame.ts — KEEP IN
// LOCKSTEP) for the raw source->dest copy path only: returns the raw stored
// blob (Uint8Array, NO decode) for stored-frame \`index\` (0-based storage-order
// index, NOT a source frame number) of the embedded video group \`sourceGroup\`
// in the open SOURCE file. Supports all three storage layouts. Returns null if
// the frame cannot be located (caller treats that as a dropped frame).
function readSourceBlob(sourceGroup, index) {
  var info = getSourceBlobGroupInfo(sourceGroup);
  var sizes = info.frameSizes;

  // padded (2-D, and N-D raw): slice row \`index\` only, then trim to
  // frame_sizes[index] when known (mirrors trimPaddedRow's exact-size branch;
  // for a fixed-size raw row frame_sizes[index] === row.length, so this is a
  // no-op trim there).
  if (info.layout === 'padded') {
    var shape = info.videoDs.shape;
    var slice = shape.map(function(dim, d) { return d === 0 ? [index, index + 1] : [0, dim]; });
    var row = asUint8ArrayWorker(info.videoDs.slice(slice));
    if (!row) return null;
    var size = sizes ? sizes[index] : undefined;
    if (size != null && size >= 0 && size <= row.length) {
      return size === row.length ? row : row.subarray(0, size);
    }
    return row;
  }

  // vlen (legacy pkg.slp): one encoded image per element. h5wasm's high-level
  // single-element slice is memory-unsafe here (its post-read vlen reclaim
  // walks the FULL dataset dataspace over a one-element buffer and corrupts the
  // heap), so read the one hvl_t element manually — the exact approach used in
  // getDatasetValue's vlen branch above (and readVlenElementManual in
  // ../../video/embedded-frame.ts) — freeing only that element's inner blob.
  if (info.layout === 'vlen') {
    var M = h5wasmModule && h5wasmModule.Module;
    var md = info.videoDs.metadata;
    if (M && M._malloc && M.get_dataset_data && M.HEAPU8 && M._free && md && md.size === 8) {
      var dataPtr = M._malloc(md.size);
      if (!dataPtr) throw new Error('readSourceBlob: malloc failed for vlen element ' + index);
      try {
        M.get_dataset_data(info.videoDs.file_id, info.videoDs.path, [1n], [BigInt(index)], [1n], BigInt(dataPtr));
        // HEAPU32 isn't exported; build the view over HEAPU8.buffer each call
        // (heap growth can detach the previous ArrayBuffer).
        var u32 = new Uint32Array(M.HEAPU8.buffer, Number(dataPtr), 2);
        var len = u32[0];
        var blobPtr = u32[1];
        if (!blobPtr) return new Uint8Array(0);
        var out = M.HEAPU8.slice(blobPtr, blobPtr + len);
        M._free(blobPtr); // free ONLY the inner blob - the per-element reclaim
        return out;
      } finally {
        M._free(dataPtr);
      }
    }
    // Can't do the manual single-element read (unexpected hvl_t size / no
    // Module access) - fall back to a whole-dataset read (safe, higher memory).
    var whole = info.videoDs.value;
    return Array.isArray(whole) ? asUint8ArrayWorker(whole[index]) : null;
  }

  // concat: 1-D fixed <B, all frames concatenated - exact byte-range slice via
  // the cumulative sum of frame_sizes[0..index), computed once and cached.
  if (!sizes) throw new Error('readSourceBlob: concat layout requires frame_sizes at ' + sourceGroup);
  if (!info.offsets) {
    var offsets = new Array(sizes.length);
    var off = 0;
    for (var i = 0; i < sizes.length; i++) { offsets[i] = off; off += sizes[i]; }
    info.offsets = offsets;
  }
  var start = info.offsets[index];
  var end = start + sizes[index];
  return asUint8ArrayWorker(info.videoDs.slice([[start, end]]));
}

// Worker-side setStringAttr (mirrors write.ts's setStringAttr - KEEP IN
// LOCKSTEP): a fixed-length HDF5 string attribute (h5py reads it back as
// bytes, so Python's .decode() still works).
function setStringAttrWorker(target, name, value) {
  var byteLength = new TextEncoder().encode(value).length;
  target.create_attribute(name, value, null, 'S' + byteLength);
}

// Worker-side writeSourceVideoJson (mirrors write.ts's writeSourceVideoJson -
// KEEP IN LOCKSTEP): writes the source video's metadata JSON into
// '{groupPath}/source_video' as Python does, normally as a 'json' variable-
// length string attribute, or (only if it would exceed the 64 KB HDF5
// attribute ceiling) a scalar fixed-length bytes 'json' dataset instead.
function writeSourceVideoJsonWorker(file, groupPath, sourceDict) {
  var blob = JSON.stringify(sourceDict);
  file.create_group(groupPath + '/source_video');
  var byteLength = new TextEncoder().encode(blob).length;
  if (byteLength <= 64000) {
    file.get(groupPath + '/source_video').create_attribute('json', blob);
    return;
  }
  file.create_dataset({ name: groupPath + '/source_video/json', data: blob, shape: [], dtype: 'S' + byteLength });
}

// Worker port of writeEmbeddedVideoData (write.ts) for the RAW path ONLY
// (SerializableEmbedEntry - Task 1.1's re-save/raw-copy embed plan). Requires
// openAppend to have already opened BOTH currentSourceFile and currentDestFile.
// For each entry: copies the SOURCE group's stored blobs (via readSourceBlob),
// one per row, into 'video{videoIndex}' in the DEST in Python sleap-io's layout
// (the shared padded-row writer in embed-encode-worker.ts), then its
// attributes, frame_numbers and source_video lineage. Does NOT close either
// file (the caller's subsequent 'close' message does that via
// closeAppendFiles, so more writes could still follow).
//
// Backstop (mirrors the #213 data-loss guard in writeEmbeddedVideoData): an
// entry's frameNumbers IS the exact stored set, so every stored index must read
// a blob - if fewer blobs were read than planned, THROW rather than silently
// write a file with the images stripped.
function appendEmbeddedVideos(entries) {
  if (!currentSourceFile) throw new Error('appendEmbeddedVideos: no source file open (call openAppend first)');
  if (!currentDestFile) throw new Error('appendEmbeddedVideos: no dest file open (call openAppend first)');

  // Progress: total frames to copy across all videos, reported (throttled to
  // once per integer percent) as an un-id'd {type:'progress'} notification the
  // main thread forwards to appendEmbeddedVideos' onProgress callback.
  var totalFrames = 0;
  for (var t = 0; t < entries.length; t++) totalFrames += entries[t].frameNumbers.length;
  var doneFrames = 0;
  var lastPct = -1;

  var perVideo = [];
  for (var e = 0; e < entries.length; e++) {
    var entry = entries[e];
    var state = beginPaddedVideoEnc(currentDestFile, 'video' + entry.videoIndex, entry.frameNumbers.length);
    for (var i = 0; i < entry.frameNumbers.length; i++) {
      var blob = readSourceBlob(entry.sourceGroup, i);
      if (blob && blob.length > 0) appendPaddedRowEnc(state, entry.frameNumbers[i], blob);
      doneFrames++;
      if (totalFrames > 0) {
        var pct = Math.floor((doneFrames / totalFrames) * 100);
        if (pct !== lastPct) {
          lastPct = pct;
          self.postMessage({ type: 'progress', done: doneFrames, total: totalFrames });
        }
      }
    }

    if (state.frameNumbers.length < entry.frameNumbers.length) {
      throw new Error(
        'embedding video' + entry.videoIndex + ': read ' + state.frameNumbers.length + ' of ' +
        entry.frameNumbers.length + ' planned frame(s) - refusing to write a file with dropped images.'
      );
    }
    var res = finishPaddedVideoEnc(
      state, entry.format, entry.channelOrder, entry.videoAttrs || null, entry.sourceVideoJson
    );
    perVideo.push({ videoIndex: entry.videoIndex, framesWritten: res.framesWritten });
  }

  currentDestFile.flush();
  return { success: true, perVideo: perVideo };
}

${EMBED_ENCODE_WORKER_CODE}

// HDF5 datatype class ids used by the in-place writer port (H5Tget_class).
var H5T_ENUM_CLASS = 8;
var H5T_FLOAT_CLASS = 1;

// Worker port of memberColumnTypedArray (write.ts — KEEP IN LOCKSTEP): pack one
// logical column (numbers) into the TypedArray matching an on-disk compound
// member's dtype (int/float, width, signedness). int64 -> Big(U)Int64Array.
function memberColumnTypedArrayWorker(member, values) {
  var size = member.size == null ? 8 : member.size;
  if (member.type === H5T_ENUM_CLASS) {
    // h5py's bool (the only enum written): 0 or 1.
    var flags = values.map(function (v) { return v ? 1 : 0; });
    return memberColumnTypedArrayWorker({ name: member.name, type: 0, size: size, signed: member.signed }, flags);
  }
  if (member.type === H5T_FLOAT_CLASS) {
    return size === 4 ? Float32Array.from(values) : Float64Array.from(values);
  }
  var signed = member.signed !== false;
  if (size === 8) {
    var big = values.map(function (v) { return BigInt(Math.trunc(v)); });
    return signed ? BigInt64Array.from(big) : BigUint64Array.from(big);
  }
  if (size === 1) return (signed ? Int8Array : Uint8Array).from(values);
  if (size === 2) return (signed ? Int16Array : Uint16Array).from(values);
  return (signed ? Int32Array : Uint32Array).from(values);
}

// Worker port of writeWithFileType (write.ts — KEEP IN LOCKSTEP): h5wasm's
// writer refuses an HDF5 enum (h5py's bool), so for the write the dataset's
// cached description names each enum as its base integer; the bytes go to the
// file with the dataset's own type, so they are stored as the enum values.
function writeWithFileTypeWorker(ds, write) {
  var md = ds.metadata;
  var asInt = function (m) {
    if (m.type !== H5T_ENUM_CLASS) return m;
    var out = Object.assign({}, m, { type: 0, signed: m.signed !== false });
    delete out.enum_type;
    return out;
  };
  var members = md && md.compound_type && md.compound_type.members;
  var enums = members
    ? members.filter(function (m) { return m.type === H5T_ENUM_CLASS; })
    : (md && md.type === H5T_ENUM_CLASS ? [md] : []);
  if (enums.length === 0) { write(); return; }
  // Only h5py's bool (write.ts isH5pyBool — KEEP IN LOCKSTEP).
  for (var q = 0; q < enums.length; q++) {
    if (!isH5pyBoolWorker(enums[q].size, enums[q].enum_type && enums[q].enum_type.members)) {
      throw new Error('in-place save: ' + ds.path + ' holds an enum other than a boolean, which this writer does not write - re-save the whole file instead');
    }
  }
  ds._metadata = members
    ? Object.assign({}, md, { compound_type: Object.assign({}, md.compound_type, { members: members.map(asInt) }) })
    : asInt(md);
  try { write(); } finally { delete ds._metadata; }
}

// Worker port of isH5pyBool (write.ts — KEEP IN LOCKSTEP).
function isH5pyBoolWorker(size, members) {
  var names = Object.keys(members || {}).sort();
  return (size == null ? 1 : size) === 1 && names.length === 2 &&
    names[0] === 'FALSE' && names[1] === 'TRUE' &&
    Number(members.FALSE) === 0 && Number(members.TRUE) === 1;
}

// Worker port of forEachSlice (write.ts — KEEP IN LOCKSTEP): read rows
// [0, n) in bounded slices.
var VERIFY_CHUNK_ROWS = 65536;
function forEachSliceWorker(ds, n, visit) {
  for (var start = 0; start < n; start += VERIFY_CHUNK_ROWS) {
    var end = Math.min(n, start + VERIFY_CHUNK_ROWS);
    visit(ds.slice([[start, end]]), start);
  }
}

// Worker port of verifyEnumMembers (write.ts — KEEP IN LOCKSTEP): read an
// enum-holding compound back, a bounded slice at a time, and check each enum
// member holds what was written.
function verifyEnumMembersWorker(ds, diskName, members, fields, flat, rowCount, colCount) {
  var checks = [];
  for (var k = 0; k < members.length; k++) {
    if (members[k].type === H5T_ENUM_CLASS) checks.push([k, fields.indexOf(members[k].name)]);
  }
  if (checks.length === 0) return;
  forEachSliceWorker(ds, rowCount, function (rows, start) {
    for (var r = 0; r < rows.length; r++) {
      for (var e = 0; e < checks.length; e++) {
        var mi = checks[e][0], ci = checks[e][1];
        var got = Number(rows[r] && rows[r][mi]);
        var want = flat[(start + r) * colCount + ci] ? 1 : 0;
        if (got !== want) {
          throw new Error('in-place write of ' + diskName + ' member ' + members[mi].name + ' did not take effect (row ' + (start + r) + ') - re-save the whole file instead');
        }
      }
    }
  });
}

// Worker port of writeColumnInPlace (write.ts — KEEP IN LOCKSTEP): write one
// 1-D numeric column (format 3.0) with its own type, an enum as its base int.
function writeColumnInPlaceWorker(ds, values) {
  var md = ds.metadata;
  var n = values.length;
  if (n === 0) return;
  var data = memberColumnTypedArrayWorker({ name: ds.path, type: md.type, size: md.size, signed: md.signed }, Array.from(values, Number));
  writeWithFileTypeWorker(ds, function () { ds.write_slice([[0, n]], data); });
  if (md.type === H5T_ENUM_CLASS) {
    forEachSliceWorker(ds, n, function (rows, start) {
      for (var i = 0; i < rows.length; i++) {
        if (Number(rows[i]) !== (values[start + i] ? 1 : 0)) {
          throw new Error('in-place write of ' + ds.path + ' did not take effect (row ' + (start + i) + ') - re-save the whole file instead');
        }
      }
    });
  }
}

// Worker port of writeLabelColumnsInPlace (write.ts — KEEP IN LOCKSTEP): patch
// the format 3.0 pose tables column by column (values only). Every column and
// metadata key is checked before anything is written.
function writeLabelColumnsInPlaceWorker(file, payload) {
  var node = function (p) { try { return file.get(p) || null; } catch (e) { return null; } };
  var fail = function (why) { throw new Error('in-place save: ' + why + ' - re-save the whole file instead'); };
  var writes = [];
  var columns = payload.columns || [];
  for (var c = 0; c < columns.length; c++) {
    var col = columns[c];
    var group = col.path.split('/')[0];
    if (!node(group) || node(group).type !== 'Group') fail(group + ' is not in the SLP format 3.0 layout');
    var ds = node(col.path);
    if (!ds || ds.type === 'Group') fail(col.path + ' is missing');
    if (!ds.shape || ds.shape.length !== 1 || ds.shape[0] !== col.values.length) fail(col.path + ' changed length');
    writes.push([ds, col.values]);
  }
  var keyLists = payload.metadataKeys || {};
  var tables = Object.keys(keyLists);
  for (var t = 0; t < tables.length; t++) {
    var onDisk = metadataKeysWorker(file, tables[t]).sort().join('|');
    var want = keyLists[tables[t]].slice().sort().join('|');
    if (onDisk !== want) {
      if (tables[t] === 'points' || tables[t] === 'pred_points') fail('per-point metadata (' + tables[t] + '/metadata) is not patched in place');
      fail('the metadata keys of ' + tables[t] + ' changed');
    }
  }
  var strings = payload.metadataStrings || [];
  for (var si = 0; si < strings.length; si++) {
    var sc = strings[si];
    var sds = node(sc.path);
    if (!sds || !sds.shape || sds.shape[0] !== sc.values.length) fail(sc.path + ' changed length');
    var stored = Array.from(sds.value, function (v) { return v instanceof Uint8Array ? new TextDecoder().decode(v) : String(v); });
    for (var r = 0; r < stored.length; r++) {
      if (sc.present && sc.present[r] === 0) continue;
      if (stored[r] !== sc.values[r]) fail('a string value of ' + sc.path + ' changed');
    }
  }
  var presence = payload.metadataPresence || [];
  for (var pi = 0; pi < presence.length; pi++) {
    if (!!node(presence[pi].path) !== presence[pi].present) fail('which records hold ' + presence[pi].path + ' changed');
  }
  for (var w = 0; w < writes.length; w++) writeColumnInPlaceWorker(writes[w][0], writes[w][1]);
}

// The metadata keys of a 3.0 table that readers read (write.ts
// readMetadataKeysInPlace — KEEP IN LOCKSTEP).
function metadataKeysWorker(file, table) {
  var get = function (p) { try { return file.get(p) || null; } catch (e) { return null; } };
  var md = get(table + '/metadata');
  if (!md || md.type !== 'Group') return [];
  var out = [];
  var keys = md.keys();
  for (var i = 0; i < keys.length; i++) {
    var g = get(table + '/metadata/' + keys[i]);
    if (!g || g.type !== 'Group' || g.keys().indexOf('values') < 0) continue;
    var v = get(table + '/metadata/' + keys[i] + '/values');
    if (!v || v.type === 'Group' || !v.shape || v.shape.length !== 1) continue;
    var ty = v.metadata && v.metadata.type;
    if (ty === 0 || ty === 1 || ty === 3 || ty === 8) out.push(keys[i]);
  }
  return out;
}

// Worker port of writeOneTableInPlace (write.ts — KEEP IN LOCKSTEP): overwrite
// one already-open dataset from a row-major Float64Array (\`flat\`), resizing first
// when the row count changed, handling BOTH flat 2-D and 1-D compound layouts.
// Creates the dataset (chunked flat) if absent AND non-empty. NEVER touches a
// video group.
function writeOneTableInPlaceWorker(file, diskName, fields, flat, rowCount, colCount, dtype) {
  var ds = file.get(diskName);
  if (!ds) {
    if (rowCount === 0) return;
    var chunkRows = Math.max(1, Math.min(8192, rowCount));
    file.create_dataset({
      name: diskName,
      data: flat,
      shape: [rowCount, colCount],
      maxshape: [null, colCount],
      chunks: [chunkRows, colCount],
      dtype: dtype
    });
    setStringAttrWorker(file.get(diskName), 'field_names', JSON.stringify(fields));
    return;
  }
  var md = ds.metadata;
  var members = md && md.compound_type && md.compound_type.members;
  var isCompound = !!(members && members.length > 0);
  var curRows = (ds.shape && ds.shape[0]) || 0;

  if (curRows !== rowCount) {
    ds.resize(isCompound ? [rowCount] : [rowCount, colCount]);
    // h5wasm silently no-ops resize on a non-resizable dataset — read the shape
    // back and THROW so a short write / ghost rows can't corrupt the file (KEEP
    // IN LOCKSTEP with writeOneTableInPlace in write.ts).
    var newRows = (ds.shape && ds.shape[0]);
    if (newRows === undefined || newRows === null) newRows = -1;
    if (newRows !== rowCount) {
      throw new Error('in-place resize of ' + diskName + ' did not take effect (had ' + curRows + ' rows, wanted ' + rowCount + ', got ' + newRows + '); the dataset is not resizable - re-save the whole file instead');
    }
  }
  if (rowCount === 0) return;
  if (isCompound) {
    var fieldIndex = {};
    for (var fi = 0; fi < fields.length; fi++) fieldIndex[fields[fi]] = fi;
    var columns = new Map();
    for (var mi = 0; mi < members.length; mi++) {
      var m = members[mi];
      var ci = fieldIndex[m.name];
      if (ci === undefined) {
        throw new Error('in-place update for ' + diskName + ' is missing compound member ' + m.name);
      }
      var colVals = new Array(rowCount);
      for (var r = 0; r < rowCount; r++) colVals[r] = flat[r * colCount + ci];

      columns.set(m.name, memberColumnTypedArrayWorker(m, colVals));
    }
    writeWithFileTypeWorker(ds, function () { ds.write_slice([[0, rowCount]], columns); });
    verifyEnumMembersWorker(ds, diskName, members, fields, flat, rowCount, colCount);
  } else {
    ds.write_slice([[0, rowCount], [0, colCount]], flat);
  }
}

// Worker port of writeLabelTablesInPlace (write.ts — KEEP IN LOCKSTEP): patch the
// label tables of the open DEST file (openWrite) from the transferred update, then
// (if set) overwrite /skeletons_json and replace the /metadata json attr. Payload tables carry
// pre-flattened Float64Array columns (row-major) to avoid structured-cloning a
// number[][]. Flushes at the end. Never opens a video group.
function updateLabelsInPlace(payload) {
  if (!currentDestFile) throw new Error('updateLabelsInPlace: no dest file open (call openWrite first)');
  // Backstops kept in lockstep with writeLabelTablesInPlace (write.ts): refuse
  // labels loaded view-only, and a file whose pose tables are in the SLP
  // format 3.0 layout (groups of columns), before anything is written.
  if (payload.sourceAccess === 'view') {
    throw new Error('updateLabelsInPlace: these labels were loaded from an SLP format 3.0 file for viewing only (format3: "view") and cannot be saved');
  }
  // Before anything is written: skeletons that don't fit the dataset, and
  // skeletons carried only in the metadata of a file that keeps them in it.
  checkSkeletonsJsonFitsWorker(currentDestFile, payload.skeletonsJson);
  checkSkeletonsCarriedWorker(currentDestFile, payload);
  if (payload.layout === 'v3') {
    writeLabelColumnsInPlaceWorker(currentDestFile, payload);
    writeSkeletonsJsonInPlaceWorker(currentDestFile, payload.skeletonsJson);
    writeMetadataJsonInPlaceWorker(currentDestFile, payload.metadataJson);
    currentDestFile.flush();
    return { success: true };
  }
  var poseTables = ['frames', 'instances', 'points', 'pred_points'];
  for (var p = 0; p < poseTables.length; p++) {
    var node = currentDestFile.get(poseTables[p]);
    if (node && node.type === 'Group') {
      throw new Error('in-place save: "' + poseTables[p] + '" is in the SLP format 3.0 layout, which this version cannot patch — re-save the whole file instead');
    }
  }
  var tables = payload.tables || [];
  for (var t = 0; t < tables.length; t++) {
    var tb = tables[t];
    var flat = tb.flat instanceof Float64Array ? tb.flat : new Float64Array(tb.flat);
    writeOneTableInPlaceWorker(currentDestFile, tb.name, tb.fields, flat, tb.rowCount, tb.colCount, tb.dtype);
  }
  writeSkeletonsJsonInPlaceWorker(currentDestFile, payload.skeletonsJson);
  writeMetadataJsonInPlaceWorker(currentDestFile, payload.metadataJson);
  currentDestFile.flush();
  return { success: true };
}

// The '/skeletons_json' dataset of an open file, or null (mirrors write.ts's
// skeletonsDatasetOf - KEEP IN LOCKSTEP).
function skeletonsDatasetWorker(file) {
  try {
    var ds = file.get('skeletons_json');
    return ds && ds.type !== 'Group' ? ds : null;
  } catch (e) {
    return null;
  }
}

// Worker port of writeSkeletonsJsonInPlace (write.ts - KEEP IN LOCKSTEP):
// overwrite the '/skeletons_json' value when the payload carries skeletons and
// the file has the dataset. h5wasm cannot delete a dataset, so it keeps its
// S<n> size and the text is NUL-padded; longer text throws (the gate refuses
// it first).
function writeSkeletonsJsonInPlaceWorker(file, skeletonsJson) {
  if (skeletonsJson === undefined || skeletonsJson === null) return;
  checkSkeletonsJsonFitsWorker(file, skeletonsJson);
  var ds = skeletonsDatasetWorker(file);
  if (!ds) return;
  ds.write_slice([], skeletonsJson);
}

// Worker port of checkSkeletonsCarried (write.ts - KEEP IN LOCKSTEP): refuse
// an update whose metadataJson holds skeletons (skeletons/nodes keys) without
// skeletonsJson, for a file that keeps its skeletons in '/skeletons_json'.
function checkSkeletonsCarriedWorker(file, payload) {
  var md = payload.metadataJson;
  var sk = payload.skeletonsJson;
  if (md === undefined || md === null) return;
  if (sk !== undefined && sk !== null) return;
  if (!skeletonsDatasetWorker(file)) return;
  var holds = false;
  try {
    var parsed = JSON.parse(md);
    holds = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
      ('skeletons' in parsed || 'nodes' in parsed);
  } catch (e) {}
  if (holds) {
    throw new Error("in-place save: this file stores its skeletons in the /skeletons_json dataset, but update.metadataJson holds skeletons (its skeletons/nodes keys) and update.skeletonsJson is not set, so a skeleton edit would be lost; pass skeletonsJson (buildSkeletonsJson(labels)) with the update, or build the metadata with buildMetadataJson(labels, { omitSkeletons: true }) — nothing was written");
  }
}

// Worker port of checkSkeletonsJsonFits (write.ts - KEEP IN LOCKSTEP).
function checkSkeletonsJsonFitsWorker(file, skeletonsJson) {
  if (skeletonsJson === undefined || skeletonsJson === null) return;
  var ds = skeletonsDatasetWorker(file);
  if (!ds) return;
  var bytes = new TextEncoder().encode(skeletonsJson).length;
  var stored = Number((ds.metadata && ds.metadata.size) || 0);
  if (bytes > stored) {
    throw new Error('in-place save: the skeletons grew to ' + bytes + ' bytes of JSON, past the ' + stored + ' bytes the /skeletons_json dataset stores; an in-place save cannot enlarge it — re-save the whole file instead');
  }
}

// Worker port of writeMetadataJsonInPlace (write.ts - KEEP IN LOCKSTEP):
// replace the /metadata json attr when the payload carries it, without the
// legacy skeletons/nodes keys in a file that has '/skeletons_json'.
function writeMetadataJsonInPlaceWorker(file, metadataJson) {
  if (metadataJson === undefined || metadataJson === null) return;
  if (skeletonsDatasetWorker(file)) {
    try {
      var parsed = JSON.parse(metadataJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        delete parsed.skeletons;
        delete parsed.nodes;
        metadataJson = JSON.stringify(parsed);
      }
    } catch (e) {}
  }
  var mg = file.get('metadata');
  if (mg) {
    try { mg.delete_attribute('json'); } catch (e) {}
    setStringAttrWorker(mg, 'json', metadataJson);
  }
}

function getKeys(path) {
  if (!currentFile) throw new Error('No file open');
  const item = path === '/' || !path ? currentFile : currentFile.get(path);
  if (!item) throw new Error('Path not found: ' + path);
  return item.keys ? item.keys() : [];
}

function serializeAttrValue(attr) {
  if (!attr) return null;
  // h5wasm Attribute objects have a .value property
  const val = attr.value !== undefined ? attr.value : attr;
  // Convert Uint8Array to string for JSON attributes
  if (val instanceof Uint8Array) {
    return { value: new TextDecoder().decode(val) };
  }
  // Wrap primitive values to preserve structure
  return { value: val };
}

function getAttr(path, name) {
  if (!currentFile) throw new Error('No file open');
  const item = path === '/' || !path ? currentFile : currentFile.get(path);
  if (!item) throw new Error('Path not found: ' + path);
  const attrs = item.attrs;
  const attr = attrs?.[name];
  return serializeAttrValue(attr);
}

function getAttrs(path) {
  if (!currentFile) throw new Error('No file open');
  const item = path === '/' || !path ? currentFile : currentFile.get(path);
  if (!item) throw new Error('Path not found: ' + path);
  const rawAttrs = item.attrs || {};
  // Serialize all attributes for proper transfer through postMessage
  const serialized = {};
  for (const key of Object.keys(rawAttrs)) {
    serialized[key] = serializeAttrValue(rawAttrs[key]);
  }
  return serialized;
}

function getDatasetMeta(path) {
  if (!currentFile) throw new Error('No file open');
  const dataset = currentFile.get(path);
  if (!dataset) throw new Error('Dataset not found: ' + path);
  return {
    shape: dataset.shape,
    dtype: dataset.dtype,
    metadata: dataset.metadata
  };
}

// Read a fixed-size 1-D compound dataset column-wise straight from the record
// blob, skipping h5wasm's Dataset.value (which allocates ~8 Uint8Array.slice per
// record — the dominant cost of opening a large project). Mirrors
// readCompoundColumnsManual in ./h5-compound.ts (keep them in lockstep). Returns
// { columns: { memberName: Float64Array }, buffers: ArrayBuffer[] } — the buffers
// are the postMessage transfer list so the columns move to the main thread
// instead of being structured-cloned. Returns null (caller falls back to .value)
// for anything not a plain-numeric compound. Values match .value except int64
// comes back as number (every consumer routes these through Number()).
function readCompoundColumnsWorker(dataset, M) {
  const md = dataset.metadata;
  const members = md && md.compound_type && md.compound_type.members;
  if (!members || !members.length || (md && md.vlen)) return null;
  const shape = dataset.shape;
  if (!shape || shape.length !== 1) return null;
  const recSize = md.size;
  if (!recSize || recSize <= 0) return null;
  for (let k = 0; k < members.length; k++) {
    const mt = members[k];
    if (mt.type !== 0 && mt.type !== 1 && mt.type !== 8) return null;
    if (mt.type === 1 && mt.size !== 8 && mt.size !== 4) return null;
    if (mt.size !== 1 && mt.size !== 2 && mt.size !== 4 && mt.size !== 8) return null;
  }
  if (!(M && M._malloc && M.get_dataset_data && M.HEAPU8 && M._free)) return null;
  const n = shape[0];
  // Columns are Float64Array (every SLEAP field — coords, scores, and integer
  // id/index columns up to 2^53 — is exact in f64) so their backing buffers can
  // be TRANSFERRED to the main thread instead of structured-cloned. \`buffers\`
  // is the postMessage transfer list.
  const columns = {};
  const buffers = [];
  if (n === 0) {
    for (let z = 0; z < members.length; z++) {
      const c = new Float64Array(0);
      columns[members[z].name] = c;
      buffers.push(c.buffer);
    }
    return { columns: columns, buffers: buffers };
  }
  const nbytes = recSize * n;
  const dptr = M._malloc(nbytes);
  if (!dptr) return null;
  let buf;
  try {
    M.get_dataset_data(dataset.file_id, dataset.path, [BigInt(n)], [0n], [1n], BigInt(dptr));
    buf = M.HEAPU8.slice(dptr, dptr + nbytes);
  } finally {
    M._free(dptr);
  }
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let j = 0; j < members.length; j++) {
    const m = members[j];
    const col = new Float64Array(n);
    const off = m.offset, sz = m.size, isFloat = (m.type === 1);
    const signed = (m.signed !== false), le = (m.littleEndian !== false);
    for (let i = 0; i < n; i++) {
      const p = i * recSize + off;
      let v;
      if (isFloat) v = sz === 8 ? dv.getFloat64(p, le) : dv.getFloat32(p, le);
      else if (sz === 1) v = signed ? dv.getInt8(p) : dv.getUint8(p);
      else if (sz === 2) v = signed ? dv.getInt16(p, le) : dv.getUint16(p, le);
      else if (sz === 4) v = signed ? dv.getInt32(p, le) : dv.getUint32(p, le);
      else v = Number(signed ? dv.getBigInt64(p, le) : dv.getBigUint64(p, le));
      col[i] = v;
    }
    columns[m.name] = col;
    buffers.push(col.buffer);
  }
  return { columns: columns, buffers: buffers };
}

function getDatasetValue(path, slice) {
  if (!currentFile) throw new Error('No file open');
  const dataset = currentFile.get(path);
  if (!dataset) throw new Error('Dataset not found: ' + path);

  // Variable-length (vlen) datasets: h5wasm's high-level dataset.slice() corrupts
  // the heap here — its post-read reclaim walks the FULL dataset dataspace over a
  // single-element buffer (intermittent "memory access out of bounds" / abort).
  // So NEVER call dataset.slice() on a vlen dataset. For a single-element slice we
  // read the one hvl_t manually and free only that element (mirrors
  // readVlenElementManual in ../../video/embedded-frame.ts — keep them in lockstep).
  const M = h5wasmModule && h5wasmModule.Module;
  const md = dataset.metadata;
  const vlenClass = (M && M.H5T_class_t && M.H5T_class_t.H5T_VLEN) ? M.H5T_class_t.H5T_VLEN.value : 9;
  const isVlen = !!(md && (md.vlen === true || md.type === vlenClass));
  if (isVlen) {
    const single = slice && Array.isArray(slice) && slice.length === 1 &&
      Array.isArray(slice[0]) && slice[0].length === 2;
    if (single && md.size === 8 && M && M._malloc && M.get_dataset_data && M.HEAPU8) {
      const index = slice[0][0];
      const dataPtr = M._malloc(md.size);
      let out;
      try {
        M.get_dataset_data(dataset.file_id, dataset.path, [1n], [BigInt(index)], [1n], BigInt(dataPtr));
        // HEAPU32 isn't exported; build the view over HEAPU8.buffer each call
        // (heap growth can detach the previous ArrayBuffer).
        const u32 = new Uint32Array(M.HEAPU8.buffer, Number(dataPtr), 2);
        const len = u32[0];
        const blobPtr = u32[1];
        out = blobPtr ? M.HEAPU8.slice(blobPtr, blobPtr + len) : new Uint8Array(0);
        if (blobPtr) M._free(blobPtr); // free ONLY the inner blob
      } finally {
        M._free(dataPtr);
      }
      return {
        value: { type: 'typedarray', dtype: 'Uint8Array', buffer: out.buffer, byteOffset: out.byteOffset, length: out.length },
        shape: dataset.shape,
        dtype: dataset.dtype,
        transferables: [out.buffer]
      };
    }
    // Can't do the manual single-element read (whole read, or unexpected hvl_t
    // size). Read the whole vlen dataset (safe) and return the array of blobs;
    // the caller indexes into it. structuredClone copies it (no transfer).
    return {
      value: dataset.value,
      shape: dataset.shape,
      dtype: dataset.dtype,
      transferables: []
    };
  }

  // Fixed-size compound full read (frames/instances/points/pred_points): return
  // per-member columns read directly from the record blob, skipping h5wasm's slow
  // Dataset.value. normalizeStructData accepts a { field: array } record as-is, so
  // no caller change is needed; falls through to .value when not applicable.
  if (!slice) {
    const res = readCompoundColumnsWorker(dataset, M);
    if (res) {
      return {
        value: { type: 'columns', columns: res.columns },
        shape: dataset.shape,
        dtype: dataset.dtype,
        transferables: res.buffers
      };
    }
  }

  // Non-vlen: hyperslab slice or whole read as requested.
  let value;
  if (slice && Array.isArray(slice)) {
    value = dataset.slice(slice);
  } else {
    value = dataset.value;
  }

  // Prepare for transfer
  const transferables = [];
  let transferValue = value;

  if (ArrayBuffer.isView(value)) {
    // TypedArray - transfer the underlying buffer
    transferValue = {
      type: 'typedarray',
      dtype: value.constructor.name,
      buffer: value.buffer,
      byteOffset: value.byteOffset,
      length: value.length
    };
    transferables.push(value.buffer);
  } else if (value instanceof ArrayBuffer) {
    transferValue = { type: 'arraybuffer', buffer: value };
    transferables.push(value);
  }

  return {
    value: transferValue,
    shape: dataset.shape,
    dtype: dataset.dtype,
    transferables
  };
}

// Shared best-effort cleanup logger for closeFile/closeAppendFiles — FS.unlink/
// FS.rmdir/FS.unmount failures during teardown are non-fatal (the worker is
// closing this file/mount regardless) but shouldn't be silently swallowed.
function warnCleanup(op, path, e) {
  try {
    var msg = '[h5-worker] cleanup ' + op + '(' + path + ') failed: ' + (e && (e.message || e.errno || e));
    if (typeof console !== 'undefined' && console.warn) console.warn(msg);
  } catch (_) {}
}

// Tear down the dual-bridge SOURCE + DEST files/mounts (openAppend /
// appendEmbeddedVideos). Safe to call when neither is open (e.g. the single-file
// paths never touch these globals). Called from closeFile() so a plain 'close'
// message cleans up dual-bridge state too, and from openAppend() itself so a
// second openAppend without an intervening close doesn't leak the first pair of
// MEMFS mounts.
function closeAppendFiles() {
  encodeState = null;
  if (currentSourceFile) {
    try { currentSourceFile.close(); } catch (e) {}
    currentSourceFile = null;
  }
  if (currentDestFile) {
    try { currentDestFile.close(); } catch (e) {}
    currentDestFile = null;
  }
  // Flush + close the OPFS sync handle AFTER the h5wasm File close above (that
  // close flushes h5wasm's buffered writes through the device into the handle).
  if (currentOpfsHandle) {
    try { currentOpfsHandle.flush(); } catch (e) {}
    try { currentOpfsHandle.close(); } catch (e) {}
    currentOpfsHandle = null;
  }
  if (sourceMountPath && FS) {
    if (sourceMountIsWorkerfs) {
      // WORKERFS source (openAppendOpfs): unmount before rmdir (unlink would fail).
      try { FS.unmount(sourceMountPath); } catch (e) { warnCleanup('unmount', sourceMountPath, e); }
      try { FS.rmdir(sourceMountPath); } catch (e) { warnCleanup('rmdir', sourceMountPath, e); }
    } else {
      var srcPath = sourceMountPath + '/' + sourceMountFilename;
      try { FS.unlink(srcPath); } catch (e) { warnCleanup('unlink', srcPath, e); }
      try { FS.rmdir(sourceMountPath); } catch (e) { warnCleanup('rmdir', sourceMountPath, e); }
    }
    sourceMountPath = null;
    sourceMountFilename = null;
    sourceMountIsWorkerfs = false;
  }
  if (destMountPath && FS) {
    var dstPath = destMountPath + '/' + destMountFilename;
    try { FS.unlink(dstPath); } catch (e) { warnCleanup('unlink', dstPath, e); }
    try { FS.rmdir(destMountPath); } catch (e) { warnCleanup('rmdir', destMountPath, e); }
    destMountPath = null;
    destMountFilename = null;
  }
}

function closeFile() {
  if (currentFile) {
    try { currentFile.close(); } catch (e) {}
    currentFile = null;
  }
  if (mountPath && FS) {
    // Cleanup sequence depends on how the file was mounted. FS.rmdir requires
    // an empty dir; FS.rmdir on a file path fails with errno 54. Without the
    // right sequence per mount type, repeated open/close cycles leak MEMFS
    // entries (and for 'buffer' mounts, the entire file bytes) for the lifetime
    // of the worker.
    if (mountType === 'buffer') {
      // mountPath is the file; parent dir was created by FS.mkdir.
      var parent = mountPath.substring(0, mountPath.lastIndexOf('/'));
      try { FS.unlink(mountPath); } catch (e) { warnCleanup('unlink', mountPath, e); }
      try { FS.rmdir(parent); } catch (e) { warnCleanup('rmdir', parent, e); }
    } else if (mountType === 'remote' || mountType === 'range' || mountType === 'writerange') {
      // mountPath is the dir containing the lazy / range-backed file.
      var lazyPath = mountPath + '/' + currentFilename;
      try { FS.unlink(lazyPath); } catch (e) { warnCleanup('unlink', lazyPath, e); }
      try { FS.rmdir(mountPath); } catch (e) { warnCleanup('rmdir', mountPath, e); }
    } else if (mountType === 'local') {
      // WORKERFS mount must be unmounted before rmdir.
      try { FS.unmount(mountPath); } catch (e) { warnCleanup('unmount', mountPath, e); }
      try { FS.rmdir(mountPath); } catch (e) { warnCleanup('rmdir', mountPath, e); }
    } else {
      // Unknown mount type — best effort rmdir (preserves pre-existing behavior).
      try { FS.rmdir(mountPath); } catch (e) { warnCleanup('rmdir', mountPath, e); }
    }
    mountPath = null;
    mountType = null;
    currentFilename = null;
  }
  closeAppendFiles();
}
`;

/**
 * Create a Web Worker from the inline code.
 * @returns Worker instance ready for HDF5 streaming operations
 */
export function createH5Worker(): Worker {
  const blob = new Blob([H5_WORKER_CODE], { type: "application/javascript" });
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url);

  // Clean up blob URL after worker loads
  worker.addEventListener(
    "error",
    () => {
      URL.revokeObjectURL(url);
    },
    { once: true },
  );

  return worker;
}

/**
 * Message types for worker communication.
 */
export type H5WorkerMessageType =
  | "init"
  | "openUrl"
  | "openLocal"
  | "openBuffer"
  | "openRange"
  | "openAppend"
  | "appendEmbeddedVideos"
  | "beginEncodedVideo"
  | "appendEncodedFrame"
  | "endEncodedVideo"
  | "openWrite"
  | "openWriteOpfs"
  | "openAppendOpfs"
  | "updateLabelsInPlace"
  | "getKeys"
  | "getAttr"
  | "getAttrs"
  | "getDatasetMeta"
  | "getDatasetValue"
  | "close";

export interface H5WorkerMessage {
  type: H5WorkerMessageType;
  payload?: Record<string, unknown>;
  id: number;
}

export interface H5WorkerResponse {
  id: number;
  success: boolean;
  error?: string;
  [key: string]: unknown;
}
