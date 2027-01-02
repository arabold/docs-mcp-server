# Proposal

## Why

`search_docs` and the CLI `search` take exactly one library, so an agent that does not know which library holds an answer, or that compares how two libraries do something, calls the tool once per library and merges the answers itself ([#14](https://github.com/arabold/docs-mcp-server/issues/14)).

The obvious merge, sorting every library's results by `score`, does not work. `score` is Reciprocal Rank Fusion over ranks inside one library, so the best hit of every library gets the same value and a sort by it falls back to library order. On the accuracy suites this costs 0.13 MRR (docs, hybrid) and 0.08 (code, hybrid) against searching only the right library, and 0.45 and 0.39 in vector-only mode.

## What Changes

- `library` accepts one name (as before), a comma-separated list of names, or a prefix glob over library names such as `@tanstack/*`. Omitting it searches every library. The CLI takes `'*'` for every library, because its `library` argument is positional.
- Each library is searched with the existing single-library search, and a search that resolves to one library returns what it always returned.
- Results from several libraries come back as one list, ranked by their absolute vector score and absolute BM25 score: the two global ranks are fused with the store's RRF constant and `search.weightVec` / `search.weightFts`. Without vector search the BM25 value orders them. Each result names its `library`.
- `perLibrary: N` returns the top N results of each library instead, grouped by library.
- A `version` applies to every searched library. A library with neither a matching version nor unversioned documentation, or with nothing indexed yet, is left out; the search fails only when no library can be searched, also through a remote worker.
- Search results carry the absolute scores internally (`vec_score`, `fts_score` on chunks, `vecScore`, `ftsScore` on store results). The tool does not return them.

## Capabilities

### Modified Capabilities
- `search`: library selection, the ranking of results from several libraries, per-library results, and how a version applies across libraries.

## Impact

- `src/tools/SearchTool.ts`: resolves the libraries, searches each, merges.
- `src/tools/libraryPattern.ts` (new): resolves the `library` argument to library names.
- `src/tools/rankMergedResults.ts` (new): the cross-library ranking.
- `src/store/documentSearch.ts`, `src/store/DocumentRetrieverService.ts`, `src/store/types.ts`: the absolute scores reach the result; `calculateRRF` is exported for the merge.
- `src/store/VectorIndex.ts`: remembers the last 20 query embeddings, so one search, or several at once, embeds each query once.
- `src/store/trpc/router.ts`: `findBestVersion` and `validateLibraryExists` answer a missing library or version with `NOT_FOUND`.
- `src/mcp/mcpServer.ts`, `src/cli/commands/search.ts`, `src/services/appRouter.ts` and the code that wires the `search` settings to `SearchTool`: the new arguments.
- `docs/guides/mcp-clients.md`, `docs/guides/basic-usage.md`, `docs/concepts/data-storage.md`, `ARCHITECTURE.md`, `README.md`, `skills/docs-search/SKILL.md`, `docs/admin-ui-backlog.md`: the new arguments and ranking.
- No schema migration, no re-index and no new dependency. The query is embedded once per search.
