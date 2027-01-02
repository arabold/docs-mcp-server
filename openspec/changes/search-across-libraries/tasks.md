# Tasks

## 1. Implementation

- [x] 1.1 Return the absolute vector and full-text score of each chunk from the store search, and of the best chunk behind each result
- [x] 1.2 Export the RRF formula from `documentSearch.ts`
- [x] 1.3 Resolve the `library` argument to library names: name, list, prefix glob, omitted
- [x] 1.4 Rank the candidates of several libraries by absolute relevance
- [x] 1.5 Search each library through the single-library path in `SearchTool`, merge, apply `limit` or `perLibrary`
- [x] 1.6 Make `library` optional and add `perLibrary` to `search_docs`, the CLI `search` and the web API `searchDocs`; pass the `search` settings to `SearchTool`
- [x] 1.7 Name the library of each result in the `search_docs` output
- [x] 1.8 Leave out a library that has nothing to search, also through a remote worker: map missing library and version to `NOT_FOUND` in the data router
- [x] 1.9 Embed the query once per search: `VectorIndex.embedQuery` remembers the last 20 queries

## 2. Tests

- [x] 2.1 Library resolution: name, casing, list, glob, mix, names with a comma or a trailing star, no match, empty index
- [x] 2.2 Ranking: absolute order against tied scores, weights, a leg that did not match, BM25 order, ties
- [x] 2.3 `SearchTool`: single-library output and calls unchanged, list, glob, omitted library, `perLibrary`, version and empty-library skipping (local and tRPC errors), errors
- [x] 2.4 Store: absolute scores in hybrid and full-text-only search, and on results
- [x] 2.5 E2E through the pipeline: tied top hits ranked by absolute relevance, list, glob, omitted library, `perLibrary`, no match, single library unchanged
- [x] 2.6 MCP: omitted `library`, `perLibrary`, the library line in the output
- [x] 2.7 Query embedding: one request for a search over three libraries, none shared between queries or after a failure
- [x] 2.8 Remote worker: a library without the version, and one with nothing indexed, are left out

## 3. Documentation

- [x] 3.1 `search_docs` description, built-in instructions, MCP clients guide, CLI usage and the docs-search skill
- [x] 3.2 Architecture and data storage notes on the merge and the absolute scores

## 4. Specification

- [x] 4.1 Write the `search` spec delta
- [x] 4.2 Validate the change and the specs with openspec
