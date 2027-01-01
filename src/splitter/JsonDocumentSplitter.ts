/**
 * JsonDocumentSplitter - Size-aware, concatenation-friendly JSON document splitting.
 *
 * Creates concatenable chunks that form valid JSON when combined, with each chunk
 * carrying the `{level, path}` of the node it holds.
 *
 * Algorithm:
 * 1. A node (object, array or property with an object or array value) that fits within
 *    the preferred chunk size, with its indentation and comma, becomes one chunk. When a
 *    node does not fit with its key but the value alone does, the key is folded into the
 *    value's chunk as long as the result stays within the maximum chunk size.
 * 2. A larger node keeps the structural chunks: an opening chunk, its children and a
 *    closing chunk. Runs of adjacent children that are each one chunk are merged up to
 *    the preferred chunk size and take the parent's path.
 * 3. Process nested structures recursively up to maxDepth
 * 4. Fall back to text-based chunking if the maxChunks limit is exceeded or maxDepth is reached
 * 5. Keep every chunk bounded by the maximum chunk size, not by the input: a property key that
 *    is longer is cut with the text splitter, and content that does not parse is cut at line
 *    boundaries. The structural punctuation the layout adds to a value (indentation and a
 *    trailing comma) can still take a chunk a few characters over the limit.
 */

import { defaults } from "../utils/config";
import { TextDocumentSplitter } from "./TextDocumentSplitter";
import type { Chunk, DocumentSplitter, SplitterConfig } from "./types";

// The Node.js versions in package.json's `engines` support these parts of the "JSON.parse
// source text access" proposal, but the TypeScript library does not declare them yet.
declare global {
  interface JSON {
    parse(
      text: string,
      reviver: (key: string, value: unknown, context: { source?: string }) => unknown,
    ): unknown;
    rawJSON(text: string): RawJson;
    isRawJSON(value: unknown): value is RawJson;
  }
}

/** A number that `JSON.stringify` writes exactly as the document does. */
interface RawJson {
  readonly rawJSON: string;
}

type JsonContainer = JsonValue[] | { [key: string]: JsonValue };

type JsonValue = string | number | boolean | null | RawJson | JsonContainer;

/** Returns true if `value` is an object or array of the document. */
function isContainer(value: JsonValue): value is JsonContainer {
  return value !== null && typeof value === "object" && !JSON.isRawJSON(value);
}

/**
 * Parses JSON so that serializing it again writes every number as the document does. A
 * JavaScript number would turn `9223372036854775807` into `9223372036854776000`, `1.10`
 * into `1.1` and `1e400` into `null`.
 */
function parseKeepingNumbers(content: string): JsonValue {
  try {
    return JSON.parse(content, (_key, value, { source }) =>
      typeof value === "number" && source !== undefined && String(value) !== source
        ? JSON.rawJSON(source)
        : value,
    ) as JsonValue;
  } catch (error) {
    // The reviver overflows the stack at a nesting depth that `JSON.parse` alone handles
    if (error instanceof RangeError) return JSON.parse(content);
    throw error;
  }
}

/**
 * Options for the JsonDocumentSplitter
 */
export interface JsonDocumentSplitterOptions {
  /**
   * Maximum depth to traverse in the JSON object.
   * Defaults to a reasonable limit to prevent stack overflow.
   */
  maxDepth?: number;

  /**
   * Maximum number of chunks to generate.
   * If exceeded, falls back to text splitting.
   */
  maxChunks?: number;

  preserveFormatting?: boolean;

  /** Maximum size for individual chunks */
  maxChunkSize?: number;
}

/**
 * JsonDocumentSplitter handles splitting of JSON content.
 * It attempts to preserve the structure of the JSON object while splitting it into chunks.
 */
export class JsonDocumentSplitter implements DocumentSplitter {
  private preserveFormatting: boolean;
  private maxDepth: number;
  private maxChunks: number;
  private maxChunkSize: number;
  /** Size up to which a node stays in one chunk and sibling chunks are merged. */
  private fitSize: number;
  private textFallbackSplitter: TextDocumentSplitter;

  constructor(config: SplitterConfig, options: JsonDocumentSplitterOptions = {}) {
    this.preserveFormatting = options.preserveFormatting ?? true;
    this.maxDepth =
      options.maxDepth ??
      config.json?.maxNestingDepth ??
      options.maxDepth ??
      config.json?.maxNestingDepth ??
      defaults.splitter.json.maxNestingDepth;
    this.maxChunks =
      options.maxChunks ?? config.json?.maxChunks ?? defaults.splitter.json.maxChunks;
    this.maxChunkSize = options.maxChunkSize ?? config.maxChunkSize;
    this.fitSize = Math.min(config.preferredChunkSize, this.maxChunkSize);

    const textSplitterConfig = { ...config };
    if (options.maxChunkSize) {
      textSplitterConfig.maxChunkSize = options.maxChunkSize;
    }
    this.textFallbackSplitter = new TextDocumentSplitter(textSplitterConfig);
  }

  async splitText(content: string, _contentType?: string): Promise<Chunk[]> {
    try {
      const parsed = parseKeepingNumbers(content);
      const chunks: Chunk[] = [];

      // Process the JSON structure recursively, starting with root path
      await this.processValue(parsed, ["root"], 1, 0, chunks, true);

      // Check if we exceeded the maximum number of chunks
      if (chunks.length > this.maxChunks) {
        // Fall back to text-based chunking
        return this.textFallbackSplitter.splitText(content);
      }

      return chunks;
    } catch {
      // Content that does not parse (a truncated document, a stray character, JSON with
      // comments) is cut into pieces that stay below the limit and can be embedded
      return this.cutUnparsable(content.trim()).map((piece) => ({
        types: ["code"] as const,
        content: piece,
        section: { level: 1, path: ["invalid-json"] },
      }));
    }
  }

  /**
   * Cuts text that does not parse as JSON into pieces of at most `fitSize` characters. The
   * text is cut at line boundaries and the lines are merged up to that size; a line that is
   * longer than a piece is cut after its last space within the room that is left, or hard.
   * The pieces joined in order give `text` back.
   */
  private cutUnparsable(text: string): string[] {
    const pieces: string[] = [];
    let current = "";
    const flush = () => {
      if (current.length > 0) pieces.push(current);
      current = "";
    };

    for (const line of text.split(/(?<=\n)/)) {
      let rest = line;
      while (current.length + rest.length > this.fitSize) {
        if (rest.length <= this.fitSize || current.length >= this.fitSize) {
          flush(); // the rest of the line fits an empty piece
          continue;
        }
        const cut = this.cutPoint(rest, this.fitSize - current.length);
        current += rest.slice(0, cut);
        rest = rest.slice(cut);
        flush();
      }
      current += rest;
    }
    flush();
    return pieces;
  }

  /** Length of the first part of `text` that is cut to fill `room` characters (at least 1). */
  private cutPoint(text: string, room: number): number {
    const afterSpace = text.lastIndexOf(" ", room - 1) + 1;
    if (afterSpace > room / 2) return afterSpace;
    // A hard cut must not separate the two halves of a surrogate pair
    const high = text.charCodeAt(room - 1);
    return room > 1 && high >= 0xd800 && high <= 0xdbff ? room - 1 : room;
  }

  /**
   * Emits `content` as one chunk, or as text pieces of at most `maxChunkSize` characters
   * when it is longer. Every piece carries the given level and path. The pieces joined in
   * order give `content` back, except for its leading indentation, which a cut drops; the
   * indentation of JSON carries no meaning, and it keeps a piece from being only whitespace.
   */
  private async pushText(
    chunks: Chunk[],
    content: string,
    path: string[],
    level: number,
  ): Promise<void> {
    if (content.length <= this.maxChunkSize) {
      chunks.push({ types: ["code"], content, section: { level, path: [...path] } });
      return;
    }
    const textChunks = await this.textFallbackSplitter.splitText(content.trimStart());
    for (const textChunk of textChunks) {
      chunks.push({
        types: ["code"],
        content: textChunk.content,
        section: { level, path: [...path] },
      });
    }
  }

  private async processValue(
    value: JsonValue,
    path: string[],
    level: number,
    indentLevel: number,
    chunks: Chunk[],
    isLastItem: boolean,
  ): Promise<void> {
    // A node that fits stays in one chunk
    if (
      isContainer(value) &&
      this.pushIfFits(value, undefined, path, level, indentLevel, chunks, isLastItem)
    ) {
      return;
    }

    // Check if we've exceeded the maximum depth
    if (level > this.maxDepth) {
      // Switch to simple text-based representation for deep nesting
      await this.processValueAsText(value, path, level, indentLevel, chunks, isLastItem);
      return;
    }

    if (Array.isArray(value)) {
      await this.processArray(value, path, level, indentLevel, chunks, isLastItem);
    } else if (isContainer(value)) {
      await this.processObject(value, path, level, indentLevel, chunks, isLastItem);
    } else {
      await this.processPrimitive(value, path, level, indentLevel, chunks, isLastItem);
    }
  }

  private async processArray(
    array: JsonValue[],
    path: string[],
    level: number,
    indentLevel: number,
    chunks: Chunk[],
    isLastItem: boolean,
  ): Promise<void> {
    const indent = this.getIndent(indentLevel);
    const comma = isLastItem ? "" : ",";

    // Opening bracket chunk
    chunks.push({
      types: ["code"],
      content: `${indent}[`,
      section: { level, path: [...path] },
    });

    // Process each array element
    const bodyStart = chunks.length;
    const groups: number[] = [];
    for (let index = 0; index < array.length; index++) {
      const item = array[index];
      const isLast = index === array.length - 1;
      const itemPath = [...path, `[${index}]`];
      groups.push(chunks.length);
      await this.processValue(item, itemPath, level + 1, indentLevel + 1, chunks, isLast);
    }
    this.mergeRuns(chunks, bodyStart, groups, path, level);

    // Closing bracket chunk
    chunks.push({
      types: ["code"],
      content: `${indent}]${comma}`,
      section: { level, path: [...path] },
    });
  }

  private async processObject(
    obj: Record<string, JsonValue>,
    path: string[],
    level: number,
    indentLevel: number,
    chunks: Chunk[],
    isLastItem: boolean,
  ): Promise<void> {
    const indent = this.getIndent(indentLevel);
    const comma = isLastItem ? "" : ",";
    const entries = Object.entries(obj);

    // Opening brace chunk
    chunks.push({
      types: ["code"],
      content: `${indent}{`,
      section: { level, path: [...path] },
    });

    // Process each property
    const bodyStart = chunks.length;
    const groups: number[] = [];
    for (let index = 0; index < entries.length; index++) {
      const [key, value] = entries[index];
      const isLast = index === entries.length - 1;
      const propertyPath = [...path, key];
      groups.push(chunks.length);
      await this.processProperty(
        key,
        value,
        propertyPath,
        level + 1,
        indentLevel + 1,
        chunks,
        isLast,
      );
    }
    this.mergeRuns(chunks, bodyStart, groups, path, level);

    // Closing brace chunk
    chunks.push({
      types: ["code"],
      content: `${indent}}${comma}`,
      section: { level, path: [...path] },
    });
  }

  private async processProperty(
    key: string,
    value: JsonValue,
    path: string[],
    level: number,
    indentLevel: number,
    chunks: Chunk[],
    isLastProperty: boolean,
  ): Promise<void> {
    const indent = this.getIndent(indentLevel);

    if (isContainer(value)) {
      // A property that fits stays in one chunk
      if (this.pushIfFits(value, key, path, level, indentLevel, chunks, isLastProperty)) {
        return;
      }

      // For complex values (objects/arrays), create a property opening chunk
      // A key longer than the maximum chunk size is cut into pieces.
      const keyIndex = chunks.length;
      await this.pushText(chunks, `${indent}${JSON.stringify(key)}: `, path, level);
      const keyEnd = chunks.length;

      // Process the complex value (it handles its own comma)
      await this.processValue(value, path, level, indentLevel, chunks, isLastProperty);

      // A value that came as one chunk takes a key that is one chunk along instead of leaving it alone
      if (keyEnd === keyIndex + 1 && chunks.length === keyEnd + 1) {
        const [keyChunk, valueChunk] = chunks.slice(keyIndex);
        const merged = keyChunk.content + valueChunk.content.slice(indent.length);
        if (valueChunk.content.startsWith(indent) && merged.length <= this.maxChunkSize) {
          chunks.splice(keyIndex, 2, { ...valueChunk, content: merged });
        }
      }
    } else {
      // For primitive values, create a complete property chunk and ensure it respects max chunk size
      const comma = isLastProperty ? "" : ",";
      const formattedValue = JSON.stringify(value);
      const fullContent = `${indent}${JSON.stringify(key)}: ${formattedValue}${comma}`;

      if (fullContent.length > this.maxChunkSize) {
        // Use text splitter for oversized primitive values while keeping property context
        const textChunks = await this.textFallbackSplitter.splitText(formattedValue);

        // Emit property prefix once (cut if the key is longer than the limit), then split
        // value across chunks
        await this.pushText(chunks, `${indent}${JSON.stringify(key)}: `, path, level);

        textChunks.forEach((textChunk, index) => {
          const isLastChunk = index === textChunks.length - 1;
          const content = `${textChunk.content}${isLastChunk ? comma : ""}`;
          chunks.push({
            types: ["code"],
            content,
            section: { level, path },
          });
        });
      } else {
        chunks.push({
          types: ["code"],
          content: fullContent,
          section: { level, path },
        });
      }
    }
  }

  private async processPrimitive(
    value: JsonValue,
    path: string[],
    level: number,
    indentLevel: number,
    chunks: Chunk[],
    isLastItem: boolean,
  ): Promise<void> {
    const indent = this.getIndent(indentLevel);
    const comma = isLastItem ? "" : ",";
    const formattedValue = JSON.stringify(value);

    const fullContent = `${indent}${formattedValue}${comma}`;

    if (fullContent.length > this.maxChunkSize) {
      // Use text splitter for oversized primitive values in arrays
      const textChunks = await this.textFallbackSplitter.splitText(formattedValue);

      textChunks.forEach((textChunk, index) => {
        const isFirstChunk = index === 0;
        const isLastChunk = index === textChunks.length - 1;
        const valueContent = isFirstChunk
          ? `${indent}${textChunk.content}`
          : textChunk.content;
        const content = `${valueContent}${isLastChunk ? comma : ""}`;
        chunks.push({
          types: ["code"],
          content,
          section: { level, path: [...path] },
        });
      });
    } else {
      chunks.push({
        types: ["code"],
        content: fullContent,
        section: { level, path },
      });
    }
  }

  /**
   * Emits a node as one chunk when it fits within the preferred chunk size.
   *
   * @param key Property name when the node is an object property, otherwise undefined.
   * @returns Whether the node was emitted.
   */
  private pushIfFits(
    value: JsonValue,
    key: string | undefined,
    path: string[],
    level: number,
    indentLevel: number,
    chunks: Chunk[],
    isLastItem: boolean,
  ): boolean {
    const indent = this.getIndent(indentLevel);
    const serialized = this.serialize(value, indent);
    const prefix = key === undefined ? "" : `${JSON.stringify(key)}: `;
    const content = `${indent}${prefix}${serialized}${isLastItem ? "" : ","}`;
    if (content.length > this.fitSize) {
      return false;
    }
    chunks.push({ types: ["code"], content, section: { level, path: [...path] } });
    return true;
  }

  /** Serializes a value, indenting every line after the first by `indent`. */
  private serialize(value: JsonValue, indent: string): string {
    if (!this.preserveFormatting) {
      return JSON.stringify(value);
    }
    return JSON.stringify(value, null, 2).split("\n").join(`\n${indent}`);
  }

  /**
   * Merges runs of adjacent children that are one chunk each into chunks of up to
   * `fitSize` characters. A merged chunk takes the parent's path and level; a child that
   * stays alone keeps its own.
   *
   * @param bodyStart Index of the first child chunk in `chunks`.
   * @param groups Index in `chunks` where each child's chunks start.
   */
  private mergeRuns(
    chunks: Chunk[],
    bodyStart: number,
    groups: number[],
    parentPath: string[],
    parentLevel: number,
  ): void {
    const bodyEnd = chunks.length;
    const separator = this.preserveFormatting ? "\n" : "";
    const merged: Chunk[] = [];
    let run: Chunk[] = [];
    let runLength = 0;

    const flush = () => {
      if (run.length === 1) {
        merged.push(run[0]);
      } else if (run.length > 1) {
        merged.push({
          types: ["code"],
          content: run.map((chunk) => chunk.content).join(separator),
          section: { level: parentLevel, path: [...parentPath] },
        });
      }
      run = [];
      runLength = 0;
    };

    for (let i = 0; i < groups.length; i++) {
      const start = groups[i];
      const end = i + 1 < groups.length ? groups[i + 1] : bodyEnd;
      if (end - start !== 1) {
        flush();
        // Iterative append: spreading a huge slice throws RangeError
        for (let j = start; j < end; j++) {
          merged.push(chunks[j]);
        }
        continue;
      }
      const child = chunks[start];
      const withSeparator = child.content.length + separator.length;
      if (run.length > 0 && runLength + withSeparator > this.fitSize) {
        flush();
      }
      runLength += run.length > 0 ? withSeparator : child.content.length;
      run.push(child);
    }
    flush();

    // The body is the tail of `chunks`: truncate and append without spreading
    chunks.length = bodyStart;
    for (const chunk of merged) {
      chunks.push(chunk);
    }
  }

  private getIndent(level: number): string {
    return this.preserveFormatting ? "  ".repeat(level) : "";
  }

  /**
   * Process a value that has exceeded the maximum depth limit by serializing it as text.
   * This prevents excessive chunking of deeply nested structures.
   * If the serialized value is too large, splits it using the text fallback splitter.
   */
  private async processValueAsText(
    value: JsonValue,
    path: string[],
    level: number,
    indentLevel: number,
    chunks: Chunk[],
    isLastItem: boolean,
  ): Promise<void> {
    const indent = this.getIndent(indentLevel);
    const comma = isLastItem ? "" : ",";

    // Serialize the entire value
    let serialized: string;
    if (this.preserveFormatting) {
      // Use a more efficient approach for indented serialization
      const lines = JSON.stringify(value, null, 2).split("\n");
      serialized = lines
        .map((line, idx) => (idx === 0 ? line : `${indent}${line}`))
        .join("\n");
    } else {
      serialized = JSON.stringify(value);
    }

    const fullContent = `${indent}${serialized}${comma}`;

    // Check if the FINAL formatted content (with indent and comma) exceeds the limit.
    // If so, we split just the serialized content (without structural formatting) because
    // the resulting chunks are treated as searchable text blocks, not structural JSON elements.
    if (fullContent.length > this.maxChunkSize) {
      // Use text splitter to break down the large serialized JSON
      // Note: When content is this large, we prioritize searchability over perfect JSON structure.
      // The chunks contain the actual data that users can search, with proper metadata (level, path)
      // to indicate where in the JSON structure this content originated from.
      const textChunks = await this.textFallbackSplitter.splitText(serialized);

      // Add each text chunk with the current path information
      textChunks.forEach((textChunk, index) => {
        const isLastChunk = index === textChunks.length - 1;
        chunks.push({
          types: ["code"],
          content: `${textChunk.content}${isLastChunk ? comma : ""}`,
          section: { level, path: [...path] },
        });
      });
    } else {
      // Content is small enough, add as single chunk
      chunks.push({
        types: ["code"],
        content: fullContent,
        section: { level, path: [...path] },
      });
    }
  }
}
