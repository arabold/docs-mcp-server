## Why

The accuracy benchmark measures Markdown documentation only. Chunking and ranking changes for source code (the Java and Go parsers, searchable declaration headers) need the same measurement on source files, on a public corpus anyone can fetch.

## What Changes

- A corpus source can take a whole repository (its root), so one source combines the source code and the documentation of a project.
- A suite `public-code` pins google/gson and jhy/jsoup (Java) and spf13/cobra and gin-gonic/gin (Go) to commits, with 110 golden queries marked draft and a full-text baseline.

## Capabilities

### Modified Capabilities

- `search-accuracy`: a source-code suite, and a corpus source that takes a whole repository.

## Impact

- `tests/search-accuracy/` only: the corpus checkout, the new suite and the README.
- No change to `src/`, no new dependency; `npm test` neither fetches a corpus nor runs a suite.
