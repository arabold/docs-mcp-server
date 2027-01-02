# opentelemetry-metrics Specification Delta

## ADDED Requirements

### Requirement: Metrics Through The OpenTelemetry API
The system SHALL record its metrics through `@opentelemetry/api` only. It SHALL NOT serve a metrics endpoint, read metrics settings or depend on an OpenTelemetry SDK, exporter or Prometheus client.

#### Scenario: No SDK is loaded
- **WHEN** the server runs without an OpenTelemetry SDK
- **THEN** recording SHALL do nothing measurable
- **AND** no route, timer or setting for metrics SHALL exist

#### Scenario: SDK registers after the server's modules loaded
- **WHEN** an SDK registers its meter provider after the server recorded its first measurement
- **THEN** counter and histogram measurements made afterwards SHALL reach that provider
- **AND** the jobs gauge SHALL stay on the provider that was registered when the job manager started

### Requirement: Recording Never Changes Behavior
A failure while recording a measurement SHALL NOT change the result of the work it measures.

#### Scenario: Meter throws
- **WHEN** an instrument throws while a search, a store search, a job or an embedding call is recorded
- **THEN** the search, the job or the embedding call SHALL return or fail exactly as it would without the failure

### Requirement: Measured Searches
The system SHALL count searches as `docs_mcp.search.requests` with the attributes `docs_mcp.library`, `docs_mcp.version` and `docs_mcp.outcome` (`ok` or `error`). It SHALL time them as `docs_mcp.search.duration` (seconds, attribute `docs_mcp.outcome`) and record the result count of a successful search as `docs_mcp.search.results`.

#### Scenario: Search
- **WHEN** a client searches a library and the search returns results
- **THEN** one `ok` search SHALL be counted for that library and the version the store resolved
- **AND** its result count SHALL be recorded

#### Scenario: Failed search
- **WHEN** a search fails
- **THEN** it SHALL be counted with `docs_mcp.outcome` of `error`
- **AND** no result count SHALL be recorded

### Requirement: Measured Store Searches
The system SHALL time each search of a library version in the store as `docs_mcp.store.search.duration` (seconds), with the attributes `docs_mcp.search.mode` and `docs_mcp.outcome`. The mode SHALL be `hybrid` when the query was embedded and fused with the full-text ranking, and `fts` otherwise.

#### Scenario: Vector search is off
- **WHEN** the store has no embedding model
- **THEN** the search SHALL be recorded with `docs_mcp.search.mode` of `fts`

#### Scenario: Query embedding fails
- **WHEN** embedding the query fails and the search falls back to full-text ranking
- **THEN** the search SHALL be recorded with `docs_mcp.search.mode` of `fts` and `docs_mcp.outcome` of `ok`

### Requirement: Measured Jobs
The system SHALL count each job that reaches a final state as `docs_mcp.jobs.finished` and time it as `docs_mcp.jobs.duration` (seconds), with the attributes `docs_mcp.job.kind` (`scrape` or `refresh`) and `docs_mcp.job.status` (`completed`, `failed` or `cancelled`). A job that never started SHALL be counted without a duration, and a job SHALL be counted once.

#### Scenario: Job completes
- **WHEN** an indexing job completes
- **THEN** `docs_mcp.jobs.finished` for `docs_mcp.job.kind` of `scrape` and `docs_mcp.job.status` of `completed` SHALL increase by one
- **AND** one duration SHALL be recorded

#### Scenario: Job cancelled before it starts
- **WHEN** a queued job is cancelled
- **THEN** it SHALL be counted as `cancelled` and no duration SHALL be recorded

### Requirement: Active Jobs Gauge
A process that runs jobs SHALL report the jobs it holds as the observable gauge `docs_mcp.jobs.active` with the attribute `docs_mcp.job.status` (`queued` or `running`). The gauge SHALL exist only while the job manager runs, and counting SHALL happen only when a reader collects.

#### Scenario: Collection
- **WHEN** a reader collects while one job runs and one waits
- **THEN** the gauge SHALL report `1` for `queued`, `1` for `running` and `0` for `cancelling`

#### Scenario: Job being cancelled
- **WHEN** a reader collects while a running job is being cancelled
- **THEN** the gauge SHALL count it under `cancelling` and not under `running`

#### Scenario: Process without jobs
- **WHEN** a process hands its jobs to a remote worker
- **THEN** it SHALL NOT report the gauge

### Requirement: Measured Pages
The system SHALL count each page a job handles as `docs_mcp.pages.processed` with the attribute `docs_mcp.outcome`, the outcome the scraper reported for the page.

#### Scenario: Page outcomes
- **WHEN** a job stores two pages and finds one unchanged
- **THEN** `stored` SHALL increase by two and `unchanged` by one

### Requirement: Measured Embedding Calls
The system SHALL count each call to the embedding provider, retries included, as `docs_mcp.embedding.requests` with the attributes `docs_mcp.embedding.provider`, `docs_mcp.embedding.mode` (`document` or `query`) and `docs_mcp.outcome`, plus `error.type` (`rate_limit` or `_OTHER`) when the call failed. It SHALL record the texts sent as `docs_mcp.embedding.texts` and the call's time as `docs_mcp.embedding.duration` (seconds).

#### Scenario: Rate-limited call
- **WHEN** the provider rate-limits a document call and the retry succeeds
- **THEN** one request with `error.type` of `rate_limit` and one `ok` request SHALL be counted

#### Scenario: Call that waits
- **WHEN** a document call waits in the queue
- **THEN** it SHALL NOT be counted until it reaches the provider

### Requirement: Embedding Retries
The system SHALL count each document call that a rate limit puts back in the queue as `docs_mcp.embedding.retries` with the attribute `docs_mcp.embedding.provider`. A call that is rejected without a retry SHALL NOT be counted.

#### Scenario: Queries are not retried
- **WHEN** the provider rate-limits a query
- **THEN** the error SHALL reach the caller and no retry SHALL be counted

### Requirement: Attribute Names
Every attribute the system defines SHALL carry the `docs_mcp.` prefix. The attribute `error.type` SHALL keep its OpenTelemetry semantic-convention name, and its fallback value SHALL be `_OTHER`.

#### Scenario: Attribute names
- **WHEN** any measurement is recorded
- **THEN** every attribute key other than `error.type` SHALL start with `docs_mcp.`

### Requirement: Bounded Attributes
The system SHALL NOT use text a caller supplied as an attribute value. A library attribute SHALL be set only after the store confirmed the library exists, a version attribute only as the store resolved it, and the provider attribute SHALL be the provider of the configured model spec. Histograms SHALL NOT carry a library or version attribute.

#### Scenario: Library that does not exist
- **WHEN** a search names a library the store does not have
- **THEN** the failed search SHALL be counted with an empty library and version
- **AND** the name the caller typed SHALL NOT appear on any measurement

#### Scenario: Exact version that does not exist
- **WHEN** a search for an exact version finds no results
- **THEN** it SHALL be counted with an empty version

#### Scenario: Library name in another spelling
- **WHEN** a search names a library in different letter case or with surrounding spaces
- **THEN** it SHALL be counted under the name the store uses for that library

#### Scenario: Histograms
- **WHEN** searches of several libraries have been recorded
- **THEN** no histogram measurement SHALL carry a library or version attribute
