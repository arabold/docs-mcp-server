# Tasks

## 1. Implementation

- [x] 1.1 Add the `metrics.enabled` and `metrics.role` settings with defaults and environment names
- [x] 1.2 Add `@prometheus-io/client` and check that the lockfile gains only it, `tdigest` and `bintrees`
- [x] 1.3 Add the `metrics` facade, a no-op until `enableMetrics` loads the `@prometheus-io/client` implementation
- [x] 1.4 Implement the families, the `role` default label, the default collectors and the cached store gauges
- [x] 1.5 Register `GET /metrics` in `AppServer` when enabled, with the role fallback to the server command
- [x] 1.6 Record searches in `SearchTool` with store-confirmed labels
- [x] 1.7 Record every MCP tool call through one wrapper in `mcpServer`
- [x] 1.8 Record job outcomes in `PipelineManager` and page outcomes in `PipelineWorker`
- [x] 1.9 Record embedding calls in `RateLimitedEmbeddings`, labelled with the model from `EmbeddingFactory`
- [x] 1.10 Time store searches and writes in `DocumentStore`

## 2. Tests

- [x] 2.1 Facade and registry: disabled is free, labels, role, histograms without library or version, gauge cache
- [x] 2.2 Config: defaults, environment names, a generated file from before the section existed
- [x] 2.3 `AppServer`: the route with and without a base path, the host check, the default left unchanged, the role fallback
- [x] 2.4 `SearchTool`: labels from the store, an unknown library, an unknown exact version
- [x] 2.5 `RateLimitedEmbeddings`: a retried rate-limited call, a query, a failed call
- [x] 2.6 `mcpServer`: a successful call, a call that returns an error
- [x] 2.7 E2E: index a local directory, search over MCP, scrape `/metrics`; the default configuration serves no metrics

## 3. Documentation

- [x] 3.1 Write `docs/infrastructure/metrics.md`
- [x] 3.2 Document the settings in `docs/setup/configuration.md` and the role in `docs/infrastructure/deployment-modes.md`
- [x] 3.3 Update `ARCHITECTURE.md` and `README.md`

## 4. Specification

- [x] 4.1 Write the `metrics` spec delta
- [x] 4.2 Validate the change and the specs with openspec
