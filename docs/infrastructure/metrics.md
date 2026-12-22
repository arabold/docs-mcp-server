# Metrics

The server can expose operational metrics in the Prometheus text format: searches, MCP tool calls, jobs, pages, embedding calls, store queries, store and library sizes, and the standard process and Node.js series. Metrics are off by default. A server with metrics off does not register the endpoint, does not load the metrics library and records nothing.

## Enabling Metrics

Set `metrics.enabled` in the config file, or the environment variable:

```yaml
metrics:
  enabled: true
  role: ""   # optional, see Process Role
```

```bash
export DOCS_MCP_METRICS_ENABLED=true
export DOCS_MCP_METRICS_ROLE=indexer   # optional
```

There is no command-line flag. [Configuration](../setup/configuration.md#metrics-metrics) lists the settings.

## Where the Endpoint Is Served

Every command that starts the HTTP server serves `GET /metrics` on the port of its other routes: the default command, `mcp` over HTTP, `web` and `worker`. The endpoint answers with the Prometheus text format (`text/plain; version=0.0.4`).

- `mcp` over stdio, which the default command and `mcp` use when an AI client launches them, starts no HTTP server and has no endpoint.
- Like every route, it answers with and without the path of `server.publicUrl`, so `/metrics` and `/docs/metrics` both work behind a proxy that serves the server under `/docs`.
- The host check applies: a request whose `Host` names an unknown host is refused with `403`. See [Host Names the Server Answers To](../setup/configuration.md#host-names-the-server-answers-to).
- With metrics off, `/metrics` is not a route. The server answers it as it answers any unknown path: with the web interface's shell where the web interface is served, and with a JSON `404` elsewhere.

A Prometheus scrape job needs only the target:

```yaml
scrape_configs:
  - job_name: docs-mcp-server
    static_configs:
      - targets: ["docs.example.com:6280"]
```

## Process Role

Every series carries a `role` label, so a scrape tells processes apart when several run on one host, for example two `mcp` servers that share a store. The label takes the first of:

1. `metrics.role`, when it is set;
2. the command that started the server: `default` (no command), `mcp`, `web` or `worker`;
3. `server`.

## Metric Families

Names start with `docs_mcp_`. Counters end in `_total`, and each histogram is exposed as `_bucket`, `_sum` and `_count` series.

| Name | Type | Labels | Measures |
|:-----|:-----|:-------|:---------|
| `docs_mcp_search_requests_total` | counter | `library`, `version`, `outcome` | Searches, by the library and version the store resolved, and `ok` or `error`. |
| `docs_mcp_search_duration_seconds` | histogram | `outcome` | Time a search takes. |
| `docs_mcp_search_results` | histogram | none | Number of results of a successful search. |
| `docs_mcp_tool_calls_total` | counter | `tool`, `outcome` | MCP tool calls. A tool that returns an error result counts as `error`. |
| `docs_mcp_tool_duration_seconds` | histogram | `tool` | Time a tool call takes. |
| `docs_mcp_jobs_total` | counter | `kind`, `status` | Jobs that reached a final state. `kind` is `scrape` or `refresh`; `status` is `completed`, `failed` or `cancelled`. |
| `docs_mcp_job_duration_seconds` | histogram | `kind`, `status` | Time from the start of a job to its final state. A job cancelled while queued has no duration. |
| `docs_mcp_jobs` | gauge | `status` | Jobs that are `queued` or `running`, read on every scrape. Present only on a process that runs jobs. |
| `docs_mcp_pages_total` | counter | `outcome` | Pages handled by jobs, by the outcome the scraper reported: `stored`, `unchanged`, `absent`, `empty`, `excluded`, `skipped` or `failed`. |
| `docs_mcp_embedding_requests_total` | counter | `model`, `kind`, `outcome` | Calls to the embedding provider. `kind` is `document` or `query`; `outcome` is `ok`, `rate_limited` or `error`. A retried call counts again. |
| `docs_mcp_embedding_duration_seconds` | histogram | `model`, `kind` | Time a call to the provider takes. |
| `docs_mcp_embedding_tokens_total` | counter | `model`, `kind` | Tokens sent to the provider. The count is an estimate from the text length, the same one the token budget uses. |
| `docs_mcp_store_query_duration_seconds` | histogram | `operation` | Time of a store `search` or `write`. A search includes embedding the query when vector search is on; a write leaves out embedding the chunks, which the embedding series cover. |
| `docs_mcp_store_size_bytes` | gauge | none | Size of the local database file with its write-ahead log. Present only when the process opens a local store file. |
| `docs_mcp_store_pages`, `docs_mcp_store_chunks` | gauge | none | Pages and chunks in the store. |
| `docs_mcp_libraries`, `docs_mcp_versions` | gauge | none | Indexed libraries and versions. |
| `process_*`, `nodejs_*` | various | the library's own | CPU, memory, file descriptors, event loop lag and utilization, garbage collection and heap, from the Prometheus client library. Some carry labels of their own, such as `kind` on `nodejs_gc_duration_seconds` and `space` on `nodejs_heap_space_size_*`. |

Each process reports what it did itself. A coordinator started with `--server-url` reports its own searches and tool calls, and the worker reports the jobs, pages and embedding calls. The job gauge is left out of a coordinator, because the worker owns the queue.

## Label Cardinality

The number of series stays bounded by what is indexed, because no label takes its value from text a caller typed:

- `library` and `version` come from the store. A library name is used only after the store confirmed it exists, in the store's own spelling (lower case, trimmed), and a version only as the store resolved it. A search that fails before the library is confirmed, such as one for a library that does not exist, records an empty `library` and `version`. An exact-version search records its version only when it found results.
- Histograms have no `library` or `version` label.
- `tool`, `kind`, `status`, `outcome` and `operation` come from fixed sets. `model` is the configured embedding model, one value per process.

Library names are still visible in the series, so removing a library leaves its series in place until the process restarts.

## Store Gauges

The store and library gauges (`docs_mcp_store_size_bytes`, `docs_mcp_store_pages`, `docs_mcp_store_chunks`, `docs_mcp_libraries`, `docs_mcp_versions`) are computed when Prometheus scrapes, and the values are cached for 60 seconds, so scraping every few seconds does not read the store each time. When a refresh fails, the server logs it at debug level and keeps the last values. The job gauge is read on every scrape. A gauge reports `0` until its first successful read, so a store that cannot be read at startup shows `docs_mcp_libraries 0` rather than a missing series; the debug log says why.

## Security

`GET /metrics` is not behind MCP authentication, like the web interface and the API. It exposes library names and counts, and the process's resource use. On a server reachable beyond the local machine, restrict it with the network, a firewall or a reverse proxy rule that allows only the Prometheus host. See [Reverse Proxy Deployment](reverse-proxy.md) and [Authentication](authentication.md#what-authentication-protects).
