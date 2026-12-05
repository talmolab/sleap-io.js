// src/video/byte-source-node.ts
//
// Node-only registration of a `node:fs`-backed byte source for file paths, used
// by the backends that read byte ranges themselves (`.seq`, TIFF).
//
// Imported by the Node entry point (`src/index.ts`, via `seq-node.ts`) and the
// bun test preload (`bunfig.toml`), but NEVER by the browser entry
// (`src/index.browser.ts`), so the browser module graph contains no Node-only
// imports (issue #70).

import * as fs from "node:fs";
import { type ByteSource, setFileByteSourceFactory } from "./byte-source.js";

/**
 * Random-access byte source backed by a `node:fs` file descriptor (opened on
 * the first read). Reads are clamped to the file size. After {@link close},
 * reads reject instead of reopening the file, so a read still in flight when
 * its owner closes cannot leak a descriptor (which would keep the file locked
 * on Windows).
 */
export class NodeFileByteSource implements ByteSource {
  private path: string;
  private fd: number | null = null;
  private fileSize: number | null = null;
  private closed = false;

  constructor(path: string) {
    this.path = path;
  }

  private ensureOpen(): number {
    if (this.closed) {
      throw new Error(`Byte source for "${this.path}" is closed.`);
    }
    if (this.fd === null) {
      this.fd = fs.openSync(this.path, "r");
    }
    return this.fd;
  }

  async size(): Promise<number> {
    if (this.fileSize === null) {
      this.fileSize = fs.statSync(this.path).size;
    }
    return this.fileSize;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    if (this.closed) {
      throw new Error(`Byte source for "${this.path}" is closed.`);
    }
    // Clamp to EOF (the ByteSource contract): a corrupt length must not
    // allocate more than the file holds.
    const end = Math.min(offset + length, await this.size());
    if (end <= offset) return new Uint8Array(0);
    const n = end - offset;
    const buf = Buffer.alloc(n);
    // No await between opening (or the closed check) and the read.
    const fd = this.ensureOpen();
    const bytesRead = fs.readSync(fd, buf, 0, n, offset);
    // Copy into a standalone, exactly-sized Uint8Array (a fresh buffer keeps
    // byteOffset 0 for safe DataView / typed-array construction).
    return new Uint8Array(buf.subarray(0, bytesRead));
  }

  close(): void {
    this.closed = true;
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    }
  }
}

setFileByteSourceFactory((path) => new NodeFileByteSource(path));
