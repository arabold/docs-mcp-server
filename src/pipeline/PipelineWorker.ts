import { recordPage, safely } from "../observability/metrics";
import type { ScraperService } from "../scraper";
import {
  PageOutcome,
  type ScrapeResult,
  type ScraperProgressEvent as ScraperProgress,
  type ScraperProgressEvent,
  type ScrapeSummary,
} from "../scraper/types";
import { describeLinkRejection } from "../scraper/utils/linkRejection";
import type { DocumentManagementService } from "../store";
import { EmbeddingError } from "../store/errors";
import { logger } from "../utils/logger";
import { CancellationError } from "./errors";
import type { InternalPipelineJob } from "./types";

/**
 * Internal callbacks used by PipelineWorker.
 * These work with InternalPipelineJob before conversion to public interface.
 */
interface WorkerCallbacks {
  onJobProgress?: (job: InternalPipelineJob, progress: ScraperProgress) => Promise<void>;
  onJobError?: (
    job: InternalPipelineJob,
    error: Error,
    page?: ScrapeResult,
  ) => Promise<void>;
  onJobStatusChange?: (job: InternalPipelineJob) => Promise<void>;
}

/**
 * Executes a single document processing job.
 * Handles scraping, storing documents, and reporting progress/errors via callbacks.
 */
export class PipelineWorker {
  // Dependencies are passed in, making the worker stateless regarding specific jobs
  private readonly store: DocumentManagementService;
  private readonly scraperService: ScraperService;

  // Constructor accepts dependencies needed for execution
  constructor(store: DocumentManagementService, scraperService: ScraperService) {
    this.store = store;
    this.scraperService = scraperService;
  }

  /**
   * Executes the given pipeline job.
   * @param job - The job to execute.
   * @param callbacks - Internal callbacks provided by the manager for reporting.
   * @returns A warning when the job leaves its version without searchable
   *   content, naming why links were rejected; otherwise null.
   */
  async executeJob(
    job: InternalPipelineJob,
    callbacks: WorkerCallbacks,
  ): Promise<string | null> {
    const { id: jobId, library, version, scraperOptions, abortController } = job;
    const signal = abortController.signal;

    logger.debug(`[${jobId}] Worker starting job for ${library}@${version}`);

    try {
      // Clear existing documents for this library/version before scraping.
      // The clear addresses the claimed version by ID: the library can have
      // been renamed since the claim, and resolving by name would silently
      // clear nothing.
      // Skip this step for refresh operations or if clean is explicitly false
      if (!scraperOptions.isRefresh && scraperOptions.clean !== false) {
        await this.store.removeAllDocumentsByVersionId(job.versionId);
        logger.info(
          `💾 Cleared store for ${library}@${version || "latest"} before scraping.`,
        );
      } else {
        const message = scraperOptions.isRefresh
          ? `🔄 Refresh operation - preserving existing data for ${library}@${version || "latest"}.`
          : `💾 Appending to store for ${library}@${version || "latest"} (clean=false).`;
        logger.info(message);
      }

      // --- Core Job Logic ---
      const summary = await this.scraperService.scrape(
        scraperOptions,
        async (progress: ScraperProgressEvent) => {
          // Check for cancellation signal before processing each document
          if (signal.aborted) {
            throw new CancellationError("Job cancelled during scraping progress");
          }

          // Update job object directly (manager holds the reference)
          // Report progress via manager's callback (single source of truth)
          await callbacks.onJobProgress?.(job, progress);
          // The outcome the scraper reported. A page whose store write fails
          // below is still counted under it; the failure is logged and reported.
          safely(() => recordPage(progress.outcome));

          // Branch on the reported outcome rather than inferring one from a null
          // result: `Unchanged` and `Empty` both arrive without content but mean
          // opposite things — one says keep what is stored, the other says the
          // page is now empty. The switch is exhaustive, so adding an outcome
          // becomes a compile error here rather than a silent no-op.
          switch (progress.outcome) {
            case PageOutcome.Empty:
              await this.recordEmptyPage(job, callbacks, progress);
              break;
            case PageOutcome.Absent:
              await this.removeDeletedPage(job, callbacks, progress);
              break;
            case PageOutcome.Excluded:
              await this.removeDeletedPage(job, callbacks, progress);
              logger.info(
                `🧹 [${job.id}] Removed page no longer admitted by the scrape options: ${progress.currentUrl}`,
              );
              break;
            case PageOutcome.Stored:
              await this.storeResult(job, callbacks, progress);
              break;
            // Nothing to persist: unchanged content stays, a skipped resource was
            // never downloaded, and a failure has already been reported. Listed
            // explicitly so this reads as a decision rather than an omission.
            case PageOutcome.Unchanged:
            case PageOutcome.Skipped:
            case PageOutcome.Failed:
              break;
            default: {
              const unhandled: never = progress.outcome;
              logger.error(`❌ [${job.id}] Unhandled page outcome: ${unhandled}`);
            }
          }
        },
        signal, // Pass signal to scraper service
      );
      // --- End Core Job Logic ---

      // Check signal one last time after scrape finishes
      if (signal.aborted) {
        throw new CancellationError("Job cancelled");
      }

      // If successful and not cancelled, the manager will handle status update
      logger.debug(`[${jobId}] Worker finished job successfully.`);

      const chunks = await this.store.countChunksByVersionId(job.versionId);
      return chunks === 0 ? emptyVersionWarning(job, summary) : null;
    } catch (error) {
      // Re-throw error to be caught by the manager in _runJob
      logger.warn(`⚠️  [${jobId}] Worker encountered error: ${error}`);
      throw error;
    }
    // Note: The manager (_runJob) is responsible for updating final job status (COMPLETED/FAILED/CANCELLED)
    // and resolving/rejecting the completion promise based on the outcome here.
  }

  /**
   * Records a page that exists but holds no content, replacing what was stored.
   *
   * When the pipeline failed rather than genuinely finding nothing, the stored
   * content is left alone: we learned nothing about the page, and overwriting it
   * would discard good content on a transient fault.
   */
  private async recordEmptyPage(
    job: InternalPipelineJob,
    callbacks: WorkerCallbacks,
    progress: ScraperProgressEvent,
  ): Promise<void> {
    const { emptyPage } = progress;
    if (!emptyPage) {
      // A container, not a page: nothing to record, and a row stored for it
      // by an older version is deleted.
      await this.removeDeletedPage(job, callbacks, progress);
      return;
    }

    if (emptyPage.pipelineFailed) {
      logger.debug(
        `[${job.id}] Extraction failed with no content, leaving stored page untouched: ${progress.currentUrl}`,
      );
      return;
    }

    try {
      // A redirect can move a refreshed page to a different URL, in which case
      // `pageId` names the old one and the by-URL cleanup would not reach it.
      // The store retires it as part of the same transaction that decides
      // whether this write lands: deleting it up front would erase a stronger
      // representation before anything could compare the two.
      await this.store.addEmptyPageByVersionId(
        job.versionId,
        progress.depth,
        {
          url: emptyPage.url,
          contentUrl: emptyPage.contentUrl,
          title: emptyPage.title,
          sourceContentType: emptyPage.sourceContentType,
          contentType: emptyPage.contentType,
          etag: emptyPage.etag,
          lastModified: emptyPage.lastModified,
          isAdditionalRepresentation: emptyPage.isAdditionalRepresentation,
        },
        progress.pageId,
      );
      logger.debug(`[${job.id}] Stored empty page: ${progress.currentUrl}`);
    } catch (docError) {
      logger.error(
        `❌ [${job.id}] Failed to record empty page ${progress.currentUrl}: ${docError}`,
      );
      // Reported like the other persistence paths, so a job cannot complete
      // looking successful while its store write failed.
      await callbacks.onJobError?.(
        job,
        docError instanceof Error ? docError : new Error(String(docError)),
      );
    }
  }

  /**
   * Removes a page the source no longer serves.
   *
   * Only refresh items carry a `pageId`; a broken link found mid-crawl has
   * nothing stored to remove.
   */
  private async removeDeletedPage(
    job: InternalPipelineJob,
    callbacks: WorkerCallbacks,
    progress: ScraperProgressEvent,
  ): Promise<void> {
    if (!progress.deleted || !progress.pageId) return;

    try {
      await this.store.deletePage(progress.pageId);
      logger.debug(`[${job.id}] Deleted page ${progress.pageId}: ${progress.currentUrl}`);
    } catch (docError) {
      logger.error(
        `❌ [${job.id}] Failed to delete page ${progress.pageId}: ${docError}`,
      );
      const error = docError instanceof Error ? docError : new Error(String(docError));
      await callbacks.onJobError?.(job, error);
      // Deletion failures indicate serious database issues, and leaving orphaned
      // documents would compromise index accuracy.
      throw error;
    }
  }

  /**
   * Persists the favicon from the crawl's entry page. Later pages leave the
   * stored icon alone, as do entry pages without a declared favicon.
   */
  private async storeLibraryFavicon(
    job: InternalPipelineJob,
    progress: ScraperProgressEvent,
  ): Promise<void> {
    if (progress.depth !== 0) {
      return;
    }
    const faviconUrl = progress.result?.faviconUrl;
    if (!faviconUrl) {
      return;
    }
    try {
      await this.store.setLibraryFaviconByVersionId(job.versionId, faviconUrl);
    } catch (error) {
      logger.warn(`⚠️  [${job.id}] Failed to store favicon for ${job.library}: ${error}`);
    }
  }

  /**
   * Stores processed content, replacing the page's previous content on refresh.
   */
  private async storeResult(
    job: InternalPipelineJob,
    callbacks: WorkerCallbacks,
    progress: ScraperProgressEvent,
  ): Promise<void> {
    if (!progress.result) return;

    try {
      // The old row is retired inside the store's write transaction rather than
      // here. Deleting it first would hide it from the precedence check, so a
      // refresh that re-fetches both representations of one page would keep
      // whichever finished last instead of the better one.
      await this.store.addScrapeResultByVersionId(
        job.versionId,
        progress.depth,
        progress.result,
        progress.pageId,
      );
      await this.storeLibraryFavicon(job, progress);
      logger.debug(`[${job.id}] Stored processed content: ${progress.currentUrl}`);
    } catch (docError) {
      logger.error(
        `❌ [${job.id}] Failed to process content ${progress.currentUrl}: ${docError}`,
      );
      await callbacks.onJobError?.(
        job,
        docError instanceof Error ? docError : new Error(String(docError)),
        progress.result,
      );
      // A failed embedding usually means the provider is down or misconfigured,
      // so the remaining pages would fail too. The job fails at once instead of
      // completing with nothing stored. Any other error is logged and the job
      // continues.
      if (docError instanceof EmbeddingError) {
        throw docError;
      }
    }
  }
}

/**
 * Words the warning for a job that left its version without searchable
 * content, naming the most frequent reason links were rejected.
 *
 * @param job The finished job.
 * @param summary What the scrape reported about rejected links.
 * @returns The warning text.
 */
function emptyVersionWarning(job: InternalPipelineJob, summary: ScrapeSummary): string {
  const name = `${job.library}@${job.version || "latest"}`;
  const top = summary.rejections[0];
  if (!top) {
    return `No documents were stored for ${name}: the source yielded no indexable content.`;
  }
  const links = top.count === 1 ? "1 link was" : `${top.count} links were`;
  const defaultsNote =
    top.rejection.check === "exclude" && job.scraperOptions.excludePatterns === undefined
      ? "; default exclude patterns apply unless excludePatterns is set"
      : "";
  return `No documents were stored for ${name}. ${links} skipped as ${describeLinkRejection(top.rejection)}${defaultsNote}.`;
}
