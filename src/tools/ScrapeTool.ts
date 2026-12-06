import type { EnqueueScrapeOptions, IPipeline } from "../pipeline/trpc/interfaces";
import { ScrapeMode } from "../scraper/types";
import { normalizeVersionLabel } from "../store/types";
import type { AppConfig } from "../utils/config";
import { logger } from "../utils/logger";

export interface ScrapeToolOptions {
  library: string;
  version?: string | null; // Make version optional
  url: string;
  options?: {
    maxPages?: number;
    maxDepth?: number;
    /**
     * Defines the allowed crawling boundary relative to the starting URL
     * - 'subpages': Only crawl URLs on the same hostname and within the same starting path (default)
     * - 'hostname': Crawl any URL on the same hostname, regardless of path
     * - 'domain': Crawl any URL on the same top-level domain, including subdomains
     */
    scope?: "subpages" | "hostname" | "domain";
    /**
     * Controls whether HTTP redirects (3xx responses) should be followed
     * - When true: Redirects are followed automatically (default)
     * - When false: A RedirectError is thrown when a 3xx response is received
     */
    followRedirects?: boolean;
    maxConcurrency?: number; // Note: Concurrency is now set when PipelineManager is created
    ignoreErrors?: boolean;
    /**
     * Determines the HTML processing strategy.
     * - 'fetch': Use a simple DOM parser (faster, less JS support).
     * - 'playwright': Use a headless browser (slower, full JS support).
     * - 'auto': Automatically select the best strategy (currently defaults to 'playwright').
     * @default ScrapeMode.Auto
     */
    scrapeMode?: ScrapeMode;
    /**
     * Patterns for including URLs during scraping. If not set, all are included by default.
     * Regex patterns must be wrapped in slashes, e.g. /pattern/.
     */
    includePatterns?: string[];
    /**
     * Patterns for excluding URLs during scraping. Exclude takes precedence over include.
     * If not specified, default patterns exclude common files (CHANGELOG.md, LICENSE, etc.)
     * and folders (archive, deprecated, i18n locales, etc.); any value, even an empty
     * list, replaces them. Globs starting with `**\/` match only below the scraped URL.
     * Regex patterns must be wrapped in slashes, e.g. /pattern/.
     */
    excludePatterns?: string[];
    /**
     * Respect per-directory `.gitignore` rules when crawling local directories.
     * Defaults to true for a new `file://` scrape.
     */
    respectGitignore?: boolean;
    /** Preserve URL hash fragments for hash-routed SPA documentation sites. */
    preserveHashes?: boolean;
    /**
     * Custom HTTP headers to send with each request (e.g., for authentication).
     * Keys are header names, values are header values.
     */
    headers?: Record<string, string>;
    /**
     * If true, clears existing documents for the library version before scraping.
     * If false, appends to the existing documents.
     * @default true
     */
    clean?: boolean;
  };
  /** If false, returns jobId immediately without waiting. Defaults to true. */
  waitForCompletion?: boolean;
  /** Called with the job's id once it is enqueued, before any waiting. */
  onJobEnqueued?: (jobId: string) => void;
  /**
   * Rebuild the version when it already exists. Without it, scraping an
   * existing library version is rejected rather than clearing it.
   * @default false
   */
  replace?: boolean;
}

export interface ScrapeResult {
  /** Indicates the number of pages scraped if waitForCompletion was true and the job succeeded. May be 0 or inaccurate if job failed or waitForCompletion was false. */
  pagesScraped: number;
  /** Set when the job completed without storing searchable content, saying why. */
  warning?: string | null;
}

/** Return type for ScrapeTool.execute */
export type ScrapeExecuteResult = ScrapeResult | { jobId: string };

/**
 * Tool for enqueuing documentation scraping jobs via the pipeline.
 */
export class ScrapeTool {
  private pipeline: IPipeline;
  private readonly scraperConfig: AppConfig["scraper"];

  constructor(pipeline: IPipeline, config: AppConfig["scraper"]) {
    this.pipeline = pipeline;
    this.scraperConfig = config;
  }

  async execute(options: ScrapeToolOptions): Promise<ScrapeExecuteResult> {
    const {
      library,
      version,
      url,
      options: scraperOptions,
      waitForCompletion = true,
      replace = false,
      onJobEnqueued,
    } = options;

    // Store initialization and manager start should happen externally

    // Labels that are not semantic versions, such as "stable", are legitimate.
    const internalVersion = normalizeVersionLabel(version);

    // Use the injected pipeline instance
    const pipeline = this.pipeline;

    // Normalize pipeline version argument: use null for unversioned to be explicit cross-platform
    const enqueueVersion: string | null = internalVersion === "" ? null : internalVersion;

    // Only an explicit replace is passed on; otherwise the pipeline applies its
    // own default ("reject-version"), so that default lives in one place.
    const enqueue: EnqueueScrapeOptions = { onExisting: replace ? "replace" : undefined };

    // Enqueue the job using the injected pipeline
    const jobId = await pipeline.enqueueScrapeJob(
      library,
      enqueueVersion,
      {
        url: url,
        library: library,
        version: internalVersion,
        scope: scraperOptions?.scope ?? "subpages",
        followRedirects: scraperOptions?.followRedirects ?? true,
        maxPages: scraperOptions?.maxPages ?? this.scraperConfig.maxPages,
        maxDepth: scraperOptions?.maxDepth ?? this.scraperConfig.maxDepth,
        maxConcurrency:
          scraperOptions?.maxConcurrency ?? this.scraperConfig.maxConcurrency,
        ignoreErrors: scraperOptions?.ignoreErrors ?? true,
        scrapeMode: scraperOptions?.scrapeMode ?? ScrapeMode.Auto, // Pass scrapeMode enum
        includePatterns: scraperOptions?.includePatterns,
        excludePatterns: scraperOptions?.excludePatterns,
        // On for a new local scrape; it has no effect on other sources.
        respectGitignore: scraperOptions?.respectGitignore ?? url.startsWith("file://"),
        preserveHashes: scraperOptions?.preserveHashes,
        headers: scraperOptions?.headers, // <-- propagate headers
        clean: scraperOptions?.clean, // <-- propagate clean option
      },
      enqueue,
    );
    onJobEnqueued?.(jobId);

    // Conditionally wait for completion
    if (waitForCompletion) {
      try {
        await pipeline.waitForJobCompletion(jobId);
        // Fetch final job state to get status and potentially final page count
        const finalJob = await pipeline.getJob(jobId);
        const finalPagesScraped = finalJob?.progress?.pagesScraped ?? 0; // Get count from final job state
        logger.debug(
          `Job ${jobId} finished with status ${finalJob?.status}. Pages scraped: ${finalPagesScraped}`,
        );
        return {
          pagesScraped: finalPagesScraped,
          warning: finalJob?.warning ?? null,
        };
      } catch (error) {
        logger.error(`❌ Job ${jobId} failed or was cancelled: ${error}`);
        throw error; // Re-throw so the caller knows it failed
      }
      // No finally block needed to stop pipeline, as it's managed externally
    }

    // If not waiting, return the job ID immediately
    return { jobId };
  }
}
