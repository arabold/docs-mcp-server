# Proposal

## Why

A server that indexes documentation for a team runs unattended: jobs take minutes to hours, the embedding provider throttles, and the store grows. An operator has no way to see how many searches the server answers and how fast, which tools clients call, how jobs end, how often the embedding provider rate-limits, or how large the store is, short of reading logs. Issue #703 asks for an optional Prometheus endpoint that exposes these figures, off by default and free when off.

## What Changes

- A new `metrics.enabled` setting (default `false`) and `metrics.role` setting. With `enabled`, every command that starts the HTTP server serves `GET /metrics` in the Prometheus text format.
- Metrics for searches, MCP tool calls, jobs, pages, embedding calls, store queries, and store and library sizes, plus the standard process and Node.js series.
- Every series carries a `role` label: the configured role, else the server command, else `server`, so a read-only server and a worker on one host stay apart.
- Label values come from the store and from fixed sets, never from what a caller typed, and histograms carry no library or version label, so the number of series is bounded by what is indexed.
- With metrics off, `/metrics` is not a route, the Prometheus client library is not loaded and recording does nothing.
- MCP over stdio starts no HTTP server and has no endpoint.

## Capabilities

### New Capabilities
- `metrics`: the optional metrics endpoint, its process role label, the activity it measures, and the bounds on its labels.

## Impact

- `src/metrics/` (new): a `metrics` facade that does nothing until enabled, and the `@prometheus-io/client` implementation behind it.
- `src/app/AppServer.ts`: enables metrics and registers the route when configured.
- `src/utils/config.ts`: the `metrics` section.
- Call sites that record: `SearchTool`, `mcpServer`, `PipelineManager`, `PipelineWorker`, `DocumentStore`, `RateLimitedEmbeddings`, `EmbeddingFactory`.
- `package.json`: new dependency `@prometheus-io/client` (Apache-2.0), with `tdigest` and `bintrees` (MIT). `@opentelemetry/api`, which the client uses, is already in the lockfile.
- `docs/infrastructure/metrics.md` (new), `docs/setup/configuration.md`, `docs/infrastructure/deployment-modes.md`, `ARCHITECTURE.md`, `README.md`.
- No schema migration. A server that leaves the setting at its default answers and runs as before.
