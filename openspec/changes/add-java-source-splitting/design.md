# Design

## Context

Source files are split by a tree-sitter parser per language into chunks, one per declaration. Each chunk has a path of declaration names and a type, `structural` or not. Two readers use that:

- Search drops every structural chunk from both the full-text and the vector result, so text in a structural chunk cannot be found.
- Result assembly (`HierarchicalAssemblyStrategy`) rebuilds a match as code. For a single match it walks the match's path from the longest prefix to the shortest and takes the first scope whose opening chunk is structural. The result is that scope's chunks plus the opening and closing chunks of the scopes around it. With no structural scope it falls back to the top-level element named by the first path segment.

TypeScript and Python mark the first chunk of every class structural, which is why the doc comment, fields and constants of a class are not searchable there. The splitter keeps the text of every structural declaration out of structural chunks (`searchable-structural-headers`), so a Java type is a structural boundary like a class in the other languages.

## Goals / Non-Goals

**Goals:**

- Split Java at the boundaries of types, methods and constructors, with the enclosing names as the path of each chunk.
- Keep a Java type's Javadoc, annotations, signature, fields and constants searchable, through the splitter.
- Assemble a match in a method as before: the method inside its class, and a nested class inside its outer classes' opening and closing chunks.

**Non-Goals:**

- Changing the splitter, the store or the assembly strategy. The same gap exists for TypeScript and Python and is closed once for all languages in `searchable-structural-headers`.
- Parsing files longer than `splitter.treeSitterSizeLimit`. All languages share that limit.
- Boundaries for methods inside enum-constant bodies and for `module-info.java`.

## Decisions

### Types are structural boundaries

The parser reports every Java type, top-level or nested, as a structural boundary and every method and constructor as content, as the other parsers do. The splitter opens a nested structural boundary with an empty structural chunk and keeps the type's Javadoc, annotations, signature, fields and constants in content chunks (`searchable-structural-headers`). Assembly finds the empty chunk as the nested type's opening chunk, and a match inside a nested type returns that type inside its outer types' opening and closing chunks. A top-level type needs no such chunk: the fallback element for a match inside it is that type.

### Package, imports, fields and initializers get no boundary

They become content of the declaration around them, or of the file when none exists, so the chunks still cover every line once and concatenate to the source.

## Risks / Trade-offs

- **Libraries indexed before the upgrade lose context until they are scraped again.** Their text chunks have an empty path. Assembly is chosen from the stored content type, which now names source code, so a match at the page root is returned alone instead of with its neighbors. Scraping the library again produces the new chunks.
- **Files longer than `splitter.treeSitterSizeLimit` are parsed only up to the limit.** On the measured libraries this affects 15 of 189 files and 1499 of the 4360 chunks before the change, because the top-level type straddles the cut and the rest of the file is cut by size. The parser reports it as `hasErrors`. The behavior is shared by every language.
- **A syntax error can fold the next member into the broken one.** Recovery by the grammar decides where the declaration ends; the chunks still concatenate to the source.
- **A line that closes one member and opens a nested type** (`} static class Inner {`) is the nested type's first line, so the member's `}` is in the nested type's chunk.
- **Retrieval quality is not measured.** The numbers describe chunks and assembled text, not search accuracy; no embedding runs were made.

## Program Design

```
docs/concepts/
~ source-code-splitter.md        # Java declarations and comments
~ supported-formats.md           # Java moves from plain text to declaration splitting
src/splitter/treesitter/
~ LanguageParserRegistry.ts      # registers the Java parser
  parsers/
+   JavaParser.ts                # boundaries for types, methods, constructors
+   JavaParser.test.ts
~ TreesitterSourceCodeSplitter.test.ts   # Java chunks, path, round trip
src/store/assembly/strategies/
~ HierarchicalAssemblyStrategy.test.ts   # nested class assembly, search finds class headers
src/scraper/pipelines/
~ PipelineFactory.test.ts        # routes Java to the source code pipeline
~ SourceCodePipeline.test.ts     # Java accepted and split
src/utils/
~ mimeTypeUtils.ts               # language identifier for text/x-java-source
~ mimeTypeUtils.test.ts
package.json                     # ~ tree-sitter-java, exact version, install script allowed
```

`JavaParser` implements the existing `LanguageParser` interface and takes the existing size limit. No new types or signatures. `extractBoundaries` returns the boundaries in source order.

Constraints:

- The grammar is pinned to an exact version, so the node types the parser reads do not change under it. Its peer range matches the `tree-sitter` version already in use.
- The walk descends only through type bodies, so lambdas, anonymous classes and local classes stay inside the method that holds them.
