/**
 * UrlByteSource against servers that mishandle HTTP Range: no readable
 * Content-Range (as in a browser when a cross-origin server does not expose
 * it), Range ignored, and replies that are not the bytes asked for. `fetch` is
 * stubbed; nothing touches the network.
 */
import { describe, it, expect, afterEach } from "../bun-test";
import { UrlByteSource } from "../../src/video/byte-source";
import { TiffVideoBackend } from "../../src/video/tiff-video";
import { RemoteIOError } from "../../src/io/remote";
import { fill, makeTiff } from "./tiff-writer";

const URL_ = "https://example.test/stack.tif";
const FILE = Uint8Array.from(fill(1000, (i) => i % 251));
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Stub `fetch`; `reply` gets the requested range (null without `Range`). */
function serve(
  reply: (range: [number, number] | null, n: number) => Response,
): (string | null)[] {
  const ranges: (string | null)[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const header = new Headers(init?.headers).get("range");
    ranges.push(header);
    const m = header?.match(/bytes=(\d+)-(\d+)/);
    return reply(m ? [Number(m[1]), Number(m[2])] : null, ranges.length);
  }) as unknown as typeof fetch;
  return ranges;
}

const whole = (bytes: Uint8Array) => new Response(bytes.slice());
const part = (
  bytes: Uint8Array,
  [a, b]: [number, number],
  contentRange?: string | null,
) => {
  const headers: Record<string, string> = {};
  if (contentRange !== null) {
    headers["Content-Range"] =
      contentRange ?? `bytes ${a}-${b}/${bytes.length}`;
  }
  return new Response(bytes.slice(a, b + 1), { status: 206, headers });
};

describe("UrlByteSource.open", () => {
  for (const hidden of [null, "bytes 0-0/*"]) {
    it(`206 with Content-Range ${hidden}: downloads the whole file`, async () => {
      const ranges = serve((r) => (r ? part(FILE, r, hidden) : whole(FILE)));
      const src = await UrlByteSource.open(URL_);
      expect(await src.size()).toBe(1000);
      expect(await src.read(990, 50)).toEqual(FILE.slice(990));
      expect(ranges).toEqual(["bytes=0-0", null]); // served from memory after
    });
  }

  it("a TIFF opens when Content-Range is hidden", async () => {
    const tif = makeTiff(
      fill(3, (t) => ({
        width: 2,
        height: 2,
        dtype: "uint8" as const,
        data: fill(4, () => t),
      })),
    );
    serve((r) => (r ? part(tif, r, null) : whole(tif)));
    const be = await TiffVideoBackend.create(URL_);
    expect(be.shape).toEqual([3, 2, 2, 1]);
    expect((await be.getRawFrame(2))!.data[0]).toBe(2);
    be.close();
  });

  it("fails clearly when the size is hidden and the whole file refused", async () => {
    serve((r) => part(FILE, r ?? [0, 9], null));
    const err = await UrlByteSource.open(URL_).catch((e) => e);
    expect(err).toBeInstanceOf(RemoteIOError);
    expect(err.message).toMatch(/Content-Range/);
  });

  it("a server that ignores Range is read once", async () => {
    const ranges = serve(() => whole(FILE));
    const src = await UrlByteSource.open(URL_);
    expect(await src.size()).toBe(1000);
    expect(await src.read(10, 5)).toEqual(FILE.slice(10, 15));
    expect(ranges.length).toBe(1);
  });
});

describe("UrlByteSource.read", () => {
  /** Open normally, then answer reads with `reply`. */
  async function opened(reply: (r: [number, number] | null) => Response) {
    const ranges = serve((r, n) => (n === 1 ? part(FILE, r!) : reply(r)));
    return { src: await UrlByteSource.open(URL_), ranges };
  }

  it("ranged reads return exactly the bytes asked for", async () => {
    const { src, ranges } = await opened((r) => part(FILE, r!));
    expect(await src.read(100, 20)).toEqual(FILE.slice(100, 120));
    expect(await src.read(995, 20)).toEqual(FILE.slice(995));
    expect(ranges).toEqual(["bytes=0-0", "bytes=100-119", "bytes=995-999"]);
  });

  it("ranged reads work when only their own Content-Range is hidden", async () => {
    const { src } = await opened((r) => part(FILE, r!, null));
    expect(await src.read(100, 20)).toEqual(FILE.slice(100, 120));
  });

  it("a 200 carrying the whole file is sliced and kept", async () => {
    const { src, ranges } = await opened(() => whole(FILE));
    expect(await src.read(0, 1000)).toEqual(FILE);
    expect(await src.read(500, 10)).toEqual(FILE.slice(500, 510));
    expect(ranges.length).toBe(2);
  });

  const wrong: [string, (r: [number, number] | null) => Response][] = [
    ["another offset", () => part(FILE, [0, 19])],
    ["a changed file", (r) => part(FILE, r!, `bytes 100-119/2000`)],
    ["too few bytes", () => part(FILE, [100, 109], null)],
    ["too many bytes", () => part(FILE, [100, 999], null)],
    ["a short 200 body", () => whole(FILE.slice(0, 10))],
  ];
  for (const [name, reply] of wrong) {
    it(`${name} is an error, not wrong bytes`, async () => {
      const { src } = await opened(reply);
      await expect(src.read(100, 20)).rejects.toThrow(RemoteIOError);
    });
  }
});
