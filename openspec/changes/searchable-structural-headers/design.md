# Design

## Context

Source files are split by a tree-sitter parser per language into chunks, one per declaration. The splitter types the first chunk of every structural boundary (classes, interfaces, enums, namespaces and modules, and in Python import statements) `structural`. Two readers use that type:

- Search drops every structural chunk from the full-text and the vector result, so the text in one cannot be found.
- Result assembly (`HierarchicalAssemblyStrategy`) rebuilds a match as code. For a single match it walks the match's path from the longest prefix to the shortest and takes the first scope whose opening chunk is structural. The result is that scope's chunks plus the opening and closing chunks of the scopes around it. With no structural scope it falls back to the top-level element named by the first path segment. Several matches (`selectAroundMatches`) do not look at the type at all.

The first chunk of a declaration holds its doc comment, decorators or annotations, signature, and the fields before its first member. Marking it structural hides that text. Measured on public code (below), 26% of the characters of the TypeScript corpus and 10% of the Python corpus sit in structural chunks.

The Java parser works around this with a per-language rule: types are content, and a nested type gets an unnamed one-line structural boundary when its first line holds nothing searchable. That keeps assembly for most nested types, hides the first line of each, and costs about 100 lines in the parser. It does not exist for TypeScript and Python.

## Goals / Non-Goals

**Goals:**

- All header text of a structural declaration (doc comment, decorators or annotations, signature, fields, properties and constants before the first member) is in content chunks, for TypeScript, JavaScript, Python and Java.
- For every match that existed before, assembly returns the same text, or the change states which matches differ and why.
- The fix lives in the splitter, not in each parser, and replaces the Java rule.

**Non-Goals:**

- Changing the search queries. Search keeps excluding structural chunks.
- Ranking or boosting header text.

## Decisions

### The splitter emits an empty anchor

The parser reports which boundaries are structural. For each such boundary that has a parent boundary, the splitter emits an empty chunk typed `["code", "structural"]` with the boundary's path right before the boundary's first segment, and every segment of every boundary is content. The anchor is the first chunk of the declaration's run of chunks, which is where assembly looks for it, and it holds no text, so nothing is hidden from search.

Options, measured on google/gson and jhy/jsoup (Java, 189 files), mongodb/node-mongodb-native `src` and nestjs/nest `packages/common` (TypeScript, 339 files), psf/requests and pallets/click (Python, 36 files). Matches are every searchable chunk taken as a single match, assembled with the real strategy, and compared character by character with the same match at `e51d80de` (the chunk of the new chunking that covers the old chunk's first character). "Hidden" is the number of characters in structural chunks.

| | Java chunks / structural (hidden) | TypeScript chunks / structural (hidden) | Python chunks / structural (hidden) | single matches whose assembled text changes | lines in the splitter |
|:--|--:|--:|--:|:--|--:|
| before (`e51d80de`) | 4,456 / 120 (4,481) | 6,138 / 2,353 (467,623) | 2,474 / 672 (63,109) | n/a | n/a |
| (a) an anchor for every structural boundary | 4,670 / 310 (0) | 8,478 / 2,348 (0) | 3,146 / 672 (0) | Java 126 of 4,336, all smaller; TypeScript 0 of 3,785; Python 0 of 1,802 | +24 -15 |
| (a') an anchor for every nested structural boundary (chosen) | 4,499 / 139 (0) | 6,144 / 4 (0) | 2,512 / 38 (0) | Java 126 of 4,336, all smaller; TypeScript 0 of 3,785; Python 0 of 1,802 | +24 -15 |
| (b) first-line anchor decided from the syntax tree | 4,456 / 120 (4,481) | 6,131 / 3 (146) | 2,474 / 0 (0) | Java 0; TypeScript 0; Python 0 | +89 -1 |

(a) and (a') hide nothing. They differ in the chunks for top-level declarations: (a) adds an empty chunk for each, 2,344 of 8,478 in TypeScript (38%), and (a') adds none, because assembly already promotes a match inside a top-level declaration to the top-level element named by the first path segment, which is that declaration. With (a') the chunk count grows by 0.9% in Java, 0.1% in TypeScript and 1.5% in Python.

(b) needs the syntax tree in the splitter, so every language's comment node types and body fields have to be known there, and it keeps the first line of every nested declaration out of search: nothing in TypeScript and Python, 4,481 characters in Java, the same as before. A nested declaration without an anchor, because a one-line comment or a member sits on its first line, makes a match inside it return the whole top-level declaration. Against (a'), (b) returns larger text for 126 Java matches (1.5 to 19.4 times) and 25 Python matches (up to 12 times).

The Java numbers are against `e51d80de`. Against `d0115e28`, which anchored every nested type, (a') returns the same text for all 4,336 matches: the 126 differences are the cost that `e51d80de` accepted for one-line comments and members on a first line, and (a') removes it.

### Python decorators and comments belong to their declaration

The anchor of a nested class comes before the first line of the class's chunk, and the chunk holds everything the declaration says. A decorator above a Python class or function sat outside that chunk: tree-sitter-python wraps a decorated declaration in a `decorated_definition`, and the parser started the boundary at the inner `class` or `def`, so a decorator was a content chunk with an empty path, searchable but tied to no declaration and, for a nested class, before its anchor. TypeScript decorators and Java annotations are part of the declaration. The Python parser now starts the boundary at the `decorated_definition`, with the name and type of the inner definition, so the decorators join the declaration's chunk and carry its path.

The comment block above a declaration is found by walking `previousSibling`, in the Python and the TypeScript parser, instead of looking the node up in `parent.children`. node-tree-sitter creates a new wrapper object for a node whenever its cache has dropped the old one, so that lookup could fail and the same file was cut differently in a single-file and a batch run. The Python parser also takes the rule of the Java and Go parsers: a comment belongs to the declaration when it sits on its own lines with no blank line before the declaration.

### Java types are structural boundaries again

With the anchor in the splitter the Java parser reports types as structural and methods and constructors as content, like the other parsers. The rule that decided per nested type whether a first-line anchor fits, with its comment and body inspection, is removed (108 lines).

### A chunk without text has no vector

Consumers of chunks and what an empty chunk does there:

| Consumer | Behavior |
|:--|:--|
| Concatenation | An empty string adds nothing; 561 of the 564 measured files concatenate to the source, as at `e51d80de`, and the other three do not at `e51d80de` either. |
| `DocumentStore` insert, FTS index | A row with empty `content` is stored; the full-text index has nothing to match in it. |
| Embedding | Sending it would embed only the title, URL and path header and put a vector in the nearest-neighbour candidates, which the structural filter then drops after the candidate limit is spent. The store filters chunks without text out before embedding and writes no vector row for them. |
| Vector search | A document without a vector row is never a candidate. A test searches a page with an anchor in hybrid mode. |
| `GreedySplitter` | Not used for source code, so an empty chunk never reaches it. |
| `HierarchicalAssemblyStrategy` | The anchor is the opening chunk of the scope. Same text for every measured match, as above. |

### No change to the assembly strategy, the search queries or the specs of reassembly

`findCodeContainer` finds the anchor of a nested declaration as before and falls back to the top-level element for a top-level one, so `search-result-reassembly` needs no delta. The `hybrid-search` requirement states what a structural chunk is now.

## Risks / Trade-offs

- **Libraries indexed before the upgrade keep the old chunks.** Their class header text stays out of search until they are scraped again.
- **An extra row per nested declaration.** 139 chunks in 4,499 of the Java corpus (3.1%). The admin chunk list shows them as empty chunks.
- **The rule that top-level declarations need no anchor couples the splitter to the top-level fallback of the assembly strategy.** If that fallback changes, top-level declarations need an anchor (option (a)); a test fails when a match in a top-level class no longer returns the class.
- **Retrieval quality is not measured.** The numbers describe chunks and assembled text, not search accuracy; no embedding runs were made.

## Program Design

```
docs/concepts/
~ source-code-splitter.md        # structural chunks are empty anchors; header text is content
~ splitter-hierarchy.md          # drops the Java exception
~ data-storage.md                # structural chunks hold no text and no vector
~ search-result-reassembly.md    # the structural ancestor is the anchor of a nested declaration
openspec/changes/add-java-source-splitting/
~ proposal.md, design.md, tasks.md   # drop the Java-only anchor
src/splitter/treesitter/
~ TreesitterSourceCodeSplitter.ts    # emits the anchors, types every segment content
~ TreesitterSourceCodeSplitter.test.ts
  parsers/
~   JavaParser.ts                # types are structural; first-line anchor rule removed
~   JavaParser.test.ts
~   PythonParser.ts              # boundary starts at the decorators and the comment above; comments by previousSibling
~   PythonParser.test.ts
~   TypeScriptParser.ts          # comments by previousSibling
~   TypeScriptParser.test.ts
src/store/
~ DocumentStore.ts               # no embedding and no vector for a chunk without text
~ DocumentStore.test.ts
  assembly/strategies/
~   HierarchicalAssemblyStrategy.test.ts   # TypeScript, Python and Java classes, nested assembly, search
```

No new types or signatures. `CodeBoundary` and `LanguageParser` stay as they are.

```
TreesitterSourceCodeSplitter.boundariesToChunks()
    for each segment, in order
+     emit an empty ["code", "structural"] chunk for each structural boundary with a parent
+       that starts at or before the segment, outer before inner
-     type the first segment of a structural boundary structural
      emit the segment's chunks typed ["code"]

DocumentStore.addDocuments()
+   embeddable = chunks with text
    VectorIndex.embedPageChunks(embeddable)
    insert every chunk; insert a vector for the chunks in embeddable only
```

Constraints:

- The anchor comes before the first segment of its boundary and after every chunk of the previous one, so the run of chunks at the declaration's path starts with it and the chunks still concatenate to the source.
- Anchors of boundaries that start on the same line are emitted outer first, so the outer declaration's run starts with its own anchor.
- The anchor takes no whitespace: whitespace-only segments join the chunk after the anchor, as they joined the structural chunk before.
