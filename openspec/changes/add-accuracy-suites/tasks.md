## 1. Suites and arms

- [x] 1.1 Select the suite by name and the results directory, and keep a suite's checkouts apart; verify in `paths.test.ts`.
- [x] 1.2 Give each embedding model and dimension a store, and a full-text-only run a store without a model; verify in `paths.test.ts` and by a full-text run with a model and an unreachable provider configured, which sends no request.
- [x] 1.3 Reuse an index only when it holds a vector for every chunk; verify in `vector-coverage.test.ts` and with runs against a local fake provider (A, B, A).

## 2. Comparison

- [x] 2.1 Compare two runs per mode, level, library and style, and list the queries whose first rank changed; refuse runs that differ in corpus, golden set, search settings, result limit or queries; verify in `compare-runs.test.ts`.

## 3. Documentation

- [ ] 3.1 Describe suites, per-arm stores and the comparison in `tests/search-accuracy/README.md`, and the script in `test/README.md`.
