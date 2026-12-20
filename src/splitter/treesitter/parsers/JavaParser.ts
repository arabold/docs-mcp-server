/**
 * Java parser for tree-sitter based source code splitting.
 *
 * Goals:
 *  - Semantic parsing of Java source code (.java files)
 *  - Direct boundary extraction aligned with canonical ruleset
 *  - Type declarations (classes, interfaces, enums, records, annotation types) are structural
 *    boundaries, so assembly can return a nested type inside its outer types
 *  - Methods and constructors are content; their bodies are never split further
 *  - Javadoc and other comments directly above a declaration stay with it
 *    (annotations and modifiers are part of the declaration node itself)
 */

import Parser, { type SyntaxNode, type Tree } from "tree-sitter";
import Java from "tree-sitter-java";
import { defaults } from "../../../utils/config";
import type { CodeBoundary, LanguageParser, ParseResult } from "./types";

/**
 * Declarations that open a new scope and carry members of their own.
 */
const TYPE_DECL_TYPES = new Set([
  "class_declaration",
  "interface_declaration",
  "enum_declaration",
  "record_declaration",
  "annotation_type_declaration",
]);

/**
 * Executable members. Their bodies are opaque to the boundary walk, so local
 * classes, anonymous classes and lambdas stay inside the method that holds them.
 */
const MEMBER_DECL_TYPES = new Set([
  "method_declaration",
  "constructor_declaration",
  "compact_constructor_declaration",
]);

/**
 * Nodes the boundary walk descends into to reach member and nested type declarations.
 * Anything else (fields, initializers, enum constant bodies, ...) is not entered.
 * `ERROR` is included so that declarations around a syntax error are still found.
 */
const CONTAINER_TYPES = new Set([
  "program",
  "class_body",
  "interface_body",
  "enum_body",
  "enum_body_declarations",
  "annotation_type_body",
  "ERROR",
]);

const COMMENT_TYPES = new Set(["block_comment", "line_comment"]);

/**
 * Find where a declaration's chunk starts, including the comment block directly above it.
 *
 * A comment belongs to the declaration when it sits on its own line(s) and no blank line
 * separates it from the declaration. A comment trailing another statement
 * (`int x; // note`) and a file header followed by a blank line stay where they are.
 * Annotations and modifiers are part of the declaration node, so they need no handling here.
 */
function findDocumentationStart(
  node: SyntaxNode,
  source: string,
): { startLine: number; startByte: number } {
  let startByte = node.startIndex;
  let startLine = node.startPosition.row + 1;

  let next: SyntaxNode = node;
  let prev = node.previousSibling;
  while (prev && COMMENT_TYPES.has(prev.type)) {
    // A blank line between comment and declaration detaches the comment
    if (next.startPosition.row - prev.endPosition.row > 1) break;

    // A comment that follows other code on its line belongs to that code
    const lineStart = source.lastIndexOf("\n", prev.startIndex - 1) + 1;
    if (source.slice(lineStart, prev.startIndex).trim() !== "") break;

    startByte = prev.startIndex;
    startLine = prev.startPosition.row + 1;
    next = prev;
    prev = prev.previousSibling;
  }

  return { startLine, startByte };
}

/**
 * Name extraction for Java declarations.
 */
function extractName(node: SyntaxNode): string {
  const nameNode = node.childForFieldName("name");
  return nameNode?.text || `<anonymous_${node.type}>`;
}

/**
 * Boundary kind of a Java declaration, as the splitter's simplified type.
 */
function classifyBoundaryKind(node: SyntaxNode): CodeBoundary["type"] {
  switch (node.type) {
    case "class_declaration":
    case "record_declaration":
      return "class";
    case "interface_declaration":
    case "annotation_type_declaration":
      return "interface";
    case "enum_declaration":
      return "enum";
    case "method_declaration":
    case "constructor_declaration":
    case "compact_constructor_declaration":
      return "function";
    default:
      return "other";
  }
}

/**
 * Tree-sitter parser for Java source (`.java`).
 *
 * Yields one boundary per type, method and constructor, nested types included. Types are
 * structural, methods and constructors are content.
 */
export class JavaParser implements LanguageParser {
  readonly name = "java";
  readonly fileExtensions = [".java"];
  readonly mimeTypes = ["text/x-java-source", "text/x-java"];

  constructor(
    private readonly treeSitterSizeLimit: number = defaults.splitter.treeSitterSizeLimit,
  ) {}

  private createParser(): Parser {
    const parser = new Parser();
    parser.setLanguage(Java as unknown);
    return parser;
  }

  /**
   * Parse Java source into a syntax tree.
   *
   * Source longer than `treeSitterSizeLimit` is cut at the last line break in its final
   * tenth, or at the limit when there is none, and only that part is parsed.
   *
   * @param source The Java source text.
   * @returns The tree and its syntax errors. `hasErrors` is true when the tree has error or
   * missing nodes, and always true when the source was truncated at the size limit.
   * @throws When tree-sitter fails to parse the source.
   */
  parse(source: string): ParseResult {
    // Handle tree-sitter size limit
    const limit = this.treeSitterSizeLimit;
    if (source.length > limit) {
      // For files exceeding the limit, we truncate at a reasonable boundary and return a limited parse
      // Try to find a good truncation point (end of line)
      let truncatedSource = source.slice(0, limit);
      const lastNewline = truncatedSource.lastIndexOf("\n");
      if (lastNewline > limit * 0.9) {
        // If we can find a newline in the last 10% of the limit, use that
        truncatedSource = source.slice(0, lastNewline + 1);
      }

      try {
        const parser = this.createParser();
        const tree = parser.parse(truncatedSource);
        const errorNodes: SyntaxNode[] = [];
        this.collectErrorNodes(tree.rootNode, errorNodes);

        return {
          tree,
          hasErrors: true, // Mark as having errors due to truncation
          errorNodes,
        };
      } catch (error) {
        throw new Error(
          `Failed to parse truncated Java file (${truncatedSource.length} chars): ${(error as Error).message}`,
        );
      }
    }

    // Normal parsing for files within the size limit
    try {
      const parser = this.createParser();
      const tree = parser.parse(source);
      const errorNodes: SyntaxNode[] = [];
      this.collectErrorNodes(tree.rootNode, errorNodes);

      return {
        tree,
        hasErrors: errorNodes.length > 0,
        errorNodes,
      };
    } catch (error) {
      throw new Error(
        `Failed to parse Java file (${source.length} chars): ${(error as Error).message}`,
      );
    }
  }

  /**
   * Collect syntax errors: `ERROR` nodes and tokens the grammar had to insert (a missing `)`).
   */
  private collectErrorNodes(node: SyntaxNode, acc: SyntaxNode[]): void {
    if ((node.hasError && node.type === "ERROR") || node.isMissing) {
      acc.push(node);
    }
    for (const c of node.children) {
      this.collectErrorNodes(c, acc);
    }
  }

  /**
   * Boundary extraction: produces CodeBoundary[] directly from AST.
   *
   * Package and import declarations, fields and initializer blocks get no boundary.
   * They become content of the innermost enclosing declaration, or of the file when
   * there is none.
   *
   * Types are structural boundaries and methods and constructors are content. The splitter
   * opens each structural boundary with an empty anchor chunk and keeps the Javadoc,
   * signature, fields and constants of a type in content chunks, so search finds them.
   *
   * @param tree The tree returned by `parse` for the same source.
   * @param source The Java source text the tree was parsed from. When `parse` truncated
   * it at the size limit, pass the full text: boundaries then cover the truncated part only.
   * @returns The boundaries in source order, each with its line and byte range.
   */
  extractBoundaries(tree: Tree, source: string): CodeBoundary[] {
    if (!source.trim()) return [];
    const boundaries: CodeBoundary[] = [];

    const walk = (node: SyntaxNode): void => {
      const isType = TYPE_DECL_TYPES.has(node.type);
      const isMember = MEMBER_DECL_TYPES.has(node.type);

      if (isType || isMember) {
        const docInfo = findDocumentationStart(node, source);

        boundaries.push({
          type: classifyBoundaryKind(node),
          boundaryType: isType ? "structural" : "content",
          name: extractName(node),
          startLine: docInfo.startLine,
          endLine: node.endPosition.row + 1,
          startByte: docInfo.startByte,
          endByte: node.endIndex,
        });

        // Members stay whole; types are searched for nested members and types
        if (isType) {
          for (const c of node.children) walk(c);
        }
        return;
      }

      if (CONTAINER_TYPES.has(node.type)) {
        for (const c of node.children) walk(c);
      }
    };

    walk(tree.rootNode);

    // Deduplicate by start/end/name triple
    const seen = new Set<string>();
    return boundaries.filter((b) => {
      const key = `${b.startByte}:${b.endByte}:${b.name}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
}
