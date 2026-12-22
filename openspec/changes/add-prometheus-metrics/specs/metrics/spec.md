# metrics Specification Delta

## ADDED Requirements

### Requirement: Metrics Are Off By Default
The system SHALL leave metrics off unless `metrics.enabled` is set. With metrics off, the system SHALL NOT serve a metrics endpoint, collect any measurement or change any response, and `GET /metrics` SHALL be answered as any other path that no route serves.

#### Scenario: Default configuration
- **WHEN** a server starts without `metrics.enabled`
- **AND** a client requests `GET /metrics`
- **THEN** the response SHALL be the one the server gives any unknown path: the web interface's page where the web interface is served, a `404` otherwise

#### Scenario: Config file from an earlier release
- **WHEN** a server starts with a config file that has no `metrics` section
- **THEN** metrics SHALL be off and the file SHALL stay valid

### Requirement: Prometheus Endpoint
When `metrics.enabled` is set, every server command that starts the HTTP server SHALL serve `GET /metrics` in the Prometheus text exposition format, on the port of its other routes. The endpoint SHALL answer with and without the path of the public URL and SHALL be subject to the host check. It SHALL NOT require MCP authentication. MCP over stdio SHALL serve no endpoint.

#### Scenario: Scrape
- **WHEN** a server runs with `metrics.enabled` and a client requests `GET /metrics`
- **THEN** the response SHALL be `200` in the Prometheus text format
- **AND** it SHALL include the standard process and Node.js series

#### Scenario: Behind a base path
- **WHEN** the public URL has the path `/docs`
- **THEN** both `/metrics` and `/docs/metrics` SHALL serve the metrics

#### Scenario: Unknown host
- **WHEN** a request for `/metrics` names a host the server does not answer to
- **THEN** the server SHALL refuse it with `403`

#### Scenario: Authentication enabled
- **WHEN** MCP authentication is enabled
- **THEN** `GET /metrics` SHALL answer without a bearer token

### Requirement: Process Role Label
Every series SHALL carry a `role` label. Its value SHALL be `metrics.role` when that is set, otherwise the command that started the server (`default`, `mcp`, `web` or `worker`), otherwise `server`.

#### Scenario: Configured role
- **WHEN** `metrics.role` is `indexer`
- **THEN** every series, process and Node.js series included, SHALL carry `role="indexer"`

#### Scenario: Role from the command
- **WHEN** `metrics.role` is unset and the `worker` command runs the server
- **THEN** every series SHALL carry `role="worker"`

### Requirement: Measured Searches
When metrics are enabled, the system SHALL count searches as `docs_mcp_search_requests_total` (`library`, `version`, `outcome` of `ok` or `error`) and time them as `docs_mcp_search_duration_seconds` (`outcome`). It SHALL record the number of results of a successful search as `docs_mcp_search_results`.

#### Scenario: Search
- **WHEN** a client searches a library and the search returns results
- **THEN** the scrape SHALL show one `ok` search for that library, and its result count

#### Scenario: Failed search
- **WHEN** a search fails
- **THEN** it SHALL be counted with the outcome `error`

### Requirement: Measured Tool Calls
When metrics are enabled, the system SHALL count MCP tool calls as `docs_mcp_tool_calls_total` (`tool`, `outcome` of `ok` or `error`) and time them as `docs_mcp_tool_duration_seconds` (`tool`). A tool call that returns an error result SHALL have the outcome `error`.

#### Scenario: Tool call
- **WHEN** a client calls the `search_docs` tool
- **THEN** the scrape SHALL show one `ok` call of `search_docs`

#### Scenario: Tool returns an error
- **WHEN** a tool call returns an error result
- **THEN** it SHALL be counted with the outcome `error`

### Requirement: Measured Jobs And Pages
When metrics are enabled, the system SHALL count jobs that reach a final state as `docs_mcp_jobs_total` and time them as `docs_mcp_job_duration_seconds` (`kind` of `scrape` or `refresh`, `status` of `completed`, `failed` or `cancelled`). A process that runs jobs SHALL report the jobs queued or running as `docs_mcp_jobs` (`status` of `queued` or `running`). It SHALL count the pages jobs handle as `docs_mcp_pages_total` (`outcome`).

#### Scenario: Job completes
- **WHEN** an indexing job completes
- **THEN** `docs_mcp_jobs_total` for `kind="scrape"` and `status="completed"` SHALL increase by one

#### Scenario: Job cancelled before it starts
- **WHEN** a queued job is cancelled
- **THEN** `docs_mcp_jobs_total` for its kind and `status="cancelled"` SHALL increase by one

### Requirement: Measured Embedding Calls
When metrics are enabled, the system SHALL count calls to the embedding provider, retries included, as `docs_mcp_embedding_requests_total` (`model`, `kind` of `document` or `query`, `outcome` of `ok`, `rate_limited` or `error`). It SHALL time them as `docs_mcp_embedding_duration_seconds` (`model`, `kind`) and count the estimated tokens sent as `docs_mcp_embedding_tokens_total` (`model`, `kind`).

#### Scenario: Rate-limited embedding call
- **WHEN** the embedding provider rate-limits a document call and the retry succeeds
- **THEN** one `rate_limited` and one `ok` request SHALL be counted

#### Scenario: Query embedding
- **WHEN** a search embeds its query
- **THEN** one request with `kind="query"` SHALL be counted

### Requirement: Measured Store
When metrics are enabled, the system SHALL time store searches and writes as `docs_mcp_store_query_duration_seconds` (`operation` of `search` or `write`). It SHALL report the pages, chunks, libraries and versions in the store as `docs_mcp_store_pages`, `docs_mcp_store_chunks`, `docs_mcp_libraries` and `docs_mcp_versions`, and the size of the local store file as `docs_mcp_store_size_bytes` only in a process that opens one.

#### Scenario: Store figures
- **WHEN** a library with one version is indexed and the endpoint is scraped
- **THEN** `docs_mcp_libraries` SHALL be `1` and `docs_mcp_versions` SHALL be `1`

#### Scenario: No local store file
- **WHEN** the process uses a remote worker's store or an in-memory store
- **THEN** the scrape SHALL NOT include `docs_mcp_store_size_bytes`

### Requirement: Bounded Labels
The system SHALL NOT use text a caller supplied as a label value. `library` and `version` labels SHALL come from the store: a library only after the store confirmed it exists, and a version only as the store resolved it. A search that fails before the library is confirmed SHALL have empty `library` and `version` labels. A search for an exact version SHALL record that version only when it returned results. Histograms SHALL NOT carry a `library` or `version` label.

#### Scenario: Library that does not exist
- **WHEN** a search names a library the store does not have
- **THEN** the failed search SHALL be counted with `library=""` and `version=""`
- **AND** the name the caller typed SHALL NOT appear in the scrape

#### Scenario: Exact version that does not exist
- **WHEN** a search for an exact version finds no results
- **THEN** it SHALL be counted with `version=""`

#### Scenario: Library name in another spelling
- **WHEN** a search names a library in different letter case or with surrounding spaces
- **THEN** it SHALL be counted under the name the store uses for that library

#### Scenario: Histograms
- **WHEN** the endpoint is scraped after searches of several libraries
- **THEN** no histogram series SHALL carry a `library` or `version` label
