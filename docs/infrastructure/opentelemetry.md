# OpenTelemetry

The MCP server records the duration and errors of every MCP request, and the searches, jobs, pages and embedding calls it handles, through [OpenTelemetry](https://opentelemetry.io/), so you can watch them in Prometheus, Grafana or any other OpenTelemetry backend. The server ships no OpenTelemetry SDK and sends nothing on its own: until you load an SDK in the process, nothing is recorded or exported.

This is separate from [Telemetry](./telemetry.md), which sends usage events to the maintainers. OpenTelemetry data goes only where you send it.

## What Is Recorded

The server asks its MCP library to instrument every MCP request it serves. The library records:

- the histogram `mcp.server.operation.duration`, in seconds, with the attributes `mcp.method.name` (for example `tools/call`), `gen_ai.tool.name` (the tool), `error.type` when the request failed, and, over HTTP, the transport;
- one span per request, named after the method and the tool.

A tool that returns an error result counts as an error. The library reads trace context from the `_meta` of incoming requests, so a server span continues the trace of a client that sends one. It adds its own trace context to requests and notifications that the server sends. Responses are unchanged.

Without extra code, the Node.js auto-instrumentation adds more metrics for the process: HTTP server request durations, event loop statistics, heap memory per space and garbage collection durations.

## Running With Prometheus

Install the server and the auto-instrumentation package in one directory. The auto-instrumentation package brings the SDK and the Prometheus exporter with it:

```bash
npm install @arabold/docs-mcp-server @opentelemetry/auto-instrumentations-node
```

Then start the server with the package's `register` module loaded, and choose the Prometheus exporter for metrics:

```bash
NODE_OPTIONS="--require @opentelemetry/auto-instrumentations-node/register" \
OTEL_METRICS_EXPORTER=prometheus \
OTEL_TRACES_EXPORTER=none \
OTEL_SERVICE_NAME=docs-mcp-server \
node node_modules/@arabold/docs-mcp-server/dist/index.js mcp --protocol http
```

Run it from the directory of the install, because `--require` resolves the module from the working directory. Start the server with `node` and not with `npx`: `NODE_OPTIONS` reaches every Node.js process the command starts, and `npx` would load the instrumentation itself.

The exporter serves the metrics at `http://localhost:9464/metrics`. `OTEL_EXPORTER_PROMETHEUS_HOST` and `OTEL_EXPORTER_PROMETHEUS_PORT` change the address. A second process on the same host needs its own port. Point a Prometheus scrape job at that address. A tool call then shows up like this:

```text
mcp_server_operation_duration_count{mcp_method_name="tools/call",gen_ai_tool_name="list_libraries",...} 1
```

`OTEL_SERVICE_NAME` sets the `service_name` label of `target_info`, which tells several processes apart, for example a `worker` and an `mcp` coordinator. Give each process its own name.

The published Docker image does not contain the OpenTelemetry packages. Install them in an image of your own and set `NODE_OPTIONS` to the absolute path of the `register` module. The Prometheus exporter listens on `localhost` by default, so in a container also set `OTEL_EXPORTER_PROMETHEUS_HOST=0.0.0.0` and publish port 9464. Otherwise Prometheus outside the container gets connection refused.

## Server Metrics

Besides the MCP requests, the server records searches, jobs, pages and embedding calls. It uses only the `@opentelemetry/api` package, so the SDK you load decides where the numbers go, and the server has no metrics endpoint or setting of its own.

Durations are in seconds. The names in the table are the OpenTelemetry names. The Prometheus exporter rewrites them: dots become underscores, a counter gets `_total`, and depending on the exporter's version and translation strategy a unit suffix is added or left out. With a current `@opentelemetry/exporter-prometheus`, `docs_mcp.search.requests` is exported as `docs_mcp_search_requests_total` and `docs_mcp.search.duration` as `docs_mcp_search_duration`. Attribute names become labels the same way, for example `docs_mcp.library` as `docs_mcp_library`. Every attribute the server defines starts with `docs_mcp.`; only `error.type` has its OpenTelemetry semantic-convention name.

| Instrument | Type | Unit | Attributes | Recorded |
| --- | --- | --- | --- | --- |
| `docs_mcp.search.requests` | counter | `{search}` | `docs_mcp.library`, `docs_mcp.version`, `docs_mcp.outcome` | When a search finishes. `docs_mcp.outcome` is `ok` or `error`. |
| `docs_mcp.search.duration` | histogram | `s` | `docs_mcp.outcome` | With each search, from the request to the results. |
| `docs_mcp.search.results` | histogram | `{result}` | none | With each successful search: the number of results. |
| `docs_mcp.jobs.finished` | counter | `{job}` | `docs_mcp.job.kind`, `docs_mcp.job.status` | When a job reaches a final state. `docs_mcp.job.kind` is `scrape` or `refresh`, `docs_mcp.job.status` is `completed`, `failed` or `cancelled`. |
| `docs_mcp.jobs.duration` | histogram | `s` | `docs_mcp.job.kind`, `docs_mcp.job.status` | With each finished job that started, from its start. A job cancelled while queued has none. |
| `docs_mcp.jobs.active` | observable gauge | `{job}` | `docs_mcp.job.status` | When a reader collects. `docs_mcp.job.status` is `queued`, `running` or `cancelling`. A job is counted under its current status, so a job being cancelled is `cancelling` from the cancel until it ends, and is in neither of the other two. Only a process that runs jobs reports it. |
| `docs_mcp.pages.processed` | counter | `{page}` | `docs_mcp.outcome` | For each page a job handles: `stored`, `unchanged`, `absent`, `empty`, `excluded`, `skipped` or `failed`, as the scraper reported it. |
| `docs_mcp.embedding.requests` | counter | `{request}` | `docs_mcp.embedding.provider`, `docs_mcp.embedding.mode`, `docs_mcp.outcome`, `error.type` | For each call that reaches the embedding provider, retries included. `docs_mcp.embedding.mode` is `document` or `query`. `error.type` is `rate_limit` or `_OTHER` and is set only when `docs_mcp.outcome` is `error`. |
| `docs_mcp.embedding.texts` | counter | `{text}` | `docs_mcp.embedding.provider`, `docs_mcp.embedding.mode` | With each call: the number of texts sent. |
| `docs_mcp.embedding.duration` | histogram | `s` | `docs_mcp.embedding.provider`, `docs_mcp.embedding.mode`, `docs_mcp.outcome`, `error.type` | With each call to the provider. |
| `docs_mcp.embedding.retries` | counter | `{retry}` | `docs_mcp.embedding.provider` | When a rate limit puts a document call back in the queue. Queries are not retried. |

A document call that waits for a pause or the token budget is recorded when it reaches the provider, not while it waits.

The counters and histograms are created from the meter provider that is registered when the server first records a measurement, and again if another provider replaces it. The jobs gauge does not follow: it attaches to the provider that is registered when the job manager starts and stays there. It reports nothing if the SDK registers later, so load the SDK before the server starts, as `--require` does.

### Attribute Values

No attribute value is text a caller supplied, so the number of series stays bounded by what is indexed and by fixed sets.

- `docs_mcp.library` is set after the store confirmed the library exists, in the form the store looks it up by: `React`, ` react ` and `react` count as one library. `docs_mcp.version` is the version the store resolved, or an empty string when none did. For an exact-version search it is the requested version only when the search returned results. A search that fails before the library is confirmed has both empty.
- Histograms carry no library or version.
- `docs_mcp.embedding.provider` is the provider of the configured model spec, such as `openai` or `gemini`. The model name is not used.
- `docs_mcp.outcome` has one key and two sets of values: `ok` or `error` on searches and embedding calls, and the seven page outcomes on `docs_mcp.pages.processed`. Filter on the instrument first.
- An empty `docs_mcp.version` means either that the content has no version or that the store did not resolve one, for example because the search failed first or an exact version returned no results.
- Every other value is a member of the fixed sets in the table. `error.type` uses `_OTHER` as its fallback value, as the semantic conventions do.

Without an SDK, the API hands out no-op instruments. Recording then costs a function call and a small attribute object: no timer runs, the store is not read and the jobs gauge never counts.

## Other Backends

To send metrics and traces to an OpenTelemetry collector instead, set `OTEL_EXPORTER_OTLP_ENDPOINT` and leave out `OTEL_METRICS_EXPORTER` and `OTEL_TRACES_EXPORTER`. The auto-instrumentation package documents every variable.

## Stopping the Server

The `register` module handles `SIGTERM` by shutting down the OpenTelemetry SDK, and the process then keeps running. Stop the server with `SIGINT` (Ctrl+C), which the server handles itself. In a container, start it with `docker run --stop-signal SIGINT`, or the orchestrator waits for its kill timeout.
