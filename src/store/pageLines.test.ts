import { describe, expect, it } from "vitest";
import {
  compilePagePattern,
  formatPageLines,
  MAX_PATTERN_MATCHES,
  selectPageLines,
} from "./pageLines";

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
      matchLimitReached: false,
      nextLine: null,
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
      pattern: compilePagePattern("^row 5$"),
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
      pattern: compilePagePattern("^hit"),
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
      pattern: compilePagePattern("^hit"),
      contextLines: 1,
    });
    const adjacent = selectPageLines(linesWithMatches(10, [3, 6]), {
      pattern: compilePagePattern("^hit"),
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
      pattern: compilePagePattern("^hit"),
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
      pattern: compilePagePattern("error"),
      contextLines: 0,
    });

    expect(selection.matchCount).toBe(1);
    expect(selection.blocks[0]?.text).toBe("2: ERROR here");
  });

  it("cuts at a whole line within maxChars and names the line to continue from", () => {
    const selection = selectPageLines(ROWS, { contextLines: 2, maxChars: 40 });

    expect(selection.blocks).toEqual([
      { startLine: 1, endLine: 2, text: "1: row 1\n2: row 2" },
    ]);
    expect(selection.nextLine).toBe(3);
    expect(formatPageLines(selection).length).toBeLessThanOrEqual(40);
  });

  it("returns the first line even when it is longer than maxChars", () => {
    const selection = selectPageLines(ROWS, { contextLines: 2, maxChars: 5 });

    expect(selection.blocks).toEqual([{ startLine: 1, endLine: 1, text: "1: row 1" }]);
    expect(selection.nextLine).toBe(2);
  });

  it("stops after the match cap and names the line after the last block", () => {
    const text = Array.from({ length: MAX_PATTERN_MATCHES + 100 }, () => "hit").join(
      "\n",
    );

    const selection = selectPageLines(text, {
      pattern: compilePagePattern("hit"),
      contextLines: 0,
    });

    expect(selection.matchCount).toBe(MAX_PATTERN_MATCHES);
    expect(selection.matchLimitReached).toBe(true);
    expect(selection.blocks).toHaveLength(1);
    expect(selection.blocks[0]?.endLine).toBe(MAX_PATTERN_MATCHES);
    expect(selection.nextLine).toBe(MAX_PATTERN_MATCHES + 1);
  });

  it("reports no continuation when the matches are exactly at the cap", () => {
    const text = Array.from({ length: MAX_PATTERN_MATCHES }, () => "hit").join("\n");

    const selection = selectPageLines(text, {
      pattern: compilePagePattern("hit"),
      contextLines: 0,
    });

    expect(selection.matchCount).toBe(MAX_PATTERN_MATCHES);
    expect(selection.matchLimitReached).toBe(false);
    expect(selection.nextLine).toBeNull();
  });

  it("counts the separator between blocks in the maxChars budget", () => {
    const text = linesWithMatches(12, [2, 9]);

    const selection = selectPageLines(text, {
      pattern: compilePagePattern("^hit"),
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

  it("continues at the budget line when the match cap and the budget both apply", () => {
    const text = Array.from({ length: MAX_PATTERN_MATCHES + 100 }, () => "hit").join(
      "\n",
    );

    const selection = selectPageLines(text, {
      pattern: compilePagePattern("hit"),
      contextLines: 0,
      maxChars: 1000,
    });

    const lastLine = selection.blocks[selection.blocks.length - 1]?.endLine ?? 0;
    expect(lastLine).toBeGreaterThan(50);
    expect(lastLine).toBeLessThan(MAX_PATTERN_MATCHES);
    expect(selection.matchLimitReached).toBe(true);
    expect(selection.nextLine).toBe(lastLine + 1);
    expect(formatPageLines(selection).length).toBeLessThanOrEqual(1000);
  });

  it("keeps line numbers right for \\r\\n text and leaves the \\r in the line", () => {
    const text = "a\r\nb\r\nc\r\n";

    const range = selectPageLines(text, { lineStart: 2, lineEnd: 2, contextLines: 2 });
    const match = selectPageLines(text, {
      pattern: compilePagePattern("^c$"),
      contextLines: 0,
    });

    expect(range.totalLines).toBe(3);
    expect(range.blocks).toEqual([{ startLine: 2, endLine: 2, text: "2: b\r" }]);
    expect(match.blocks).toEqual([{ startLine: 3, endLine: 3, text: "3: c\r" }]);
  });
});
