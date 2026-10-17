import { describe, expect, it } from "vitest";
import { applyResultRange } from "../src/result-range.js";

const numbered = (n: number): string =>
  Array.from({ length: n }, (_, i) => `line-${i + 1}`).join("\n");

describe("applyResultRange", () => {
  it("returns the text untouched when neither limit nor offset is given", () => {
    const text = numbered(5);
    expect(applyResultRange(text, {})).toBe(text);
    expect(applyResultRange(text)).toBe(text);
    expect(applyResultRange(text, { offset: undefined, limit: undefined })).toBe(text);
  });

  it("returns the text untouched (no note) when the window covers every line", () => {
    const text = numbered(5);
    expect(applyResultRange(text, { offset: 1, limit: 5 })).toBe(text);
    expect(applyResultRange(text, { offset: 1, limit: 100 })).toBe(text);
    expect(applyResultRange(text, { limit: 10 })).toBe(text);
  });

  it("offset:1 takes the latest `limit` lines (tail window)", () => {
    const out = applyResultRange(numbered(10), { offset: 1, limit: 3 });
    expect(out).toContain("line-8\nline-9\nline-10");
    expect(out).not.toContain("line-7\n");
    expect(out).toContain("[Showing lines 8-10 of 10 lines (offset: 1, limit: 3)]");
  });

  it("offset:101 skips the latest 100 lines and takes the 100 before them", () => {
    const out = applyResultRange(numbered(300), { offset: 101, limit: 100 });
    const [body, note] = out.split("\n\n[Showing ");
    const expected = Array.from({ length: 100 }, (_, i) => `line-${i + 101}`).join("\n");
    expect(body).toBe(expected);
    expect(`[Showing ${note}`).toBe("[Showing lines 101-200 of 300 lines (offset: 101, limit: 100)]");
  });

  it("offset alone walks backwards from the latest line without a limit", () => {
    const out = applyResultRange(numbered(5), { offset: 3 });
    expect(out).toContain("line-1\nline-2\nline-3");
    expect(out).not.toContain("line-4");
    expect(out).toContain("[Showing lines 1-3 of 5 lines (offset: 3, limit: all)]");
  });

  it("offset beyond the line count yields an empty window with a zero-width range", () => {
    const out = applyResultRange(numbered(3), { offset: 50, limit: 10 });
    expect(out).toBe("\n\n[Showing no lines of 3 lines (offset: 50, limit: 10)]");
  });

  it("clamps a window that reaches past the first line to line 1", () => {
    const out = applyResultRange(numbered(4), { offset: 2, limit: 100 });
    expect(out).toContain("[Showing lines 1-3 of 4 lines (offset: 2, limit: 100)]");
    expect(out).toContain("line-1\nline-2\nline-3");
    expect(out).not.toContain("line-4");
  });

  it("treats offset 0 / negatives as 1 (defensive; TypeBox minimum is 1)", () => {
    const out = applyResultRange(numbered(3), { offset: 0, limit: 1 });
    expect(out).toContain("line-3");
    expect(out).toContain("(offset: 1, limit: 1)");
  });
});
