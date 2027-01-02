# Design

## Context

`SearchTool` searches one library: it validates the library, resolves `version` with `findBestVersion`, and calls `searchStore`, which runs `DocumentStore.findByContent` and assembles passages in `DocumentRetrieverService`.

With embeddings on, the `score` of a result is Reciprocal Rank Fusion over the ranks of its chunk inside that library version. A chunk that ranks first in both legs scores `(weightVec + weightFts) / 61`, whatever the match quality, so the best hit of every library carries the same score. Merging by `score` therefore orders the first hits by library order. Without embeddings `score` is the BM25 value, which does compare across libraries.

The vector score `1 / (1 + distance)` and the BM25 value are computed per chunk and discarded before the result leaves the store.

Measured on the accuracy suites (Cohere Embed v4, final ranking, chunk level, MRR; each query searched across the four libraries of its suite and scored against its own golden passages; one run per arm, ranking is deterministic):

| Suite | Mode | Own library only | Merge by `score` | Absolute merge |
|---|---|---|---|---|
| docs, 120 queries | hybrid | 0.810 | 0.680 | 0.784 |
| docs | vector | 0.857 | 0.403 | 0.848 |
| code, 110 queries | hybrid | 0.730 | 0.649 | 0.696 |
| code | vector | 0.743 | 0.358 | 0.732 |

In full-text-only mode both merges give the same order (docs 0.639, code 0.595). The absolute merge beats the `score` merge in hybrid mode by +0.104 MRR (95% CI [+0.060, +0.150], paired bootstrap) on docs and +0.047 ([+0.015, +0.082]) on code.

## Goals / Non-Goals

**Goals:**
- Search one library, a list, a prefix glob or every library through one argument.
- Leave the output and errors of a single-library search as they are.
- Rank the merged list by absolute relevance, with the store's formula, constant and weights.
- Let a caller ask for the top N of each library instead.

**Non-Goals:**
- Matching libraries by anything but their name, such as the source URL.
- A new scoring scheme, a re-index or a configuration key.
- Returning the absolute scores to callers.
- Choosing several libraries in the web UI's Search page.
- Searching libraries in parallel.

## Decisions

### Library names only, whole argument first

Library names are opaque, so a name may contain a comma or end in `*`. The whole argument is compared with the library names first, and only when nothing matches is it read as a list. A library named `a,b` stays reachable, and every existing single-name search keeps its meaning. A prefix glob is a name ending in `*`; a `*` anywhere else is part of a name. Prefixes compare as names do, trimmed and lower-cased. `*` alone matches every library.

### An unmatched part is an error

`react,angualr` fails and names `angualr`, instead of searching `react` and hiding the typo. The same holds for a glob that matches nothing. A caller that wants whatever exists passes a glob that matches.

### A plain name never lists the index

A plain name goes straight to the single-library path, with the same validation, suggestions and errors. Only a list, a glob or an omitted `library` lists the libraries, and a pattern that resolves to one library takes the single-library path too. Results name their `library` only when several libraries were searched.

### Merge by two global ranks

The candidates of all libraries are ranked by absolute vector score and by absolute BM25 score, and the two ranks are fused with `calculateRRF`, the function the store uses inside one library, with the configured `search.weightVec` and `search.weightFts`. A candidate that missed a leg gets no rank in it and no term from it, as inside a library, so a vector-only candidate is not placed among the BM25 matches. Ties keep library order, then the order inside the library.

Without any vector score the candidates are ordered by `score`, which is BM25 there. Results from a server that predates the absolute scores order the same way, so a remote worker one version behind degrades to the old order instead of failing.

### Each result carries the scores of its best chunk

`DocumentRetrieverService` merges the chunks of one page that lie close together into one result. The result takes `vecScore` and `ftsScore` from the chunk with the highest `score`, so they describe the same match as `score`. This is what the measurements above used.

### The scores stay internal

`SearchTool` removes `vecScore` and `ftsScore` from what it returns. The `search_docs` text shows only the URL and the content, the CLI prints every field of a result, and adding two numbers that mean little to a reader would change the output of a single-library search. The data router's `search` still returns them, because a remote coordinator needs them to merge.

### `perLibrary`, not `per_library`

Every other `search_docs` argument is camelCase (`pathOrUrl`, `startChunk`, `maxChars`), and the CLI flag is `--per-library`. It takes a whole number from 1 to 100 like `limit`, and replaces `limit`: each library is searched for N results, and the groups are returned as they are.

### A version applies to every library

`version` resolves per library, as for one library, so a library holding only unversioned documentation is searched. With several libraries, one that has nothing to search is left out: no matching version and no unversioned documents, or nothing indexed yet (a queued, running or failed first scrape without a version). The search fails only when no library can be searched. Only those "not found" errors are skipped; anything else fails the search. An exact match needs a version, checked once up front, and returns no results for a library that lacks it.

A remote worker reports the same errors as a tRPC `NOT_FOUND`, which loses the store's error class. The data router maps the store's library and version errors to that code, as the pipeline router does for enqueue errors, and `SearchTool` skips either form.

### One query embedding per search, libraries searched in sequence

Each library goes through `searchStore`. `VectorIndex.embedQuery` remembers the last 20 queries it embedded, each with the embedding client it used, and shares the pending request, so a search over N libraries makes one embedding request and every library ranks with the same vector. Searches that run at the same time do not push each other's queries out. A failed request is forgotten, so the next call asks again. Libraries are searched one after another, which keeps the single-library path untouched and the order deterministic. Over a remote worker each library still costs a few round trips.

### The weights reach `SearchTool` by its constructor

`SearchTool` takes the `search` settings as an optional second argument and falls back to the defaults. The MCP tools, the CLI and the application router pass the server's configuration, so a configured `weightVec` and `weightFts` rank the merge. In a coordinator with a remote worker the coordinator's configuration applies.

### The CLI takes `*` for every library

`library` is a required positional argument of `search`, and yargs cannot place an optional positional before a required one. `'*'` matches every library, so it covers the omitted case without changing the command line of existing callers.

## Program Design

### Files

```
src/store/
~   documentSearch.ts              # exports calculateRRF; returns vec_score and fts_score
~   VectorIndex.ts                 # embedQuery remembers the last 20 queries
~   trpc/router.ts                 # findBestVersion, validateLibraryExists: missing library or version -> NOT_FOUND
~   DocumentRetrieverService.ts    # result takes vecScore and ftsScore from its best chunk
~   types.ts                       # DbChunkRank and StoreSearchResult carry the scores; result has library
src/tools/
~   SearchTool.ts                  # library list, per-library search, merge, perLibrary
+   libraryPattern.ts              # library argument -> library names
+   rankMergedResults.ts           # absolute-relevance ranking of merged candidates
src/mcp/
~   mcpServer.ts                   # optional library, perLibrary, library line in the output
~   tools.ts                       # passes the configuration to SearchTool
src/cli/commands/
~   search.ts                      # --per-library, passes the configuration
src/services/
~   appRouter.ts                   # searchDocs: optional library, perLibrary, configuration
~   trpcService.ts                 # passes the configuration into the router context
test/
+ cross-library-search-e2e.test.ts
```

### Signatures

```ts
// src/tools/libraryPattern.ts
/** Whether `library` is a list, a glob or omitted. A plain name is not. */
function isLibraryPattern(library: string | undefined): boolean;
/** Resolves the argument to the stored names of the matched libraries, each once.
 *  Throws ValidationError: nothing indexed, or a part that matches no library. */
function resolveLibraries(library: string | undefined, indexed: string[], toolName: string): string[];

// src/tools/rankMergedResults.ts
interface RrfWeights { weightVec: number; weightFts: number }
/** A new array, best match first. Ties keep the input order. */
function rankMergedResults(results: StoreSearchResult[], weights: RrfWeights): StoreSearchResult[];

// src/tools/SearchTool.ts
interface SearchToolOptions {
  library?: string;      // name, list, glob; omitted = every library
  perLibrary?: number;   // 1..100, replaces limit
  /* version, query, limit, exactMatch unchanged */
}
class SearchTool { constructor(docService: IDocumentManagement, config?: Pick<AppConfig, "search">) }

// src/store/types.ts
interface StoreSearchResult { vecScore?: number; ftsScore?: number; library?: string }
```

`SearchTool.execute` throws `ValidationError` for a blank `library`, a `perLibrary` outside 1..100, a name or glob that matches nothing, an exact match without a version over several libraries, and when no library can be searched. Every other error of the single-library path passes through.

### Call flow

```
SearchTool.execute()
    validate library, query, limit, perLibrary
    names = [library]                                  # plain name: no listing
+   names = resolveLibraries(library, listLibraries()) # list, glob or omitted
    names.length === 1
        searchLibrary(name)                            # validateLibraryExists, findBestVersion, searchStore
    else
+       for each name, in order
+           searchLibrary(name, limit | perLibrary)    # library or version not found: skip
+           result.library = name
+       perLibrary ? candidates : rankMergedResults(candidates).slice(0, limit)
    drop vecScore and ftsScore                         # invariant: output of one library is unchanged
```

## Risks / Trade-offs

- A search over many libraries makes a few store calls per library and, through a remote worker, a few round trips each. Measured end to end only on the accuracy suites (four libraries each); a corpus of dozens of libraries multiplies that.
- `perLibrary` over every library returns as many results as there are libraries times N, with no cap besides N. Through the web API and a remote worker it is capped at 50, as `limit` is.
- The merged list takes only `limit` candidates from each library before ranking. A result ranked below `limit` in its own library cannot enter the merged top `limit`, which the measured numbers include.
