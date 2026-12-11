/**
 * JsonDocumentSplitter - Concatenation-friendly JSON document splitting.
 *
 * Creates minimal, concatenable chunks that form valid JSON when combined.
 * Each chunk is a building block: opening braces, individual properties with proper commas,
 * nested structures, and closing braces. Designed to work with GreedySplitter for optimization.
 *
 * Algorithm:
 * 1. Create opening structure chunks (braces/brackets)
 * 2. Create individual property/element chunks with proper punctuation
 * 3. Process nested structures recursively up to maxDepth
 * 4. Maintain proper indentation and hierarchical paths
 * 5. Let GreedySplitter handle size optimization
 * 6. Fall back to text-based chunking if maxChunks limit is exceeded or maxDepth is reached
 */

import { defaults } from "../utils/config";
import { TextDocumentSplitter } from "./TextDocumentSplitter";
import type { Chunk, DocumentSplitter, SplitterConfig } from "./types";

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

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

    const textSplitterConfig = { ...config };
    if (options.maxChunkSize) {
      textSplitterConfig.maxChunkSize = options.maxChunkSize;
    }
    this.textFallbackSplitter = new TextDocumentSplitter(textSplitterConfig);
  }

  async splitText(content: string, _contentType?: string): Promise<Chunk[]> {
    try {
      const parsed: JsonValue = JSON.parse(content);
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
      // If JSON parsing fails, create a single chunk with the raw content
      return [
        {
          types: ["code"],
          content: content.trim(),
          section: {
            level: 1,
            path: ["invalid-json"],
          },
        },
      ];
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
    // Check if we've exceeded the maximum depth
    if (level > this.maxDepth) {
      // Switch to simple text-based representation for deep nesting
      await this.processValueAsText(value, path, level, indentLevel, chunks, isLastItem);
      return;
    }

    if (Array.isArray(value)) {
      await this.processArray(value, path, level, indentLevel, chunks, isLastItem);
    } else if (value !== null && typeof value === "object") {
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
    for (let index = 0; index < array.length; index++) {
      const item = array[index];
      const isLast = index === array.length - 1;
      const itemPath = [...path, `[${index}]`];
      await this.processValue(item, itemPath, level + 1, indentLevel + 1, chunks, isLast);
    }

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
    for (let index = 0; index < entries.length; index++) {
      const [key, value] = entries[index];
      const isLast = index === entries.length - 1;
      const propertyPath = [...path, key];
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

    if (typeof value === "object" && value !== null) {
      // For complex values (objects/arrays), create a property opening chunk
      chunks.push({
        types: ["code"],
        content: `${indent}${JSON.stringify(key)}: `,
        section: { level, path },
      });

      // Process the complex value (it handles its own comma)
      await this.processValue(value, path, level, indentLevel, chunks, isLastProperty);
    } else {
      // For primitive values, create a complete property chunk and ensure it respects max chunk size
      const comma = isLastProperty ? "" : ",";
      const formattedValue = JSON.stringify(value);
      const fullContent = `${indent}${JSON.stringify(key)}: ${formattedValue}${comma}`;

      if (fullContent.length > this.maxChunkSize) {
        // Use text splitter for oversized primitive values while keeping property context
        const textChunks = await this.textFallbackSplitter.splitText(formattedValue);

        // Emit property prefix once, then split value across chunks
        chunks.push({
          types: ["code"],
          content: `${indent}${JSON.stringify(key)}: `,
          section: { level, path },
        });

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
