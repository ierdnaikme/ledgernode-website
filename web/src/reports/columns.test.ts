import { describe, expect, it } from "../test/runner";
import { boolFromInt, columnIndexes, intColumn, optionalInt, optionalText, textColumn } from "./columns";

describe("column readers", () => {
  it("read integers as number or bigint", () => {
    expect(intColumn([42], 0, "a")).toBe(42);
    expect(intColumn([-7], 0, "a")).toBe(-7);
    expect(intColumn([9007199254740993n], 0, "a")).toBe(9007199254740993n);
  });

  it("reject fractional numbers, NaN and infinity", () => {
    expect(() => intColumn([1.5], 0, "amount")).toThrow("column amount must be an integer, got number 1.5");
    expect(() => intColumn([Number.NaN], 0, "a")).toThrow("integer");
    expect(() => intColumn([Number.POSITIVE_INFINITY], 0, "a")).toThrow("integer");
  });

  it("reject wrong types and NULL", () => {
    expect(() => intColumn(["1"], 0, "a")).toThrow("got string 1");
    expect(() => intColumn([null], 0, "a")).toThrow("got NULL");
    expect(() => intColumn([new Uint8Array(1)], 0, "a")).toThrow("got a BLOB");
    expect(() => textColumn([1], 0, "a")).toThrow("must be text, got number 1");
    expect(() => textColumn([null], 0, "a")).toThrow("got NULL");
  });

  it("reject a column index beyond the row", () => {
    expect(() => intColumn([1], 3, "a")).toThrow("missing from the row");
  });

  it("allow NULL only in the optional readers", () => {
    expect(optionalInt([null], 0, "a")).toBe(null);
    expect(optionalInt([5], 0, "a")).toBe(5);
    expect(() => optionalInt([0.5], 0, "a")).toThrow("integer");
    expect(optionalText([null], 0, "a")).toBe(null);
    expect(optionalText(["x"], 0, "a")).toBe("x");
    expect(() => optionalText([2], 0, "a")).toThrow("text");
  });

  it("read booleans only from 0 and 1", () => {
    expect(boolFromInt([0], 0, "a")).toBe(false);
    expect(boolFromInt([1], 0, "a")).toBe(true);
    expect(boolFromInt([1n], 0, "a")).toBe(true);
    expect(() => boolFromInt([2], 0, "a")).toThrow("0 or 1");
    expect(() => boolFromInt([0.5], 0, "a")).toThrow("integer");
    expect(() => boolFromInt([null], 0, "a")).toThrow("NULL");
  });

  it("finds columns by name and names the missing one", () => {
    expect(columnIndexes(["x", "y"], ["y", "x"])).toEqual({ y: 1, x: 0 });
    expect(() => columnIndexes(["x"], ["x", "z"])).toThrow("no column z");
  });
});
