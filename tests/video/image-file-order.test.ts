/**
 * `File[]` image sequences (a browser's file picker or drop): files that are
 * not images are left out, and the rest are sorted by name as Python sleap-io
 * sorts a folder, naturally, or kept in the caller's order.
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
  const order = ["b1.png", "a10.JPG", "A2.jpeg", "a2.png", "a01.bmp", "a1.bmp"];
  const sorted = (how?: "name" | "natural" | "given") =>
    names(
      selectImageFiles(
        order.map((n) => file(n)),
        how,
      ),
    );

  it("by default sorts like Python's sorted(): plain character order", () => {
    const python = [
      "A2.jpeg",
      "a01.bmp",
      "a1.bmp",
      "a10.JPG",
      "a2.png",
      "b1.png",
    ];
    expect(sorted()).toEqual(python);
    expect(sorted("name")).toEqual(python);
    const img = [file("img2.png"), file("img10.png"), file("img1.png")];
    expect(names(selectImageFiles(img))).toEqual([
      "img1.png",
      "img10.png",
      "img2.png",
    ]);
  });

  it('"natural" compares numbers as numbers, ignoring case', () => {
    expect(sorted("natural")).toEqual([
      "a01.bmp",
      "a1.bmp",
      "A2.jpeg",
      "a2.png",
      "a10.JPG",
      "b1.png",
    ]);
  });

  it("sorts by folder when there is one", () => {
    const nested = [file("1.png", 0, "run2"), file("2.png", 0, "run10")];
    expect(names(selectImageFiles(nested))).toEqual(["2.png", "1.png"]);
    expect(names(selectImageFiles(nested, "natural"))).toEqual([
      "1.png",
      "2.png",
    ]);
  });

  it("keeps a list as given when no name says what is an image", () => {
    const blobs = [new Blob(["b"]), new Blob(["a"])];
    expect(selectImageFiles(blobs)).toEqual(blobs);
    expect(names(selectImageFiles([file("b"), file("a")]))).toEqual(["b", "a"]);
    expect(names(selectImageFiles([file("b.webp"), file("a")]))).toEqual([
      "b.webp",
      "a",
    ]);
    expect(selectImageFiles([])).toEqual([]);
  });
});

describe("File[] image sequences", () => {
  it("loadVideo: images only, sorted by name; filename matches the frames", async () => {
    const files = picked();
    const given = [...files];
    const video = await loadVideo(files);
    const sorted = ["frame_1.TIF", "frame_10.tif", "frame_2.tif"];
    expect(video.filename).toEqual(sorted);
    expect(video.backend!.filename).toEqual(sorted);
    expect(video.shape![0]).toBe(3);
    expect(await pixels(video.backend!)).toEqual([1, 10, 2]);
    expect(files).toEqual(given); // the caller's list is not reordered
    video.close();
    const natural = await loadVideo(files, { fileOrder: "natural" });
    expect(await pixels(natural.backend!)).toEqual([1, 2, 10]);
    natural.close();
  });

  it("files without extensions open as given", async () => {
    const video = await loadVideo([file("b", 2), file("a", 1)]);
    expect(video.filename).toEqual(["b", "a"]);
    expect(await pixels(video.backend!)).toEqual([2, 1]);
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
