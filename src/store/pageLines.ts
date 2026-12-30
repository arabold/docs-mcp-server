import type { PageLineSelection } from "./types";

/** Lines of context around each match when the caller sets none. */
export const DEFAULT_CONTEXT_LINES = 2;

/** Most `contextLines` accepted. */
export const MAX_CONTEXT_LINES = 20;

/** Separates two blocks of a text search selection in the formatted text. */
const BLOCK_SEPARATOR = "\n---\n";

/** Options for {@link selectPageLines}. */
export interface SelectPageLinesOptions {
  /** First line to read, 1-based and inclusive (default 1). */
  lineStart?: number;
  /** Last line to read, inclusive (default: the last line). */
  lineEnd?: number;
  /** Selects the lines that contain this text, with their context, instead of the whole range. Compared without regard to case. */
  contains?: string;
  /** Lines of context before and after each match. */
  contextLines: number;
  /** Budget for the formatted text. Whole lines only; the first line is always returned. */
  maxChars?: number;
}

/** A run of consecutive lines, 1-based and inclusive. */
interface LineWindow {
  start: number;
  end: number;
}

/**
 * Splits page text into lines on `\n`. A trailing `\r` stays part of the line,
 * and the empty string after a final newline is not a line.
 */
function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Returns the header line of a block.
 *
 * @param startLine First line of the block.
 * @param endLine Last line of the block.
 * @param totalLines Line count of the page for a range block; null for a text search block.
 */
function blockHeader(
  startLine: number,
  endLine: number,
  totalLines: number | null,
): string {
  return totalLines === null
    ? `> Lines ${startLine}-${endLine}`
    : `> Lines ${startLine}-${endLine} of ${totalLines}`;
}

/**
 * Finds the lines of `lines` between `start` and `end` that contain `needle`.
 *
 * @param needle The search text, already lower-cased.
 * @returns The numbers of the matching lines.
 */
function findMatches(
  lines: string[],
  start: number,
  end: number,
  needle: string,
): number[] {
  const matchLines: number[] = [];
  for (let line = start; line <= end; line++) {
    if (lines[line - 1].toLowerCase().includes(needle)) matchLines.push(line);
  }
  return matchLines;
}

/**
 * Builds the context windows around matching lines, clipped to the range.
 * Overlapping and adjacent windows merge into one.
 */
function buildWindows(
  matchLines: number[],
  contextLines: number,
  start: number,
  end: number,
): LineWindow[] {
  const windows: LineWindow[] = [];
  for (const line of matchLines) {
    const window = {
      start: Math.max(start, line - contextLines),
      end: Math.min(end, line + contextLines),
    };
    const last = windows[windows.length - 1];
    if (last && window.start <= last.end + 1) {
      last.end = Math.max(last.end, window.end);
    } else {
      windows.push(window);
    }
  }
  return windows;
}

/**
 * Selects numbered lines of a page: a line range, or the lines containing a
 * text with their context.
 *
 * Lines are 1-based and numbered as they appear in `text`. `lineStart` past the
 * last line yields no blocks, and `lineEnd` past the last line is clamped.
 * The formatted text of the result stays within `maxChars` unless its first
 * line alone is longer. This function has no I/O and throws nothing.
 *
 * @param text The page text.
 * @param options The range, the search text, the context and the budget.
 * @returns The selected blocks, the line count and where to continue.
 */
export function selectPageLines(
  text: string,
  options: SelectPageLinesOptions,
): PageLineSelection {
  const lines = splitLines(text);
  const totalLines = lines.length;
  const start = options.lineStart ?? 1;
  const end = Math.min(options.lineEnd ?? totalLines, totalLines);
  const needle = options.contains?.toLowerCase();

  let windows: LineWindow[] = [];
  let matchCount: number | null = null;
  if (start <= end) {
    if (needle !== undefined) {
      const matchLines = findMatches(lines, start, end, needle);
      matchCount = matchLines.length;
      windows = buildWindows(matchLines, options.contextLines, start, end);
    } else {
      windows = [{ start, end }];
    }
  } else if (needle !== undefined) {
    matchCount = 0;
  }

  const maxChars = options.maxChars ?? Number.POSITIVE_INFINITY;
  const headerTotal = needle !== undefined ? null : totalLines;
  const blocks: PageLineSelection["blocks"] = [];
  let used = 0;
  let nextLine: number | null = null;

  for (const window of windows) {
    const separatorLength = blocks.length > 0 ? BLOCK_SEPARATOR.length : 0;
    const body: string[] = [];
    let bodyLength = 0;
    for (let line = window.start; line <= window.end; line++) {
      const numbered = `${line}: ${lines[line - 1]}`;
      const nextBodyLength = bodyLength + (body.length > 0 ? 1 : 0) + numbered.length;
      const formattedLength =
        used +
        separatorLength +
        blockHeader(window.start, line, headerTotal).length +
        1 +
        nextBodyLength;
      // The first line is always included so every call makes progress.
      const isFirstLine = blocks.length === 0 && body.length === 0;
      if (!isFirstLine && formattedLength > maxChars) {
        nextLine = line;
        break;
      }
      body.push(numbered);
      bodyLength = nextBodyLength;
    }
    if (body.length > 0) {
      const endLine = window.start + body.length - 1;
      used +=
        separatorLength +
        blockHeader(window.start, endLine, headerTotal).length +
        1 +
        bodyLength;
      blocks.push({ startLine: window.start, endLine, text: body.join("\n") });
    }
    if (nextLine !== null) break;
  }

  return { totalLines, blocks, matchCount, nextLine };
}

/**
 * Formats a line selection as text: each block under a `> Lines` header, with
 * every line prefixed by its number. A range block names the page's line count;
 * blocks of a text search selection are separated by `---`.
 *
 * @param selection The selection returned by {@link selectPageLines}.
 * @returns The text, empty when the selection has no blocks.
 */
export function formatPageLines(selection: PageLineSelection): string {
  const headerTotal = selection.matchCount === null ? selection.totalLines : null;
  return selection.blocks
    .map(
      (block) =>
        `${blockHeader(block.startLine, block.endLine, headerTotal)}\n${block.text}`,
    )
    .join(BLOCK_SEPARATOR);
}
