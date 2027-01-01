/**
 * PipelineManager orchestrates a queue of scraping/indexing jobs.
 * - Controls concurrency, recovery, and job lifecycle
 * - Bridges in-memory job state with the persistent store
 * - Delegates execution to PipelineWorker and emits callbacks
 * Note: completionPromise has an attached no-op catch to avoid unhandled
 * promise rejection warnings when a job fails before a consumer awaits it.
 */

import { v4 as uuidv4 } from "uuid";
import type { EventBusService } from "../events/EventBusService";
import { EventType } from "../events/types";
import { ScraperRegistry, ScraperService } from "../scraper";
import type { ScraperOptions, ScraperProgressEvent } from "../scraper/types";
import { ScrapeMode } from "../scraper/types";
import type { DocumentManagementService } from "../store";
import { formatVersionLabel } from "../store/errors";
import {
  type DbVersionWithLibrary,
  libraryNamesMatch,
  msSinceWritten,
  normalizeLibraryName,
  normalizeVersionLabel,
  UPDATED_AT_RESOLUTION_MS,
  VersionStatus,
} from "../store/types";
import type { AppConfig } from "../utils/config";
import { logger } from "../utils/logger";
import { CancellationError, PipelineStateError } from "./errors";
import { PipelineWorker } from "./PipelineWorker"; // Import the worker
import type { EnqueueScrapeOptions, IPipeline } from "./trpc/interfaces";
import type { InternalPipelineJob, InterruptedJobs, PipelineJob } from "./types";
import { PipelineJobStatus } from "./types";

/** The states of a job that has ended; in any other, it may still write. */
const FINISHED_JOB_STATUSES: ReadonlySet<PipelineJobStatus> = new Set([
  PipelineJobStatus.COMPLETED,
  PipelineJobStatus.CANCELLED,
  PipelineJobStatus.FAILED,
]);

/**
 * How many heartbeats a job may miss before its version counts as interrupted.
 * Several, so a process whose event loop is busy for a while keeps its jobs.
 */
const HEARTBEATS_BEFORE_INTERRUPTED = 4;

/** A version's label for logs, such as `react@18.0` or `react@latest`. */
function labelOf(version: DbVersionWithLibrary): string {
  return formatVersionLabel(version.library_name, version.name ?? "");
}

/**
 * How long a RUNNING or QUEUED version may go unwritten before it counts as
 * interrupted.
 *
 * @param jobHeartbeatMs How often running jobs mark their version alive.
 * @returns The bound in milliseconds.
 */
export function interruptedAfterMs(jobHeartbeatMs: number): number {
  return HEARTBEATS_BEFORE_INTERRUPTED * jobHeartbeatMs + UPDATED_AT_RESOLUTION_MS;
}

/**
 * Manages a queue of document processing jobs, controlling concurrency and tracking progress.
 */
export class PipelineManager implements IPipeline {
  private jobMap: Map<string, InternalPipelineJob> = new Map();
  /** The last enqueue or removal per library version; see `withVersionLock`. */
  private readonly versionLocks = new Map<string, Promise<void>>();
  /** The last enqueue or removal per library; see `withLibraryLock`. */
  private readonly libraryLocks = new Map<string, Promise<void>>();
  private jobQueue: string[] = [];
  private activeWorkers: Set<string> = new Set();
  private isRunning = false;
  private concurrency: number;
  private store: DocumentManagementService;
  private scraperService: ScraperService;
  private interruptedJobs: InterruptedJobs;
  private eventBus: EventBusService;
  private appConfig: AppConfig;
  /** Marks this manager's unfinished jobs alive while it runs. */
  private heartbeatTimer: NodeJS.Timeout | undefined;
  /** Decides on versions that were alive at start, once they could be silent. */
  private recheckTimer: NodeJS.Timeout | undefined;

  constructor(
    store: DocumentManagementService,
    eventBus: EventBusService,
    options: { interruptedJobs: InterruptedJobs; appConfig: AppConfig },
  ) {
    this.store = store;
    this.eventBus = eventBus;
    this.appConfig = options.appConfig;
    this.concurrency = this.appConfig.scraper.maxConcurrency;
    this.interruptedJobs = options.interruptedJobs;
    // ScraperService needs a registry. We create one internally for the manager.
    const registry = new ScraperRegistry(this.appConfig);
    this.scraperService = new ScraperService(registry);
  }

  /**
   * Converts internal job representation to public job interface.
   * The processed page content (`progress.result`) stays on the internal job: it
   * can weigh hundreds of kilobytes per job and no consumer of the public job reads it.
   * The custom request headers stay internal too: they often carry credentials,
   * and the job returned here reaches every caller of `getJob`/`getJobs` and
   * every job event subscriber.
   */
  private toPublicJob(job: InternalPipelineJob): PipelineJob {
    const { headers: _headers, ...reportedScraperOptions } = job.scraperOptions;
    return {
      id: job.id,
      library: job.library,
      version: job.version || null, // Convert empty string to null for public API
      status: job.status,
      progress: job.progress ? { ...job.progress, result: null } : null,
      error: job.error ? { message: job.error.message } : null,
      warning: job.warning ?? null,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      versionId: job.versionId,
      versionStatus: job.versionStatus,
      progressPages: job.progressPages,
      progressPagesIndexed: job.progressPagesIndexed,
      progressMaxPages: job.progressMaxPages,
      errorMessage: job.errorMessage,
      updatedAt: job.updatedAt,
      sourceUrl: job.sourceUrl,
      scraperOptions: reportedScraperOptions,
    };
  }

  private normalizeScraperOptions(options: ScraperOptions): ScraperOptions {
    const normalizedOptions: ScraperOptions = {
      ...options,
      scrapeMode: options.scrapeMode ?? ScrapeMode.Auto,
      preserveHashes: options.preserveHashes ?? this.appConfig.scraper.preserveHashes,
    };

    if (
      normalizedOptions.preserveHashes &&
      normalizedOptions.scrapeMode === ScrapeMode.Fetch
    ) {
      logger.warn(
        `⚠️  Upgrading scrape mode to '${ScrapeMode.Playwright}' for ${options.url} because preserved hash routes are incompatible with '${ScrapeMode.Fetch}'.`,
      );
      normalizedOptions.scrapeMode = ScrapeMode.Playwright;
    }

    return normalizedOptions;
  }

  /**
   * Starts the pipeline manager's worker processing.
   */
  async start(): Promise<void> {
    if (this.isRunning) {
      logger.warn("⚠️  PipelineManager is already running.");
      return;
    }
    this.isRunning = true;
    logger.debug(
      `PipelineManager started with concurrency ${this.concurrency}, interrupted jobs: ${this.interruptedJobs}.`,
    );

    // Other processes on the store can tell this manager's jobs from interrupted ones
    this.heartbeatTimer = setInterval(
      () => void this.markJobsAlive(),
      this.appConfig.scraper.jobHeartbeatMs,
    ).unref();

    if (this.interruptedJobs !== "leave") {
      const recentlyWritten = await this.handleInterruptedJobs();
      if (recentlyWritten.length > 0) this.checkAgainLater(recentlyWritten);
    }

    this._processQueue().catch((error) => {
      logger.error(`❌ Error in processQueue during start: ${error}`);
    }); // Start processing any existing jobs
  }

  /** The jobs that have not ended and may still write to their version. */
  private unfinishedJobs(): InternalPipelineJob[] {
    return Array.from(this.jobMap.values()).filter(
      (job) => !FINISHED_JOB_STATUSES.has(job.status),
    );
  }

  /**
   * Marks the versions of this manager's unfinished jobs alive, so a server
   * starting on the same store leaves them alone. Logs a failed write.
   */
  private async markJobsAlive(): Promise<void> {
    const versionIds = this.unfinishedJobs().map((job) => job.versionId);
    if (versionIds.length === 0) return;
    try {
      await this.store.markVersionsAlive(versionIds);
    } catch (error) {
      logger.warn(`⚠️  Failed to mark running jobs alive: ${error}`);
    }
  }

  /**
   * Recovers or fails the RUNNING and QUEUED versions that nothing has written
   * within the bound, and returns those written more recently: they may belong
   * to a job another live process runs, which marks its version alive on every
   * heartbeat. The versions of this manager's own unfinished jobs are skipped.
   *
   * @param only Limits the check to these versions.
   * @returns The versions written within the bound; none when the check fails,
   *   which it logs.
   */
  private async handleInterruptedJobs(
    only?: ReadonlySet<number>,
  ): Promise<DbVersionWithLibrary[]> {
    try {
      const ownVersionIds = new Set(this.unfinishedJobs().map((job) => job.versionId));
      const versions = (
        await this.store.getVersionsByStatus([
          VersionStatus.RUNNING,
          VersionStatus.QUEUED,
        ])
      ).filter(
        (version) =>
          !ownVersionIds.has(version.id) && (only === undefined || only.has(version.id)),
      );
      const now = Date.now();
      const bound = interruptedAfterMs(this.appConfig.scraper.jobHeartbeatMs);
      const interrupted: DbVersionWithLibrary[] = [];
      const recentlyWritten: DbVersionWithLibrary[] = [];
      for (const version of versions) {
        (msSinceWritten(version, now) >= bound ? interrupted : recentlyWritten).push(
          version,
        );
      }

      // An interrupted read is older than a second, so a claim changes updated_at
      // and another process acting on the same read finds nothing to claim
      const claimed: DbVersionWithLibrary[] = [];
      for (const version of interrupted) {
        if (await this.store.claimInterruptedVersion(version.id, version.updated_at)) {
          claimed.push(version);
        } else {
          logger.debug(`Leaving ${labelOf(version)}: another process took it over`);
        }
      }

      if (this.interruptedJobs === "recover") {
        await this.recoverPendingJobs(claimed);
      } else {
        await this.markInterruptedJobsAsFailed(claimed);
      }
      return recentlyWritten;
    } catch (error) {
      logger.error(`❌ Failed to handle interrupted jobs: ${error}`);
      return [];
    }
  }

  /**
   * Checks versions written shortly before start once more, when they could
   * have gone unwritten for the whole bound: a crashed process's versions are
   * handled then, and a live process's are left to it for good.
   */
  private checkAgainLater(versions: DbVersionWithLibrary[]): void {
    const bound = interruptedAfterMs(this.appConfig.scraper.jobHeartbeatMs);
    logger.debug(
      `Checking ${versions.length} recently written job(s) again in ${bound} ms`,
    );
    const ids = new Set(versions.map((version) => version.id));
    this.recheckTimer = setTimeout(async () => {
      for (const version of await this.handleInterruptedJobs(ids)) {
        logger.debug(`Leaving ${labelOf(version)} to the process that runs it`);
      }
    }, bound).unref();
  }

  /**
   * Recovers interrupted jobs through enqueueRefreshJob(), which keeps the pages
   * they stored and fetches everything again to complete the version.
   */
  private async recoverPendingJobs(versions: DbVersionWithLibrary[]): Promise<void> {
    if (versions.length === 0) return;

    logger.info(`📥 Recovering ${versions.length} pending job(s) from database`);

    for (const version of versions) {
      const versionLabel = labelOf(version);
      try {
        await this.enqueueRefreshJob(version.library_name, version.name);
        logger.info(`🔄 Recovering job: ${versionLabel}`);
      } catch (error) {
        // If recovery fails (e.g., no stored options), mark as failed
        const errorMessage = `Recovery failed: ${error instanceof Error ? error.message : String(error)}`;
        await this.store.updateVersionStatus(
          version.id,
          VersionStatus.FAILED,
          errorMessage,
        );
        logger.warn(`⚠️  Failed to recover job ${versionLabel}: ${error}`);
      }
    }
  }

  /** Marks interrupted jobs FAILED, so users can retry them via the UI. */
  private async markInterruptedJobsAsFailed(
    versions: DbVersionWithLibrary[],
  ): Promise<void> {
    for (const version of versions) {
      await this.store.updateVersionStatus(
        version.id,
        VersionStatus.FAILED,
        "Job interrupted",
      );
      logger.info(`❌ Marked interrupted job as failed: ${labelOf(version)}`);
    }
  }

  /**
   * Stops the pipeline manager and attempts to gracefully shut down workers.
   * Currently, it just stops processing new jobs. Cancellation of active jobs
   * needs explicit `cancelJob` calls.
   */
  async stop(): Promise<void> {
    if (!this.isRunning) {
      logger.warn("⚠️  PipelineManager is not running.");
      return;
    }
    this.isRunning = false;
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.recheckTimer);
    logger.debug("PipelineManager stopping. No new jobs will be started.");

    // Note: Strategy cleanup now happens per-scrape in ScraperService.scrape()
    // No cleanup call needed here since strategies are not cached.

    // Note: Does not automatically cancel active jobs.
  }

  /**
   * Cancels a library version's unfinished jobs and waits until each has ended,
   * including one already being cancelled: it can still be storing its last
   * page, which would create the version again after a removal.
   *
   * The library name and the version are matched the way the store buckets
   * them: comparing names exactly let `Docs` and `docs` run as two jobs against
   * one bucket, where the second one's clean-before-scrape deleted pages the
   * first had already written.
   */
  private async stopJobsFor(library: string, normalizedVersion: string): Promise<void> {
    const jobs = this.unfinishedJobs().filter(
      (job) =>
        libraryNamesMatch(job.library, library) &&
        normalizeVersionLabel(job.version) === normalizedVersion,
    );
    for (const job of jobs) {
      logger.info(
        `🚫 Stopping job ${job.id} for ${formatVersionLabel(job.library, normalizedVersion)}`,
      );
      await this.cancelJob(job.id);
      // How the job ended does not matter, only that it no longer writes
      await this.waitForJobCompletion(job.id).catch(() => {});
    }
  }

  /**
   * Runs `work` once any earlier enqueue or removal of the same library version
   * has finished, so the two never interleave.
   */
  private async withVersionLock<T>(
    library: string,
    normalizedVersion: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = `${normalizeLibraryName(library)}\u0000${normalizedVersion}`;
    const previous = this.versionLocks.get(key) ?? Promise.resolve();
    const result = previous.then(work);
    const settled = result.then(
      () => {},
      () => {},
    );
    this.versionLocks.set(key, settled);
    try {
      return await result;
    } finally {
      if (this.versionLocks.get(key) === settled) {
        this.versionLocks.delete(key);
      }
    }
  }

  /**
   * Runs `work` once any earlier enqueue or removal of the same library has
   * finished. Taken before {@link withVersionLock}, so a library removal and a
   * scrape of one of its versions cannot interleave.
   */
  private async withLibraryLock<T>(library: string, work: () => Promise<T>): Promise<T> {
    const key = normalizeLibraryName(library);
    const previous = this.libraryLocks.get(key) ?? Promise.resolve();
    const result = previous.then(work);
    const settled = result.then(
      () => {},
      () => {},
    );
    this.libraryLocks.set(key, settled);
    try {
      return await result;
    } finally {
      if (this.libraryLocks.get(key) === settled) {
        this.libraryLocks.delete(key);
      }
    }
  }

  /**
   * Cancels every unfinished job of a library and waits until each has ended.
   */
  private async stopJobsForLibrary(library: string): Promise<void> {
    const jobs = this.unfinishedJobs().filter((job) =>
      libraryNamesMatch(job.library, library),
    );
    for (const job of jobs) {
      logger.info(
        `🚫 Stopping job ${job.id} for ${formatVersionLabel(job.library, job.version)}`,
      );
      await this.cancelJob(job.id);
      await this.waitForJobCompletion(job.id).catch(() => {});
    }
  }

  /**
   * Removes a library version once its jobs have stopped (see
   * {@link stopJobsFor}), and the library with its last version. A job enqueued
   * for the same version meanwhile is registered only after the removal is done.
   */
  async removeVersion(
    library: string,
    version: string | undefined | null,
  ): Promise<void> {
    const normalizedVersion = normalizeVersionLabel(version);
    await this.withLibraryLock(library, () =>
      this.withVersionLock(library, normalizedVersion, async () => {
        await this.stopJobsFor(library, normalizedVersion);
        await this.store.removeVersion(library, version);
      }),
    );
  }

  /**
   * Removes a library once every version's jobs have stopped (see
   * {@link stopJobsForLibrary}). A job enqueued for the same library meanwhile
   * is registered only after the removal is done.
   */
  async removeLibrary(library: string): Promise<void> {
    await this.withLibraryLock(library, async () => {
      await this.stopJobsForLibrary(library);
      await this.store.removeLibrary(library);
    });
  }

  /**
   * Enqueues a new document processing job.
   *
   * The target library and version are claimed first: by default an existing
   * version is rejected rather than cleared (`onExisting: "reject-version"`).
   * Only a claim that succeeds goes on to stop the version's other jobs (see
   * {@link stopJobsFor}), so none of them writes into it after the new job starts.
   *
   * @throws {LibraryAlreadyExistsError | VersionAlreadyExistsError} When the policy rejects the target.
   * @throws {InvalidLibraryNameError} When a new library's name fails validation.
   */
  async enqueueScrapeJob(
    library: string,
    version: string | undefined | null,
    options: ScraperOptions,
    enqueue: EnqueueScrapeOptions = {},
  ): Promise<string> {
    const normalizedVersion = normalizeVersionLabel(version);
    // A removal of this version cannot run between the claim and the job it
    // registers, so it either sees the job and cancels it, or runs first.
    return this.withLibraryLock(library, () =>
      this.withVersionLock(library, normalizedVersion, () =>
        this.registerScrapeJob(library, normalizedVersion, options, enqueue),
      ),
    );
  }

  /**
   * Claims the library version and registers a job for it. Callers hold the
   * version's lock (see {@link withVersionLock}).
   */
  private async registerScrapeJob(
    library: string,
    normalizedVersion: string,
    options: ScraperOptions,
    enqueue: EnqueueScrapeOptions,
  ): Promise<string> {
    // Claim the target before touching any job, so a rejected request cannot
    // cancel the job it conflicts with. Appending clears nothing, so it is not an
    // overwrite and may write into an existing version.
    const requested = enqueue.onExisting ?? "reject-version";
    const policy =
      options.clean === false && requested === "reject-version" ? "replace" : requested;
    // Reserve the version as queued inside the claim transaction, so a rename
    // racing the enqueue sees an active status and refuses. If the enqueue
    // fails before the job is registered, the catch below puts the previous
    // status back.
    const claimed = await this.store.claimVersion(library, normalizedVersion, policy, {
      markQueued: true,
    });

    let registered = false;
    try {
      await this.stopJobsFor(library, normalizedVersion);
      const label = formatVersionLabel(claimed.library, normalizedVersion);

      const normalizedOptions = this.normalizeScraperOptions(options);

      const jobId = uuidv4();
      const abortController = new AbortController();
      let resolveCompletion!: () => void;
      let rejectCompletion!: (reason?: unknown) => void;

      const completionPromise = new Promise<void>((resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
      });
      // Prevent unhandled rejection warnings if rejection occurs before consumers attach handlers
      completionPromise.catch(() => {});

      const job: InternalPipelineJob = {
        id: jobId,
        // The stored display name, not the caller's casing
        library: claimed.library,
        version: normalizedVersion,
        versionId: claimed.versionId,
        status: PipelineJobStatus.QUEUED,
        progress: null,
        error: null,
        createdAt: new Date(),
        startedAt: null,
        finishedAt: null,
        abortController,
        completionPromise,
        resolveCompletion,
        rejectCompletion,
        // Database fields (single source of truth)
        // Will be populated by updateJobStatus
        progressPages: 0,
        progressPagesIndexed: 0,
        progressMaxPages: 0,
        errorMessage: null,
        updatedAt: new Date(),
        sourceUrl: normalizedOptions.url,
        scraperOptions: normalizedOptions,
      };

      this.jobMap.set(jobId, job);
      this.jobQueue.push(jobId);
      registered = true;
      logger.info(`📝 Job enqueued: ${jobId} for ${label}`);

      // Update database status to QUEUED
      await this.updateJobStatus(job, PipelineJobStatus.QUEUED);

      // Trigger processing if manager is running
      if (this.isRunning) {
        this._processQueue().catch((error) => {
          logger.error(`❌ Error in processQueue during enqueue: ${error}`);
        });
      }

      return jobId;
    } catch (error) {
      // The claim reserved the version as queued; without a registered job
      // behind it the reservation must not stick, or the library stays busy
      // forever. A registered job owns the status from here on. The status is put
      // back only while it is still queued: a job that stopJobsFor cancelled has
      // already written its own final status, which must stay. A restore that
      // itself fails is logged, never swallowed: the version then stays queued
      // until interrupted-job recovery at startup, and the log line is the only
      // sign of why.
      if (!registered && claimed.previousStatus) {
        await this.store
          .restoreVersionStatusIfQueued(claimed.versionId, claimed.previousStatus)
          .catch((restoreError) => {
            logger.error(
              `❌ Failed to restore the version status for ${formatVersionLabel(claimed.library, normalizedVersion)} (version ${claimed.versionId}) after the enqueue failed: ${restoreError}`,
            );
          });
      }
      throw error;
    }
  }

  /**
   * Enqueues a refresh job for an existing library version by re-scraping all pages
   * and using ETag comparison to skip unchanged content.
   *
   * When the version's last job did not complete, the stored pages are kept but
   * fetched without their ETags: a `304` yields no links, so pages that job never
   * reached would stay missing. When the version has nothing to keep, or its
   * stored options add to it without clearing it, that scrape runs again instead.
   */
  async enqueueRefreshJob(
    library: string,
    version: string | undefined | null,
    options?: Pick<ScraperOptions, "preserveHashes">,
  ): Promise<string> {
    const normalizedVersion = normalizeVersionLabel(version);

    // Held from the first read until the job is registered, so a removal of
    // this version runs before the refresh reads it or after its job exists
    return this.withLibraryLock(library, () =>
      this.withVersionLock(library, normalizedVersion, async () => {
        try {
          // Look the version up without creating it: refreshing an unknown library
          // or version fails with a not-found error and leaves nothing behind. From
          // here on, the library is named as it is stored.
          const { versionId, library: displayName } = await this.store.requireVersion({
            library,
            version: normalizedVersion,
          });
          const label = formatVersionLabel(displayName, normalizedVersion);

          const versionInfo = await this.store.getVersionById(versionId);
          if (!versionInfo) {
            throw new Error(`Version ID ${versionId} not found`);
          }

          // Read before the pages: a scrape still running may clear the version in
          // between, and the pages it cleared must not be refreshed
          const storedOptions = await this.store.getScraperOptions(versionId);

          // Get all pages for this version with their ETags and depths
          const pages = await this.store.getPagesByVersionId(versionId);

          const isComplete = versionInfo.status === VersionStatus.COMPLETED;
          if (!isComplete) {
            // Nothing to keep: no pages, or pages a replacing scrape was enqueued to
            // clear. Without stored options, this rejects the refresh. A scrape that
            // appends clears nothing, and its options do not fit the version's other
            // pages: refreshing those with them would delete them.
            if (
              pages.length === 0 ||
              !storedOptions ||
              storedOptions.clearPending ||
              storedOptions.options.clean === false
            ) {
              logger.info(
                `⚠️  Version ${label} has status "${versionInfo.status}". Running its scrape again.`,
              );
              return this.reindexWithStoredOptions(
                displayName,
                normalizedVersion,
                options,
              );
            }
            logger.info(
              `⚠️  Version ${label} has status "${versionInfo.status}". Fetching every page in full.`,
            );
          }

          // Debug: Log first page to see what data we're getting
          if (pages.length > 0) {
            logger.debug(
              `Sample page data: url=${pages[0].url}, etag=${pages[0].etag}, depth=${pages[0].depth}`,
            );
          }

          if (pages.length === 0) {
            // A completed scrape may have excluded every file. Start at the
            // stored source so a refresh can pick up files added since then.
            if (versionInfo.source_url) {
              return this.reindexWithStoredOptions(
                displayName,
                normalizedVersion,
                options,
              );
            }
            throw new Error(
              `No pages found for ${label}. Use scrape_docs to index it first.`,
            );
          }

          logger.info(
            `🔄 Preparing refresh job for ${label} with ${pages.length} page(s)`,
          );

          // Build initialQueue from pages with original depth values.
          //
          // Requests go to where the content actually came from, which differs from
          // the page's URL when a representation lives elsewhere — a published
          // Markdown file recorded under the page it represents. Asking for the URL
          // instead would retrieve a different representation, and would send the
          // stored validator to a resource that never issued it. `content_url` is
          // NULL for pages retrieved from their own address, including every row
          // written before representations were resolved to a shared identity.
          const initialQueue = pages.map((page) => ({
            url: page.content_url ?? page.url,
            depth: page.depth ?? 0, // Use original depth, fallback to 0 for old data
            pageId: page.id,
            etag: isComplete ? page.etag : null,
            // Carried so a withdrawn representation does not read as a withdrawn
            // page: the scraper asks this address before deleting anything.
            identityUrl: page.content_url ? page.url : undefined,
          }));

          // Build scraper options with initialQueue and isRefresh flag
          const scraperOptions = {
            url: storedOptions?.sourceUrl || pages[0].url, // Required but not used when initialQueue is set
            library: displayName,
            version: normalizedVersion,
            ...(storedOptions?.options || {}), // Include stored options if available (spread first)
            ...(options?.preserveHashes !== undefined
              ? { preserveHashes: options.preserveHashes }
              : {}),
            // Override with refresh-specific options (these must come after the spread)
            initialQueue, // Pre-populated queue with existing pages
            isRefresh: true, // Mark this as a refresh operation
          };

          // Enqueue as a standard scrape job with the initialQueue
          logger.info(`📝 Enqueueing refresh job for ${label}`);
          // A refresh acts on an existing version by definition, so it replaces
          // rather than being rejected; isRefresh keeps the worker from clearing it.
          return this.registerScrapeJob(displayName, normalizedVersion, scraperOptions, {
            onExisting: "replace",
          });
        } catch (error) {
          logger.error(`❌ Failed to enqueue refresh job: ${error}`);
          throw error;
        }
      }),
    );
  }

  /**
   * Enqueues a job using stored scraper options from a previous indexing run.
   * If no stored options are found, throws an error.
   */
  async enqueueJobWithStoredOptions(
    library: string,
    version: string | undefined | null,
    options?: Pick<ScraperOptions, "preserveHashes">,
  ): Promise<string> {
    const normalizedVersion = normalizeVersionLabel(version);
    return this.withLibraryLock(library, () =>
      this.withVersionLock(library, normalizedVersion, () =>
        this.reindexWithStoredOptions(library, normalizedVersion, options),
      ),
    );
  }

  /**
   * Re-indexes a version with its stored options. Callers hold the version's
   * lock (see {@link withVersionLock}).
   */
  private async reindexWithStoredOptions(
    library: string,
    normalizedVersion: string,
    options?: Pick<ScraperOptions, "preserveHashes">,
  ): Promise<string> {
    try {
      // Get the version ID to retrieve stored options, without creating it
      const { versionId, library: displayName } = await this.store.requireVersion({
        library,
        version: normalizedVersion,
      });
      const label = formatVersionLabel(displayName, normalizedVersion);
      const stored = await this.store.getScraperOptions(versionId);

      if (!stored) {
        throw new Error(`No stored scraper options found for ${label}`);
      }

      const storedOptions = stored.options;

      // Reconstruct complete scraper options
      const completeOptions: ScraperOptions = {
        url: stored.sourceUrl,
        library: displayName,
        version: normalizedVersion,
        ...storedOptions,
        ...(options?.preserveHashes !== undefined
          ? { preserveHashes: options.preserveHashes }
          : {}),
      };

      logger.info(`🔄 Re-indexing ${label} with stored options from ${stored.sourceUrl}`);

      // Re-indexes an existing version (refresh fall-back, recovery), so it replaces
      return this.registerScrapeJob(displayName, normalizedVersion, completeOptions, {
        onExisting: "replace",
      });
    } catch (error) {
      logger.error(`❌ Failed to enqueue job with stored options: ${error}`);
      throw error;
    }
  }

  /**
   * Retrieves the current state of a specific job.
   */
  async getJob(jobId: string): Promise<PipelineJob | undefined> {
    const internalJob = this.jobMap.get(jobId);
    return internalJob ? this.toPublicJob(internalJob) : undefined;
  }

  /**
   * Retrieves the current state of all jobs (or a subset based on status).
   */
  async getJobs(status?: PipelineJobStatus): Promise<PipelineJob[]> {
    const allJobs = Array.from(this.jobMap.values());
    const filteredJobs = status
      ? allJobs.filter((job) => job.status === status)
      : allJobs;
    return filteredJobs.map((job) => this.toPublicJob(job));
  }

  /**
   * Returns a promise that resolves when the specified job completes, fails, or is cancelled.
   * For cancelled jobs, this resolves successfully rather than rejecting.
   */
  async waitForJobCompletion(jobId: string): Promise<void> {
    const job = this.jobMap.get(jobId);
    if (!job) {
      throw new PipelineStateError(`Job not found: ${jobId}`);
    }

    try {
      await job.completionPromise;
    } catch (error) {
      // If the job was cancelled, treat it as successful completion
      if (
        error instanceof CancellationError ||
        job.status === PipelineJobStatus.CANCELLED
      ) {
        return; // Resolve successfully for cancelled jobs
      }
      // Re-throw other errors (failed jobs)
      throw error;
    }
  }

  /**
   * Attempts to cancel a queued or running job.
   */
  async cancelJob(jobId: string): Promise<void> {
    const job = this.jobMap.get(jobId);
    if (!job) {
      logger.warn(`❓ Attempted to cancel non-existent job: ${jobId}`);
      return;
    }

    switch (job.status) {
      case PipelineJobStatus.QUEUED:
        // Remove from queue and mark as cancelled
        this.jobQueue = this.jobQueue.filter((id) => id !== jobId);
        await this.updateJobStatus(job, PipelineJobStatus.CANCELLED);
        job.finishedAt = new Date();
        logger.info(`🚫 Job cancelled (was queued): ${jobId}`);
        job.rejectCompletion(new PipelineStateError("Job cancelled before starting"));
        break;

      case PipelineJobStatus.RUNNING:
        // Signal cancellation via AbortController
        await this.updateJobStatus(job, PipelineJobStatus.CANCELLING);
        job.abortController.abort();
        logger.info(`🚫 Signalling cancellation for running job: ${jobId}`);
        // The worker is responsible for transitioning to CANCELLED and rejecting
        break;

      case PipelineJobStatus.CANCELLING:
        logger.debug(`Job ${jobId} is already being cancelled`);
        break;

      case PipelineJobStatus.COMPLETED:
      case PipelineJobStatus.FAILED:
      case PipelineJobStatus.CANCELLED:
        logger.warn(
          `⚠️  Job ${jobId} cannot be cancelled in its current state: ${job.status}`,
        );
        break;

      default:
        logger.error(`❌ Unhandled job status for cancellation: ${job.status}`);
        break;
    }
  }

  /**
   * Removes all jobs that are in a final state (completed, cancelled, or failed).
   * Only removes jobs that are not currently in the queue or actively running.
   * @returns The number of jobs that were cleared.
   */
  async clearCompletedJobs(): Promise<number> {
    let clearedCount = 0;
    const jobsToRemove: string[] = [];

    // Find all jobs that can be cleared
    for (const [jobId, job] of this.jobMap.entries()) {
      if (FINISHED_JOB_STATUSES.has(job.status)) {
        jobsToRemove.push(jobId);
        clearedCount++;
      }
    }

    // Remove the jobs from the map
    for (const jobId of jobsToRemove) {
      this.jobMap.delete(jobId);
    }

    if (clearedCount > 0) {
      logger.info(`🧹 Cleared ${clearedCount} completed job(s) from the queue`);
      // Emit event to notify clients that the job list has changed
      this.eventBus.emit(EventType.JOB_LIST_CHANGE, undefined);
    } else {
      logger.debug("No completed jobs to clear");
    }

    return clearedCount;
  }

  // --- Private Methods ---

  /**
   * Processes the job queue, starting new workers if capacity allows.
   */
  private async _processQueue(): Promise<void> {
    if (!this.isRunning) return;

    while (this.activeWorkers.size < this.concurrency && this.jobQueue.length > 0) {
      const jobId = this.jobQueue.shift();
      if (!jobId) continue; // Should not happen, but safety check

      const job = this.jobMap.get(jobId);
      if (!job || job.status !== PipelineJobStatus.QUEUED) {
        logger.warn(`⏭️ Skipping job ${jobId} in queue (not found or not queued).`);
        continue;
      }

      this.activeWorkers.add(jobId);
      await this.updateJobStatus(job, PipelineJobStatus.RUNNING);
      job.startedAt = new Date();

      // Start the actual job execution asynchronously
      this._runJob(job).catch(async (error) => {
        // Catch unexpected errors during job setup/execution not handled by _runJob itself
        logger.error(`❌ Unhandled error during job ${jobId} execution: ${error}`);
        if (
          job.status !== PipelineJobStatus.FAILED &&
          job.status !== PipelineJobStatus.CANCELLED
        ) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          await this.updateJobStatus(job, PipelineJobStatus.FAILED, errorMessage);
          job.error = error instanceof Error ? error : new Error(String(error));
          job.finishedAt = new Date();
          job.rejectCompletion(job.error);
        }
        this.activeWorkers.delete(jobId);
        this._processQueue().catch((error) => {
          logger.error(`❌ Error in processQueue after job completion: ${error}`);
        }); // Check if another job can start
      });
    }
  }

  /**
   * Executes a single pipeline job by delegating to a PipelineWorker.
   * Handles final status updates and promise resolution/rejection.
   */
  private async _runJob(job: InternalPipelineJob): Promise<void> {
    const { id: jobId, abortController } = job;
    const signal = abortController.signal; // Get signal for error checking

    // Instantiate a worker for this job.
    // Dependencies (store, scraperService) are held by the manager.
    const worker = new PipelineWorker(this.store, this.scraperService);

    try {
      // Delegate the actual work to the worker
      // The worker works with InternalPipelineJob, we convert to public when needed
      const warning = await worker.executeJob(job, {
        onJobProgress: async (internalJob, progress) => {
          await this.updateJobProgress(internalJob, progress);
        },
        onJobError: async (internalJob, error, document) => {
          // Log job errors
          logger.warn(
            `⚠️  Job ${internalJob.id} error ${document ? `on document ${document.url}` : ""}: ${error.message}`,
          );
        },
      });

      // If executeJob completes without throwing, and we weren't cancelled meanwhile...
      if (signal.aborted) {
        // Check signal again in case cancellation happened *during* the very last await in executeJob
        throw new CancellationError("Job cancelled just before completion");
      }

      // Set before the status change, so whoever the change wakes sees it.
      job.warning = warning;
      await this.updateJobStatus(job, PipelineJobStatus.COMPLETED);
      job.finishedAt = new Date();
      job.resolveCompletion();

      if (warning) {
        logger.warn(`⚠️  Job completed with a warning: ${jobId}: ${warning}`);
      } else {
        logger.info(`✅ Job completed: ${jobId}`);
      }
    } catch (error) {
      // Handle errors thrown by the worker, including CancellationError
      if (error instanceof CancellationError || signal.aborted) {
        // Explicitly check for CancellationError or if the signal was aborted
        await this.updateJobStatus(job, PipelineJobStatus.CANCELLED);
        job.finishedAt = new Date();
        // Don't set job.error for cancellations - cancellation is not an error condition
        const cancellationError =
          error instanceof CancellationError
            ? error
            : new CancellationError("Job cancelled by signal");
        logger.info(`🚫 Job execution cancelled: ${jobId}: ${cancellationError.message}`);
        job.rejectCompletion(cancellationError);
      } else {
        // Handle other errors
        const errorMessage = error instanceof Error ? error.message : String(error);
        await this.updateJobStatus(job, PipelineJobStatus.FAILED, errorMessage);
        job.error = error instanceof Error ? error : new Error(String(error));
        job.finishedAt = new Date();
        logger.error(`❌ Job failed: ${jobId}: ${job.error}`);
        job.rejectCompletion(job.error);
      }
    } finally {
      // Ensure worker slot is freed and queue processing continues
      this.activeWorkers.delete(jobId);
      this._processQueue().catch((error) => {
        logger.error(`❌ Error in processQueue after job cleanup: ${error}`);
      });
    }
  }

  /**
   * Maps PipelineJobStatus to VersionStatus for database storage.
   */
  private mapJobStatusToVersionStatus(jobStatus: PipelineJobStatus): VersionStatus {
    switch (jobStatus) {
      case PipelineJobStatus.QUEUED:
        return VersionStatus.QUEUED;
      case PipelineJobStatus.RUNNING:
        return VersionStatus.RUNNING;
      case PipelineJobStatus.COMPLETED:
        return VersionStatus.COMPLETED;
      case PipelineJobStatus.FAILED:
        return VersionStatus.FAILED;
      case PipelineJobStatus.CANCELLED:
        return VersionStatus.CANCELLED;
      case PipelineJobStatus.CANCELLING:
        return VersionStatus.RUNNING; // Keep as running in DB until actually cancelled
      default:
        return VersionStatus.NOT_INDEXED;
    }
  }

  /**
   * Updates both in-memory job status and database version status (write-through).
   */
  private async updateJobStatus(
    job: InternalPipelineJob,
    newStatus: PipelineJobStatus,
    errorMessage?: string,
  ): Promise<void> {
    // Update in-memory status
    job.status = newStatus;
    if (errorMessage) {
      job.errorMessage = errorMessage;
    }
    job.updatedAt = new Date();

    // Update database status
    try {
      // The version was claimed when the job was enqueued
      const { versionId } = job;

      // Update job object with database fields (single source of truth)
      job.versionStatus = this.mapJobStatusToVersionStatus(newStatus);

      const dbStatus = this.mapJobStatusToVersionStatus(newStatus);
      await this.store.updateVersionStatus(versionId, dbStatus, errorMessage);

      // Store scraper options when job is first queued
      if (newStatus === PipelineJobStatus.QUEUED && job.scraperOptions) {
        try {
          // Pass the complete scraper options (DocumentStore will filter runtime fields)
          await this.store.storeScraperOptions(versionId, job.scraperOptions);
          logger.debug(
            `Stored scraper options for ${job.library}@${job.version}: ${job.sourceUrl}`,
          );
        } catch (optionsError) {
          // Log warning but don't fail the job - options storage is not critical
          logger.warn(
            `⚠️  Failed to store scraper options for job ${job.id}: ${optionsError}`,
          );
        }
      }
    } catch (error) {
      logger.error(`❌ Failed to update database status for job ${job.id}: ${error}`);
      // Don't throw - we don't want to break the pipeline for database issues
    }

    // Emit events to EventBusService
    const publicJob = this.toPublicJob(job);

    // The store's status write has already emitted LIBRARY_CHANGE
    this.eventBus.emit(EventType.JOB_STATUS_CHANGE, publicJob);

    // Logging
    logger.debug(`Job ${job.id} status changed to: ${job.status}`);
  }

  /**
   * Updates both in-memory job progress and database progress (write-through).
   * Also emits progress events to the EventBusService.
   */
  async updateJobProgress(
    job: InternalPipelineJob,
    progress: ScraperProgressEvent,
  ): Promise<void> {
    // Update in-memory progress
    job.progress = progress;
    job.progressPages = progress.pagesScraped;
    job.progressMaxPages = progress.totalPages;
    job.progressPagesIndexed = progress.pagesIndexed;
    job.updatedAt = new Date();

    // Update database progress if we have a version ID
    if (job.versionId) {
      try {
        await this.store.updateVersionProgress(
          job.versionId,
          progress.pagesScraped,
          progress.totalPages,
          progress.pagesIndexed,
        );
      } catch (error) {
        logger.error(`❌ Failed to update database progress for job ${job.id}: ${error}`);
        // Don't throw - we don't want to break the pipeline for database issues
      }
    }

    // Emit progress event to EventBusService
    const publicJob = this.toPublicJob(job);

    // The event reaches every web client over the event stream, so it leaves
    // out the page content like the public job does.
    this.eventBus.emit(EventType.JOB_PROGRESS, {
      job: publicJob,
      progress: { ...progress, result: null },
    });

    // Logging
    logger.debug(
      `Job ${job.id} progress: ${progress.pagesScraped}/${progress.totalPages} processed, ${progress.pagesIndexed} indexed`,
    );
  }
}
