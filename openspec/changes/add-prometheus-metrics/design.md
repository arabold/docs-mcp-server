# Design

## Context

The server has one optional, off-able subsystem to copy from: `src/telemetry/`, a module-level `telemetry` facade that call sites use whether or not telemetry is on. Metrics follow the same shape. The HTTP surface is composed in `AppServer`, which every server command starts, and every route there answers with and without the public URL's base path because `rewriteUrl` strips the prefix. The MCP tools are registered in one place (`createMcpServerInstance`), jobs change state through `PipelineManager.updateJobStatus`, every page of a job passes `PipelineWorker`'s progress callback, and every embedding call passes `RateLimitedEmbeddings`.

## Goals / Non-Goals

**Goals:**
- Expose the figures in issue #703 in the Prometheus format, off by default.
- Cost nothing when off: no route, no library import, no registry, no default collectors, no allocation per recorded event.
- Tell co-located processes apart with a `role` label.
- Keep the number of series bounded by what is indexed.

**Non-Goals:**
- A separate metrics port. The endpoint shares the server's port and host check; MCP over stdio therefore has no endpoint.
- Authentication on `/metrics`. Like the web API, it is open to whoever reaches the port.
- HTTP request metrics, and metrics for other features. The issue does not ask for them.
- A command-line flag. The setting is a config file key and an environment variable.

## Decisions

### `@prometheus-io/client`, loaded only when enabled

`@prometheus-io/client` is the Node client for the text format: counters, histograms, gauges with a `collect` callback, a registry with default labels, and the process and Node.js collectors. It is the renamed `prom-client` (the same project, `prometheus/client_js`, now published under the Prometheus organization; `prom-client` 15.1.3 is deprecated in its favour). It adds `tdigest` and `bintrees`, and uses `@opentelemetry/api`, which the lockfile already holds. Writing the text format by hand would save the dependency and cost the default collectors and histogram bookkeeping.

The library is imported with a dynamic `import()` from `enableMetrics`, so a server with metrics off never loads it, creates no `Registry` and starts no default collector. The `metrics` facade lives in `src/metrics/index.ts` and imports nothing from `@prometheus-io/client`; the implementation sits in `PrometheusMetrics.ts`, which only `enableMetrics` imports. The build externalizes dependencies, so the dynamic import needs no bundler setup.

### A facade with positional arguments

Call sites call `metrics.searchCompleted(...)` and the like. Until `enableMetrics` runs, each method forwards to nothing. The methods take plain values, not an options object, so a call with metrics off allocates nothing. Call sites time with `performance.now()`, and `RateLimitedEmbeddings` skips even the token estimate while `metrics.enabled` is false.

### Labels come from the store

A caller can type any library name or version. A label built from it would let a client create an unbounded number of series. So:

- `SearchTool` labels a search with the library after `validateLibraryExists` confirmed it, in the store's lookup form (`normalizeLibraryName`), so `React`, ` react ` and `react` are one series.
- The version label is the version `findBestVersion` resolved, or `""`. With `exactMatch` there is nothing to resolve: the caller's version is normalized and used only when the search returned results, which proves the store has it.
- A failure before the library is confirmed has both labels empty.
- Histograms carry no `library` or `version` label.
- Every other label is a member of a fixed set, or the configured model, which is one value per process.

### Endpoint in `AppServer`, role from the command

`AppServer` registers `GET /metrics` before the web interface, whose catch-all would otherwise answer it. It reuses the global host-check hook and the base-path rewrite, so both apply without extra code. With metrics off the route does not exist, and `servesSpaShell`'s list of JSON-404 paths is left alone, so the server answers `/metrics` as it answers any unknown path.

The `role` default label is `metrics.role`, else the command in `startupContext.cliCommand`, else `server`. The server starts for `default`, `mcp`, `web` and `worker`, so the label is always one of those or a configured value.

`AppServer.stop` turns metrics off again, so a process that starts another server begins from zero. This matters mostly to tests that start several servers in one process.

### Gauges are read on scrape

The store and library gauges use the client's `collect` callback, so nothing reads the store between scrapes. One read of `listLibraries()` feeds all of them and is cached for 60 seconds, as the fork's version did, because listing every library on each scrape of a large store is the expensive part. A failed read is logged at debug level and keeps the last values; it counts as the attempt for that window. The job gauge asks the pipeline on every scrape, because queue depth changes in seconds and costs a memory read.

The job gauge exists only in a process that runs jobs. A coordinator with a remote worker would otherwise report the worker's queue a second time and invite double counting. The size gauge exists only when the process opens a local store file, and sums the database file and its write-ahead log, because SQLite keeps recent writes in the log until a checkpoint.

### Where each family is recorded

- Searches: `SearchTool.execute`, as a thin wrapper around the existing body, which moves to a private method unchanged except for the label assignments. Open PR #734 rewrites this class; whichever change lands second moves the block into the per-library path.
- Tool calls: one wrapper installed on the `McpServer` instance in place of `registerTool`, so every tool is measured without editing a handler, and tools added later are measured too. A handler that throws or returns `isError` counts as `error`.
- Jobs: `PipelineManager.updateJobStatus`, the one place every state change passes, when the status moves to a final one. The duration runs from `startedAt`; a job cancelled while queued has none.
- Pages: `PipelineWorker`'s progress callback, where `PageOutcome` is final and each outcome is handled.
- Embeddings: `RateLimitedEmbeddings`, around each call to the wrapped provider, so a retry is a request of its own. The token count reuses the limiter's own estimate, now a module function. `EmbeddingFactory` passes the model spec.
- Store: `DocumentStore.findByContent` around the search and the write transaction in `addDocumentsToVersion`. The search time includes embedding the query when vector search is on; the write time leaves out embedding the chunks. Both are in the embedding series.

## Program Design

```
package.json, package-lock.json        # @prometheus-io/client ^0.16.1 (adds tdigest, bintrees)
src/metrics/
+ index.ts                             # `metrics` facade, enableMetrics(), disableMetrics()
+ PrometheusMetrics.ts                 # @prometheus-io/client registry, families, default collectors, gauges
+ metrics.test.ts
src/app/
~ AppServer.ts                         # enable metrics and register GET /metrics when configured; disable on stop
~ AppServer.test.ts
src/utils/
~ config.ts                            # metrics.enabled, metrics.role
~ config.test.ts
src/mcp/
~ mcpServer.ts                         # wrapper that measures every tool handler
~ mcpServer.test.ts
src/tools/
~ SearchTool.ts                        # search metrics with store-confirmed labels
~ SearchTool.test.ts
src/pipeline/
~ PipelineManager.ts                   # job counter and duration at the final state
~ PipelineWorker.ts                    # page outcome counter
src/store/
~ DocumentStore.ts                     # store search and write duration
  embeddings/
~   RateLimitedEmbeddings.ts           # request, duration and token metrics around provider calls
~   RateLimitedEmbeddings.test.ts
~   EmbeddingFactory.ts                # passes the model spec
test/
+ metrics-e2e.test.ts
docs/
+ infrastructure/metrics.md
~ setup/configuration.md
~ infrastructure/deployment-modes.md
ARCHITECTURE.md
README.md
```

The facade, in `src/metrics/index.ts`:

```ts
interface MetricsRecorder {
  searchCompleted(library: string, version: string, outcome: "ok" | "error",
                  seconds: number, resultCount: number): void;
  toolCalled(tool: string, outcome: "ok" | "error", seconds: number): void;
  jobFinished(kind: "scrape" | "refresh", status: "completed" | "failed" | "cancelled",
              seconds: number | undefined): void;
  pageProcessed(outcome: string): void;
  embeddingCalled(model: string, kind: "document" | "query",
                  outcome: "ok" | "rate_limited" | "error", seconds: number, tokens: number): void;
  storeQueried(operation: "search" | "write", seconds: number): void;
}

const metrics: MetricsRecorder & { readonly enabled: boolean };

interface MetricsSources {
  listLibraries: () => Promise<LibrarySummary[]>;
  countJobs?: (status: "queued" | "running") => Promise<number>;   // omit where no jobs run
  storeFile?: string;                                              // omit for a remote or in-memory store
}

function enableMetrics(options: { role: string; sources: MetricsSources }): Promise<MetricsEndpoint>;
function disableMetrics(): void;
```

Error contract: `enableMetrics` rejects when `@prometheus-io/client` cannot be loaded, which fails the server's startup. A second call keeps the series and replaces the sources. The recording methods never throw. A scrape never fails because a gauge's source failed; it serves the last values.

Enabling and recording:

```
AppServer.start()
  setupServer()
    setupMetrics()                          # only when metrics.enabled
+     enableMetrics({ role, sources })      # dynamic import of PrometheusMetrics, registry, default collectors
+     server.get("/metrics")                # before the web interface's catch-all
SearchTool.execute()
+   metrics.searchCompleted()               # labels filled only after the store confirmed them
McpServer.registerTool()                    # replaced once per instance
+   metrics.toolCalled()                    # around every handler
PipelineManager.updateJobStatus()
+   metrics.jobFinished()                   # on the move to a final status
```

Constraints:

- A server with metrics off must not import `@prometheus-io/client`. A test mocks the library and asserts its factory never runs.
- Recording methods take no object arguments, so a disabled call allocates nothing.
- Every series carries `role` through the registry's default labels, including the default collectors'.
- The gauges share one read of `listLibraries()`; collection runs the gauges side by side, so a read in flight is shared rather than started again.
- No behaviour of search, embedding or the pipeline changes: the instrumentation observes and rethrows.
