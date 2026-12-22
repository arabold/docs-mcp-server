/**
 * The `@prometheus-io/client` implementation of the metrics facade. Only
 * `enableMetrics` imports this file, and only when metrics are enabled.
 */

import { statSync } from "node:fs";
import {
  Counter,
  collectDefaultMetrics,
  Gauge,
  Histogram,
  Registry,
} from "@prometheus-io/client";
import { logger } from "../utils/logger";
import type {
  CallOutcome,
  EmbeddingKind,
  EmbeddingOutcome,
  JobFinalStatus,
  JobKind,
  MetricsEndpoint,
  MetricsRecorder,
  MetricsSources,
  StoreOperation,
} from "./index";

/** How long the store and library gauges keep their values, in milliseconds. */
const STORE_STATS_TTL_MS = 60_000;

/** Library and store figures read from the store, refreshed at most once per minute. */
interface StoreStats {
  libraries: number;
  versions: number;
  pages: number;
  chunks: number;
  sizeBytes: number | undefined;
}

/**
 * Metric families of one process, kept in their own registry.
 *
 * Label values never come from raw caller input: callers pass names the store
 * resolved, and histograms carry no `library` or `version` label, so the number
 * of series stays bounded by what is indexed.
 */
export class PrometheusMetrics implements MetricsRecorder, MetricsEndpoint {
  private readonly registry = new Registry();
  private sources: MetricsSources;
  private storeStats: StoreStats | undefined;
  private storeStatsAt = Number.NEGATIVE_INFINITY;
  private storeStatsPending: Promise<void> | undefined;

  private readonly searchRequests: Counter<"library" | "version" | "outcome">;
  private readonly searchDuration: Histogram<"outcome">;
  private readonly searchResults: Histogram;
  private readonly toolCalls: Counter<"tool" | "outcome">;
  private readonly toolDuration: Histogram<"tool">;
  private readonly jobsTotal: Counter<"kind" | "status">;
  private readonly jobDuration: Histogram<"kind" | "status">;
  private readonly pagesTotal: Counter<"outcome">;
  private readonly embeddingRequests: Counter<"model" | "kind" | "outcome">;
  private readonly embeddingDuration: Histogram<"model" | "kind">;
  private readonly embeddingTokens: Counter<"model" | "kind">;
  private readonly storeQueryDuration: Histogram<"operation">;

  /**
   * @param role - Value of the `role` label on every series.
   * @param sources - What the gauges read on a scrape.
   */
  constructor(role: string, sources: MetricsSources) {
    this.sources = sources;
    const registers = [this.registry];
    this.registry.setDefaultLabels({ role });
    collectDefaultMetrics({ register: this.registry });

    this.searchRequests = new Counter({
      name: "docs_mcp_search_requests_total",
      help: "Searches by library, resolved version and outcome",
      labelNames: ["library", "version", "outcome"] as const,
      registers,
    });
    this.searchDuration = new Histogram({
      name: "docs_mcp_search_duration_seconds",
      help: "Time a search takes",
      labelNames: ["outcome"] as const,
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers,
    });
    this.searchResults = new Histogram({
      name: "docs_mcp_search_results",
      help: "Number of results a successful search returns",
      buckets: [0, 1, 2, 3, 5, 10, 20, 50, 100],
      registers,
    });
    this.toolCalls = new Counter({
      name: "docs_mcp_tool_calls_total",
      help: "MCP tool calls by tool and outcome",
      labelNames: ["tool", "outcome"] as const,
      registers,
    });
    this.toolDuration = new Histogram({
      name: "docs_mcp_tool_duration_seconds",
      help: "Time an MCP tool call takes",
      labelNames: ["tool"] as const,
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
      registers,
    });
    this.jobsTotal = new Counter({
      name: "docs_mcp_jobs_total",
      help: "Jobs that reached a final state, by kind and status",
      labelNames: ["kind", "status"] as const,
      registers,
    });
    this.jobDuration = new Histogram({
      name: "docs_mcp_job_duration_seconds",
      help: "Time from the start of a job to its final state",
      labelNames: ["kind", "status"] as const,
      buckets: [1, 5, 10, 30, 60, 120, 300, 600, 1800, 3600],
      registers,
    });
    this.pagesTotal = new Counter({
      name: "docs_mcp_pages_total",
      help: "Pages handled by jobs, by outcome",
      labelNames: ["outcome"] as const,
      registers,
    });
    this.embeddingRequests = new Counter({
      name: "docs_mcp_embedding_requests_total",
      help: "Calls to the embedding provider, retries included",
      labelNames: ["model", "kind", "outcome"] as const,
      registers,
    });
    this.embeddingDuration = new Histogram({
      name: "docs_mcp_embedding_duration_seconds",
      help: "Time a call to the embedding provider takes",
      labelNames: ["model", "kind"] as const,
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
      registers,
    });
    this.embeddingTokens = new Counter({
      name: "docs_mcp_embedding_tokens_total",
      help: "Estimated tokens sent to the embedding provider",
      labelNames: ["model", "kind"] as const,
      registers,
    });
    this.storeQueryDuration = new Histogram({
      name: "docs_mcp_store_query_duration_seconds",
      help: "Time a store search or write takes",
      labelNames: ["operation"] as const,
      buckets: [0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
      registers,
    });

    this.registerGauges();
  }

  /**
   * Registers the gauges that Prometheus reads on a scrape: the job queue
   * live, and the store and library figures through a 60-second cache.
   */
  private registerGauges(): void {
    const registers = [this.registry];
    // The collect callbacks run once per scrape, in registration order, and
    // share one refresh of the cached figures.
    const stats = async (): Promise<StoreStats | undefined> => {
      await this.refreshStoreStats();
      return this.storeStats;
    };

    // Both gauges exist only where the process has something to read: a
    // coordinator of a remote worker runs no jobs, and a remote or in-memory
    // store has no file.
    if (this.sources.countJobs) {
      const jobs: Gauge<"status"> = new Gauge({
        name: "docs_mcp_jobs",
        help: "Jobs in this process that are queued or running",
        labelNames: ["status"] as const,
        registers,
        collect: async () => {
          const countJobs = this.sources.countJobs;
          if (!countJobs) {
            return;
          }
          try {
            jobs.set({ status: "queued" }, await countJobs("queued"));
            jobs.set({ status: "running" }, await countJobs("running"));
          } catch (error) {
            logger.debug(`Metrics job collection failed: ${error}`);
          }
        },
      });
    }

    const storeGauge = (
      name: string,
      help: string,
      read: (stats: StoreStats) => number | undefined,
    ): void => {
      const gauge: Gauge = new Gauge({
        name,
        help,
        registers,
        collect: async () => {
          const current = await stats();
          const value = current ? read(current) : undefined;
          if (value !== undefined) {
            gauge.set(value);
          }
        },
      });
    };
    storeGauge("docs_mcp_libraries", "Indexed libraries", (s) => s.libraries);
    storeGauge("docs_mcp_versions", "Indexed versions", (s) => s.versions);
    storeGauge("docs_mcp_store_pages", "Pages in the store", (s) => s.pages);
    storeGauge("docs_mcp_store_chunks", "Chunks in the store", (s) => s.chunks);
    if (this.sources.storeFile) {
      storeGauge(
        "docs_mcp_store_size_bytes",
        "Size of the local database file with its write-ahead log",
        (s) => s.sizeBytes,
      );
    }
  }

  /**
   * Reads the store figures unless they are younger than the cache window.
   * A failed read is logged and leaves the previous figures in place; it
   * counts as an attempt, so a failing store is read once per window.
   */
  private refreshStoreStats(): Promise<void> {
    // Gauges collect side by side: all of them wait for the read one of them started
    if (this.storeStatsPending) {
      return this.storeStatsPending;
    }
    if (Date.now() - this.storeStatsAt < STORE_STATS_TTL_MS) {
      return Promise.resolve();
    }
    this.storeStatsAt = Date.now();
    this.storeStatsPending = this.readStoreStats().finally(() => {
      this.storeStatsPending = undefined;
    });
    return this.storeStatsPending;
  }

  private async readStoreStats(): Promise<void> {
    try {
      const libraries = await this.sources.listLibraries();
      let versions = 0;
      let pages = 0;
      let chunks = 0;
      for (const library of libraries) {
        versions += library.versions.length;
        for (const version of library.versions) {
          pages += version.counts.uniqueUrls;
          chunks += version.counts.documents;
        }
      }
      this.storeStats = {
        libraries: libraries.length,
        versions,
        pages,
        chunks,
        sizeBytes: this.readStoreFileSize(),
      };
    } catch (error) {
      logger.debug(`Metrics store collection failed: ${error}`);
    }
  }

  private readStoreFileSize(): number | undefined {
    const { storeFile } = this.sources;
    if (!storeFile) {
      return undefined;
    }
    // SQLite keeps recent writes in the WAL file until a checkpoint moves them
    // into the database file, so the file alone understates the store.
    let total = 0;
    for (const file of [storeFile, `${storeFile}-wal`, `${storeFile}-shm`]) {
      try {
        total += statSync(file).size;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          logger.debug(`Metrics could not read the size of ${file}: ${error}`);
          return undefined;
        }
      }
    }
    return total;
  }

  /** @inheritdoc */
  get contentType(): string {
    return this.registry.contentType;
  }

  /** @inheritdoc */
  scrape(): Promise<string> {
    return this.registry.metrics();
  }

  /**
   * Replaces what the gauges read. The jobs and file size gauges exist only
   * when the sources given at construction had them.
   * @param sources - The new sources.
   */
  setSources(sources: MetricsSources): void {
    this.sources = sources;
    // The cached figures belong to the previous sources.
    this.storeStats = undefined;
    this.storeStatsAt = Number.NEGATIVE_INFINITY;
  }

  /**
   * Drops every series. The default collectors' observers and timer stay
   * until the process exits, because the client library cannot stop them.
   */
  dispose(): void {
    this.registry.clear();
  }

  /** @inheritdoc */
  searchCompleted(
    library: string,
    version: string,
    outcome: CallOutcome,
    seconds: number,
    resultCount: number,
  ): void {
    this.searchRequests.inc({ library, version, outcome });
    this.searchDuration.observe({ outcome }, seconds);
    if (outcome === "ok") {
      this.searchResults.observe(resultCount);
    }
  }

  /** @inheritdoc */
  toolCalled(tool: string, outcome: CallOutcome, seconds: number): void {
    this.toolCalls.inc({ tool, outcome });
    this.toolDuration.observe({ tool }, seconds);
  }

  /** @inheritdoc */
  jobFinished(kind: JobKind, status: JobFinalStatus, seconds: number | undefined): void {
    this.jobsTotal.inc({ kind, status });
    if (seconds !== undefined) {
      this.jobDuration.observe({ kind, status }, seconds);
    }
  }

  /** @inheritdoc */
  pageProcessed(outcome: string): void {
    this.pagesTotal.inc({ outcome });
  }

  /** @inheritdoc */
  embeddingCalled(
    model: string,
    kind: EmbeddingKind,
    outcome: EmbeddingOutcome,
    seconds: number,
    tokens: number,
  ): void {
    this.embeddingRequests.inc({ model, kind, outcome });
    this.embeddingDuration.observe({ model, kind }, seconds);
    this.embeddingTokens.inc({ model, kind }, tokens);
  }

  /** @inheritdoc */
  storeQueried(operation: StoreOperation, seconds: number): void {
    this.storeQueryDuration.observe({ operation }, seconds);
  }
}
