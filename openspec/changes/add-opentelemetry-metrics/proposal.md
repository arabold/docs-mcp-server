# Proposal

## Why

A server that indexes documentation for a team runs unattended: jobs take minutes to hours, the embedding provider throttles, and searches slow down as the store grows. An operator cannot see how many searches the server answers and how fast, how jobs end, or how often the embedding provider rate-limits, short of reading logs. Issue #703 asks for these figures.

The MCP SDK already records its own request durations through `@opentelemetry/api`, a package that does nothing until a process loads an OpenTelemetry SDK. Recording the server's own figures through the same API gives operators one way to collect everything, with the exporter, the endpoint and the service name (`OTEL_SERVICE_NAME`) left to the SDK. The server needs no metrics endpoint, no metrics settings, no `role` label and no metrics client library of its own.

## What Changes

- The server records searches, store searches, jobs, pages and embedding calls as OpenTelemetry metrics, and reports the jobs a process holds through an observable gauge.
- Attribute values never come from caller input. A library is named only after the store confirmed it, a version only as the store resolved it, and histograms carry neither.
- Without an SDK the API hands out no-op instruments. Recording then does nothing measurable: no timer runs, the store is not read, and the gauge callback never runs. A failing instrument never changes the result of a search, job or embedding call.
- `@opentelemetry/api` becomes a declared dependency with the range the MCP SDK uses.
- A new page, `docs/infrastructure/metrics.md`, lists every instrument.

## Capabilities

### New Capabilities
- `opentelemetry-metrics`: the instruments the server records, their attributes, and the bounds on attribute values.

## Impact

- `src/observability/metrics.ts` (new): the instruments and the functions call sites record through. `src/observability/testMeterProvider.ts` (new): an in-memory meter provider for tests.
- Call sites: `SearchTool`, `documentSearch`, `PipelineManager`, `PipelineWorker`, `RateLimitedEmbeddings`, `EmbeddingFactory`.
- `package.json`, `package-lock.json`: `@opentelemetry/api` `~1.9.0` in `dependencies`. It is already in the lockfile as a dependency of the MCP SDK.
- `docs/infrastructure/metrics.md` (new), `README.md`, `ARCHITECTURE.md`.
- No schema migration, no new setting, no new route. Responses and tool outputs are unchanged.
