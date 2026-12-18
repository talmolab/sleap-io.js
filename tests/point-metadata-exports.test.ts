/**
 * The per-point metadata helpers are part of the package entry points, so
 * apps that copy or rebuild instances keep `pointMetadata` aligned with the
 * points without reimplementing the column logic.
 */
import { describe, expect, it } from "./bun-test";
import {
  checkPointMetadata as browserCheck,
  copyPointMetadata as browserCopy,
  isMissingPointValue as browserIsMissing,
  remapPointMetadata as browserRemap,
} from "../src/index.browser.js";
import {
  checkPointMetadata,
  copyPointMetadata,
  isMissingPointValue,
  type PointMetadata,
  remapPointMetadata,
} from "../src/index.js";

const sample = (): PointMetadata => ({
  conf: new Float64Array([0.5, Number.NaN, 0.25]),
  count: [1, 2, null],
  ok: [true, null, false],
  tag: ["a", "b", undefined],
});

describe("per-point metadata helpers from the package entry", () => {
  it("are exported by the Node and browser entries", () => {
    expect(browserCheck).toBe(checkPointMetadata);
    expect(browserCopy).toBe(copyPointMetadata);
    expect(browserIsMissing).toBe(isMissingPointValue);
    expect(browserRemap).toBe(remapPointMetadata);
  });

  it("copyPointMetadata copies every column into a new array", () => {
    const md = sample();
    const copy = copyPointMetadata(md);
    expect(copy.conf).toBeInstanceOf(Float64Array);
    expect(copy.conf).not.toBe(md.conf);
    expect(Array.from(copy.conf)).toEqual([0.5, Number.NaN, 0.25]);
    expect(copy.count).toEqual([1, 2, null]);
    expect(copy.count).not.toBe(md.count);
    (copy.count as (number | null)[])[0] = 9;
    expect(md.count[0]).toBe(1);
    expect(copyPointMetadata(undefined)).toEqual({});
  });

  it("remapPointMetadata moves values with the points and drops empty keys", () => {
    // New order: point 2, a new point, point 0. Point 1 is gone.
    const out = remapPointMetadata(sample(), [2, -1, 0]);
    expect(out.conf).toBeInstanceOf(Float64Array);
    expect(Array.from(out.conf)).toEqual([0.25, Number.NaN, 0.5]);
    expect(out.count).toEqual([null, null, 1]);
    expect(out.ok).toEqual([false, null, true]);
    expect(out.tag).toEqual([null, null, "a"]);
    // Only point 1 had a value of `only1`: it is dropped with the point.
    const dropped = remapPointMetadata({ only1: [null, 7, null] }, [0, 2]);
    expect(dropped).toEqual({});
  });

  it("checkPointMetadata checks the point count and kinds", () => {
    expect(() => checkPointMetadata(sample(), 3)).not.toThrow();
    expect(() => checkPointMetadata(sample(), 4)).toThrow(RangeError);
    expect(() => checkPointMetadata({ mixed: [1, "a"] }, 2)).toThrow(TypeError);
  });

  it("isMissingPointValue treats null, undefined and NaN as no value", () => {
    expect(isMissingPointValue(null)).toBe(true);
    expect(isMissingPointValue(undefined)).toBe(true);
    expect(isMissingPointValue(Number.NaN)).toBe(true);
    expect(isMissingPointValue(0)).toBe(false);
    expect(isMissingPointValue(false)).toBe(false);
    expect(isMissingPointValue("")).toBe(false);
  });
});
