# Design

## Context

`@opentelemetry/api` is a dependency of the MCP SDK, which records `mcp.server.operation.duration` through it. The API separates recording from collecting: without a registered SDK every instrument is a no-op. An operator who wants the numbers loads an SDK, for example through `@opentelemetry/auto-instrumentations-node/register`, and configures the exporter with the standard `OTEL_*` variables.

## Goals / Non-Goals

**Goals:**
- Record searches, jobs, pages and embedding calls through the API only.
- Cost nothing measurable when no SDK is loaded.
- Keep the number of series bounded by what is indexed.

**Non-Goals:**
- An endpoint, an exporter or any SDK package in the server. The operator owns them.
- MCP tool call metrics. The MCP SDK records them.
- Gauges of store size and library counts. They need a store read on every collection, or a cache, and nobody asked for them.

## Decisions

### Instruments are created from the current provider

The metrics API has no proxy meter, unlike the tracing API: an instrument created from the global provider before an SDK registers stays a no-op for good. Creating the instruments once at module load would silently lose every measurement of a server whose SDK registers late. `src/observability/metrics.ts` therefore creates the instruments on first use and again whenever the global provider is a different object, as the MCP SDK does for its own histograms. With `--require .../register` the SDK is in place first and the instruments are created once. The jobs gauge is the exception: it binds to the provider that is registered when `PipelineManager.start` runs and does not follow a later one, so the SDK has to be loaded first.

### Names

Names are dot separated with the prefix `docs_mcp.`. The MCP SDK's names start with `mcp.`, the semantic-convention namespace for the protocol, so a prefix of our own avoids a clash. The underscore joins the two words of the package name, as OpenTelemetry does for `gen_ai`. Durations are in seconds with the unit `s`, counts carry a UCUM annotation such as `{search}`, and the Prometheus exporter turns these into names such as `docs_mcp_search_requests_total`. Whether it appends the unit to a name depends on the exporter's version, so the documentation lists the OpenTelemetry names.

### Attribute names carry the prefix

Every attribute the server defines starts with `docs_mcp.` (`docs_mcp.outcome`, `docs_mcp.search.mode`, `docs_mcp.job.kind`, `docs_mcp.job.status`, `docs_mcp.embedding.provider`, `docs_mcp.embedding.mode`, plus `docs_mcp.library` and `docs_mcp.version`). Generic names such as `outcome` or `job.status` sit in namespaces that semantic conventions may claim later, and a rename after release breaks dashboards. Only `error.type` keeps its semantic-convention name, with the convention's fallback value `_OTHER`. `docs_mcp.outcome` has one set of values per instrument (`ok` or `error`, or the page outcomes), and an empty `docs_mcp.version` means no version was resolved. Both are documented, not split further.

### Attributes come from the store

A caller can type any library name or version. `SearchTool` labels a search with the library after `validateLibraryExists` confirmed it, in the store's lookup form (`normalizeLibraryName`), so `React`, ` react ` and `react` are one series. The version is the one `findBestVersion` resolved, or `""`. With `exactMatch` nothing is resolved: the normalized version is used only when the search returned results, which proves the store holds it. A failure before the library is confirmed has both empty. Histograms carry neither. The embedding provider is the provider of the model spec, a member of a closed set, not the model name.

### Where each instrument is recorded

- Searches: `SearchTool.execute`, around the existing body, which moves unchanged to a private method that fills the attributes in.
- Store searches: `searchVersionContent`, where the mode is known: `hybrid` when the query was embedded and fused with the full-text ranking, `fts` otherwise, including after a failed query embedding.
- Jobs: `PipelineManager.updateJobStatus`, the one place every state change passes, when the status moves to a final one. The duration runs from `startedAt`; a job cancelled while queued has none.
- The jobs gauge: `PipelineManager.start` registers it and `stop` removes it, so only a process that runs jobs reports any. The callback counts the in-memory job map under `queued`, `running` and `cancelling`, the job's current status, and runs only when a reader collects.
- Pages: `PipelineWorker`'s progress callback, with the `PageOutcome` the scraper reported.
- Embeddings: `RateLimitedEmbeddings`, around each call to the wrapped client, so a retry is a request of its own. A rate-limited document call that the limiter puts back in the queue also counts as a retry.

### Failure types

An embedding call fails with `error.type` of `rate_limit` when the limiter's own classifier says so, and `_OTHER` otherwise. The server has no classifier for oversized inputs, and a message-matching one would guess, so there is no `size` value.

### Recording never changes behavior

Call sites run a recording through `safely`, which logs a failure at debug level and swallows it. A recording sits inside `try` and `finally` blocks of real work (embedding calls, store searches), where a throwing instrument would otherwise turn a success into a failure.

### Tests

`@opentelemetry/sdk-metrics` is not installed, and a dependency for tests alone would change the lockfile beyond the one root entry. Tests register a small in-memory `MeterProvider` that implements the API interfaces the server uses.
