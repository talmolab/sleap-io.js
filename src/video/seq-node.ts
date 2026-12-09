// src/video/seq-node.ts
//
// Node-only registration of a `node:fs`-backed byte source for `.seq` files.
//
// Imported by the Node entry point (`src/index.ts`) and the bun test preload
// (`bunfig.toml`), but NEVER by the browser entry (`src/index.browser.ts`).
// The byte source itself now lives in `byte-source-node.ts` and is shared with
// the TIFF backend; this module keeps the old import path and export working.

import { NodeFileByteSource } from "./byte-source-node.js";

export { NodeFileByteSource };
