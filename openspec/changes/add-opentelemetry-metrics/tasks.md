# Tasks

## 1. Implementation

- [x] 1.1 Declare `@opentelemetry/api` in `dependencies`
- [x] 1.2 Create the instruments from the current meter provider and expose one recording function per family
- [x] 1.3 Record searches in `SearchTool` with attributes the store confirmed
- [x] 1.4 Record the mode and duration of store searches in `searchVersionContent`
- [x] 1.5 Record finished jobs in `PipelineManager` and report active jobs while it runs
- [x] 1.6 Record page outcomes in `PipelineWorker`
- [x] 1.7 Record embedding calls and retries in `RateLimitedEmbeddings`, labelled with the provider
- [x] 1.8 Run every recording through `safely`, so a failing instrument changes no result

## 2. Tests

- [x] 2.1 In-memory meter provider for tests
- [x] 2.2 Instruments: names, units, attributes, late provider registration, no provider
- [x] 2.3 Search attributes through `SearchTool`, including a library that does not exist and an unknown exact version
- [x] 2.4 Store search mode through `DocumentStore`, including a failed query embedding and a throwing search
- [x] 2.5 Jobs and pages through `PipelineManager`, and the gauge's lifetime
- [x] 2.6 Embedding calls, retries and failure types through `RateLimitedEmbeddings`, and the provider label from `EmbeddingFactory`
- [x] 2.7 E2E: an indexed local directory and a search under a mixed-case name, with and without a provider
- [x] 2.8 A throwing meter changes no result of an embedding call, a search or a job

## 3. Documentation

- [x] 3.1 Write `docs/infrastructure/metrics.md`
- [x] 3.2 Link it from `README.md` and `ARCHITECTURE.md`

## 4. Specification

- [x] 4.1 Write the `opentelemetry-metrics` spec
- [x] 4.2 Validate the change with openspec
