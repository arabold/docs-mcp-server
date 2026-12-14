## Context

The harness keeps its paths in `tests/search-accuracy/paths.ts`, builds one store per run in `accuracy.eval.ts` and keys cached vectors by model, dimension and text in `embedding-cache.ts`.

## Decisions

### 1. A suite is a directory under `suites/`

`corpus.yaml`, `golden.yaml`, `baseline.json` and `results/` sit in one directory. The default suite is `tests/search-accuracy/` itself; another one is `tests/search-accuracy/suites/<name>/`, selected by its name with `DOCS_ACCURACY_SUITE`. An unknown name stops the run and lists the suites that exist.

A suite other than the default keeps its checkouts and stores in `suites/<name>/` of the cache, so two suites that select different files of one repository never replace each other's checkout. The default suite's checkouts stay where they were. Vectors are keyed by model and text, so every suite shares one embedding cache.

### 2. One store per embedding arm

The store directory is named by the same key as the arm's vector file, `<model>-<dimension>-<hash>`, under the suite's cache directory. A run that scores only the full-text mode uses the store `fts` and sets no embedding model.

`DOCS_ACCURACY_REUSE_INDEX=1` reuses a store only when it exists and, for a run that embeds, when every chunk in it has a vector. A store built without credentials holds chunks and no vectors; reusing it would report vector and hybrid scores that look real and equal the full-text ones. Indexing again costs no embedding request, because the vectors come from the cache.

### 3. The comparison reads `run.json`

Each run already writes its full per-query scores. The comparison compares two of them and needs no store or provider. It refuses runs whose corpus hash, golden hash, search settings, result limit or query list differ, because any of them changes the numbers by itself, and runs without a scored mode in common. The two runs may differ in embedding model, in the code under test, or both.

## Program Design

```
tests/search-accuracy/
~ paths.ts                # suitePaths(), availableSuites(), cachePaths().stores, storePath(model, dimension)
~ embedding-cache.ts      # modelCacheKey(model, dimension) names the vector file and the store
~ accuracy.eval.ts        # selects the suite, the store of the arm, fts without a model, reuse check
+ vector-coverage.ts      # holdsVectorForEveryChunk(dbPath)
+ compare-runs.ts         # compareRuns(a, b), readArm(path), IncomparableRunsError
+ compare-runs-cli.ts     # npm run evaluate:accuracy:compare -- <a/run.json> <b/run.json>
```

`compareRuns` throws `IncomparableRunsError`, listing every difference, and the command prints it with exit status 1; a missing argument exits with 2.

## Risks

- A model comparison ends with a failed run for the vector and hybrid modes, because the baseline of the suite was recorded with another model. The run still writes its `run.json` first.
