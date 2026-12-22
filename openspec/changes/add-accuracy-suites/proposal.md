## Why

The search accuracy benchmark runs one suite: Markdown documentation of four projects. Chunking and ranking changes for source code need the same measurement on source files, and a comparison of two embedding models needs both models to run on one suite without one replacing the other's index or vectors.

Today the corpus, golden set, baseline and results are fixed paths, every run indexes into one store and replaces it, and a run limited to the full-text mode still builds the index with whatever embedding model the environment configures. With a model and a key in the environment such a run embeds the whole corpus; with an unreachable provider it fails.

## What Changes

- The benchmark runs a suite chosen by name: a directory with a corpus manifest, a golden set, a baseline and a results directory. The documentation suite stays the default. The results can be written to another directory, so each arm of a comparison keeps its own.
- Each embedding model and vector dimension indexes into a store of its own. A run that reuses an index reuses it only when it holds a vector for every chunk of the model being run.
- A run that scores only the full-text mode indexes without an embedding model and never contacts a provider.
- A comparison command reads the results of two runs of one suite and reports the difference per mode, level, library and query style, and the queries whose first rank changed. It refuses runs that do not share corpus, golden set and search settings.

## Capabilities

### Modified Capabilities

- `search-accuracy`: suites, one store per embedding model, and the comparison of two runs.

## Impact

- `tests/search-accuracy/` only: path selection, the store location, the comparison command and the README. `package.json` gets the `evaluate:accuracy:compare` script.
- No change to `src/`, no new dependency, and `npm test` neither fetches a corpus nor runs a suite.
- The default suite's store moves from `store/` to `store/<arm>/` in the cache, so the first run after the change indexes again. Checkouts and vectors are reused, and an old `store/documents.db` can be deleted.
