/**
 * Optional Prometheus metrics.
 *
 * Call sites record through the {@link metrics} facade, which does nothing
 * until {@link enableMetrics} runs. The `@prometheus-io/client` implementation lives in
 * `PrometheusMetrics.ts` and loads only then, so a server with metrics off
 * neither imports the library nor creates a registry or default collectors.
 *
 * Every recording method takes plain values rather than an object, so a call
 * on a server with metrics off allocates nothing.
 */

import type { LibrarySummary } from "../store/types";

/** How a search or an MCP tool call ended. */
export type CallOutcome = "ok" | "error";

/** How one call to the embedding provider ended. */
export type EmbeddingOutcome = "ok" | "rate_limited" | "error";

/** What an embedding call embeds. */
export type EmbeddingKind = "document" | "query";

/** What a job does: index a source for the first time, or update an indexed version. */
export type JobKind = "scrape" | "refresh";

/** The final states of a job. */
export type JobFinalStatus = "completed" | "failed" | "cancelled";

/** The store operations that are timed. */
export type StoreOperation = "search" | "write";

/** The job states that are counted on a scrape. */
export type QueuedJobStatus = "queued" | "running";

/**
 * Records what a server does. {@link metrics} forwards to one of these once
 * metrics are enabled.
 */
export interface MetricsRecorder {
  /**
   * Records one finished search.
   * @param library - Library name as the store knows it, or `""` before validation.
   * @param version - Version the store resolved, or `""` for unversioned or unresolved.
   * @param outcome - Whether the search returned results or failed.
   * @param seconds - Time the search took.
   * @param resultCount - Number of results; recorded for `ok` searches only.
   */
  searchCompleted(
    library: string,
    version: string,
    outcome: CallOutcome,
    seconds: number,
    resultCount: number,
  ): void;

  /**
   * Records one MCP tool call.
   * @param tool - Name of a registered tool.
   * @param outcome - `error` when the tool threw or returned an error result.
   * @param seconds - Time the call took.
   */
  toolCalled(tool: string, outcome: CallOutcome, seconds: number): void;

  /**
   * Records a job reaching a final state.
   * @param kind - Whether the job indexed a source or refreshed a version.
   * @param status - The state the job ended in.
   * @param seconds - Time since the job started, or `undefined` when it never ran.
   */
  jobFinished(kind: JobKind, status: JobFinalStatus, seconds: number | undefined): void;

  /**
   * Records the outcome of one page of a job.
   * @param outcome - A `PageOutcome` value.
   */
  pageProcessed(outcome: string): void;

  /**
   * Records one call to the embedding provider. A retried call counts again.
   * @param model - The configured model spec.
   * @param kind - Whether documents or a query were embedded.
   * @param outcome - How the call ended.
   * @param seconds - Time the call took.
   * @param tokens - Estimated tokens sent.
   */
  embeddingCalled(
    model: string,
    kind: EmbeddingKind,
    outcome: EmbeddingOutcome,
    seconds: number,
    tokens: number,
  ): void;

  /**
   * Records one store operation.
   * @param operation - Search or write.
   * @param seconds - Time the operation took.
   */
  storeQueried(operation: StoreOperation, seconds: number): void;
}

/** What the gauges read when Prometheus scrapes. */
export interface MetricsSources {
  /** Lists the indexed libraries; feeds the library, version, page and chunk gauges. */
  listLibraries: () => Promise<LibrarySummary[]>;
  /**
   * Counts the jobs in a state. Omit it when jobs do not run in this process,
   * so the jobs gauge is left out.
   */
  countJobs?: (status: QueuedJobStatus) => Promise<number>;
  /** Path of the local database file; omit it for an in-memory or remote store. */
  storeFile?: string;
}

/** Options for {@link enableMetrics}. */
export interface EnableMetricsOptions {
  /** Value of the `role` label on every series. */
  role: string;
  /** What the gauges read on a scrape. */
  sources: MetricsSources;
}

/** The scrape side of enabled metrics. */
export interface MetricsEndpoint {
  /** The `Content-Type` of a scrape response. */
  readonly contentType: string;
  /**
   * Renders every series in the Prometheus text format, refreshing the gauges first.
   * @returns The response body.
   */
  scrape(): Promise<string>;
}

/** The enabled implementation, loaded on demand; `null` while metrics are off. */
interface LoadedMetrics extends MetricsRecorder, MetricsEndpoint {
  /**
   * Replaces what the gauges read.
   * @param sources - The new sources.
   */
  setSources(sources: MetricsSources): void;
  /** Drops every series. The client library offers no way to stop its default collectors. */
  dispose(): void;
}

let loaded: LoadedMetrics | null = null;
let loading: Promise<LoadedMetrics> | null = null;

/**
 * The recording facade. Every method does nothing until {@link enableMetrics}
 * has run.
 */
export const metrics: MetricsRecorder & { readonly enabled: boolean } = {
  get enabled(): boolean {
    return loaded !== null;
  },
  searchCompleted(library, version, outcome, seconds, resultCount) {
    loaded?.searchCompleted(library, version, outcome, seconds, resultCount);
  },
  toolCalled(tool, outcome, seconds) {
    loaded?.toolCalled(tool, outcome, seconds);
  },
  jobFinished(kind, status, seconds) {
    loaded?.jobFinished(kind, status, seconds);
  },
  pageProcessed(outcome) {
    loaded?.pageProcessed(outcome);
  },
  embeddingCalled(model, kind, outcome, seconds, tokens) {
    loaded?.embeddingCalled(model, kind, outcome, seconds, tokens);
  },
  storeQueried(operation, seconds) {
    loaded?.storeQueried(operation, seconds);
  },
};

/**
 * Turns metrics on: loads `@prometheus-io/client`, creates the registry with the process
 * and Node.js default collectors, and starts recording. A second call keeps the
 * series and the role, and replaces the sources.
 *
 * @param options - The role label and what the gauges read.
 * @returns The endpoint that renders a scrape.
 * @throws {Error} When `@prometheus-io/client` cannot be loaded.
 */
export async function enableMetrics(
  options: EnableMetricsOptions,
): Promise<MetricsEndpoint> {
  if (!loading) {
    loading = import("./PrometheusMetrics").then(
      ({ PrometheusMetrics }) => new PrometheusMetrics(options.role, options.sources),
      (error: unknown) => {
        loading = null;
        throw error;
      },
    );
  }
  const instance = await loading;
  instance.setSources(options.sources);
  if (loaded === null) {
    loaded = instance;
  }
  return instance;
}

/**
 * Turns metrics off again and drops every series. Servers call it on shutdown,
 * so a process that starts another one begins from zero.
 *
 * The client library cannot stop the default collectors it started: the
 * garbage collection observer, the event loop delay monitor and the event loop
 * utilization timer (unref'd) keep running until the process exits. They write
 * to the dropped registry, so they have no visible effect, but each enable
 * after a disable adds another set. A server enables metrics once per process.
 */
export function disableMetrics(): void {
  const instance = loaded;
  loaded = null;
  loading = null;
  instance?.dispose();
}
