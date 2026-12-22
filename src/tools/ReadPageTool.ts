import { MAX_CONTEXT_LINES, MAX_PATTERN_LENGTH } from "../store/pageLines";
import type { IDocumentManagement } from "../store/trpc/interfaces";
import type { PageContentResult } from "../store/types";
import { ValidationError } from "./errors";

export interface ReadPageToolOptions {
  library: string;
  pathOrUrl: string;
  version?: string;
  startChunk?: number;
  maxChars?: number;
  /** First line to return, 1-based. Reads the page by line. */
  lineStart?: number;
  /** Last line to return, inclusive. Reads the page by line. */
  lineEnd?: number;
  /** Case-insensitive regular expression; returns the matching lines with context. */
  pattern?: string;
  /** Lines of context around each match (default 2). Only with `pattern`. */
  contextLines?: number;
}

export type ReadPageToolResult = PageContentResult;

/**
 * Strips what agents tend to copy along with a link: the HTML-escaped `&lt;…&gt;`
 * wrapper, angle brackets and quotes, `./` and `../` prefixes, and Windows
 * backslashes. Percent-encoding is left as given.
 */
function cleanPageInput(input: string): string {
  let value = input.trim();
  if (/^&lt;.*&gt;$/i.test(value)) {
    value = value.slice(4, -4).replace(/&amp;/gi, "&");
  }
  return value
    .replace(/\\/g, "/")
    .replace(/^[<"']+|[>"']+$/g, "")
    .trim()
    .replace(/^(\.\.?\/)+/, "");
}

/**
 * Tool for reading a stored documentation page without scraping it again.
 * Long pages are read in windows of whole chunks, continued with `startChunk`,
 * or by line: a line range, or the lines matching a pattern with their context.
 */
export class ReadPageTool {
  private docService: IDocumentManagement;

  constructor(docService: IDocumentManagement) {
    this.docService = docService;
  }

  async execute(options: ReadPageToolOptions): Promise<ReadPageToolResult> {
    const {
      library,
      pathOrUrl,
      version,
      startChunk,
      maxChars,
      lineStart,
      lineEnd,
      pattern,
      contextLines,
    } = options;

    if (!library || typeof library !== "string" || library.trim() === "") {
      throw new ValidationError(
        "Library name is required and must be a non-empty string.",
        this.constructor.name,
      );
    }

    const target = typeof pathOrUrl === "string" ? cleanPageInput(pathOrUrl) : "";
    if (!target) {
      throw new ValidationError(
        "Path or URL is required and must be a non-empty string.",
        this.constructor.name,
      );
    }

    if (maxChars !== undefined && (!Number.isFinite(maxChars) || maxChars <= 0)) {
      throw new ValidationError(
        "maxChars must be a positive number if provided.",
        this.constructor.name,
      );
    }

    if (startChunk !== undefined && (!Number.isInteger(startChunk) || startChunk < 0)) {
      throw new ValidationError(
        "startChunk must be a non-negative integer if provided.",
        this.constructor.name,
      );
    }

    this.validateLineOptions(options);

    return this.docService.getPageContent(library.trim(), version?.trim(), target, {
      startChunk,
      maxChars,
      lineStart,
      lineEnd,
      pattern,
      contextLines,
    });
  }

  /**
   * Checks the line options against each other and against `startChunk`.
   * @throws {ValidationError} When an option is out of range, the pattern is not a
   *   regular expression, or `startChunk` is combined with a line option.
   */
  private validateLineOptions(options: ReadPageToolOptions): void {
    const { startChunk, lineStart, lineEnd, pattern, contextLines } = options;
    const fail = (message: string): never => {
      throw new ValidationError(message, this.constructor.name);
    };

    if (lineStart !== undefined && (!Number.isInteger(lineStart) || lineStart < 1)) {
      fail("lineStart must be an integer of at least 1 if provided.");
    }
    if (lineEnd !== undefined && (!Number.isInteger(lineEnd) || lineEnd < 1)) {
      fail("lineEnd must be an integer of at least 1 if provided.");
    }
    if (lineStart !== undefined && lineEnd !== undefined && lineEnd < lineStart) {
      fail("lineEnd must not be less than lineStart.");
    }
    if (pattern !== undefined) {
      if (typeof pattern !== "string" || pattern.length < 1) {
        fail("pattern must be a non-empty string if provided.");
      } else if (pattern.length > MAX_PATTERN_LENGTH) {
        fail(`pattern must be at most ${MAX_PATTERN_LENGTH} characters.`);
      }
      try {
        new RegExp(pattern, "i");
      } catch {
        fail(`pattern is not a valid regular expression: ${pattern}`);
      }
    }
    if (contextLines !== undefined) {
      if (
        !Number.isInteger(contextLines) ||
        contextLines < 0 ||
        contextLines > MAX_CONTEXT_LINES
      ) {
        fail(`contextLines must be an integer from 0 to ${MAX_CONTEXT_LINES}.`);
      }
      if (pattern === undefined) {
        fail("contextLines can only be used together with pattern.");
      }
    }

    const lineMode =
      lineStart !== undefined || lineEnd !== undefined || pattern !== undefined;
    if (lineMode && startChunk !== undefined && startChunk > 0) {
      fail("startChunk cannot be combined with lineStart, lineEnd or pattern.");
    }
  }
}
