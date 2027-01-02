/**
 * Metrics recorded through the OpenTelemetry API.
 *
 * Only `@opentelemetry/api` is used. Until a process registers an OpenTelemetry
 * SDK (for example through `--require @opentelemetry/auto-instrumentations-node/register`),
 * the API hands out no-op instruments, so recording does nothing. The exporter,
 * its endpoint and the service name (`OTEL_SERVICE_NAME`) are the SDK's to
 * configure.
 *
 * The counters and histograms are created from the global meter provider when
 * they are first needed and again when that provider changes. The API has no
 * proxy meter: an instrument created before an SDK registers stays a no-op for
 * good, so caching one for the life of the process would lose every measurement
 * of a server whose SDK loads late. The jobs gauge is the exception: it binds to
 * the provider that is registered when the job manager starts, so the SDK must
 * be loaded first (for example with `--require`).
 *
 * Every recording function takes plain values, and no attribute value is ever
 * caller input: callers pass names the store confirmed and members of closed sets.
 * Every attribute defined here carries the `docs_mcp.` prefix; only `error.type`
 * keeps its OpenTelemetry semantic-convention name.
 */

import { type Attributes, type MeterProvider, metrics } from "@opentelemetry/api";
import type { PageOutcome } from "../scraper/types";
import { logger } from "../utils/logger";

/** Name of the meter; the package's own name. */
const METER_NAME = "docs-mcp-server";

/** Bucket bounds, in seconds, for searches and store queries. */
const SEARCH_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** Bucket bounds, in seconds, for jobs. */
const JOB_BUCKETS = [1, 5, 10, 30, 60, 120, 300, 600, 1800, 3600];

/** Bucket bounds, in seconds, for calls to an embedding provider. */
const EMBEDDING_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

/** Bucket bounds for the number of results of a search. */
const RESULT_BUCKETS = [0, 1, 2, 3, 5, 10, 20, 50, 100];

/** How a search or a call to the embedding provider ended. */
export type Outcome = "ok" | "error";

/** How a search ran: ranked by full-text alone, or fused with the vector search. */
export type SearchMode = "fts" | "hybrid";

/** What an embedding call embeds. */
export type EmbeddingMode = "document" | "query";

/** Why an embedding call failed. */
export type EmbeddingErrorType = "rate_limit" | "_OTHER";

/** What a job does: index a source for the first time, or update an indexed version. */
export type JobKind = "scrape" | "refresh";

/** The final states of a job. */
export type JobFinalStatus = "completed" | "failed" | "cancelled";

/** The job states the jobs gauge reports. */
export type ActiveJobStatus = "queued" | "running" | "cancelling";

/** The job states the jobs gauge reports, in the order it reports them. */
const ACTIVE_JOB_STATUSES: readonly ActiveJobStatus[] = [
  "queued",
  "running",
  "cancelling",
];

/** Counts the jobs in a state. Runs only when a reader collects. */
export type CountJobs = (status: ActiveJobStatus) => number;

/**
 * Runs a recording and swallows what it throws, so that measuring can never
 * change what the server does. A failure is logged at debug level.
 *
 * @param recording - A call to one of the recording functions.
 */
export function safely(recording: () => void): void {
  try {
    recording();
  } catch (error) {
    logger.debug(`Recording a metric failed: ${error}`);
  }
}

/** The instruments of one meter provider. */
function createInstruments(provider: MeterProvider) {
  const meter = provider.getMeter(METER_NAME, __APP_VERSION__);
  return {
    meter,
    searchRequests: meter.createCounter("docs_mcp.search.requests", {
      description: "Searches by library, resolved version and outcome",
      unit: "{search}",
    }),
    searchDuration: meter.createHistogram("docs_mcp.search.duration", {
      description: "Time a search takes, from the request to the results",
      unit: "s",
      advice: { explicitBucketBoundaries: SEARCH_BUCKETS },
    }),
    searchResults: meter.createHistogram("docs_mcp.search.results", {
      description: "Number of results a successful search returns",
      unit: "{result}",
      advice: { explicitBucketBoundaries: RESULT_BUCKETS },
    }),
    storeSearchDuration: meter.createHistogram("docs_mcp.store.search.duration", {
      description:
        "Time the store takes to search a version, including embedding the query",
      unit: "s",
      advice: { explicitBucketBoundaries: SEARCH_BUCKETS },
    }),
    jobsFinished: meter.createCounter("docs_mcp.jobs.finished", {
      description: "Jobs that reached a final state",
      unit: "{job}",
    }),
    jobDuration: meter.createHistogram("docs_mcp.jobs.duration", {
      description: "Time from the start of a job to its final state",
      unit: "s",
      advice: { explicitBucketBoundaries: JOB_BUCKETS },
    }),
    pages: meter.createCounter("docs_mcp.pages.processed", {
      description: "Pages handled by jobs, by the outcome the scraper reported",
      unit: "{page}",
    }),
    embeddingRequests: meter.createCounter("docs_mcp.embedding.requests", {
      description: "Calls to the embedding provider, retries included",
      unit: "{request}",
    }),
    embeddingTexts: meter.createCounter("docs_mcp.embedding.texts", {
      description: "Texts sent to the embedding provider, retries included",
      unit: "{text}",
    }),
    embeddingDuration: meter.createHistogram("docs_mcp.embedding.duration", {
      description: "Time a call to the embedding provider takes",
      unit: "s",
      advice: { explicitBucketBoundaries: EMBEDDING_BUCKETS },
    }),
    embeddingRetries: meter.createCounter("docs_mcp.embedding.retries", {
      description: "Document calls put back in the queue after a rate limit",
      unit: "{retry}",
    }),
  };
}

type Instruments = ReturnType<typeof createInstruments>;

let current: { provider: MeterProvider; instruments: Instruments } | undefined;

/**
 * Returns the instruments of the global meter provider, creating them when the
 * provider is not the one they belong to.
 */
function instruments(): Instruments {
  const provider = metrics.getMeterProvider();
  if (current?.provider !== provider) {
    current = { provider, instruments: createInstruments(provider) };
  }
  return current.instruments;
}

/**
 * Records one finished search.
 *
 * @param library - Library name as the store knows it, or `""` before the library was confirmed.
 * @param version - Version the store resolved, or `""` for unversioned or unresolved.
 * @param outcome - Whether the search returned results or failed.
 * @param seconds - Time the search took.
 * @param resultCount - Number of results; recorded for `ok` searches only.
 */
export function recordSearch(
  library: string,
  version: string,
  outcome: Outcome,
  seconds: number,
  resultCount: number,
): void {
  const { searchRequests, searchDuration, searchResults } = instruments();
  searchRequests.add(1, {
    "docs_mcp.library": library,
    "docs_mcp.version": version,
    "docs_mcp.outcome": outcome,
  });
  // Histograms carry no library or version, which keeps their series bounded
  searchDuration.record(seconds, { "docs_mcp.outcome": outcome });
  if (outcome === "ok") {
    searchResults.record(resultCount);
  }
}

/**
 * Records one search of the store.
 *
 * @param mode - `hybrid` when the query was embedded and fused with the full-text ranking, else `fts`.
 * @param outcome - Whether the search returned or threw.
 * @param seconds - Time the search took, query embedding included.
 */
export function recordStoreSearch(
  mode: SearchMode,
  outcome: Outcome,
  seconds: number,
): void {
  instruments().storeSearchDuration.record(seconds, {
    "docs_mcp.search.mode": mode,
    "docs_mcp.outcome": outcome,
  });
}

/**
 * Records a job reaching a final state.
 *
 * @param kind - Whether the job indexed a source or refreshed a version.
 * @param status - The state the job ended in.
 * @param seconds - Time since the job started, or `undefined` when it never ran.
 */
export function recordJobFinished(
  kind: JobKind,
  status: JobFinalStatus,
  seconds: number | undefined,
): void {
  const { jobsFinished, jobDuration } = instruments();
  const attributes = { "docs_mcp.job.kind": kind, "docs_mcp.job.status": status };
  jobsFinished.add(1, attributes);
  if (seconds !== undefined) {
    jobDuration.record(seconds, attributes);
  }
}

/**
 * Records the outcome of one page of a job.
 *
 * @param outcome - The outcome the scraper reported for the page.
 */
export function recordPage(outcome: `${PageOutcome}`): void {
  instruments().pages.add(1, { "docs_mcp.outcome": outcome });
}

/**
 * Records one call to the embedding provider. A retried call counts again.
 *
 * @param provider - The provider of the configured model spec, such as `openai`.
 * @param mode - Whether documents or a query were embedded.
 * @param seconds - Time the call took.
 * @param textCount - Number of texts sent.
 * @param errorType - Why the call failed; omit it when the call succeeded.
 */
export function recordEmbeddingCall(
  provider: string,
  mode: EmbeddingMode,
  seconds: number,
  textCount: number,
  errorType?: EmbeddingErrorType,
): void {
  const { embeddingRequests, embeddingTexts, embeddingDuration } = instruments();
  const base = {
    "docs_mcp.embedding.provider": provider,
    "docs_mcp.embedding.mode": mode,
  };
  const attributes: Attributes = errorType
    ? { ...base, "docs_mcp.outcome": "error", "error.type": errorType }
    : { ...base, "docs_mcp.outcome": "ok" };
  embeddingRequests.add(1, attributes);
  embeddingTexts.add(textCount, base);
  embeddingDuration.record(seconds, attributes);
}

/**
 * Records a document call that a rate limit put back in the queue.
 *
 * @param provider - The provider of the configured model spec.
 */
export function recordEmbeddingRetry(provider: string): void {
  instruments().embeddingRetries.add(1, { "docs_mcp.embedding.provider": provider });
}

/**
 * Reports the jobs that are queued, running or cancelling in this process, once
 * per collection of a reader. Nothing runs between collections.
 *
 * The gauge binds to the meter provider that is registered when this is called
 * and stays there: it does not follow a provider that registers later or
 * replaces this one. Load the SDK before the job manager starts.
 *
 * Call it only in a process that runs jobs: a process that hands its jobs to a
 * remote worker has none to report. A failure to set the gauge up is logged and
 * leaves a function that does nothing.
 *
 * @param countJobs - Counts the jobs in a state.
 * @returns A function that stops the reports.
 */
export function observeActiveJobs(countJobs: CountJobs): () => void {
  try {
    const { meter } = instruments();
    const gauge = meter.createObservableGauge("docs_mcp.jobs.active", {
      description: "Jobs in this process that are queued, running or cancelling",
      unit: "{job}",
    });
    const callback = (result: {
      observe: (value: number, attributes?: Attributes) => void;
    }) => {
      for (const status of ACTIVE_JOB_STATUSES) {
        result.observe(countJobs(status), { "docs_mcp.job.status": status });
      }
    };
    gauge.addCallback(callback);
    return () => safely(() => gauge.removeCallback(callback));
  } catch (error) {
    logger.debug(`Setting up the jobs gauge failed: ${error}`);
    return () => {};
  }
}
