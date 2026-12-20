## Why

Search skips every chunk typed `structural`, and the splitter types the first chunk of every structural declaration that way. That chunk holds the declaration's doc comment, decorators or annotations, signature, and the fields, properties and constants before its first member, so none of that text can be found. On public TypeScript, Python and Java code this hides 467,623, 63,109 and 4,481 characters (26%, 10% and 0.2% of the source) from search, among them the doc comment of every class and interface and every top-level import of a Python module.

The same chunk also anchors result assembly: a match inside a nested class returns that class inside the opening and closing chunks of its outer scopes, found as the nearest scope whose opening chunk is structural. So the flag does two jobs, "anchor for assembly" and "not a search result", and the second one costs the text.

## What Changes

- The code splitter keeps all text of a declaration in content chunks. A structural declaration nested in another declaration opens with an anchor, an empty chunk typed `structural` with the declaration's path, placed right before its first line. Assembly finds the anchor as before, and it holds no text for search to miss.
- A top-level declaration gets no anchor. Assembly already promotes a match inside it to the top-level element named by the first path segment, which is that declaration.
- Java types are structural boundaries again. The Java parser no longer decides per nested type whether a first-line anchor fits, and the generic mechanism replaces it. A match inside any nested Java type returns that type inside its outer types, including the types that had no anchor before.
- A chunk without text is stored without a vector and is not sent for embedding.
- The statement that structural chunks hold "the opening lines of a class" is reworded.

## Capabilities

### New Capabilities

<!-- None. -->

### Modified Capabilities

- `hybrid-search`: A structural chunk holds no text, and the text of a source code declaration is searchable.

## Impact

- Affected code: `src/splitter/treesitter/TreesitterSourceCodeSplitter.ts` for the anchors, `src/splitter/treesitter/parsers/JavaParser.ts` (the first-line anchor rule is removed), `src/store/DocumentStore.ts` (no embedding for an empty chunk), and `docs/concepts/source-code-splitter.md`, `splitter-hierarchy.md`, `data-storage.md`, `search-result-reassembly.md`.
- No database schema changes and no new configuration.
- Libraries indexed before the upgrade keep their chunks, so the header text of their classes stays out of search until they are scraped again.
- Chunk counts rise by one per nested structural declaration: 139 of 4,499 chunks in the measured Java code, 4 of 6,144 in TypeScript, 38 of 2,512 in Python. Top-level declarations add none.
- Result assembly of every match that existed before returns the same text in TypeScript and Python. In Java, 126 of 4,336 matches inside a nested type that has a one-line comment or a member on its first line return the nested type inside its outer types instead of the whole top-level type, which is 5% to 67% of the size.
