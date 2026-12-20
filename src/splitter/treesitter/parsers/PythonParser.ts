/**
 * Python parser for tree-sitter based source code splitting.
 *
 * Goals:
 *  - Semantic parsing of Python source code (.py files)
 *  - Direct boundary extraction aligned with canonical ruleset
 *  - Handle Python-specific docstrings (inside function/class bodies)
 *  - Support for functions, classes, methods, and nested structures
 */

import Parser, { type SyntaxNode, type Tree } from "tree-sitter";
import Python from "tree-sitter-python";
import { defaults } from "../../../utils/config";
import type { CodeBoundary, LanguageParser, ParseResult } from "./types";

/**
 * Sets of node types we care about for Python.
 */
const STRUCTURAL_DECL_TYPES = new Set([
  "class_definition",
  "import_statement",
  "import_from_statement",
]);

// Executable / content declarations we also emit
const CONTENT_DECL_TYPES = new Set(["function_definition", "async_function_definition"]);

/**
 * Decide if node type is boundary-worthy (before suppression rules).
 */
function isCandidateBoundary(node: SyntaxNode): boolean {
  return STRUCTURAL_DECL_TYPES.has(node.type) || CONTENT_DECL_TYPES.has(node.type);
}

/**
 * Determine if a function-like node is a local helper (nested inside another function body),
 * in which case we suppress emission (canonical ruleset).
 */
function isLocalHelper(node: SyntaxNode): boolean {
  const functionLike = new Set(["function_definition", "async_function_definition"]);

  let ancestor = node.parent;
  while (ancestor) {
    if (functionLike.has(ancestor.type)) {
      // Current node is nested inside a function body -> local helper
      return true;
    }
    // Stop climbing at structural containers where function declarations are allowed as direct members
    if (ancestor.type === "class_definition" || ancestor.type === "module") {
      break;
    }
    ancestor = ancestor.parent;
  }
  return false;
}

/**
 * Find where a declaration's chunk starts: at its first decorator, or at the comment block
 * directly above the declaration or its decorators.
 *
 * In tree-sitter-python a decorated class or function is wrapped in a `decorated_definition`
 * that spans the decorators and the definition, so the chunk starts at the wrapper. A comment
 * belongs to the declaration when it sits on its own line(s) and no blank line separates it
 * from the declaration. A comment trailing another statement (`x = 1  # note`) and a file
 * header followed by a blank line stay where they are. Docstrings sit inside the body and
 * need no handling here.
 *
 * The comments are found by walking `previousSibling` and comparing positions. Looking the
 * node up in `parent.children` compares wrapper objects, which node-tree-sitter creates anew
 * on access, so that lookup can fail and the same file would be cut differently from run to run.
 */
function findDocumentationStart(
  node: SyntaxNode,
  source: string,
): { startLine: number; startByte: number } {
  const target = node.parent?.type === "decorated_definition" ? node.parent : node;
  let startByte = target.startIndex;
  let startLine = target.startPosition.row + 1;

  let next: SyntaxNode = target;
  let prev = target.previousSibling;
  while (prev && prev.type === "comment") {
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
 * Name extraction for Python nodes.
 */
function extractName(node: SyntaxNode): string {
  switch (node.type) {
    case "function_definition":
    case "async_function_definition":
    case "class_definition": {
      const nameNode = node.childForFieldName("name");
      return nameNode?.text || `<anonymous_${node.type}>`;
    }
    case "import_statement": {
      // Extract imported module names
      const names: string[] = [];
      const dotted_names = node.children.filter(
        (c) => c.type === "dotted_name" || c.type === "identifier",
      );
      for (const name of dotted_names) {
        names.push(name.text);
      }
      return names.length > 0 ? `import ${names.join(", ")}` : "import";
    }
    case "import_from_statement": {
      const moduleNode = node.childForFieldName("module_name");
      const moduleName = moduleNode?.text || "?";
      return `from ${moduleName}`;
    }
    default:
      return node.type;
  }
}

/**
 * Boundary classification mapping for Python.
 */
function classifyBoundaryKind(node: SyntaxNode): {
  boundaryType: "structural" | "content";
  simple: CodeBoundary["type"];
} {
  if (node.type === "class_definition") {
    return { boundaryType: "structural", simple: "class" };
  }
  if (node.type === "import_statement" || node.type === "import_from_statement") {
    return { boundaryType: "structural", simple: "module" };
  }
  if (node.type === "function_definition" || node.type === "async_function_definition") {
    return { boundaryType: "content", simple: "function" };
  }
  return { boundaryType: "content", simple: "other" };
}

export class PythonParser implements LanguageParser {
  readonly name = "python";
  readonly fileExtensions = [".py", ".pyi", ".pyw"];
  readonly mimeTypes = [
    "text/python",
    "text/x-python",
    "application/python",
    "application/x-python",
  ];

  constructor(
    private readonly treeSitterSizeLimit: number = defaults.splitter.treeSitterSizeLimit,
  ) {}

  private createParser(): Parser {
    const parser = new Parser();
    parser.setLanguage(Python as unknown);
    return parser;
  }

  parse(source: string): ParseResult {
    // Validate input
    if (typeof source !== "string") {
      throw new Error(`PythonParser expected string input, got ${typeof source}`);
    }

    if (source == null) {
      throw new Error("PythonParser received null or undefined source");
    }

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
          `Failed to parse truncated Python file (${truncatedSource.length} chars): ${(error as Error).message}`,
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
        `Failed to parse Python file (${source.length} chars): ${(error as Error).message}`,
      );
    }
  }

  private collectErrorNodes(node: SyntaxNode, acc: SyntaxNode[]): void {
    if (node.hasError && node.type === "ERROR") {
      acc.push(node);
    }
    for (const c of node.children) {
      this.collectErrorNodes(c, acc);
    }
  }

  /**
   * Boundary extraction: produces CodeBoundary[] directly from AST.
   */
  extractBoundaries(tree: Tree, source: string): CodeBoundary[] {
    if (!source.trim()) return [];
    const boundaries: CodeBoundary[] = [];

    const walk = (node: SyntaxNode): void => {
      if (isCandidateBoundary(node)) {
        if (this.shouldSkipStructuralNode(node)) {
          for (const c of node.children) walk(c);
          return;
        }

        // Local helper suppression
        if (
          (node.type === "function_definition" ||
            node.type === "async_function_definition") &&
          isLocalHelper(node)
        ) {
          // Do not emit boundary for local helper
          for (const c of node.children) walk(c);
          return;
        }

        const name = extractName(node);
        const docInfo = findDocumentationStart(node, source);
        const classification = classifyBoundaryKind(node);

        boundaries.push({
          type: classification.simple,
          boundaryType: classification.boundaryType,
          name,
          startLine: docInfo.startLine,
          endLine: node.endPosition.row + 1,
          startByte: docInfo.startByte,
          endByte: node.endIndex,
        });

        // Traverse children (we allow nested boundaries where rules permit)
        for (const c of node.children) walk(c);
        return;
      }

      for (const c of node.children) walk(c);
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

  /**
   * Determine if a structural node should be skipped in favor of children.
   */
  private shouldSkipStructuralNode(_node: SyntaxNode): boolean {
    // Currently no wrapper types to skip in Python
    return false;
  }
}
