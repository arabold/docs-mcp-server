import { MAX_CONTEXT_LINES } from "../store/pageLines";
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
  /** Text to look for, matched case-insensitively; returns the matching lines with context. */
  contains?: string;
  /** Lines of context around each match (default 2). Only with `contains`. */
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
 * or by line: a line range, or the lines containing a text with their context.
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
      contains,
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
      contains,
      contextLines,
    });
  }

  /**
   * Checks the line options against each other and against `startChunk`.
   * @throws {ValidationError} When an option is out of range, or `startChunk` is
   *   combined with a line option.
   */
  private validateLineOptions(options: ReadPageToolOptions): void {
    const { startChunk, lineStart, lineEnd, contains, contextLines } = options;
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
    if (contains !== undefined && (typeof contains !== "string" || contains.length < 1)) {
      fail("contains must be a non-empty string if provided.");
    }
    if (contextLines !== undefined) {
      if (
        !Number.isInteger(contextLines) ||
        contextLines < 0 ||
        contextLines > MAX_CONTEXT_LINES
      ) {
        fail(`contextLines must be an integer from 0 to ${MAX_CONTEXT_LINES}.`);
      }
      if (contains === undefined) {
        fail("contextLines can only be used together with contains.");
      }
    }

    const lineMode =
      lineStart !== undefined || lineEnd !== undefined || contains !== undefined;
    if (lineMode && startChunk !== undefined && startChunk > 0) {
      fail("startChunk cannot be combined with lineStart, lineEnd or contains.");
    }
  }
}
