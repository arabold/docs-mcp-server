# Search accuracy benchmark

Measures how high search ranks the passage that answers a query. It indexes a
fixed corpus, runs about 120 labelled queries in three search modes, and
compares the ranks with a checked-in baseline, so a change to full-text search,
vector search, fusion or chunking shows up as "these queries moved up, these
moved down".

It complements the [search quality benchmark](../../docs/guides/benchmarking.md),
which labels whole pages, scores the store you have indexed and adds LLM-judged
rubrics. This one labels passages, brings its own corpus, needs no LLM judge and
runs offline after the first run. The requirements are in
[openspec/specs/search-accuracy/spec.md](../../openspec/specs/search-accuracy/spec.md).

## Running it

```bash
npm run evaluate:accuracy            # measure and compare with baseline.json
npm run evaluate:accuracy:baseline   # measure and rewrite baseline.json
```

Requirements:

- Node 22 and `git`. The first run downloads the corpus (about 9 MB).
- For the vector and hybrid modes, an embedding model and its credentials, set
  as for the server: `DOCS_MCP_EMBEDDING_MODEL` and, for example,
  `OPENAI_API_KEY`, in the environment or in `.env`. In a worktree,
  `DOTENV_CONFIG_PATH` points at another `.env`. Without them, the full-text
  mode runs and the other modes are reported as skipped.

The first run embeds the corpus (about 3,200 chunks, a few cents with
`text-embedding-3-small`) and takes about two minutes. Every vector is cached,
so later runs make no embedding request unless the chunks or queries change.

Options are environment variables:

| Variable | Effect |
|---|---|
| `DOCS_ACCURACY_MODES` | Comma list of `fts`, `vector`, `hybrid`. Default: all three. |
| `DOCS_ACCURACY_LIBRARIES` | Comma list of libraries to score. Compared with the same queries of the baseline. Not allowed when refreshing the baseline. |
| `DOCS_ACCURACY_REUSE_INDEX` | `1` searches the index of the previous run with the same embedding model, vector dimension and document request params instead of re-indexing. A store without a vector for every chunk is indexed again. Use it when only ranking code changed; re-index after splitter or pipeline changes. |
| `DOCS_ACCURACY_CACHE_DIR` | Cache location. Default: `.cache/search-accuracy/` in the repository. Point several worktrees at one directory to share downloads and vectors. |
| `DOCS_ACCURACY_SUITE` | The suite to run: a directory name under `suites/`. Default: the suite in this directory. See [Suites](#suites). |
| `DOCS_ACCURACY_RESULTS_DIR` | Where `report.md` and `run.json` are written. Default: `results/` of the suite. Give each run of a comparison its own. |

A run limited to `DOCS_ACCURACY_MODES=fts` indexes without an embedding model
and sends nothing to a provider, whatever the environment holds.

The run fails when chunk-level or page-level MRR, Hit@5 or nDCG@10 of any mode
drops by more than 0.02 at either level, or when the baseline was recorded with
a different corpus, golden set, search configuration or result limit. It also
fails when it scores the vector or hybrid mode with a different embedding model
than the baseline's; run with `DOCS_ACCURACY_MODES=fts` to compare full-text
search alone, or refresh the baseline.

## Suites

A suite is a directory with `corpus.yaml`, `golden.yaml`, `baseline.json` and
`results/`. This directory is the default suite. Another suite lives in
`suites/<name>/` and runs with `DOCS_ACCURACY_SUITE=<name>`; it compares with
its own `baseline.json`, never the default suite's. `suites/public-code/` is the
second suite: the source code of four public Java and Go projects (see
[The public code suite](#the-public-code-suite)).

```bash
DOCS_ACCURACY_SUITE=public-code DOCS_ACCURACY_MODES=fts npm run evaluate:accuracy   # compare with suites/public-code/baseline.json
DOCS_ACCURACY_SUITE=public-code npm run evaluate:accuracy:baseline   # rewrite it
```

A suite other than the default keeps its checkouts and stores under
`.cache/search-accuracy/suites/<name>/`, so two suites that select different
files of one repository never overwrite each other's checkout. The default
suite's checkouts stay directly under the cache root. Embedding vectors are
keyed by model, vector dimension, request params and text, so every suite
shares one embedding cache.

## Comparing runs

Each embedding model, vector dimension and set of document request params
(`DOCS_MCP_EMBEDDINGS_DOCUMENT_REQUEST_PARAMS`) is an arm, and an arm indexes
into a store of its own, `store/<model>-<dimension>-<hash>/` in the suite's
cache directory. An arm without document request params is named by its model
and dimension alone, so its store and vectors stay valid across versions.
Query request params (`DOCS_MCP_EMBEDDINGS_QUERY_REQUEST_PARAMS`) change only
the query vectors: runs that differ in them alone share a store and embed only
the queries again. A run limited to `fts` uses `store/fts/`. Running arm A,
arm B and arm A again leaves B's index and vectors alone and embeds nothing the
second time A runs. A `store/documents.db` left by an earlier version is unused
and can be deleted.

Give each run its own results directory, then compare the two `run.json` files:

```bash
RESULTS=tests/search-accuracy/results
DOCS_MCP_EMBEDDING_MODEL=openai:model-a DOCS_ACCURACY_RESULTS_DIR=$RESULTS/a npm run evaluate:accuracy
DOCS_MCP_EMBEDDING_MODEL=openai:model-b DOCS_ACCURACY_RESULTS_DIR=$RESULTS/b npm run evaluate:accuracy
npm run evaluate:accuracy:compare -- $RESULTS/a/run.json $RESULTS/b/run.json > comparison.md
```

Run the arms as separate commands, not chained with `&&`: an arm whose model
differs from the baseline's writes its `run.json` and then fails on the vector
and hybrid modes, which a comparison ignores.

`evaluate:accuracy:compare` prints Markdown. It refuses runs with a different
corpus, golden set, search settings, result limit or queries, and runs without
a scored mode in common, and names every difference. For every mode both runs
scored it lists, per level and per side (chunk or page), the MRR, Hit@5 and
nDCG@10 of each run and the difference B − A; the same numbers per library and
per query style at chunk level; and the queries whose first chunk-level rank
changed. The runs can differ in the embedding model or in the code under test:
to compare two commits, run each with `DOCS_ACCURACY_MODES=fts` into its own
results directory.

## Reading the results

The summary is printed at the end of the run. `results/report.md` adds every
query whose first rank changed, a breakdown by library, intent and query style
for each mode and level, and the golden passages the splitter cut across
chunks. `results/run.json` has every query's scores.

Modes:

- `fts`: full-text search only, as for a server without embeddings.
- `vector`: the hybrid search query with the full-text weight set to 0, so
  results are ranked by vector distance alone.
- `hybrid`: the default fusion of both.

Levels:

- `store`: the ranked chunks `DocumentStore.findByContent()` returns.
- `final`: the results `search_docs` returns after grouping chunks by page and
  assembling context around them.

Both levels request 10 results; a passage ranked lower counts as a miss.

Scores:

- **Chunk level** counts a result when it is from the passage's page and
  holds the passage. Holding means every word of the passage in order, ignoring
  case, punctuation and Markdown syntax, or an unbroken run of at least half of
  it when the splitter cut the passage across chunks.
- **Page level** counts a result when it is from the passage's page.
- Each passage counts at the rank of the first result holding it, so one
  result holding two passages (an assembled final result, say) counts for both.
- **MRR** is 1 / rank of the first hit. **Hit@k** is 1 when a hit is in the
  top k. **Recall@10** is the share of a query's passages in the top 10.
  **nDCG@10** rewards ranking grade 3 passages above grade 1 ones, with gain
  2^grade − 1; it is capped at 1, which a result holding every passage at the
  top reaches. All are averaged over the queries. **Misses** counts queries
  with no hit in the top 10.

One query moves an average by about 0.008, so look at the per-query changes
before reading a pattern into a small difference.

## The corpus

Indexed pages are recorded under `file:///corpus/<library>@<revision>/…`
instead of the checkout's real path, in the store, in its full-text index and
in the text sent to the embedding provider, so results and cached vectors do
not depend on where the cache lives. Libraries are indexed one page at a time,
because search breaks score ties by row order and concurrent indexing would let
timing decide it.

[`corpus.yaml`](corpus.yaml) pins the Markdown documentation of react.dev
(CC BY 4.0), FastAPI, Vite and Pydantic (MIT) to commit SHAs. Only the listed
files are downloaded, with a sparse checkout, into the cache. All four are
indexed into one store, as a server with several libraries would hold them.

A source's `root` is the directory indexed as the library; `.` is the
repository root, which lets one source combine source code and documentation.
A golden `page` is then the file's path in the repository.

Moving a pin changes the dataset. Run the benchmark: every golden passage is
looked up in the new index, and a passage that is gone stops the run and names
the query. Fix or replace those passages, then refresh the baseline.

## The golden set

[`golden.yaml`](golden.yaml) holds the queries. Each has an `id`, `library`,
`query`, `intent` (`api-lookup`, `how-to`, `conceptual`, `comparison`,
`troubleshooting`), `style` (`keywords`, `identifier`, `question`,
`agent-request`) and one or more `passages`, each with the `page` (relative to
the library's indexed root), the passage `text` and a `grade`: 3 answers the
query directly, 2 answers part of it, 1 is useful context.

To add or change queries:

1. Run the benchmark once so the index exists, then read the chunks of the page
   from the store's `documents.db` (`documents` joined to `pages`) in the
   suite's store directory (`.cache/search-accuracy/store/fts/` after a
   full-text run of the default suite), so the passage matches what the
   pipeline stores.
2. Copy one or two sentences of prose from inside one chunk (8–40 words) that
   answer the query and appear on no other page.
3. Write questions and agent requests the way a user would, without reusing the
   passage's wording; keywords and identifiers are short, as typed into a
   search box.
4. Keep the coverage the loader enforces: at least 100 queries over at least
   four libraries, no library above 40%, every style at 10% or more.
5. Run with `DOCS_ACCURACY_REUSE_INDEX=1` to check the passages, then refresh
   the baseline in the same commit.

The first version of the set was written by a language model from the indexed
chunks and is marked `status: draft` until a person has reviewed it.

## The public code suite

[`suites/public-code/corpus.yaml`](suites/public-code/corpus.yaml) pins four
public repositories on GitHub: `gson` (Apache-2.0) and `jsoup` (MIT) for Java,
`cobra` (Apache-2.0) and `gin` (MIT) for Go. Each is a library with its main
source (tests, test data and examples are excluded) and its `README.md`; `gin`
also has `docs/doc.md`. A page is the file's path in its repository. The suite
measures how the Java and Go parsers chunk source code for search.

Its `golden.yaml` holds 110 queries: 30 each for gson and jsoup, 25 each for
cobra and gin, with every style at about a quarter. A language model wrote them from the
indexed chunks, and the file is marked `status: draft` until a person has
reviewed it. At least two thirds of the queries of each library are answered
by a source file, the rest by the README. Every passage sits whole in one
searchable chunk. The passages quote short pieces of these projects; the header
of the file names their licenses and copyright holders.

Its `baseline.json` is recorded from the full-text mode only, so run it with
`DOCS_ACCURACY_MODES=fts`. A run that scores the vector or hybrid mode fails,
because the baseline has nothing to compare those modes with. Whoever runs them
with an embedding model records them with `evaluate:accuracy:baseline`, which
adds the modes it ran and keeps the others.

## Limitations

- The default suite's corpus is Markdown source, so HTML extraction is not
  measured there.
- The embedding cache wraps the provider's client. A Gemini model that relies on
  truncating its vectors to the store's dimension is not supported yet.
- The baseline and `run.json` record the embedding model and dimension, not its
  request params, so a run with request params compares its vector and hybrid
  scores with a baseline recorded without them.
