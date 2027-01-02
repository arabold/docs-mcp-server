/**
 * Tracks whether a markdown string ends inside an open fenced code block. Used
 * by content splitters to avoid cutting chunks in the middle of a fence, which
 * would leave one chunk with an unmatched opener and the next chunk with an
 * unmatched closer.
 *
 * Follows CommonMark fence semantics for the cases that matter to us: a fence
 * is a line whose only leading non-whitespace content is three or more
 * identical backticks or three or more identical tildes. The closing fence
 * must use the same character and at least as many of them as the opener.
 * Backticks and tildes do not pair across types.
 */

// Recognise a fence opener with any leading horizontal whitespace and any
// number of blockquote (`>`) prefix markers. CommonMark itself restricts
// fences to ≤3 leading spaces, but Turndown emits 4-space indented fences
// inside list items and blockquote-prefixed fences inside `> ` blocks, and
// downstream consumers (LLMs, renderers not strictly CommonMark-aware) still
// treat the literal ``` / ~~~ as a fence. For our balance invariant we
// recognise any leading indentation/blockquote-prefix combination.
const FENCE_PREFIX = "[ \\t]*(?:>[ \\t]*)*";
const BACKTICK_RUN = new RegExp(`^${FENCE_PREFIX}(\`{3,})`);

// An opener can also follow the marker of a list item that starts with a code
// block, as in "1.  ```sh". A closing fence cannot. The text after a backtick
// fence has no backtick, or the line is inline code.
const LIST_MARKER = "(?:[-*+]|\\d+[.)])(?=[ \\t])";
const FENCE_OPENER = new RegExp(
  `^([ \\t]*(?:(?:>|${LIST_MARKER})[ \\t]*)*)(\`{3,}(?=[^\`]*$)|~{3,})`,
);

/** A fence opener read from a single line. */
export interface FenceOpener {
  /**
   * Indentation and blockquote markers before the fence characters. List markers
   * are replaced with spaces, which is how the lines after the opener start.
   */
  prefix: string;
  /** The fence character, a backtick or a tilde. */
  delimiter: string;
  /** How many fence characters the opener uses. */
  length: number;
}

/**
 * Reads a fence opener from one line.
 *
 * @param line A single line, without its newline.
 * @returns The opener's parts, or null when the line does not open a fence.
 */
export function parseFenceOpener(line: string): FenceOpener | null {
  const match = FENCE_OPENER.exec(line);
  if (!match) return null;
  return {
    prefix: match[1].replace(/[^>\s]/g, " "),
    delimiter: match[2][0],
    length: match[2].length,
  };
}

/**
 * Returns the backtick fence to put around a code block: three backticks, or
 * one more than the longest fence inside the code, which would otherwise close
 * the block early.
 *
 * @param code The code to wrap, without fences of its own.
 * @returns The fence for the opening and the closing line.
 */
export function fenceFor(code: string): string {
  let length = 3;
  for (const line of code.split("\n")) {
    const inner = BACKTICK_RUN.exec(line);
    if (inner && inner[1].length >= length) {
      length = inner[1].length + 1;
    }
  }
  return "`".repeat(length);
}

/**
 * Builds the pattern for the line that closes a fence: the same character, at
 * least as many of them, and as permissive about the prefix as the opener.
 */
function closingFencePattern(opener: FenceOpener): RegExp {
  return new RegExp(`^${FENCE_PREFIX}\\${opener.delimiter}{${opener.length},}[ \\t]*$`);
}

/** The fence a `FenceTracker` is inside of. */
interface OpenFence {
  /** Matches the line that closes the fence. */
  closer: RegExp;
  /** Number of characters before the fence on its opener line. */
  indent: number;
}

/**
 * Follows fence state across consecutive pieces of one text.
 *
 * Callers that join pieces in order can ask whether the text so far ends
 * inside a fence without rescanning it, which keeps a document with a long or
 * unclosed fence linear instead of quadratic.
 */
export class FenceTracker {
  private openFence: OpenFence | null = null;
  private partialLine = "";

  /** How far the open fence is indented, or null while none is open. */
  get indent(): number | null {
    return this.openFence?.indent ?? null;
  }

  /**
   * Adds the next piece of the text.
   *
   * @param text The piece, joined directly after the previous one.
   */
  feed(text: string): void {
    const lines = `${this.partialLine}${text}`.split("\n");
    this.partialLine = lines.pop() ?? "";
    for (const line of lines) {
      this.openFence = this.next(this.openFence, line);
    }
  }

  /**
   * Reports whether the text fed so far ends inside an open fence. A trailing
   * line without its newline counts as a whole line.
   *
   * @returns True when a fence is open at the end of the text.
   */
  isOpen(): boolean {
    const openFence = this.partialLine
      ? this.next(this.openFence, this.partialLine)
      : this.openFence;
    return openFence !== null;
  }

  private next(openFence: OpenFence | null, line: string): OpenFence | null {
    if (openFence === null) {
      const opener = parseFenceOpener(line);
      return opener
        ? { closer: closingFencePattern(opener), indent: opener.prefix.length }
        : null;
    }
    return openFence.closer.test(line) ? null : openFence;
  }
}

/**
 * Returns true if `chunk` ends while inside an open fence, leaving a dangling
 * opener.
 *
 * @param chunk The text to check.
 * @returns True when a fence is open at the end of `chunk`.
 */
export function hasOpenFenceAtEnd(chunk: string): boolean {
  const tracker = new FenceTracker();
  tracker.feed(chunk);
  return tracker.isOpen();
}
