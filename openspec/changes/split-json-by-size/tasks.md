# Tasks

## 1. Preceding fixes (own commits)

- [x] 1.1 Keep the comma after a value stored as text past `splitter.json.maxNestingDepth`; verify with a `JsonDocumentSplitter.test.ts` case that the joined chunks parse when a sibling follows an oversized deep value
- [x] 1.2 Escape property names with `JSON.stringify`; verify with a `JsonDocumentSplitter.test.ts` case on keys with quotes, backslashes, newlines and U+2028, at two `maxChunkSize` values

## 2. Size-aware splitting

- [x] 2.1 Emit a node as one chunk when it fits within `splitter.preferredChunkSize`; verify that a small document is one chunk at `root` and that empty containers and primitives stay single chunks
- [x] 2.2 Group adjacent single-chunk members of a larger node at the parent's path up to the preferred size, and fold a lone key into its value's chunk up to `splitter.maxChunkSize`; verify the layout of nodes that do and do not fit, a member that stands alone, and that no group exceeds `splitter.maxChunkSize`
- [x] 2.3 Verify the round trip at several `preferredChunkSize` values, with and without formatting, joined with and without a separator; verify `maxDepth` and `maxChunks` behave as before on the token layout (`preferredChunkSize` 1)

- [x] 2.4 Cut content that does not parse (at line boundaries) and a key longer than `splitter.maxChunkSize` (with the text splitter) so that no chunk grows with the input (#692); verify with invalid JSON that is truncated, has a stray character, or is JSONC with blank lines and a short tail, and with long keys of an object, a primitive and an array member, that every piece is within the limit and the pieces join back

## 3. Reassembly

- [x] 3.1 Treat a JSON chunk after its scope's opening bracket as a member of the scope, and find a scope's boundaries (key, opening bracket, closing line) by content, for a single match, for the scopes around it and for the scope that holds several matches; verify that source code and Markdown assembly tests pass unchanged
- [x] 3.2 Verify on a map of 40 small objects: a match in one group returns that group inside the map's brackets (not the whole map), two matches in two groups return those two groups, and a member that stays in its own chunk returns alone
- [x] 3.3 Update the cases of the existing JSON reassembly test that depend on a group's path

## 4. Documentation

- [x] 4.1 Update `docs/concepts/content-processing.md`, `splitter-hierarchy.md` and `search-result-reassembly.md` for the size-aware layout, the key folding bound and the group rule
- [x] 4.2 Rewrite the `json.maxNestingDepth` and `json.maxChunks` rows in `docs/setup/configuration.md` and the `preferredChunkSize` row to say that it sizes JSON chunks; fix the `JsonPipeline` comment
- [x] 4.3 Check `ARCHITECTURE.md` and `README.md`: both only say that JSON has its own splitter, no change needed

## 5. Integration checks

- [x] 5.1 Run `npm run lint`, delete `.tsbuildinfo` and run `npm run typecheck`, then `npm test`; all pass
- [x] 5.2 Measure chunk sizes and the size of the text a search returns on the public sets before and after, with the default settings

## Workflow follow-up

- Archive the change after review and merge.
