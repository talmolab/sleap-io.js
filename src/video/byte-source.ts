// src/video/byte-source.ts
//
// Random-access byte sources shared by the backends that parse a container
// themselves and read only the byte ranges they need (`.seq`, TIFF).
//
// One interface, `ByteSource`, with adapters for every input the video factory
// accepts:
//   - `BlobByteSource`  — a browser `File`/`Blob` (`Blob.slice`, lazy on disk);
//   - `RangeByteSource` — the `RangeSource` interface from `backend.ts` (e.g. a
//     Tauri `read_range` command), so a multi-GB file never enters memory whole;
//   - `UrlByteSource`   — HTTP range requests (falls back to one full download
//     when the server ignores `Range`, as `Mp4BoxVideoBackend` does);
//   - a file path, through a factory registered by the Node entry point
//     (`byte-source-node.ts`), so `node:fs` never enters the browser graph.
//
// Browser-safe: no Node-only imports.

import { type RangeSource, isRangeSource } from "./backend.js";
import {
  RemoteIOError,
  fetchRetrying,
  identityHeaders,
  statusToMessage,
} from "../io/remote.js";

/**
 * Random-access reader over the bytes of a file. Implementations: a `Blob`
 * ({@link BlobByteSource}), a {@link RangeSource} ({@link RangeByteSource}), an
 * HTTP URL ({@link UrlByteSource}) and, on Node, a file descriptor (registered
 * by `byte-source-node.ts`).
 */
export interface ByteSource {
  /** Total size of the source in bytes. */
  size(): Promise<number>;
  /** Read `length` bytes starting at `offset` (clamped to EOF). */
  read(offset: number, length: number): Promise<Uint8Array>;
  /** Release any underlying handle. */
  close(): void;
}

/** `Blob`/`File`-backed byte source (browser-safe). */
export class BlobByteSource implements ByteSource {
  private blob: Blob;
  constructor(blob: Blob) {
    this.blob = blob;
  }
  async size(): Promise<number> {
    return this.blob.size;
  }
  async read(offset: number, length: number): Promise<Uint8Array> {
    const end = Math.min(offset + length, this.blob.size);
    if (end <= offset) return new Uint8Array(0);
    const buf = await this.blob.slice(offset, end).arrayBuffer();
    return new Uint8Array(buf);
  }
  close(): void {
    // Nothing to release for a Blob.
  }
}

/** Byte source over bytes already in memory. */
export class MemoryByteSource implements ByteSource {
  constructor(private readonly bytes: Uint8Array) {}
  async size(): Promise<number> {
    return this.bytes.length;
  }
  async read(offset: number, length: number): Promise<Uint8Array> {
    const end = Math.min(offset + length, this.bytes.length);
    if (end <= offset) return new Uint8Array(0);
    return this.bytes.subarray(offset, end);
  }
  close(): void {
    // Nothing to release.
  }
}

/**
 * Byte source over a {@link RangeSource}. Reads are clamped to `size`. The
 * range source is owned by the caller; `close()` calls its optional `close`
 * when it has one.
 */
export class RangeByteSource implements ByteSource {
  private src: RangeSource & { close?: () => void };
  constructor(src: RangeSource) {
    this.src = src;
  }
  async size(): Promise<number> {
    return this.src.size;
  }
  async read(offset: number, length: number): Promise<Uint8Array> {
    const end = Math.min(offset + length, this.src.size);
    if (end <= offset) return new Uint8Array(0);
    return this.src.readRange(offset, end - offset);
  }
  close(): void {
    this.src.close?.();
  }
}

/**
 * Byte source over an HTTP(S) URL. {@link UrlByteSource.open} probes with
 * `Range: bytes=0-0`; a `206` with a `Content-Range` total enables ranged reads,
 * otherwise the whole body is downloaded once and served from memory.
 */
export class UrlByteSource implements ByteSource {
  private constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly total: number,
    private readonly blob: Blob | null,
  ) {}

  /** Probe the server and build a source. Throws `RemoteIOError` on HTTP errors. */
  static async open(
    url: string,
    headers: Record<string, string> = {},
  ): Promise<UrlByteSource> {
    const probe = await fetchRetrying(url, {
      headers: { ...identityHeaders(headers), Range: "bytes=0-0" },
    });
    const contentType = probe.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.startsWith("text/html")) {
      throw new Error(
        `Expected binary data for "${url}" but received ${contentType}.`,
      );
    }
    if (probe.status === 206) {
      const match = probe.headers.get("Content-Range")?.match(/\/(\d+)$/);
      if (match) {
        // Drain the 1-byte body so the connection can be reused.
        await probe.arrayBuffer().catch(() => undefined);
        return new UrlByteSource(url, headers, Number(match[1]), null);
      }
    }
    if (!probe.ok) {
      throw new RemoteIOError({
        message: statusToMessage(probe.status),
        url,
        status: probe.status,
      });
    }
    // No range support: one full download.
    const blob = await probe.blob();
    return new UrlByteSource(url, headers, blob.size, blob);
  }

  async size(): Promise<number> {
    return this.total;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    const end = Math.min(offset + length, this.total);
    if (end <= offset) return new Uint8Array(0);
    if (this.blob) {
      return new Uint8Array(await this.blob.slice(offset, end).arrayBuffer());
    }
    const response = await fetchRetrying(this.url, {
      headers: {
        ...identityHeaders(this.headers),
        Range: `bytes=${offset}-${end - 1}`,
      },
    });
    if (!response.ok) {
      throw new RemoteIOError({
        message: statusToMessage(response.status),
        url: this.url,
        status: response.status,
      });
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    // A server that answers 200 to a ranged request sends the whole body.
    if (response.status === 200 && bytes.length > end - offset) {
      return bytes.slice(offset, end);
    }
    return bytes;
  }

  close(): void {
    // Nothing to release.
  }
}

/** Factory for a file-path byte source; registered by the Node entry point. */
export type FileByteSourceFactory = (path: string) => ByteSource;

let fileByteSourceFactory: FileByteSourceFactory | null = null;

/**
 * Register the file-path byte source factory (the Node entry point registers a
 * `node:fs` one, see `byte-source-node.ts`). A desktop app can register its own
 * (e.g. backed by a native range-read command). `null` unregisters.
 */
export function setFileByteSourceFactory(
  factory: FileByteSourceFactory | null,
): void {
  fileByteSourceFactory = factory;
}

/** Whether a file-path byte source factory is registered. */
export function hasFileByteSourceFactory(): boolean {
  return fileByteSourceFactory !== null;
}

/**
 * Open a byte source for a local file path through the registered factory.
 *
 * @throws If no factory is registered (browser entry without one).
 */
export function createFileByteSource(path: string): ByteSource {
  if (!fileByteSourceFactory) {
    throw new Error(
      `Reading "${path}" from a path requires the Node entry point ` +
        "(`@talmolab/sleap-io.js`) or a registered byte source " +
        "(setFileByteSourceFactory). In the browser, pass a File/Blob or a " +
        "RangeSource instead.",
    );
  }
  return fileByteSourceFactory(path);
}

/** Inputs {@link openByteSource} accepts. */
export type ByteSourceInput = string | Blob | RangeSource | ByteSource;

function isByteSource(value: unknown): value is ByteSource {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ByteSource).read === "function" &&
    typeof (value as ByteSource).size === "function" &&
    typeof (value as ByteSource).close === "function"
  );
}

/**
 * Open a {@link ByteSource} for any supported input: a `File`/`Blob`, a
 * {@link RangeSource}, an existing `ByteSource` (returned as is), an `http(s)`
 * URL (ranged reads), or a local path (registered factory).
 *
 * @param isUrl Predicate deciding whether a string is a URL (callers pass the
 *   shared `isUrl` from `io/remote.ts`, after any scheme rewriting).
 */
export async function openByteSource(
  input: ByteSourceInput,
  opts: { headers?: Record<string, string>; isUrl?: boolean } = {},
): Promise<ByteSource> {
  if (isByteSource(input)) return input;
  if (isRangeSource(input)) return new RangeByteSource(input);
  if (typeof Blob !== "undefined" && input instanceof Blob) {
    return new BlobByteSource(input);
  }
  const path = input as string;
  if (opts.isUrl) return UrlByteSource.open(path, opts.headers ?? {});
  return createFileByteSource(path);
}
