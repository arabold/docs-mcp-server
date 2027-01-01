import path from "node:path";
import { pathToFileURL, URL } from "node:url";
import type { ProgressCallback } from "../../types";
import { fileUrlToPathLoose } from "../../utils/accessPolicy";
import type { AppConfig } from "../../utils/config";
import { CancellationError, ScraperError } from "../../utils/errors";
import { logger } from "../../utils/logger";
import { normalizeUrl, type UrlNormalizerOptions } from "../../utils/url";
import { FetchStatus } from "../fetcher/types";
import type { PipelineResult } from "../pipelines/types";
import {
  type LinkRejection,
  PageOutcome,
  type QueueItem,
  type ScrapeResult,
  type ScraperOptions,
  type ScraperProgressEvent,
  type ScraperStrategy,
  type ScrapeSummary,
} from "../types";
import { describeLinkRejection } from "../utils/linkRejection";
import { isLlmsTxtCompanionUrl, isLlmsTxtUrl } from "../utils/llmsTxtParser";
import { evaluateUrlPatterns } from "../utils/patternMatcher";
import { isInScope, patternRootDirectory } from "../utils/scope";

export interface BaseScraperStrategyOptions {
  urlNormalizerOptions?: UrlNormalizerOptions;
}

/**
 * Result of processing a single queue item.
 * - processed: The processed content (when available)
 * - links: Discovered links for crawling (may exist without content, e.g., directories)
 * - status: The fetch status (SUCCESS, NOT_MODIFIED, NOT_FOUND)
 */
export interface ProcessItemResult {
  /** The URL of the content */
  url: string;
  /** Where the content was retrieved from, when that differs from `url`. */
  contentUrl?: string;
  /** The title of the page or document, extracted during processing */
  title?: string | null;
  /** Original MIME type of the fetched resource, if known */
  sourceContentType?: string | null;
  /** MIME type of the stored content after pipeline processing, if known */
  contentType?: string | null;
  /** The ETag header value from the HTTP response, if available, used for caching and change detection. */
  etag?: string | null;
  /** The Last-Modified header value, if available, used for caching and change detection. */
  lastModified?: string | null;
  /** The pipeline-processed content, including title, text content, links, errors, and chunks. This may be null if the content was not successfully processed (e.g., 404 or 304). */
  content?: PipelineResult;
  /** Extracted links from the content. This may be an empty array if no links were found or if the content was not processed. */
  links?: string[];
  /** Fully formed queue items discovered outside normal link extraction. */
  queueItems?: QueueItem[];
  /** Internal-only allowlist roots to carry to discovered queue items. */
  internalAllowedFileRoots?: string[];
  /**
   * True when this item is a container rather than a page — a directory listing
   * or archive that yields links but is not itself indexable.
   *
   * Declared rather than inferred: a container must never be written to the
   * index as an empty page, and deducing that from a missing content type made
   * the rule depend on a field set for unrelated reasons.
   */
  isContainer?: boolean;
  /**
   * True when the pipeline raised errors while producing no content.
   *
   * Distinguishes "this page is empty" from "we failed to read this page", which
   * decides whether the response validator may be stored.
   */
  pipelineFailed?: boolean;
  /** Any non-critical errors encountered during processing. This may be an empty array if no errors were encountered or if the content was not processed. */
  status: FetchStatus;
}

class FailureThresholdExceededError extends ScraperError {}

/** Abort state shared by the items of one crawl. */
interface CrawlAbortState {
  /**
   * Set once the child-page failure rate trips or the progress callback
   * throws; running items stop on it.
   */
  abortError: Error | null;
}

export abstract class BaseScraperStrategy implements ScraperStrategy {
  private static readonly FAILURE_RATE_MIN_SAMPLE = 10;

  /**
   * Set of normalized URLs that have been marked for processing.
   *
   * IMPORTANT: URLs are added to this set BEFORE they are actually processed, not after.
   * This prevents the same URL from being queued multiple times when discovered from different sources.
   *
   * Usage flow:
   * 1. Initial queue setup: Root URL and initialQueue items are added to visited
   * 2. During processing: When a page returns links, each link is checked against visited
   * 3. In admitToQueue deduplication: Only links NOT in visited are added to the queue AND to visited
   *
   * This approach ensures:
   * - No URL is processed more than once
   * - No URL appears in the queue multiple times
   * - Efficient deduplication across concurrent processing
   */
  protected visited = new Set<string>();
  /**
   * Page identities this crawl has already stored, as the strategy reports
   * them — `canonicalizeStoredUrl`'s output, which is a normalized URL for web
   * crawls and the URL unchanged for `file://` and GitHub sources.
   *
   * `visited` cannot serve here: it holds URLs as they were queued, and a page's
   * identity is only known once the response arrives — `/guide.md` resolves to
   * `/guide`, which by then may already be sitting in the queue under its own
   * spelling. Both are dequeued and both are stored, so without this set one
   * page would be counted twice against the page limit and the crawl would stop
   * short of the pages the user asked for.
   */
  protected storedIdentities = new Set<string>();
  /** Items dequeued and given an outcome. Converges on {@link effectiveTotal}. */
  protected pageCount = 0;
  /** Processed items that produced stored content. Bounded by `maxPages`. */
  protected pagesIndexed = 0;
  protected totalDiscovered = 0; // URLs admitted to the queue (unlimited)
  /** URLs admitted to the queue, clamped at where the crawl will stop. */
  protected effectiveTotal = 0;
  protected canonicalBaseUrl?: URL; // Final URL after initial redirect (depth 0)
  /**
   * The start URL after a depth-0 redirect, path included, when a strategy
   * follows one. Patterns are measured from its directory; the scope keeps
   * the requested path in {@link canonicalBaseUrl}.
   */
  protected redirectedStartUrl?: URL;
  /**
   * The start page as this crawl resolved it: normalized URLs the requested
   * root was stored under, and a promise that settles once the root has been
   * processed. A start URL that redirects is stored under its target, which
   * the patterns must not judge either.
   */
  private startPage: { urls: Set<string>; settled: Promise<void> } = {
    urls: new Set(),
    settled: Promise.resolve(),
  };
  protected completedChildPageAttempts = 0;
  protected failedChildPages = 0;
  /** Rejected links during the current crawl, keyed by their described reason. */
  private linkRejections = new Map<string, { rejection: LinkRejection; count: number }>();

  /**
   * The point at which the crawl stops, expressed in processed items.
   *
   * `maxPages` bounds indexed pages, so reaching it takes `maxPages` successes
   * plus however many items produced nothing along the way. Clamping the
   * denominator flat at `maxPages` would put it below the numerator; this keeps
   * the two able to meet.
   *
   * @param options Scraper options supplying the effective page limit.
   * @returns The processed-item budget.
   */
  private processingBudget(options: ScraperOptions): number {
    const maxPages = options.maxPages ?? this.config.scraper.maxPages;
    // Items that produced nothing push the stopping point further out. Derived
    // rather than stored: every processed item is either indexed or it is not.
    return maxPages + (this.pageCount - this.pagesIndexed);
  }

  /**
   * Raises the denominator to match a budget that just grew.
   *
   * Called when an item produces no content, which pushes the stopping point one
   * item further out. Never lowers it: the queue may already hold more.
   *
   * @param options Scraper options supplying the effective page limit.
   */
  protected retuneEffectiveTotal(options: ScraperOptions): void {
    const capped = Math.min(this.totalDiscovered, this.processingBudget(options));
    if (capped > this.effectiveTotal) {
      this.effectiveTotal = capped;
    }
  }

  protected options: BaseScraperStrategyOptions;
  protected config: AppConfig;

  constructor(config: AppConfig, options: BaseScraperStrategyOptions = {}) {
    this.config = config;
    this.options = options;
  }

  /**
   * Resolves the URL a page is recorded under.
   *
   * The base implementation records the URL exactly as it resolved. Trimming a
   * trailing slash or an index file is an HTTP convention — it rests on a server
   * returning the same bytes either way — and that is false for the URL spaces
   * other strategies work in: `file:///docs/index.html` and a GitHub blob path
   * both name a file, and the trimmed form addresses nothing. Strategies whose
   * URLs follow web conventions override this.
   *
   * @param url The URL the content resolved to.
   * @param _scrapeOptions Options, used by overrides.
   * @returns The URL to record the page under.
   */
  protected canonicalizeStoredUrl(url: string, _scrapeOptions: ScraperOptions): string {
    return url;
  }

  protected getUrlNormalizerOptions(scrapeOptions: ScraperOptions): UrlNormalizerOptions {
    // On a hash-routed site the fragment names the route, so it is kept. The
    // path in front of a fragment is then part of that route's spelling and is
    // left alone too, but `normalizeUrl` decides that per URL: disabling the
    // path rewrites for the whole crawl would leave `/docs` and `/docs/` as two
    // pages on the very sites this option is for.
    return {
      ...this.options.urlNormalizerOptions,
      removeHash: scrapeOptions.preserveHashes
        ? false
        : (this.options.urlNormalizerOptions?.removeHash ?? true),
    };
  }

  /**
   * Returns the URL that `scope` is measured from: the root after any redirect
   * on its first fetch, or else the URL the scrape started from.
   *
   * @param options Scraper options naming the URL the scrape started from.
   * @returns The scope base URL.
   */
  protected getScopeBaseUrl(options: ScraperOptions): URL {
    return this.canonicalBaseUrl ?? new URL(options.url);
  }

  /**
   * Applies the checks that depend on where the crawl started: the llms.txt
   * rule and the scope. Patterns are left to {@link getExclusion}, so every
   * link is judged by them in one place.
   *
   * `internalAllowedFileRoots` opts a queue item out of the protocol-strict
   * scope check: when a web URL has been accepted as an archive root and the
   * archive expands into `file://` members, those members are continuations of
   * the same accepted scrape and should not be rejected because they crossed
   * from `https:` to `file:`. The bypass is intentionally narrow — the
   * `file://` target must resolve inside one of the internal roots — so
   * arbitrary links injected into archive content cannot escape the archive
   * sandbox via this path. Downstream `resolveFileAccess` enforces the same
   * rule, but rejecting early here keeps unrelated `file://` URLs out of the
   * crawl queue entirely.
   *
   * @param url The discovered URL.
   * @param options Scraper options for this crawl.
   * @param context Internal allowlist roots the item carries.
   * @returns Why the URL is rejected, or null when it passes.
   */
  protected getScopeRejection(
    url: string,
    options: ScraperOptions,
    context: { internalAllowedFileRoots?: string[] } = {},
  ): LinkRejection | null {
    // llms.txt is an index, read by the probe for its links. Its companions
    // (llms-full.txt, llms-small.txt, ...) are the site's docs joined into one
    // document, so the crawl already reaches that content under each page's
    // own URL. The start URL is not checked here, so a companion the user asks
    // for is still indexed.
    if (isLlmsTxtUrl(url) || isLlmsTxtCompanionUrl(url)) {
      return { check: "llms-companion" };
    }

    if (findContainingFileRoot(url, context.internalAllowedFileRoots) !== undefined) {
      return null;
    }

    const scope = options.scope ?? "subpages";
    try {
      const base = this.getScopeBaseUrl(options);
      const target = new URL(url);
      return isInScope(base, target, scope) ? null : { check: "scope", scope };
    } catch {
      return { check: "scope", scope };
    }
  }

  /**
   * Admission hook: decides whether the crawl's current options shut `url` out.
   *
   * Runs at enqueue, on every discovered link that passed
   * {@link getScopeRejection}, and at dequeue on refresh items — stored pages,
   * which carry a `pageId` and reach the queue without passing any filter. A
   * stored page that is excluded is not fetched: it is reported as
   * {@link PageOutcome.Excluded} and the store deletes it. Without this, a page
   * that a crawl would no longer admit stays in the index after the options
   * change, and strategies that want it gone have to pretend it answered 404.
   *
   * This is the only place the include and exclude patterns are applied. The
   * base implementation matches them against the URL, measuring match-anywhere
   * exclude globs from the scrape root. Scope is deliberately left to
   * {@link getScopeRejection}: it is measured from the root after its
   * redirects, which a refresh only learns once the root has been fetched, so
   * judging stored pages by it could delete pages that are in scope. Overrides
   * add the filters a strategy applies while discovering pages, or judge a URL
   * by another path, and call `super` or `evaluateUrlPatterns`.
   *
   * The URL the user asked for is never judged by this hook, during a scrape
   * or a refresh, matching a scrape where the start URL is always processed.
   *
   * @param url The URL to judge.
   * @param options Scraper options for this crawl.
   * @param context Internal allowlist roots the item carries. An archive
   *   member below one is measured from that root rather than the scrape root.
   * @returns Why the crawl must not admit the URL, or null when it may.
   */
  protected async getExclusion(
    url: string,
    options: ScraperOptions,
    context: { internalAllowedFileRoots?: string[] },
  ): Promise<LinkRejection | null> {
    return evaluateUrlPatterns(url, {
      includePatterns: options.includePatterns,
      excludePatterns: options.excludePatterns,
      rootDirectory: this.getPatternRootDirectory(url, options, context),
    });
  }

  /**
   * Returns the directory match-anywhere exclude globs are measured from for
   * `url`: the internal root holding it, for an archive member, or else the
   * directory of the start URL after any depth-0 redirect.
   *
   * @param url The URL to judge.
   * @param options Scraper options for this crawl.
   * @param context Internal allowlist roots the item carries.
   * @returns An absolute path ending in `/`.
   */
  protected getPatternRootDirectory(
    url: string,
    options: ScraperOptions,
    context: { internalAllowedFileRoots?: string[] },
  ): string {
    const archiveRoot = findContainingFileRoot(url, context.internalAllowedFileRoots);
    return archiveRoot
      ? pathToFileURL(`${archiveRoot}/`).pathname
      : patternRootDirectory(this.redirectedStartUrl ?? this.getScopeBaseUrl(options));
  }

  /**
   * Decides whether a discovered link joins the queue, applying the scope
   * checks and then {@link getExclusion}. A rejected link is logged with its
   * reason and counted for the scrape summary.
   *
   * @param url The discovered URL.
   * @param options Scraper options for this crawl.
   * @param context Internal allowlist roots the item carries.
   * @returns True when the link may be queued.
   */
  protected async admitLink(
    url: string,
    options: ScraperOptions,
    context: { internalAllowedFileRoots?: string[] } = {},
  ): Promise<boolean> {
    const rejection =
      this.getScopeRejection(url, options, context) ??
      (await this.getExclusion(url, options, context));
    if (!rejection) {
      return true;
    }
    this.recordRejection(rejection, `Skipping link`, url);
    return false;
  }

  /** Logs a rejection at debug level and counts it for the scrape summary. */
  private recordRejection(rejection: LinkRejection, action: string, url: string): void {
    const reason = describeLinkRejection(rejection);
    const tally = this.linkRejections.get(reason);
    if (tally) {
      tally.count++;
    } else {
      this.linkRejections.set(reason, { rejection, count: 1 });
    }
    logger.debug(`${action} ${reason}: ${url}`);
  }

  /**
   * Decides whether a page stored under `urls` is one the options do not admit.
   *
   * A stored page has two URLs when its content came from a representation:
   * the one it is fetched from (`/guide/index.html.md`) and the identity it is
   * recorded under (`/guide`). The crawl may have admitted it by either, so the
   * page is excluded only when the options admit neither. The start page is
   * never excluded, under the URL the scrape started from or wherever that URL
   * redirected; the latter is only known once the root has been processed, so
   * a page about to be excluded waits for it.
   *
   * A refresh asks this of every stored page before fetching it, and a crawl
   * asks it of every page stored under another URL than the one it queued, so
   * a scrape and a refresh store the same pages.
   *
   * @param urls The URLs the page is stored under.
   * @param item The queue item the page came from.
   * @param options Scraper options for this crawl.
   * @returns True when the page is not to be stored, or is to be deleted.
   */
  private async isStoredPageExcluded(
    urls: string[],
    item: QueueItem,
    options: ScraperOptions,
    { checkScope = false }: { checkScope?: boolean } = {},
  ): Promise<boolean> {
    if (urls.some((url) => this.isRequestedRoot({ ...item, url }, options))) {
      return false;
    }
    const context = { internalAllowedFileRoots: item.internalAllowedFileRoots };
    // The rejection of the last URL, or null as soon as one is admitted.
    const judge = async (): Promise<LinkRejection | null> => {
      let rejection: LinkRejection | null = null;
      for (const url of urls) {
        let scopeRejection = checkScope
          ? this.getScopeRejection(url, options, context)
          : null;
        if (scopeRejection?.check === "scope" && this.redirectedStartUrl !== undefined) {
          try {
            if (
              isInScope(
                this.redirectedStartUrl,
                new URL(url),
                options.scope ?? "subpages",
              )
            ) {
              scopeRejection = null;
            }
          } catch {
            // Keep the scope rejection for unparseable URLs
          }
        }
        rejection = scopeRejection ?? (await this.getExclusion(url, options, context));
        if (!rejection) {
          return null;
        }
      }
      return rejection;
    };
    if (!(await judge())) {
      return false;
    }
    // Only a page about to be excluded waits for the root, so pages the
    // options admit are fetched alongside it as before. The root's redirect
    // may move the directory patterns are measured from, so judge again.
    await this.startPage.settled;
    const normalizerOptions = this.getUrlNormalizerOptions(options);
    if (
      urls.some((url) => this.startPage.urls.has(normalizeUrl(url, normalizerOptions)))
    ) {
      return false;
    }
    const rejection = await judge();
    if (!rejection) {
      return false;
    }
    this.recordRejection(rejection, "Excluding stored page", urls[0]);
    return true;
  }

  /**
   * Process a single item from the queue.
   *
   * @returns Processed content, links, and metadata
   */
  protected abstract processItem(
    item: QueueItem,
    options: ScraperOptions,
    signal?: AbortSignal,
  ): Promise<ProcessItemResult>;

  private shouldCountTowardFailureThreshold(
    item: QueueItem,
    options: ScraperOptions,
    result?: ProcessItemResult,
  ): boolean {
    // An llms.txt index is a discovery hint, not a list of pages the user asked
    // for. Its dead entries must not push the scrape past the failure threshold
    // — that would abort the scrape by the back door, which is exactly what
    // treating those 404s as non-fatal is meant to prevent.
    if (item.fromLlmsTxt) {
      return false;
    }
    return !this.isRequestedRoot(item, options) && !this.isRefreshDeletion(item, result);
  }

  /**
   * True only for the URL the user actually requested.
   *
   * Identified by URL rather than `depth === 0`: llms.txt seeds are queued at
   * depth 0 so their own links get a fresh depth budget, and a refresh rebuilds
   * its queue from stored pages that carry neither the seed marker nor a
   * meaningful root depth.
   */
  protected isRequestedRoot(item: QueueItem, options: ScraperOptions): boolean {
    const normalizerOptions = this.getUrlNormalizerOptions(options);
    return (
      normalizeUrl(item.url, normalizerOptions) ===
      normalizeUrl(options.url, normalizerOptions)
    );
  }

  private isRefreshDeletion(item: QueueItem, result?: ProcessItemResult): boolean {
    return item.pageId !== undefined && result?.status === FetchStatus.NOT_FOUND;
  }

  private recordChildPageCompletion(
    item: QueueItem,
    options: ScraperOptions,
    result?: ProcessItemResult,
  ): void {
    if (!this.shouldCountTowardFailureThreshold(item, options, result)) {
      return;
    }

    this.completedChildPageAttempts++;
  }

  private recordChildPageFailure(item: QueueItem, options: ScraperOptions): void {
    if (!this.shouldCountTowardFailureThreshold(item, options)) {
      return;
    }

    this.completedChildPageAttempts++;
    this.failedChildPages++;
  }

  private ensureFailureRateWithinThreshold(): void {
    if (
      this.completedChildPageAttempts < BaseScraperStrategy.FAILURE_RATE_MIN_SAMPLE ||
      this.completedChildPageAttempts === 0
    ) {
      return;
    }

    const failureRate = this.failedChildPages / this.completedChildPageAttempts;
    const threshold = this.config.scraper.abortOnFailureRate;

    if (failureRate > threshold) {
      throw new FailureThresholdExceededError(
        `Scrape aborted after ${this.failedChildPages}/${this.completedChildPageAttempts} child pages failed (${failureRate.toFixed(2)} > ${threshold.toFixed(2)})`,
        false,
      );
    }
  }

  /**
   * Processes one dequeued item to its outcome and returns the queue items it
   * offers.
   *
   * The offered items have passed every discovered-link filter but are not yet
   * deduplicated: admission belongs to {@link admitToQueue}, which the crawl loop
   * calls in dequeue order so the queue stays breadth-first however the
   * concurrent items finish.
   *
   * @param item The dequeued item.
   * @param baseUrl Base for resolving links when the item has no final URL.
   * @param options Scraper options for this crawl.
   * @param progressCallback Receives the item's outcome.
   * @param crawl Abort state shared by every item of this crawl.
   * @param signal Cancels the crawl.
   * @returns The queue items discovered by this item.
   */
  protected async processQueueItem(
    item: QueueItem,
    baseUrl: URL,
    options: ScraperOptions,
    progressCallback: ProgressCallback<ScraperProgressEvent>,
    crawl: CrawlAbortState,
    signal?: AbortSignal,
  ): Promise<QueueItem[]> {
    const ensureFailureRateWithinThreshold = (): void => {
      try {
        this.ensureFailureRateWithinThreshold();
      } catch (error) {
        if (error instanceof FailureThresholdExceededError) {
          crawl.abortError ??= error;
        }
        throw error;
      }
    };

    // Items still running when the failure threshold trips stop at their next
    // checkpoint instead of reporting outcomes for a crawl that has ended.
    const throwIfCrawlAborted = (): void => {
      if (crawl.abortError) {
        throw crawl.abortError;
      }
      if (signal?.aborted) {
        throw new CancellationError("Scraping cancelled while processing");
      }
    };

    // Check signal before processing the item
    throwIfCrawlAborted();
    // Resolved for the progress log and the enqueue-time depth filter below.
    // Items are no longer dropped here: every queued item reaches an outcome,
    // which is what lets the processed count converge on the queued total.
    const maxDepth = options.maxDepth ?? this.config.scraper.maxDepth;

    // Every dequeued item reaches exactly one outcome and advances the
    // processed count once, which is what makes it converge on the queued
    // total. Only `Stored` additionally advances the indexed count.
    //
    // Declared outside the try so the failure path reports through it too:
    // the counter protocol has one implementation, not two.
    const report = async (
      outcome: PageOutcome,
      extra: Partial<
        Pick<ScraperProgressEvent, "currentUrl" | "result" | "emptyPage" | "deleted">
      > = {},
    ): Promise<void> => {
      const pagesScraped = ++this.pageCount;

      // Two routes can reach one document — an llms.txt `.md` entry and the
      // crawled HTML page — and both are sent to the store, which decides
      // which representation to keep. Only the first of them is a new page:
      // counting the second would let one document consume two units of the
      // page budget and leave the crawl short of what the user asked for.
      const identity = extra.result?.url ?? extra.emptyPage?.url;
      const alreadyStored = identity !== undefined && this.storedIdentities.has(identity);
      const isNewPage = outcome === PageOutcome.Stored && !alreadyStored;
      if (isNewPage) {
        if (identity !== undefined) this.storedIdentities.add(identity);
        this.pagesIndexed++;
      } else {
        this.retuneEffectiveTotal(options);
      }

      logger.info(
        `🌐 Scraping page ${pagesScraped}/${this.effectiveTotal} (depth ${item.depth}/${maxDepth}): ${item.url}`,
      );

      try {
        await progressCallback({
          pagesScraped,
          totalPages: this.effectiveTotal,
          totalDiscovered: this.totalDiscovered,
          pagesIndexed: this.pagesIndexed,
          currentUrl: item.url,
          depth: item.depth,
          maxDepth,
          outcome,
          result: null,
          pageId: item.pageId,
          ...extra,
          // Told to the store rather than derived there: only the crawl knows
          // whether it has already stored this identity during this run, and
          // that is what separates "a competing representation" from "the new
          // state of the page", which are resolved in opposite directions.
          ...(extra.result
            ? { result: { ...extra.result, isAdditionalRepresentation: alreadyStored } }
            : {}),
          ...(extra.emptyPage
            ? {
                emptyPage: {
                  ...extra.emptyPage,
                  isAdditionalRepresentation: alreadyStored,
                },
              }
            : {}),
        });
      } catch (error) {
        // The consumer reports a page it cannot store and carries on, so an
        // error that reaches here means the job cannot go on. Recording it ends
        // the crawl; the catch below would otherwise count it as one failed
        // page and, under `ignoreErrors`, crawl on.
        crawl.abortError ??= error instanceof Error ? error : new Error(String(error));
        throw error;
      }
    };

    try {
      // A stored page reaches the queue without passing any filter, so it is
      // judged here, against the options of this run, before anything is
      // fetched. One the run would not admit is deleted from the index.
      if (
        item.pageId !== undefined &&
        (await this.isStoredPageExcluded(
          [item.url, ...(item.identityUrl ? [item.identityUrl] : [])],
          item,
          options,
        ))
      ) {
        throwIfCrawlAborted();
        logger.debug(`Page excluded by the scrape options: ${item.url}`);
        await report(PageOutcome.Excluded, { deleted: true });
        return [];
      }

      // Pass signal to processItem
      const result = await this.processItem(item, options, signal);
      throwIfCrawlAborted();

      if (result.status === FetchStatus.NOT_MODIFIED) {
        // File/page hasn't changed, skip processing but count as processed
        logger.debug(`Page unchanged (304): ${item.url}`);
        await report(PageOutcome.Unchanged);
        this.recordChildPageCompletion(item, options, result);
        ensureFailureRateWithinThreshold();
        throwIfCrawlAborted();
        return result.queueItems ?? [];
      }

      if (result.status === FetchStatus.NOT_FOUND) {
        // A 404 at a representation is not a statement about the page. A
        // refresh asks the location the content came from, which for a
        // published Markdown file is not the page's own URL; a site that
        // withdraws those files still serves the pages they described.
        // Ask the identity before concluding anything, and send no stored
        // validator with it — that one was issued by the resource that is
        // now gone. If the identity 404s too, this item carries no further
        // fallback and the page is deleted then.
        const identityFallback: QueueItem[] =
          item.identityUrl !== undefined && item.identityUrl !== item.url
            ? // Spread so the item keeps whatever else governs how it is
              // fetched and scoped; only the address and the validator
              // change. `etag` is dropped because it was issued by the
              // resource that just answered 404, and `identityUrl` because
              // this IS the identity — a second 404 here is the page.
              [{ ...item, url: item.identityUrl, etag: null, identityUrl: undefined }]
            : [];
        // Deliberately not named `isRefreshDeletion`: the method of that
        // name answers "is this a refresh 404?" and is still consulted by
        // `shouldCountTowardFailureThreshold`, which must keep ignoring
        // these. This narrower question is whether the page is actually
        // removed, which a pending fallback defers.
        const deletesStoredPage =
          this.isRefreshDeletion(item, result) && identityFallback.length === 0;
        const fallbackQueueItems = [...(result.queueItems ?? []), ...identityFallback];
        const hasNewFallbackQueueItem = fallbackQueueItems.some(
          (queueItem) =>
            !this.visited.has(
              normalizeUrl(queueItem.url, this.getUrlNormalizerOptions(options)),
            ),
        );

        // Only the user's actual requested root should be fatal on 404 — an
        // llms.txt-seeded depth-0 item is just one of several discovery seeds
        // and a dead entry there shouldn't abort a scrape whose real root URL
        // resolved fine (see llmstxt-discovery spec: llms.txt link failures
        // are not supposed to fail the overall scrape).
        if (
          this.isRequestedRoot(item, options) &&
          !deletesStoredPage &&
          !hasNewFallbackQueueItem
        ) {
          throw new ScraperError(`Root page not found: ${item.url}`, false);
        }

        if (!deletesStoredPage) {
          this.recordChildPageFailure(item, options);
          ensureFailureRateWithinThreshold();
        }

        throwIfCrawlAborted();

        // File/page was deleted, count as processed
        logger.debug(`Page deleted (404): ${item.url}`);
        await report(PageOutcome.Absent, deletesStoredPage ? { deleted: true } : {});
        return fallbackQueueItems;
      }

      if (result.status === FetchStatus.SKIPPED) {
        // The resource was fetched but nothing can read its content type, so
        // the body was abandoned at the headers. This is neither a success nor
        // a failure: no page is stored, and the child-page failure rate is left
        // untouched so an asset-heavy site cannot trip abortOnFailureRate.
        // Only the user's actual requested root is fatal, matching the 404
        // branch above. An llms.txt seed is one of several discovery seeds,
        // and a refresh replays stored pages at their stored depth — neither
        // should abort a scrape whose real root resolved fine.
        if (item.depth === 0 && !item.fromLlmsTxt && item.pageId === undefined) {
          // Name the type: the user picked this URL, and "some content type"
          // does not tell them whether they mistyped it or asked for a format
          // this server cannot read.
          const contentType = result.sourceContentType ?? "unknown content type";
          throw new ScraperError(
            `Cannot process ${contentType} at ${item.url}: no pipeline can read it`,
            false,
          );
        }
        logger.debug(`Skipped (unprocessable content): ${item.url}`);
        await report(PageOutcome.Skipped);
        return result.queueItems ?? [];
      }

      if (result.status !== FetchStatus.SUCCESS) {
        // Unreachable while FetchStatus has only the four handled members, but
        // reporting here keeps "every dequeued item reaches exactly one
        // outcome" true by construction rather than by enumeration.
        logger.error(`❌ Unknown fetch status: ${result.status}`);
        await report(PageOutcome.Failed);
        return [];
      }

      // Handle successful processing - report result with content
      // Use the final URL from the result (which may differ due to redirects)
      //
      // Canonicalised so that spellings differing only by a trailing slash or
      // a fragment resolve to one page. Two routes to the same document —
      // `/config/` from a crawl and `/config.md` from an llms.txt index —
      // otherwise land as separate rows and split a page in two.
      const finalUrl = this.canonicalizeStoredUrl(result.url || item.url, options);

      // Register the resolved identity so the other route to this page is
      // recognised as already seen. The identity is only known after the
      // response, which is why it cannot be settled when the URL is queued.
      this.visited.add(normalizeUrl(finalUrl, this.getUrlNormalizerOptions(options)));
      if (this.isRequestedRoot(item, options)) {
        this.startPage.urls.add(
          normalizeUrl(finalUrl, this.getUrlNormalizerOptions(options)),
        );
      }

      // The patterns judged the URL that was queued, but a redirect stores the
      // page under another one. Judged here by the same rule a refresh applies
      // to stored pages, so the next refresh does not delete what this run
      // stores. A page that keeps the queued URL among its own, as the URL its
      // bytes came from, passes unchanged. The comparison is exact: patterns
      // can tell `/docs/` from `/docs` even where normalization cannot.
      const contentUrl =
        result.contentUrl ??
        (result.url && result.url !== finalUrl ? result.url : undefined);
      const storedUrls = [contentUrl ?? finalUrl, finalUrl];
      // The root is the start page wherever it lands, and judging it here
      // would also wait on its own settling.
      if (
        !this.isRequestedRoot(item, options) &&
        !storedUrls.includes(item.url) &&
        (await this.isStoredPageExcluded(storedUrls, item, options, { checkScope: true }))
      ) {
        throwIfCrawlAborted();
        logger.debug(`Redirect target excluded by the scrape options: ${finalUrl}`);
        await report(
          PageOutcome.Excluded,
          item.pageId !== undefined
            ? { currentUrl: finalUrl, deleted: true }
            : { currentUrl: finalUrl },
        );
        return [];
      }

      // A result with nothing to index is not a stored page. `WebScraperStrategy`
      // already gates on text, but the local-file and GitHub processors pass
      // their pipeline result through unconditionally, so an empty file would
      // otherwise report Stored, inflate the indexed count and consume the
      // page budget for a document the store then drops for having no chunks.
      // Text alone is not enough either: a document holding only an empty
      // front matter block or an HTML comment has text but splits into no
      // chunks, and the store would skip it and keep the page's old chunks in
      // the index.
      const producedContent =
        !!result.content?.textContent?.trim() && (result.content.chunks?.length ?? 0) > 0;
      if (result.content && producedContent) {
        await report(PageOutcome.Stored, {
          currentUrl: finalUrl,
          result: {
            url: finalUrl,
            // Canonicalisation can move the identity too (`/docs/` to
            // `/docs`), and then the bytes came from somewhere the identity
            // no longer names. Record whichever URL actually served them.
            contentUrl:
              result.contentUrl ??
              (result.url && result.url !== finalUrl ? result.url : undefined),
            title: result.content.title?.trim() || result.title?.trim() || "",
            faviconUrl: result.content.faviconUrl,
            sourceContentType: result.sourceContentType || result.contentType || "",
            contentType: result.contentType || "",
            textContent: result.content.textContent || "",
            links: result.content.links || [],
            errors: result.content.errors || [],
            chunks: result.content.chunks || [],
            etag: result.etag || null,
            lastModified: result.lastModified || null,
          } satisfies ScrapeResult,
        });
        throwIfCrawlAborted();
      } else {
        // Fetched successfully but produced nothing to store: a directory
        // listing, or a page whose pipeline produced no chunks. Either way the
        // item was processed, so it is reported rather than advancing the
        // counter silently.
        // A container that yields links — a directory listing, an archive — is
        // processed and produces nothing, but it is not a page and must not be
        // recorded as one.
        const wasPage = result.isContainer !== true;
        // A result that reached here with content (text but no chunks, or a
        // processor that passes every result through) failed if its pipeline
        // recorded errors: the same rule `WebScraperStrategy` applies to a
        // result without text.
        const pipelineFailed =
          result.pipelineFailed === true || (result.content?.errors?.length ?? 0) > 0;
        await report(PageOutcome.Empty, {
          currentUrl: finalUrl,
          // A stored row for a container was written by a version that kept
          // containers as pages, so a refresh deletes it.
          ...(!wasPage && item.pageId !== undefined ? { deleted: true } : {}),
          emptyPage: !wasPage
            ? undefined
            : {
                url: finalUrl,
                // An empty page still has a retrieval location: `/guide` can
                // be empty and have been read from `/guide.md`. Dropping it
                // would send the next refresh to the identity carrying a
                // validator the identity never issued.
                contentUrl:
                  result.contentUrl ??
                  (result.url && result.url !== finalUrl ? result.url : undefined),
                title: result.title?.trim() || "",
                sourceContentType: result.sourceContentType ?? null,
                contentType: result.contentType ?? null,
                // Withheld when the pipeline errored: storing the validator against
                // a failure we do not understand would make the next refresh answer
                // 304 and never retry, turning a transient fault permanent.
                etag: pipelineFailed ? null : (result.etag ?? null),
                lastModified: pipelineFailed ? null : (result.lastModified ?? null),
                pipelineFailed,
              },
        });
        throwIfCrawlAborted();
      }

      // Extract discovered links - use the final URL as the base for resolving relative links
      const nextItems = result.links || [];
      const linkBaseUrl = finalUrl ? new URL(finalUrl) : baseUrl;
      const internalAllowedFileRoots =
        result.internalAllowedFileRoots ?? item.internalAllowedFileRoots;

      this.recordChildPageCompletion(item, options, result);
      ensureFailureRateWithinThreshold();
      throwIfCrawlAborted();

      // Depth is invariant across these links, so reject the whole set at
      // once rather than parsing each URL and discarding it.
      //
      // Rejecting here rather than at dequeue is what keeps the progress
      // denominator honest, and the rejection deliberately does NOT add the
      // URL to `visited`. The queue is breadth-first in a normal crawl, so a
      // URL is first offered at its minimum reachable depth and this cannot
      // lose anything — but refresh mode builds its initial queue in database
      // order, which is not sorted by depth, so the same URL can legitimately
      // be offered again at a shallower depth later. Consuming a dedup slot
      // here would discard it.
      const childDepth = item.depth + 1;
      const context = { internalAllowedFileRoots };
      const linkCandidates = await Promise.all(
        (childDepth > maxDepth ? [] : nextItems).map(async (value) => {
          let targetUrl: URL;
          try {
            targetUrl = new URL(value, linkBaseUrl);
          } catch (_error) {
            // Invalid URL or path
            logger.warn(`❌ Invalid URL: ${value}`);
            return null;
          }
          if (!(await this.admitLink(targetUrl.href, options, context))) {
            return null;
          }
          return {
            url: targetUrl.href,
            depth: childDepth,
            ...(internalAllowedFileRoots ? { internalAllowedFileRoots } : {}),
          } satisfies QueueItem;
        }),
      );
      const linkQueueItems = linkCandidates.filter(
        (candidate): candidate is QueueItem => candidate !== null,
      );
      throwIfCrawlAborted();

      return [...(result.queueItems ?? []), ...linkQueueItems];
    } catch (error) {
      if (
        error instanceof FailureThresholdExceededError ||
        error instanceof CancellationError
      ) {
        throw error;
      }

      // Never ignore errors for the root URL (depth 0) - if it fails, the job should fail
      // There's no point in "successfully" completing with 0 documents
      if (this.isRequestedRoot(item, options)) {
        throw error;
      }

      if (crawl.abortError) {
        throw crawl.abortError;
      }

      this.recordChildPageFailure(item, options);
      ensureFailureRateWithinThreshold();

      if (options.ignoreErrors) {
        logger.error(`❌ Failed to process ${item.url}: ${error}`);
        await report(PageOutcome.Failed);
        return [];
      }
      throw error;
    }
  }

  /**
   * Admits the offered items not yet seen and advances the queue totals.
   *
   * @param offered Items offered by one processed item, in discovery order.
   * @param options Scraper options supplying the effective page limit.
   * @returns The items admitted to the queue.
   */
  private admitToQueue(offered: QueueItem[], options: ScraperOptions): QueueItem[] {
    const admitted: QueueItem[] = [];

    for (const item of offered) {
      const normalizedUrl = normalizeUrl(item.url, this.getUrlNormalizerOptions(options));
      if (!this.visited.has(normalizedUrl)) {
        this.visited.add(normalizedUrl);
        admitted.push(item);

        // Always increment the unlimited counter
        this.totalDiscovered++;

        // Clamp at the processed-item budget, not flat at maxPages, so the
        // denominator stays reachable when items produce no content.
        if (this.effectiveTotal < this.processingBudget(options)) {
          this.effectiveTotal++;
        }
      }
    }

    return admitted;
  }

  async scrape(
    options: ScraperOptions,
    progressCallback: ProgressCallback<ScraperProgressEvent>,
    signal?: AbortSignal, // Add signal
  ): Promise<ScrapeSummary> {
    this.visited.clear();
    this.linkRejections = new Map();
    this.storedIdentities.clear();
    this.pageCount = 0;
    this.pagesIndexed = 0;
    this.completedChildPageAttempts = 0;
    this.failedChildPages = 0;

    // Check if this is a refresh operation with pre-populated queue
    const initialQueue = options.initialQueue || [];
    const isRefreshMode = initialQueue.length > 0;

    // Set up base URL and queue
    this.canonicalBaseUrl = new URL(options.url);
    this.redirectedStartUrl = undefined;
    let baseUrl = this.canonicalBaseUrl;

    // Initialize queue: Start with root URL or use items from initialQueue (refresh mode)
    // The root URL is always processed (depth 0), but if it's in initialQueue, use that
    // version to preserve etag/pageId for conditional fetching
    const queue: QueueItem[] = [];
    const normalizedRootUrl = normalizeUrl(
      options.url,
      this.getUrlNormalizerOptions(options),
    );

    if (isRefreshMode) {
      logger.debug(
        `Starting refresh mode with ${initialQueue.length} pre-populated pages`,
      );

      // Add all items from initialQueue, using visited set to deduplicate.
      // Bypass roots are dropped: the scraper sets them only on items it
      // creates itself, and a starting item may come from a caller.
      for (const { internalAllowedFileRoots: _callerRoots, ...item } of initialQueue) {
        const normalizedUrl = normalizeUrl(
          item.url,
          this.getUrlNormalizerOptions(options),
        );
        if (!this.visited.has(normalizedUrl)) {
          this.visited.add(normalizedUrl);
          queue.push(item);
        }
      }
    }

    // The root goes first: stored pages at depth 0 wait for it to settle (see
    // `isStoredPageExcluded`), so it must start before any of them. A stored
    // root keeps its etag and pageId for the conditional fetch.
    const storedRootIndex = queue.findIndex(
      (item) =>
        normalizeUrl(item.url, this.getUrlNormalizerOptions(options)) ===
        normalizedRootUrl,
    );
    if (storedRootIndex > 0) {
      queue.unshift(...queue.splice(storedRootIndex, 1));
    } else if (storedRootIndex === -1) {
      this.visited.add(normalizedRootUrl);
      queue.unshift({ url: options.url, depth: 0 } satisfies QueueItem);
    }
    let settleStartPage = (): void => {};
    this.startPage = {
      urls: new Set(),
      settled: new Promise((resolve) => {
        settleStartPage = resolve;
      }),
    };

    // Resolve optional values to defaults using temporary config lookup
    // (We'll replace this with proper config merging later)
    const maxPages = options.maxPages ?? this.config.scraper.maxPages;
    const maxConcurrency = options.maxConcurrency ?? this.config.scraper.maxConcurrency;

    // Initialize counters from the populated queue. The denominator is clamped
    // here as well as on increment: a refresh whose initial queue exceeds the
    // page limit would otherwise start with a total the numerator can never
    // reach, which is the defect this capability exists to remove.
    this.totalDiscovered = queue.length;
    this.effectiveTotal = Math.min(queue.length, this.processingBudget(options));

    // Unified processing loop for both normal and refresh modes.
    // `maxPages` bounds pages that produce content, not items processed: asking
    // for 100 pages should yield 100 pages, not stop at 100 attempts of which
    // some produced nothing.
    //
    // Items run in a sliding window: a slot is refilled as soon as its item
    // finishes. Fixed batches waited for their slowest member, so one URL
    // spending seconds in retry backoff idled every other slot and the crawl
    // looked frozen on whichever page happened to finish last.
    const crawl: CrawlAbortState = { abortError: null };
    const running = new Map<number, Promise<number>>();
    const finished = new Map<number, QueueItem[]>();
    let nextSeq = 0;
    let nextToAdmit = 0;

    // Items run on a signal of their own. When the crawl ends early, because an
    // item failed or the job was cancelled, aborting it stops the items still
    // running, and the crawl waits for them before it returns. Otherwise the
    // caller's cleanup would close the browser or delete files while they still
    // use them, and an item could launch a new browser that nobody closes.
    const items = new AbortController();
    const abortItems = (): void => items.abort(signal?.reason);
    signal?.addEventListener("abort", abortItems, { once: true });

    try {
      // Runs until nothing is left running. Reaching `maxPages` only stops new
      // items from starting: an item counts its page before storing it, so
      // exiting on the count alone would resolve the crawl with that write
      // still pending.
      while (true) {
        // Check for cancellation at the start of each loop iteration
        if (signal?.aborted) {
          logger.debug(`${isRefreshMode ? "Refresh" : "Scraping"} cancelled by signal.`);
          throw new CancellationError(
            `${isRefreshMode ? "Refresh" : "Scraping"} cancelled by signal`,
          );
        }

        // Counting running items against the remaining budget is what stops
        // concurrent work overshooting the limit: at most `maxPages - pagesIndexed`
        // items run, so at most that many of them can index.
        while (
          running.size < maxConcurrency &&
          this.pagesIndexed + running.size < maxPages
        ) {
          const item = queue.shift();
          if (!item) break;
          const seq = nextSeq++;
          // Always use latest canonical base (may have been updated after first fetch)
          baseUrl = this.canonicalBaseUrl ?? baseUrl;
          const processing = this.processQueueItem(
            item,
            baseUrl,
            options,
            progressCallback,
            crawl,
            items.signal,
          );
          if (seq === 0) {
            processing.then(settleStartPage, settleStartPage);
          }
          running.set(
            seq,
            processing.then((offered) => {
              finished.set(seq, offered);
              return seq;
            }),
          );
        }

        if (running.size === 0) {
          break;
        }

        running.delete(await Promise.race(running.values()));

        // Admit in dequeue order, not completion order, so the queue stays
        // breadth-first: a URL is first offered at its shortest depth however the
        // running items finish, and the crawl order does not depend on timing.
        for (
          let offered = finished.get(nextToAdmit);
          offered !== undefined;
          offered = finished.get(nextToAdmit)
        ) {
          finished.delete(nextToAdmit);
          nextToAdmit++;
          queue.push(...this.admitToQueue(offered, options));
        }
      }
    } catch (error) {
      items.abort(error);
      await Promise.allSettled(running.values());
      throw error;
    } finally {
      signal?.removeEventListener("abort", abortItems);
    }
    return {
      rejections: [...this.linkRejections.values()].sort((a, b) => b.count - a.count),
    };
  }

  /**
   * Cleanup resources used by this strategy.
   * Default implementation does nothing - override in derived classes as needed.
   */
  async cleanup(): Promise<void> {
    // No-op by default
  }
}

/**
 * Finds the internal root that holds a `file://` URL's resolved filesystem
 * path. Used by the queue-time scope bypass for archive-member URLs, so that
 * arbitrary `file://` links injected into archive content cannot escape the
 * archive sandbox, and to measure exclude patterns from the archive's root.
 *
 * @returns The resolved root, or undefined when no root holds the URL.
 */
function findContainingFileRoot(
  url: string,
  roots: string[] | undefined,
): string | undefined {
  if (!roots || roots.length === 0 || !url.startsWith("file://")) return undefined;
  let target: string;
  try {
    target = path.resolve(fileUrlToPathLoose(url));
  } catch {
    return undefined;
  }
  return roots
    .map((root) => path.resolve(root))
    .find((root) => {
      const relative = path.relative(root, target);
      return !relative.startsWith("..") && !path.isAbsolute(relative);
    });
}
