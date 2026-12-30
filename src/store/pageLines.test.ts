import { describe, expect, it } from "vitest";
import { formatPageLines, selectPageLines } from "./pageLines";

/** Ten lines, `row 1` to `row 10`, with a final newline. */
const ROWS = `${Array.from({ length: 10 }, (_, i) => `row ${i + 1}`).join("\n")}\n`;

/** `count` lines, with a match on each line number in `matches`. */
function linesWithMatches(count: number, matches: number[]): string {
  return Array.from({ length: count }, (_, i) =>
    matches.includes(i + 1) ? `hit ${i + 1}` : `row ${i + 1}`,
  ).join("\n");
}

describe("selectPageLines", () => {
  it("returns exactly the lines of a range, numbered, under a header with the line count", () => {
    const selection = selectPageLines(ROWS, {
      lineStart: 3,
      lineEnd: 5,
      contextLines: 2,
    });

    expect(selection).toEqual({
      totalLines: 10,
      blocks: [{ startLine: 3, endLine: 5, text: "3: row 3\n4: row 4\n5: row 5" }],
      matchCount: null,
      nextLine: null,
      cutLine: null,
    });
    expect(formatPageLines(selection)).toBe(
      "> Lines 3-5 of 10\n3: row 3\n4: row 4\n5: row 5",
    );
  });

  it("clamps lineEnd to the last line", () => {
    const selection = selectPageLines(ROWS, {
      lineStart: 9,
      lineEnd: 99,
      contextLines: 2,
    });

    expect(selection.blocks).toEqual([
      { startLine: 9, endLine: 10, text: "9: row 9\n10: row 10" },
    ]);
  });

  it("returns no blocks and the line count when lineStart is past the end", () => {
    const selection = selectPageLines(ROWS, { lineStart: 11, contextLines: 2 });

    expect(selection.blocks).toEqual([]);
    expect(selection.totalLines).toBe(10);
    expect(formatPageLines(selection)).toBe("");
  });

  it("returns the matching line with two lines of context by default", () => {
    const selection = selectPageLines(ROWS, {
      contains: "row 5",
      contextLines: 2,
    });

    expect(selection.matchCount).toBe(1);
    expect(selection.blocks).toEqual([
      {
        startLine: 3,
        endLine: 7,
        text: "3: row 3\n4: row 4\n5: row 5\n6: row 6\n7: row 7",
      },
    ]);
    expect(formatPageLines(selection).split("\n")[0]).toBe("> Lines 3-7");
  });

  it("returns only the matching lines with contextLines 0", () => {
    const selection = selectPageLines(linesWithMatches(10, [2, 8]), {
      contains: "hit",
      contextLines: 0,
    });

    expect(selection.blocks).toEqual([
      { startLine: 2, endLine: 2, text: "2: hit 2" },
      { startLine: 8, endLine: 8, text: "8: hit 8" },
    ]);
    expect(formatPageLines(selection)).toBe(
      "> Lines 2-2\n2: hit 2\n---\n> Lines 8-8\n8: hit 8",
    );
  });

  it("merges overlapping and adjacent windows into one block with one header", () => {
    const overlapping = selectPageLines(linesWithMatches(10, [3, 5]), {
      contains: "hit",
      contextLines: 1,
    });
    const adjacent = selectPageLines(linesWithMatches(10, [3, 6]), {
      contains: "hit",
      contextLines: 1,
    });

    expect(
      overlapping.blocks.map(({ startLine, endLine }) => [startLine, endLine]),
    ).toEqual([[2, 6]]);
    expect(adjacent.blocks.map(({ startLine, endLine }) => [startLine, endLine])).toEqual(
      [[2, 7]],
    );
    expect(formatPageLines(adjacent).match(/> Lines/g)).toHaveLength(1);
    expect(overlapping.matchCount).toBe(2);
  });

  it("finds nothing outside the range a pattern is restricted to", () => {
    const selection = selectPageLines(linesWithMatches(10, [2, 8]), {
      contains: "hit",
      lineStart: 5,
      lineEnd: 9,
      contextLines: 1,
    });

    expect(selection.matchCount).toBe(1);
    expect(selection.blocks).toEqual([
      { startLine: 7, endLine: 9, text: "7: row 7\n8: hit 8\n9: row 9" },
    ]);
  });

  it("matches case-insensitively", () => {
    const selection = selectPageLines("alpha\nERROR here\nomega", {
      contains: "error",
      contextLines: 0,
    });

    expect(selection.matchCount).toBe(1);
    expect(selection.blocks[0]?.text).toBe("2: ERROR here");
  });

  it("matches the search text in any case, in either direction", () => {
    const text = "Alpha\nuseState()\nomega";

    const lower = selectPageLines(text, { contains: "usestate", contextLines: 0 });
    const upper = selectPageLines(text, { contains: "ALPHA", contextLines: 0 });

    expect(lower.blocks.map((b) => b.startLine)).toEqual([2]);
    expect(upper.blocks.map((b) => b.startLine)).toEqual([1]);
  });

  it("finds code with regular expression characters literally", () => {
    const text = [
      "const items = [];",
      "foo(bar);",
      "items[0] = 1;",
      "a|b",
      "price $5.00",
      "axb",
      "foo bar",
    ].join("\n");
    const find = (contains: string) =>
      selectPageLines(text, { contains, contextLines: 0 }).blocks.map((b) => b.startLine);

    expect(find("foo(bar)")).toEqual([2]);
    expect(find("items[0]")).toEqual([3]);
    expect(find("a|b")).toEqual([4]);
    expect(find("$5.00")).toEqual([5]);
    expect(find("a.b")).toEqual([]);
    expect(find("foo.*bar")).toEqual([]);
  });

  it("counts every matching line, however many there are", () => {
    const text = Array.from({ length: 1200 }, () => "hit").join("\n");

    const selection = selectPageLines(text, { contains: "hit", contextLines: 0 });

    expect(selection.matchCount).toBe(1200);
    expect(selection.nextLine).toBeNull();
    expect(selection.blocks).toHaveLength(1);
    expect(selection.blocks[0]?.endLine).toBe(1200);
  });

  it("continues a text search from nextLine without repeating or skipping a match", () => {
    const text = Array.from({ length: 300 }, (_, i) => `hit ${i + 1}`).join("\n");
    const found: number[] = [];

    let lineStart: number | undefined;
    for (let call = 0; call < 100; call++) {
      const selection = selectPageLines(text, {
        contains: "hit",
        contextLines: 0,
        lineStart,
        maxChars: 400,
      });
      for (const block of selection.blocks) {
        for (let line = block.startLine; line <= block.endLine; line++) found.push(line);
      }
      if (selection.nextLine === null) break;
      lineStart = selection.nextLine;
    }

    expect(found).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
  });

  it("keeps contextLines and lineEnd when continuing a text search", () => {
    const text = linesWithMatches(40, [5, 15, 25, 35]);

    const first = selectPageLines(text, {
      contains: "hit",
      contextLines: 1,
      lineEnd: 30,
      maxChars: 60,
    });
    const second = selectPageLines(text, {
      contains: "hit",
      contextLines: 1,
      lineEnd: 30,
      lineStart: first.nextLine ?? 1,
    });

    expect(first.blocks.map((b) => [b.startLine, b.endLine])).toEqual([[4, 6]]);
    expect(first.nextLine).toBe(14);
    expect(second.matchCount).toBe(2);
    expect(second.blocks.map((b) => [b.startLine, b.endLine])).toEqual([
      [14, 16],
      [24, 26],
    ]);
    expect(second.nextLine).toBeNull();
  });

  it("cuts at a whole line within maxChars and names the line to continue from", () => {
    const selection = selectPageLines(ROWS, { contextLines: 2, maxChars: 40 });

    expect(selection.blocks).toEqual([
      { startLine: 1, endLine: 2, text: "1: row 1\n2: row 2" },
    ]);
    expect(selection.nextLine).toBe(3);
    expect(formatPageLines(selection).length).toBeLessThanOrEqual(40);
  });

  it("cuts a first line that is longer than maxChars and names the line to continue from", () => {
    const text = `${"x".repeat(5000)}\nsecond\nthird`;

    const selection = selectPageLines(text, { contextLines: 2, maxChars: 100 });

    const formatted = formatPageLines(selection);
    expect(formatted.length).toBe(100);
    expect(formatted.startsWith("> Lines 1-1 of 3\n1: xxx")).toBe(true);
    expect(selection.blocks.map((b) => [b.startLine, b.endLine])).toEqual([[1, 1]]);
    expect(selection.cutLine).toBe(1);
    expect(selection.nextLine).toBe(2);
  });

  it("cuts a single-line minified script and reports no continuation", () => {
    const minified = `!function(){${"a=1;".repeat(20000)}}();`;

    const selection = selectPageLines(minified, { contextLines: 2, maxChars: 1000 });

    expect(selection.totalLines).toBe(1);
    expect(formatPageLines(selection).length).toBe(1000);
    expect(selection.cutLine).toBe(1);
    expect(selection.nextLine).toBeNull();
  });

  it("cuts the first line of a text search match and continues after it", () => {
    const text = ["short", `needle ${"y".repeat(3000)}`, "needle again"].join("\n");

    const selection = selectPageLines(text, {
      contains: "needle",
      contextLines: 0,
      maxChars: 200,
    });

    expect(selection.matchCount).toBe(2);
    expect(formatPageLines(selection).length).toBe(200);
    expect(selection.cutLine).toBe(2);
    expect(selection.nextLine).toBe(3);
  });

  it("does not cut a line that fits and does not cut a later line", () => {
    const text = `ab\n${"z".repeat(500)}`;

    const selection = selectPageLines(text, { contextLines: 2, maxChars: 60 });

    expect(selection.cutLine).toBeNull();
    expect(selection.blocks.map((b) => [b.startLine, b.endLine])).toEqual([[1, 1]]);
    expect(selection.nextLine).toBe(2);
  });

  it("does not split a surrogate pair when it cuts", () => {
    const text = "😀".repeat(100);

    const selection = selectPageLines(text, { contextLines: 2, maxChars: 30 });

    const body = formatPageLines(selection).split("\n")[1] ?? "";
    expect(body.startsWith("1: ")).toBe(true);
    expect(body).toMatch(/^1: (?:😀)+$/u);
    expect(selection.cutLine).toBe(1);
  });

  it("counts the separator between blocks in the maxChars budget", () => {
    const text = linesWithMatches(12, [2, 9]);

    const selection = selectPageLines(text, {
      contains: "hit",
      contextLines: 1,
      maxChars: 80,
    });

    expect(selection.blocks.map((b) => [b.startLine, b.endLine])).toEqual([
      [1, 3],
      [8, 9],
    ]);
    expect(selection.nextLine).toBe(10);
    expect(formatPageLines(selection).length).toBe(72);
    expect(formatPageLines(selection).length).toBeLessThanOrEqual(80);
  });

  it("keeps line numbers right for \\r\\n text and leaves the \\r in the line", () => {
    const text = "a\r\nb\r\nc\r\n";

    const range = selectPageLines(text, { lineStart: 2, lineEnd: 2, contextLines: 2 });
    const match = selectPageLines(text, { contains: "c", contextLines: 0 });

    expect(range.totalLines).toBe(3);
    expect(range.blocks).toEqual([{ startLine: 2, endLine: 2, text: "2: b\r" }]);
    expect(match.blocks).toEqual([{ startLine: 3, endLine: 3, text: "3: c\r" }]);
  });
});
