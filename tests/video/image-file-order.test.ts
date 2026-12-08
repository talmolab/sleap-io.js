/**
 * `File[]` image sequences (a browser's file picker or drop): files that are
 * not images are left out, and the rest are sorted by name unless the caller
 * keeps their own order.
 */
import { describe, it, expect } from "../bun-test";
import { loadVideo } from "../../src/io/main";
import { createVideoBackend } from "../../src/video/factory";
import {
  ImageVideoBackend,
  selectImageFiles,
} from "../../src/video/image-video";
import { makeTiff } from "./tiff-writer";

/** A 1 x 1 uint8 TIFF of `value`. */
const tif = (value: number) =>
  makeTiff([{ width: 1, height: 1, dtype: "uint8", data: [value] }]);

const file = (name: string, value = 0, dir?: string) => {
  const f = new File([tif(value).slice().buffer], name);
  if (dir) {
    Object.defineProperty(f, "webkitRelativePath", { value: `${dir}/${name}` });
  }
  return f;
};

const names = (files: Blob[]) => files.map((f) => (f as File).name);

const picked = () => [
  file("frame_10.tif", 10),
  file("notes.txt"),
  file("frame_2.tif", 2),
  file(".DS_Store"),
  file("Thumbs.db"),
  file("frame_1.TIF", 1),
  file("._frame_1.tif"),
  file("README"),
];
const pixels = async (be: {
  shape?: number[];
  getRawFrame?: (i: number) => Promise<{ data: ArrayLike<number> } | null>;
}) => {
  const out: number[] = [];
  for (let i = 0; i < be.shape![0]; i++) {
    out.push((await be.getRawFrame!(i))!.data[0]);
  }
  return out;
};

describe("selectImageFiles", () => {
  it("sorts naturally, ignoring case, and by folder when there is one", () => {
    const order = ["b1.png", "a10.JPG", "A2.jpeg", "a01.bmp", "a1.bmp"];
    expect(names(selectImageFiles(order.map((n) => file(n))))).toEqual([
      "a01.bmp",
      "a1.bmp",
      "A2.jpeg",
      "a10.JPG",
      "b1.png",
    ]);
    const nested = [file("1.png", 0, "run10"), file("2.png", 0, "run2")];
    expect(names(selectImageFiles(nested))).toEqual(["2.png", "1.png"]);
  });

  it("leaves nameless Blobs alone and refuses a list without images", () => {
    const blobs = [new Blob(["b"]), new Blob(["a"])];
    expect(selectImageFiles(blobs)).toEqual(blobs);
    expect(() => selectImageFiles([file("a.txt"), file("b.mp4")])).toThrow(
      /None of the 2 files is an image/,
    );
    expect(selectImageFiles([])).toEqual([]);
  });
});

describe("File[] image sequences", () => {
  it("loadVideo: images only, sorted by name; filename matches the frames", async () => {
    const files = picked();
    const given = [...files];
    const video = await loadVideo(files);
    const sorted = ["frame_1.TIF", "frame_2.tif", "frame_10.tif"];
    expect(video.filename).toEqual(sorted);
    expect(video.backend!.filename).toEqual(sorted);
    expect(video.shape![0]).toBe(3);
    expect(await pixels(video.backend!)).toEqual([1, 2, 10]);
    expect(files).toEqual(given); // the caller's list is not reordered
    video.close();
  });

  it('fileOrder "given" keeps the caller\'s order (images only)', async () => {
    const order = ["frame_10.tif", "frame_2.tif", "frame_1.TIF"];
    const video = await loadVideo(picked(), { fileOrder: "given" });
    expect(video.filename).toEqual(order);
    expect(await pixels(video.backend!)).toEqual([10, 2, 1]);
    video.close();
    const be = await createVideoBackend(picked(), { fileOrder: "given" });
    expect(be.filename).toEqual(order);
    be.close();
  });

  it("files paired with filenames are used as given", async () => {
    const be = await ImageVideoBackend.create({
      files: [file("z.tif", 9), file("a.tif", 1)],
      filename: ["first", "second"],
    });
    expect(be.filename).toEqual(["first", "second"]);
    expect(await pixels(be)).toEqual([9, 1]);
    be.close();
  });

  it("a list of paths keeps its order", async () => {
    const be = await ImageVideoBackend.create({
      filename: ["b10.tif", "b2.tif"],
      reader: async () => tif(0),
    });
    expect(be.filename).toEqual(["b10.tif", "b2.tif"]);
    be.close();
  });
});
