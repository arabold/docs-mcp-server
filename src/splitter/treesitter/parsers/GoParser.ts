/**
 * Go parser for tree-sitter based source code splitting.
 *
 * Goals:
 *  - Semantic parsing of Go source code (.go files)
 *  - Direct boundary extraction aligned with canonical ruleset
 *  - Functions, methods, type declarations and top-level const/var declarations are boundaries
 *  - Every boundary is a top-level content boundary: Go declares methods outside the type they
 *    belong to, so no declaration contains another, and a method is named `Type.Method`
 *  - Doc comments directly above a declaration stay with it
 */

import Parser, { type SyntaxNode, type Tree } from "tree-sitter";
import Go from "tree-sitter-go";
import { defaults } from "../../../utils/config";
import type { CodeBoundary, LanguageParser, ParseResult } from "./types";

/**
 * Declarations that get a boundary of their own when they sit at the top level of a file.
 * Their bodies are opaque to the boundary walk, so function literals, and types, constants
 * and variables declared inside a function, stay inside the function that holds them.
 */
const DECL_TYPES = new Set([
  "function_declaration",
  "method_declaration",
  "type_declaration",
  "const_declaration",
  "var_declaration",
]);

/**
 * Nodes the boundary walk descends into to reach declarations.
 * `ERROR` is included so that declarations around a syntax error are still found.
 */
const CONTAINER_TYPES = new Set(["source_file", "ERROR"]);

/**
 * The most names a grouped declaration lists in its name before it is cut short.
 */
const MAX_GROUP_NAMES = 3;

/**
 * Find where a declaration's chunk starts, including the comment block directly above it.
 *
 * A comment belongs to the declaration when it sits on its own line(s) and no blank line
 * separates it from the declaration. Both runs of `//` lines (each line is a comment node)
 * and block comments count. A comment trailing another statement (`var x = 1 // note`), a
 * file header followed by a blank line, and the comment above the `package` clause stay
 * where they are: the `package` clause and the imports lie between them and the first
 * declaration.
 */
function findDocumentationStart(
  node: SyntaxNode,
  source: string,
): { startLine: number; startByte: number } {
  let startByte = node.startIndex;
  let startLine = node.startPosition.row + 1;

  let next: SyntaxNode = node;
  let prev = node.previousSibling;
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
 * Name of the type a method is declared on, without pointer, parentheses or type arguments:
 * `*Server[T]` gives `Server`.
 */
function extractReceiverType(receiver: SyntaxNode | null): string | undefined {
  const declaration = receiver?.namedChildren.find(
    (c) => c.type === "parameter_declaration",
  );
  let type = declaration?.childForFieldName("type") ?? null;

  while (type) {
    if (type.type === "type_identifier") {
      return type.text;
    }
    if (type.type === "generic_type") {
      type = type.childForFieldName("type");
    } else if (type.type === "pointer_type" || type.type === "parenthesized_type") {
      type = type.namedChildren[0] ?? null;
    } else {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Names declared by a type, const or var declaration, in source order. Specs are the direct
 * children of the declaration, or the children of the `var_spec_list` of a grouped `var`.
 */
function declaredNames(node: SyntaxNode): string[] {
  const specs = node.namedChildren.flatMap((c) =>
    c.type === "var_spec_list" ? c.namedChildren : [c],
  );
  const names: string[] = [];
  for (const spec of specs) {
    if (spec.type === "type_spec" || spec.type === "type_alias") {
      const name = spec.childForFieldName("name");
      if (name) names.push(name.text);
    } else if (spec.type === "const_spec" || spec.type === "var_spec") {
      names.push(...spec.childrenForFieldName("name").map((n) => n.text));
    }
  }
  return names;
}

/**
 * Name extraction for Go declarations. A method is named `Type.Method`; a grouped
 * declaration lists its first names.
 */
function extractName(node: SyntaxNode): string {
  switch (node.type) {
    case "function_declaration":
      return node.childForFieldName("name")?.text || `<anonymous_${node.type}>`;
    case "method_declaration": {
      const method = node.childForFieldName("name")?.text;
      if (!method) return `<anonymous_${node.type}>`;
      const receiver = extractReceiverType(node.childForFieldName("receiver"));
      return receiver ? `${receiver}.${method}` : method;
    }
    default: {
      const names = declaredNames(node);
      if (names.length === 0) return `<anonymous_${node.type}>`;
      const listed = names.slice(0, MAX_GROUP_NAMES).join(", ");
      return names.length > MAX_GROUP_NAMES ? `${listed}, ...` : listed;
    }
  }
}

/**
 * Boundary classification mapping for Go.
 *
 * Every Go boundary is content. A structural chunk anchors hierarchical assembly around
 * the declarations nested in it and is never returned as a search match. A Go type holds
 * no declarations (its methods are declared outside it), so marking it structural would
 * anchor nothing and would hide the type and its doc comment from search.
 */
function classifyBoundaryKind(node: SyntaxNode): {
  boundaryType: "structural" | "content";
  simple: CodeBoundary["type"];
} {
  switch (node.type) {
    case "function_declaration":
    case "method_declaration":
      return { boundaryType: "content", simple: "function" };
    case "type_declaration": {
      const specs = node.namedChildren.filter(
        (c) => c.type === "type_spec" || c.type === "type_alias",
      );
      // A grouped `type ( ... )` block is not one kind of type
      const type = specs.length === 1 ? specs[0].childForFieldName("type") : null;
      if (type?.type === "struct_type") {
        return { boundaryType: "content", simple: "class" };
      }
      if (type?.type === "interface_type") {
        return { boundaryType: "content", simple: "interface" };
      }
      return { boundaryType: "content", simple: "other" };
    }
    default:
      return { boundaryType: "content", simple: "other" };
  }
}

/**
 * Tree-sitter parser for Go source (`.go`).
 *
 * Yields one boundary per function, method, type declaration and const or var declaration,
 * where a grouped `type ( ... )`, `const ( ... )` or `var ( ... )` block is one declaration.
 * Every boundary is content, because a Go type holds no declarations of its own and search
 * skips structural chunks. A method is declared outside its type, so it is a top-level
 * boundary named `Type.Method` after its receiver.
 */
export class GoParser implements LanguageParser {
  readonly name = "go";
  readonly fileExtensions = [".go"];
  readonly mimeTypes = ["text/x-go"];

  constructor(
    private readonly treeSitterSizeLimit: number = defaults.splitter.treeSitterSizeLimit,
  ) {}

  private createParser(): Parser {
    const parser = new Parser();
    parser.setLanguage(Go as unknown);
    return parser;
  }

  /**
   * Parse Go source into a syntax tree.
   *
   * Source longer than `treeSitterSizeLimit` is cut at the last line break in its final
   * tenth, or at the limit when there is none, and only that part is parsed.
   *
   * @param source The Go source text.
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
          `Failed to parse truncated Go file (${truncatedSource.length} chars): ${(error as Error).message}`,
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
        `Failed to parse Go file (${source.length} chars): ${(error as Error).message}`,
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
   * The `package` clause and import declarations get no boundary. They become content of
   * the file, with an empty path, like every line outside a declaration. Function literals
   * and local declarations stay inside the declaration that holds them.
   *
   * @param tree The tree returned by `parse` for the same source.
   * @param source The Go source text the tree was parsed from. When `parse` truncated
   * it at the size limit, pass the full text: boundaries then cover the truncated part only.
   * @returns The boundaries in source order, each with its line and byte range.
   */
  extractBoundaries(tree: Tree, source: string): CodeBoundary[] {
    if (!source.trim()) return [];
    const boundaries: CodeBoundary[] = [];

    const walk = (node: SyntaxNode): void => {
      if (DECL_TYPES.has(node.type)) {
        const docInfo = findDocumentationStart(node, source);
        const classification = classifyBoundaryKind(node);

        boundaries.push({
          type: classification.simple,
          boundaryType: classification.boundaryType,
          name: extractName(node),
          startLine: docInfo.startLine,
          endLine: node.endPosition.row + 1,
          startByte: docInfo.startByte,
          endByte: node.endIndex,
        });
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
