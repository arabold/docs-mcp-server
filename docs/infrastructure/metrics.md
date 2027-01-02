# Metrics

The server records searches, jobs, pages and embedding calls as OpenTelemetry metrics. It uses only the `@opentelemetry/api` package, which does nothing until the process loads an OpenTelemetry SDK. The server has no metrics endpoint, setting or exporter of its own: the SDK decides where the numbers go.

## Collecting the Metrics

Load an SDK before the server starts and configure it with the standard `OTEL_*` environment variables. `@opentelemetry/auto-instrumentations-node` does this with one `--require`:

```bash
export OTEL_SERVICE_NAME=docs-mcp-worker
export OTEL_METRICS_EXPORTER=prometheus
node --require @opentelemetry/auto-instrumentations-node/register dist/index.js worker
```

The Prometheus exporter then serves the metrics on its own port (9464 by default), separate from the server's. Set `OTEL_METRICS_EXPORTER=otlp` to push them to a collector instead.

`OTEL_SERVICE_NAME` tells several processes apart, such as a worker and the servers that hand it their jobs. The server adds no process label of its own.

Without an SDK, the API hands out no-op instruments. Recording then costs a function call and a small attribute object: no timer runs, the store is not read and the jobs gauge never counts.

The counters and histograms are created from the meter provider that is registered when the server first records a measurement, and again if another provider replaces it. The jobs gauge does not follow: it attaches to the provider that is registered when the job manager starts and stays there. It reports nothing if the SDK registers later, so load the SDK before the server starts, as `--require` does.

The MCP library records the duration of every MCP request as `mcp.server.operation.duration` through the same API, so tool calls need no instrument of their own.

## Instruments

Durations are in seconds. The names in the table are the OpenTelemetry names. The Prometheus exporter rewrites them: dots become underscores, a counter gets `_total`, and depending on the exporter's version and translation strategy a unit suffix is added or left out. With a current `@opentelemetry/exporter-prometheus`, `docs_mcp.search.requests` is exported as `docs_mcp_search_requests_total` and `docs_mcp.search.duration` as `docs_mcp_search_duration`. Attribute names become labels the same way, for example `docs_mcp.library` as `docs_mcp_library`. Every attribute the server defines starts with `docs_mcp.`; only `error.type` has its OpenTelemetry semantic-convention name.

| Instrument | Type | Unit | Attributes | Recorded |
| --- | --- | --- | --- | --- |
| `docs_mcp.search.requests` | counter | `{search}` | `docs_mcp.library`, `docs_mcp.version`, `docs_mcp.outcome` | When a search finishes. `docs_mcp.outcome` is `ok` or `error`. |
| `docs_mcp.search.duration` | histogram | `s` | `docs_mcp.outcome` | With each search, from the request to the results. |
| `docs_mcp.search.results` | histogram | `{result}` | none | With each successful search: the number of results. |
| `docs_mcp.store.search.duration` | histogram | `s` | `docs_mcp.search.mode`, `docs_mcp.outcome` | When the store searches a library version, query embedding included. `docs_mcp.search.mode` is `hybrid` when the query was embedded and `fts` otherwise. |
| `docs_mcp.jobs.finished` | counter | `{job}` | `docs_mcp.job.kind`, `docs_mcp.job.status` | When a job reaches a final state. `docs_mcp.job.kind` is `scrape` or `refresh`, `docs_mcp.job.status` is `completed`, `failed` or `cancelled`. |
| `docs_mcp.jobs.duration` | histogram | `s` | `docs_mcp.job.kind`, `docs_mcp.job.status` | With each finished job that started, from its start. A job cancelled while queued has none. |
| `docs_mcp.jobs.active` | observable gauge | `{job}` | `docs_mcp.job.status` | When a reader collects. `docs_mcp.job.status` is `queued`, `running` or `cancelling`. A job is counted under its current status, so a job being cancelled is `cancelling` from the cancel until it ends, and is in neither of the other two. Only a process that runs jobs reports it. |
| `docs_mcp.pages.processed` | counter | `{page}` | `docs_mcp.outcome` | For each page a job handles: `stored`, `unchanged`, `absent`, `empty`, `excluded`, `skipped` or `failed`, as the scraper reported it. |
| `docs_mcp.embedding.requests` | counter | `{request}` | `docs_mcp.embedding.provider`, `docs_mcp.embedding.mode`, `docs_mcp.outcome`, `error.type` | For each call that reaches the embedding provider, retries included. `docs_mcp.embedding.mode` is `document` or `query`. `error.type` is `rate_limit` or `_OTHER` and is set only when `docs_mcp.outcome` is `error`. |
| `docs_mcp.embedding.texts` | counter | `{text}` | `docs_mcp.embedding.provider`, `docs_mcp.embedding.mode` | With each call: the number of texts sent. |
| `docs_mcp.embedding.duration` | histogram | `s` | `docs_mcp.embedding.provider`, `docs_mcp.embedding.mode`, `docs_mcp.outcome`, `error.type` | With each call to the provider. |
| `docs_mcp.embedding.retries` | counter | `{retry}` | `docs_mcp.embedding.provider` | When a rate limit puts a document call back in the queue. Queries are not retried. |

A document call that waits for a pause or the token budget is recorded when it reaches the provider, not while it waits.

## Attribute Values

No attribute value is text a caller supplied, so the number of series stays bounded by what is indexed and by fixed sets.

- `docs_mcp.library` is set after the store confirmed the library exists, in the form the store looks it up by: `React`, ` react ` and `react` count as one library. `docs_mcp.version` is the version the store resolved, or an empty string when none did. For an exact-version search it is the requested version only when the search returned results. A search that fails before the library is confirmed has both empty.
- Histograms carry no library or version.
- `docs_mcp.embedding.provider` is the provider of the configured model spec, such as `openai` or `gemini`. The model name is not used.
- `docs_mcp.outcome` has one key and two sets of values: `ok` or `error` on searches, store searches and embedding calls, and the seven page outcomes on `docs_mcp.pages.processed`. Filter on the instrument first.
- An empty `docs_mcp.version` means either that the content has no version or that the store did not resolve one, for example because the search failed first or an exact version returned no results.
- Every other value is a member of the fixed sets in the table. `error.type` uses `_OTHER` as its fallback value, as the semantic conventions do.

## Cost

A recording function reads the global meter provider, builds a small attribute object and calls the instrument. With no SDK that instrument does nothing. The jobs gauge counts jobs held in memory, and only while a reader collects.
