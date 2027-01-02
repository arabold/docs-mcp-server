import type { Chunk } from "../splitter/types";
import type { ProgressCallback } from "../types";

/**
 * Represents an item in the scraping queue
 */
export type QueueItem = {
  url: string;
  depth: number;
  pageId?: number; // Database page ID for efficient deletion during refresh
  etag?: string | null; // Last known ETag for conditional requests during refresh
  /** True when the queue item was seeded from a discovered llms.txt file. */
  fromLlmsTxt?: boolean;
  /**
   * The page's own URL, when `url` is the location a representation of it was
   * retrieved from rather than the page itself.
   *
   * A refresh asks for the representation, because that is what produced the
   * stored content and what issued the stored validator. But a 404 there is a
   * statement about the representation, not about the page: a site that
   * withdraws its published Markdown files still serves the pages they
   * described. This is the address to fall back to before concluding the page
   * is gone.
   */
  identityUrl?: string;
  /** Internal-only allowlist roots for application-managed temporary files. */
  internalAllowedFileRoots?: string[];
};

/**
 * Enum defining the available HTML processing strategies.
 */
export enum ScrapeMode {
  Fetch = "fetch",
  Playwright = "playwright",
  Auto = "auto",
}

/**
 * Strategy interface for implementing different scraping behaviors
 */
/**
 * Why a discovered link was not followed. Covers the checks whose outcome
 * depends on the caller's options; links dropped for being archives, media or
 * too deep are not reported here.
 */
export type LinkRejection =
  | { check: "scope"; scope: "subpages" | "hostname" | "domain" }
  | { check: "exclude"; pattern: string }
  | { check: "include" }
  | { check: "llms-companion" }
  | { check: "hidden" }
  | { check: "symlink" }
  | { check: "gitignore" };

/** What a finished scrape reports beyond its progress events. */
export interface ScrapeSummary {
  /**
   * Rejected links grouped by reason, most frequent first. Counts discoveries,
   * so a URL linked from several pages counts once per page.
   */
  rejections: Array<{ rejection: LinkRejection; count: number }>;
}

export interface ScraperStrategy {
  /**
   * Crawls from `options.url`, reporting each page through `progressCallback`.
   *
   * @returns Why discovered links were rejected, for diagnosing an empty result.
   */
  scrape(
    options: ScraperOptions,
    progressCallback: ProgressCallback<ScraperProgressEvent>,
    signal?: AbortSignal, // Add optional signal
  ): Promise<ScrapeSummary>;

  /**
   * Cleanup resources used by this strategy (e.g., pipeline browser instances).
   * Should be called when the strategy is no longer needed.
   */
  cleanup?(): Promise<void>;
}

/**
 * Internal runtime options for configuring the scraping process.
 *
 * This is the comprehensive configuration object used by ScraperService, PipelineWorker,
 * and scraper strategies. It includes both:
 * - User-facing options (provided via tools like scrape_docs)
 * - System-managed options (set internally by PipelineManager)
 *
 * Note: User-facing tools should NOT expose all these options directly. Instead,
 * PipelineManager is responsible for translating user input into this complete
 * runtime configuration.
 */
export interface ScraperOptions {
  url: string;
  library: string;
  version: string;
  maxPages?: number;
  maxDepth?: number;
  /**
   * Defines the allowed crawling boundary relative to the starting URL
   * - 'subpages': Only crawl URLs on the same hostname and within the same starting path (default)
   * - 'hostname': Crawl any URL on the same exact hostname, regardless of path
   * - 'domain': Crawl any URL on the same top-level domain, including subdomains
   */
  scope?: "subpages" | "hostname" | "domain";
  /**
   * Controls whether HTTP redirects (3xx responses) should be followed
   * - When true: Redirects are followed automatically (default)
   * - When false: A RedirectError is thrown when a 3xx response is received
   */
  followRedirects?: boolean;
  maxConcurrency?: number;
  ignoreErrors?: boolean;
  /** Preserve URL hash fragments for hash-routed SPAs instead of treating them as anchors. */
  preserveHashes?: boolean;
  /** CSS selectors for elements to exclude during HTML processing */
  excludeSelectors?: string[];
  /**
   * Determines the HTML processing strategy.
   * - 'fetch': Use a simple DOM parser (faster, less JS support).
   * - 'playwright': Use a headless browser (slower, full JS support).
   * - 'auto': Automatically select the best strategy (currently defaults to 'playwright').
   * @default ScrapeMode.Auto
   */
  scrapeMode?: ScrapeMode;
  /** Optional AbortSignal for cancellation */
  signal?: AbortSignal;
  /**
   * Patterns for including URLs during scraping. If not set, all are included by default.
   */
  includePatterns?: string[];
  /**
   * Patterns for excluding URLs during scraping. Exclude takes precedence over include.
   */
  excludePatterns?: string[];
  /**
   * Respect per-directory `.gitignore` rules when crawling local directories.
   * The CLI, MCP tool and web UI turn it on for a new scrape. Unset means off,
   * so a library stored before the option existed keeps its pages on refresh.
   */
  respectGitignore?: boolean;
  /**
   * Custom HTTP headers to send with each HTTP request (e.g., for authentication).
   * Keys are header names, values are header values.
   */
  headers?: Record<string, string>;
  /**
   * Pre-populated queue of pages to visit.
   * When provided:
   * - Disables link discovery and crawling
   * - Processes only the provided URLs
   * - Uses provided metadata (pageId, etag) for optimization
   */
  initialQueue?: QueueItem[];
  /**
   * Indicates whether this is a refresh operation (re-indexing existing version).
   * When true:
   * - Skips initial removeAllDocuments call to preserve existing data
   * - Uses ETags for conditional requests
   * - Only updates changed/deleted pages
   * @default false
   */
  isRefresh?: boolean;
  /**
   * If true, clears existing documents for the library version before scraping.
   * If false, appends to the existing documents.
   * @default true
   */
  clean?: boolean;
}

/** Options that only steer a single run, never stored or resubmitted. */
type RunOnlyScraperOption = "signal" | "initialQueue" | "isRefresh";

/**
 * Drops the options that only steer a single run (its cancellation signal and
 * a refresh's queue and flag), leaving what reproduces the scrape: what the
 * store keeps, and what a retry resubmits.
 */
export function withoutRunOnlyOptions<T extends Partial<ScraperOptions>>(
  options: T,
): Omit<T, RunOnlyScraperOption> {
  const {
    signal: _signal,
    initialQueue: _initialQueue,
    isRefresh: _isRefresh,
    ...reproducible
  } = options;
  return reproducible;
}

/**
 * Result of scraping a single page.
 */
export interface ScrapeResult {
  /** The URL of the page that was scraped */
  url: string;
  /**
   * Where the content was actually retrieved from, when that differs from `url`.
   *
   * `url` is the page's identity; this is the location that served its bytes. They
   * diverge when a representation lives elsewhere — a published Markdown file
   * recorded under the page it represents. Undefined means the two coincide.
   */
  contentUrl?: string;
  /** Page title */
  title: string;
  /** Absolute favicon URL resolved from this page, when the pipeline found one. */
  faviconUrl?: string | null;
  /** Original MIME type of the fetched resource before pipeline processing */
  sourceContentType: string;
  /** MIME type of the stored content after pipeline processing */
  contentType: string;
  /** The final processed content, typically as a string (e.g., Markdown). Used primarily for debugging */
  textContent: string;
  /** Extracted links from the content. */
  links: string[];
  /** Any non-critical errors encountered during processing. */
  errors: Error[];
  /** Pre-split chunks from pipeline processing */
  chunks: Chunk[];
  /** ETag from HTTP response for caching */
  etag?: string | null;
  /** Last-Modified from HTTP response for caching */
  lastModified?: string | null;
  /**
   * True when this crawl already stored another representation of `url`.
   *
   * A page reachable as both `/guide.md` and `/guide` produces two results with
   * one identity, and the store keeps whichever representation is stronger. A
   * first write is not a competition and always lands, so a later crawl's
   * answer supersedes an earlier crawl's instead of being blocked by it.
   */
  isAdditionalRepresentation?: boolean;
}

/**
 * What happened to a single queued item once it was processed.
 *
 * Named explicitly rather than inferred from `result` being null, because a null
 * result cannot distinguish a page that is unchanged from one that is now empty:
 * a 304 says "keep what you have", an empty 200 says "here it is, and it is
 * empty". Those call for opposite handling.
 */
export enum PageOutcome {
  /** Content was produced and should be stored. The only outcome that indexes. */
  Stored = "stored",
  /** The resource was unchanged since the last fetch (304). Keep what is stored. */
  Unchanged = "unchanged",
  /** The resource is gone (404). During a refresh the stored page is deleted. */
  Absent = "absent",
  /** Fetched successfully but yielded no content. The page exists and is empty. */
  Empty = "empty",
  /**
   * The crawl's current options no longer admit this stored page — it now
   * matches an exclude pattern, say, or sits behind a file-access setting that
   * was turned off. Never fetched. During a refresh the stored page is deleted.
   */
  Excluded = "excluded",
  /** No pipeline can read this content type, so the body was never downloaded. */
  Skipped = "skipped",
  /** Processing failed and the error was ignored under `ignoreErrors`. */
  Failed = "failed",
}

/**
 * Progress information during scraping.
 *
 * Counter semantics are defined by the `scrape-progress-reporting` capability.
 * In short: `pagesScraped` counts work done, `pagesIndexed` counts what came of
 * it, and `totalPages` is what `pagesScraped` converges on.
 */
export interface ScraperProgressEvent {
  /**
   * Queued items that have been dequeued and reached an outcome, whatever that
   * outcome was. The numerator of the progress fraction. Every queued item
   * eventually advances this exactly once, so it converges on `totalPages`.
   */
  pagesScraped: number;
  /**
   * Items the job expects to process: URLs admitted to the queue, clamped at the
   * point the crawl will stop, which is `maxPages` plus the number of processed
   * items that produced no content.
   *
   * This is NOT the configured `maxPages` value.
   */
  totalPages: number;
  /**
   * Total number of URLs admitted to the crawl queue, unbounded by `maxPages`.
   * Exceeds `totalPages` only when the page limit clamps the crawl.
   */
  totalDiscovered: number;
  /**
   * Processed items that produced stored content — the number a user means by
   * "pages added". Bounded by `maxPages`. Not part of the progress fraction.
   */
  pagesIndexed: number;
  /** Current URL being processed */
  currentUrl: string;
  /** Current depth in the crawl tree */
  depth: number;
  /** Maximum depth allowed (from maxDepth option) */
  maxDepth: number;
  /** What happened to this item. Consumers branch on this, not on `result`. */
  outcome: PageOutcome;
  /** The processed content. Non-null only when `outcome` is `Stored`. */
  result: ScrapeResult | null;
  /**
   * Page identity for an `Empty` outcome, so the store can record that the page
   * exists and holds nothing. `etag` and `lastModified` are null when the
   * pipeline failed, which keeps the next refresh unconditional.
   */
  emptyPage?: {
    url: string;
    /** Where the content was retrieved from, when that differs from `url`. */
    contentUrl?: string;
    title: string;
    sourceContentType: string | null;
    contentType: string | null;
    etag: string | null;
    lastModified: string | null;
    pipelineFailed: boolean;
    /** See {@link ScrapeResult.isAdditionalRepresentation}. */
    isAdditionalRepresentation?: boolean;
  };
  /** Database page ID (for refresh operations or tracking) */
  pageId?: number;
  /**
   * Indicates the stored page is to be deleted: a 404 during refresh or a
   * broken link, a page the crawl's options no longer admit, or a container
   * that an older version stored as a page.
   */
  deleted?: boolean;
}
