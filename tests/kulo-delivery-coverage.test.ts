import { describe, expect, it } from "vitest";
import { coverage, type Page } from "../packages/hub/src/delivery-coverage.js";

const MAX = Number.MAX_SAFE_INTEGER;
const p = (offset: number, nextOffset: number | null, chars: number, total: number): Page => ({
  offset,
  nextOffset,
  chars,
  total,
});

describe("review text coverage", () => {
  it("returns none for empty input or a single empty terminal page on a 0-length file", () => {
    expect(coverage([])).toBe("none");
    expect(coverage([p(0, null, 0, 0)])).toBe("none");
  });

  // inspectAssetContent permits a read at EOF. It supplies no text and
  // neither adds coverage nor invalidates the previous pages.
  it("ignores an empty page at the end of a non-empty file", () => {
    expect(coverage([p(10, null, 0, 10)])).toBe("none");
    expect(coverage([p(0, 5, 5, 10), p(10, null, 0, 10)])).toBe("partial");
    expect(coverage([p(0, null, 10, 10), p(10, null, 0, 10)])).toBe("complete");
  });

  it("returns complete for full [0, total) coverage including unordered, overlapping, duplicate, and huge ranges", () => {
    expect(coverage([p(0, null, 1, 1)])).toBe("complete");
    expect(coverage([p(0, 4, 4, 10), p(4, 8, 4, 10), p(8, null, 2, 10)])).toBe("complete");
    expect(coverage([p(5, null, 5, 10), p(0, 5, 5, 10)])).toBe("complete");
    expect(coverage([p(0, 6, 6, 10), p(4, null, 6, 10)])).toBe("complete");
    expect(coverage([p(0, 5, 5, 10), p(0, 5, 5, 10), p(5, null, 5, 10)])).toBe("complete");
    expect(coverage([p(0, 1, 1, MAX), p(1, null, MAX - 1, MAX)])).toBe("complete");
  });

  it("does not mutate frozen input pages", () => {
    const pages: readonly Page[] = Object.freeze([
      Object.freeze(p(5, null, 5, 10)),
      Object.freeze(p(0, 5, 5, 10)),
    ]);
    expect(coverage(pages)).toBe("complete");
    expect(pages[0]?.offset).toBe(5);
  });

  it("returns partial for valid incomplete or huge sparse coverage", () => {
    expect(coverage([p(0, 5, 5, 10)])).toBe("partial");
    expect(coverage([p(5, null, 5, 10)])).toBe("partial");
    expect(coverage([p(3, 6, 3, 10)])).toBe("partial");
    expect(coverage([p(0, 4, 4, 10), p(5, null, 5, 10)])).toBe("partial");
    expect(coverage([p(0, 100, 100, MAX), p(MAX - 100, null, 100, MAX)])).toBe("partial");
  });

  const invalidCases: readonly (readonly [string, readonly Page[]])[] = [
    ["NaN field", [p(NaN, null, 5, 5)]],
    ["Infinity field", [p(0, null, Infinity, Infinity)]],
    ["non-integer", [p(0, null, 2.5, 2.5)]],
    ["unsafe total", [p(0, null, MAX + 1, MAX + 1)]],
    ["unsafe nextOffset", [p(0, MAX + 1, 1, MAX)]],
    ["end overflows safe integer", [p(MAX - 1, null, 2, MAX)]],
    ["negative offset", [p(-1, null, 6, 5)]],
    ["negative chars", [p(5, null, -1, 4)]],
    ["negative total", [p(0, null, 0, -1)]],
    ["negative nextOffset", [p(0, -1, 1, 5)]],
    ["inconsistent totals", [p(0, 5, 5, 10), p(5, null, 5, 11)]],
    ["mixed zero and nonzero totals", [p(0, null, 0, 0), p(0, null, 5, 5)]],
    ["zero progress nonterminal", [p(0, 0, 0, 10)]],
    ["wrong nextOffset cursor", [p(0, 6, 5, 10)]],
    ["nonterminal reaching total", [p(0, 10, 10, 10)]],
    ["terminal before total", [p(0, null, 5, 10)]],
    ["zero-length nonterminal", [p(0, 0, 0, 0)]],
    ["range past total", [p(6, null, 5, 10)]],
    ["zero-length nonzero chars", [p(0, null, 1, 0)]],
    ["zero-length nonzero offset", [p(1, null, 0, 0)]],
    ["invalid page with complete page", [p(0, null, 10, 10), p(0, 6, 5, 10)]],
  ];

  for (const [name, pages] of invalidCases) {
    it(`returns unknown for ${name}`, () => {
      expect(coverage(pages)).toBe("unknown");
    });
  }
});
