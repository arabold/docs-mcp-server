# Design

## Context

Source files are split by a tree-sitter parser per language into chunks, one per declaration. Each chunk has a path of declaration names and a type, `structural` or not. Two readers use that:

- Search drops every structural chunk from both the full-text and the vector result, so text in a structural chunk cannot be found.
- Result assembly (`HierarchicalAssemblyStrategy`) rebuilds a match as code. For a single match it walks the match's path from the longest prefix to the shortest and takes the first scope whose opening chunk is structural. The result is that scope's chunks plus the opening and closing chunks of the scopes around it. With no structural scope it falls back to the top-level element named by the first path segment.

TypeScript and Python mark the first chunk of every class structural, which is why the Javadoc-like header, fields and constants of a class are not searchable there. A Java type needs the assembly behavior without that loss.

## Goals / Non-Goals

**Goals:**

- Split Java at the boundaries of types, methods and constructors, with the enclosing names as the path of each chunk.
- Keep a Java type's Javadoc, annotations, signature, fields and constants searchable.
- Assemble a match in a method as before: the method inside its class, and a nested class inside its outer classes' opening and closing chunks.

**Non-Goals:**

- Changing the splitter, the store or the assembly strategy, or how TypeScript and Python mark class declarations. The same gap exists there and is better closed once for all languages, in a separate change.
- Parsing files longer than `splitter.treeSitterSizeLimit`. All languages share that limit.
- Boundaries for methods inside enum-constant bodies and for `module-info.java`.

## Decisions

### Types are content

A Java type's first chunk holds its Javadoc, annotations, signature, fields and constants, which are what a user searches for. Marking it structural, as for other languages, would hide all of it: on the two measured libraries 345 structural chunks held 230,277 characters, among them 321 Javadoc comments. Every type, top-level or nested, is therefore content.

### A nested type gets a one-line structural anchor

Without a structural chunk, a match inside a nested type brings the whole outermost type, not the nested type inside its outer types' opening and closing chunks. A top-level type needs no anchor: the fallback element is that type.

A nested type therefore gets one extra boundary over its first line, including the comment block above it. The boundary has no name, so it adds nothing to the path, and it is structural. The first chunk of the nested type's run has the type's path and is structural, which is what assembly looks for. The rest of the header is a content chunk with the same path. Search misses only that first line, which is the opening `/**` or the signature of a type without Javadoc.

Options measured on google/gson and jhy/jsoup (189 files). Matches are every searchable chunk taken as a single match, 4015 before, assembled with the real strategy and compared character by character.

| | chunks | structural chunks (characters) | class Javadoc, fields and constants searchable | single matches whose assembled text changes |
|:--|--:|--:|:--|:--|
| before: every type structural | 4360 | 345 (230,277) | no | n/a |
| (a) every type content, no anchor | 4360 | 0 | yes | 768 of 4015, all larger: 2,995,201 to 14,455,490 characters (4.8 times, up to 32 times) |
| (b) type stays structural, the parser adds a content boundary for the header | 4360 | 313 (39,035) | no: the structural flag moves to the first later chunk of the type, so that chunk becomes unsearchable instead | 637 of 4015, all larger |
| (c) types content, nested types get the anchor | 4475 | 139 (5,930) | yes, except the first line of a nested type | 0 of 4015 |

(b) cannot work from the parser side: the splitter makes the first segment whose innermost boundary is the type structural, and assembly needs that to be the first chunk of the type's run. (a) is the obvious fix and the one that makes nested classes assemble into their whole outermost class. (c) keeps assembled text identical for every measured match and makes 321 more chunks searchable (4336 against 4015).

### An anchor needs a first line of its own

The anchor covers the first line of the nested type, and search never returns it. It is only added when that line holds nothing worth finding: the type spans more than one line, no member, field, constant, nested type or initializer starts on the line (decided on the syntax tree), and no comment has text on it. A comment has text there when it starts and ends on the line, such as a one-line Javadoc or a `//` comment, or when it starts there with text behind its opener and goes on in the next line. A bare `/**` or `/*` opener has none. Annotations on the line stay in the anchor. Otherwise the anchor would take over the first line of a member, hide a field, a constant or a comment from search, or leave nothing of the type to search.

In those cases the nested type gets no anchor and stays content. A one-line nested record, enum or exception class is therefore fully searchable, and a match inside it is promoted to the top-level type, which is what already happens for a type with a member on its first line. The same holds for a type under a one-line Javadoc: the description is findable, and a match inside the type returns the whole top-level type. That cost is accepted. A multi-line Javadoc loses only its opening line. The alternative, making the whole nested type structural, hides the type from search. It also buys no assembly benefit when a member starts on the first line, because the structural flag then lands on the type's closing line instead of its opening chunk.

### Language-specific, in the parser only

The rule lives in the Java parser. The splitter, the store filter and the assembly strategy are unchanged, so no other language changes behavior. Whether the same gap in TypeScript and Python is closed per parser or once in the store is left to a follow-up.

### Package, imports, fields and initializers get no boundary

They become content of the declaration around them, or of the file when none exists, so the chunks still cover every line once and concatenate to the source.

## Risks / Trade-offs

- **Libraries indexed before the upgrade lose context until they are scraped again.** Their text chunks have an empty path. Assembly is chosen from the stored content type, which now names source code, so a match at the page root is returned alone instead of with its neighbors. Scraping the library again produces the new chunks.
- **Files longer than `splitter.treeSitterSizeLimit` are parsed only up to the limit.** On the measured libraries this affects 15 of 189 files and 1499 of the 4360 chunks before the change, because the top-level type straddles the cut and the rest of the file is cut by size. The parser reports it as `hasErrors`. The behavior is shared by every language.
- **A syntax error can fold the next member into the broken one.** Recovery by the grammar decides where the declaration ends; the chunks still concatenate to the source.
- **A line that closes one member and opens a nested type** (`} static class Inner {`) is the anchor's first line, so the member's `}` is in the nested type's chunk. The same happened with the structural chunk of the former behavior.
- **Retrieval quality is not measured.** The numbers describe chunks and assembled text, not search accuracy; no embedding runs were made.

## Program Design

```
docs/concepts/
~ source-code-splitter.md        # Java rules, content versus structural, anchor
~ splitter-hierarchy.md          # exception for Java types
~ supported-formats.md           # Java moves from plain text to declaration splitting
src/splitter/treesitter/
~ LanguageParserRegistry.ts      # registers the Java parser
  parsers/
+   JavaParser.ts                # boundaries for types, methods, constructors; the anchor
+   JavaParser.test.ts
~ TreesitterSourceCodeSplitter.test.ts   # Java chunks, path, content versus structural, round trip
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

`JavaParser` implements the existing `LanguageParser` interface and takes the existing size limit. No new types or signatures. `extractBoundaries` returns the boundaries in source order: a nested type's anchor follows the type's own boundary so that order holds.

Constraints:

- The grammar is pinned to an exact version, so the node types the parser reads do not change under it. Its peer range matches the `tree-sitter` version already in use.
- Anchors never overlap a member's first line, and never hold a comment text, field or constant, so no chunk starts inside a line of another and search misses none of them.
- The walk descends only through type bodies, so lambdas, anonymous classes and local classes stay inside the method that holds them.
