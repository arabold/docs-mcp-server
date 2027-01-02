import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { EventBusService } from "../events/EventBusService";
import { EventType } from "../events/types";
import {
  TestMeterProvider,
  ThrowingMeterProvider,
} from "../observability/testMeterProvider";
import { ScraperService } from "../scraper";
import {
  PageOutcome,
  ScrapeMode,
  type ScrapeResult,
  type ScraperOptions,
  type ScraperProgressEvent,
} from "../scraper/types";
import { DocumentManagementService } from "../store/DocumentManagementService";
import {
  LibraryAlreadyExistsError,
  LibraryNotFoundInStoreError,
  VersionAlreadyExistsError,
} from "../store/errors";
import { VersionStatus } from "../store/types";
import { type AppConfig, loadConfig } from "../utils/config";
import { logger } from "../utils/logger";
import { PipelineStateError } from "./errors";
import { interruptedAfterMs, PipelineManager } from "./PipelineManager";
import {
  type InternalPipelineJob,
  type InterruptedJobs,
  type PipelineJob,
  PipelineJobStatus,
  type PublicScraperProgressEvent,
} from "./types";

const SOURCE_URL = "https://example.com/docs";

/** Moves the clock an hour ahead, so everything written so far looks abandoned. */
function anHourLater() {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60 * 60_000 });
}

/** Fakes the clock and the timers the manager schedules. */
function fakeTimers() {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
}

function scrapeOptions(
  library: string,
  version = "1.0",
  overrides: Partial<ScraperOptions> = {},
): ScraperOptions {
  return { url: SOURCE_URL, library, version, ...overrides };
}

function progress(pagesScraped: number, totalPages: number): ScraperProgressEvent {
  return {
    pagesScraped,
    totalPages,
    totalDiscovered: totalPages,
    pagesIndexed: pagesScraped - 1,
    currentUrl: `${SOURCE_URL}/page-${pagesScraped}`,
    depth: 1,
    maxDepth: 3,
    outcome: PageOutcome.Unchanged,
    result: null,
  };
}

/** A progress event for a page that exists but holds no content. */
function emptyPage(path: string): ScraperProgressEvent {
  const url = `${SOURCE_URL}${path}`;
  return {
    ...progress(1, 1),
    currentUrl: url,
    outcome: PageOutcome.Empty,
    emptyPage: {
      url,
      title: "Empty page",
      sourceContentType: "text/html",
      contentType: "text/markdown",
      etag: '"v1"',
      lastModified: null,
      pipelineFailed: false,
    },
  };
}

/** A promise and the function that resolves it. */
function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A progress event for a page the worker stores. */
function storedPage(path = "/guide"): ScraperProgressEvent {
  const url = `${SOURCE_URL}${path}`;
  return {
    ...progress(1, 1),
    currentUrl: url,
    outcome: PageOutcome.Stored,
    result: {
      url,
      title: "Guide",
      sourceContentType: "text/html",
      contentType: "text/markdown",
      textContent: "Install the package first.",
      links: [],
      errors: [],
      chunks: [
        {
          types: ["text"],
          content: "Install the package first.",
          section: { level: 1, path: ["Guide"] },
        },
      ],
    },
  };
}

/** Resolves to `true` only when `A` and `B` are exactly the same type. */
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/** Fails typecheck unless the assertion it wraps resolved to `true`. */
type Expect<T extends true> = T;

// The public progress shape never carries the processed page content, while
// the internal event keeps it: PipelineWorker stores pages from `result`.
type _PublicProgressResultIsNull = Expect<
  Equal<PublicScraperProgressEvent["result"], null>
>;
type _InternalProgressResultKeepsContent = Expect<
  Equal<ScraperProgressEvent["result"], ScrapeResult | null>
>;

describe("PipelineManager", () => {
  let appConfig: AppConfig;
  let eventBus: EventBusService;
  let store: DocumentManagementService;
  let manager: PipelineManager;
  /** The scrape every job runs; each test decides what it does. */
  let scrape: MockInstance<ScraperService["scrape"]>;
  let statusEvents: PipelineJob[];

  function createManager(
    options: { interruptedJobs?: InterruptedJobs; concurrency?: number } = {},
  ) {
    appConfig.scraper.maxConcurrency = options.concurrency ?? 1;
    return new PipelineManager(store, eventBus, {
      interruptedJobs: options.interruptedJobs ?? "fail",
      appConfig,
    });
  }

  /**
   * Makes every scrape wait until it is released or its job is cancelled, the
   * way a real crawl stops at the next page once its signal aborts.
   */
  function holdScrapes(): () => void {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    scrape.mockImplementation(async (_options, _onProgress, signal) => {
      if (!signal?.aborted) {
        await new Promise<void>((resolve) => {
          void released.then(resolve);
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return { rejections: [] };
    });
    return release;
  }

  /**
   * Makes the next job store one page and holds that write open until
   * `release()`, the way a job can still be storing a page when it is
   * cancelled. Resolves `writing` once the write has started.
   */
  function holdPageWrite() {
    const writing = deferred();
    const gate = deferred();
    const write = store.addScrapeResultByVersionId.bind(store);
    vi.spyOn(store, "addScrapeResultByVersionId").mockImplementationOnce(
      async (...args) => {
        writing.resolve();
        await gate.promise;
        return write(...args);
      },
    );
    scrape.mockImplementationOnce(async (_options, onProgress) => {
      await onProgress(storedPage());
      return { rejections: [] };
    });
    return { writing: writing.promise, release: gate.resolve };
  }

  /**
   * Resolves once the manager has announced the status. The announcement comes
   * after the store write, so the transition is complete by then.
   */
  function reachStatus(jobId: string, status: PipelineJobStatus): Promise<void> {
    const reached = (job: PipelineJob) => job.id === jobId && job.status === status;
    if (statusEvents.some(reached)) return Promise.resolve();
    return new Promise((resolve) => {
      const off = eventBus.on(EventType.JOB_STATUS_CHANGE, (job) => {
        if (reached(job)) {
          off();
          resolve();
        }
      });
    });
  }

  async function statusOf(jobId: string) {
    return (await manager.getJob(jobId))?.status;
  }

  /** Seeds a version as an earlier run would have left it. */
  async function seedVersion(
    library: string,
    version: string,
    status: VersionStatus,
    seed: {
      options?: Partial<ScraperOptions> | null;
      pages?: Array<{
        url: string;
        depth: number;
        etag: string | null;
        contentUrl?: string;
      }>;
    } = {},
  ): Promise<number> {
    const versionId = await store.ensureVersion({ library, version });
    if (seed.options !== null) {
      await store.storeScraperOptions(versionId, {
        ...scrapeOptions(library, version),
        ...seed.options,
      });
    }
    // The scrape cleared the version before it stored the pages
    await store.removeAllDocumentsByVersionId(versionId);
    for (const page of seed.pages ?? []) {
      await store.addEmptyPage(library, version, page.depth, {
        url: page.url,
        contentUrl: page.contentUrl,
        title: page.url,
        sourceContentType: "text/html",
        contentType: "text/html",
        etag: page.etag,
        lastModified: null,
      });
    }
    await store.updateVersionStatus(versionId, status);
    return versionId;
  }

  beforeEach(async () => {
    appConfig = loadConfig();
    appConfig.app.storePath = ":memory:";
    appConfig.app.embeddingModel = "";
    eventBus = new EventBusService();
    store = new DocumentManagementService(eventBus, appConfig);
    await store.initialize();

    scrape = vi
      .spyOn(ScraperService.prototype, "scrape")
      .mockResolvedValue({ rejections: [] });
    statusEvents = [];
    eventBus.on(EventType.JOB_STATUS_CHANGE, (job) => {
      statusEvents.push(job);
    });

    manager = createManager();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await manager.stop();
    // Settle whatever a test left queued or held, so no job writes to the store
    // after it closes.
    const jobs = await manager.getJobs();
    for (const job of jobs) {
      await manager.cancelJob(job.id);
    }
    await Promise.all(
      jobs.map((job) => manager.waitForJobCompletion(job.id).catch(() => {})),
    );
    await store.shutdown();
    vi.restoreAllMocks();
  });

  describe("enqueueScrapeJob", () => {
    it("queues the job and records it in the store", async () => {
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));

      const job = await manager.getJob(jobId);
      expect(job).toMatchObject({
        status: PipelineJobStatus.QUEUED,
        library: "libA",
        version: "1.0",
        sourceUrl: SOURCE_URL,
        versionStatus: VersionStatus.QUEUED,
      });
      const versionId = await store.ensureVersion({ library: "libA", version: "1.0" });
      expect((await store.getVersionById(versionId))?.status).toBe(VersionStatus.QUEUED);
      expect((await store.getScraperOptions(versionId))?.sourceUrl).toBe(SOURCE_URL);
    });

    it("treats a null, undefined or empty version as unversioned", async () => {
      // A distinct library per case, so no case finds another's version.
      const cases = [
        { library: "libA", version: null },
        { library: "libB", version: undefined },
        { library: "libC", version: "" },
      ];

      for (const { library, version } of cases) {
        const label = String(JSON.stringify(version));
        const jobId = await manager.enqueueScrapeJob(
          library,
          version,
          scrapeOptions(library, ""),
        );

        expect.soft((await manager.getJob(jobId))?.version, label).toBeNull();
        const versionId = await store.ensureVersion({ library, version: "" });
        expect
          .soft((await store.getVersionById(versionId))?.status, label)
          .toBe(VersionStatus.QUEUED);
      }
    });

    it.each([
      ["defaults scrapeMode to auto", {}, ScrapeMode.Auto],
      // Hash routes only exist in a rendered page.
      [
        "upgrades fetch to playwright when hashes are preserved",
        { scrapeMode: ScrapeMode.Fetch, preserveHashes: true },
        ScrapeMode.Playwright,
      ],
    ])("%s", async (_label, overrides, expectedMode) => {
      const jobId = await manager.enqueueScrapeJob(
        "libA",
        "1.0",
        scrapeOptions("libA", "1.0", overrides),
      );

      expect((await manager.getJob(jobId))?.scraperOptions?.scrapeMode).toBe(
        expectedMode,
      );
    });

    it("queues the job even when the store cannot record its status", async () => {
      vi.spyOn(store, "updateVersionStatus").mockRejectedValue(new Error("DB error"));

      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));

      expect(await statusOf(jobId)).toBe(PipelineJobStatus.QUEUED);
    });

    it("logs a failed restore and still surfaces the enqueue error", async () => {
      // A first job holds the version; a replacing enqueue claims it again.
      await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));

      const errorLog = vi.spyOn(logger, "error").mockImplementation(() => {});
      vi.spyOn(store, "restoreVersionStatusIfQueued").mockRejectedValue(
        new Error("restore exploded"),
      );
      // Stopping the previous job fails, so the replacing enqueue fails
      // before its job is registered and the catch tries to restore.
      vi.spyOn(manager, "cancelJob").mockRejectedValueOnce(new Error("cancel exploded"));

      await expect(
        manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"), {
          onExisting: "replace",
        }),
      ).rejects.toThrow("cancel exploded");

      // The restore failure is logged, naming the version, and the original
      // enqueue error (asserted above) is the one that propagates.
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining("libA"));
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining("restore exploded"));
    });
  });

  describe("removeVersion", () => {
    /** A promise with its resolve function, to hold a store call open. */
    it("cancels the version's running job and removes the version once it has ended", async () => {
      holdScrapes();
      await manager.start();
      const jobId = await manager.enqueueScrapeJob(
        "React",
        "19.0",
        scrapeOptions("React", "19.0"),
      );
      await reachStatus(jobId, PipelineJobStatus.RUNNING);

      // Matched however the library and version are padded or cased.
      await manager.removeVersion(" react ", " 19.0 ");

      expect(await statusOf(jobId)).toBe(PipelineJobStatus.CANCELLED);
      expect(await store.listLibraries()).toEqual([]);
    });

    it("waits for a job already being cancelled before removing its version", async () => {
      const write = holdPageWrite();
      await manager.start();
      const jobId = await manager.enqueueScrapeJob(
        "React",
        "19.0",
        scrapeOptions("React", "19.0"),
      );
      await write.writing;
      await manager.cancelJob(jobId);
      expect(await statusOf(jobId)).toBe(PipelineJobStatus.CANCELLING);

      const removed = manager.removeVersion("React", "19.0");
      await new Promise((resolve) => setImmediate(resolve));
      write.release();
      await removed;
      await manager.waitForJobCompletion(jobId);

      // The page stored after the cancel would otherwise bring the version back
      expect(await store.listLibraries()).toEqual([]);
      expect(await statusOf(jobId)).toBe(PipelineJobStatus.CANCELLED);
    });

    it("waits for an enqueue in progress, then cancels the job it registered", async () => {
      const gate = deferred();
      const claim = store.claimVersion.bind(store);
      vi.spyOn(store, "claimVersion").mockImplementationOnce(async (...args) => {
        await gate.promise;
        return claim(...args);
      });

      const enqueued = manager.enqueueScrapeJob(
        "React",
        "19.0",
        scrapeOptions("React", "19.0"),
      );
      const removed = manager.removeVersion("React", "19.0");
      gate.resolve();
      const jobId = await enqueued;
      await removed;

      expect(await statusOf(jobId)).toBe(PipelineJobStatus.CANCELLED);
      expect(await store.listLibraries()).toEqual([]);
    });

    it("keeps a refresh in progress from bringing back a version removed meanwhile", async () => {
      await seedVersion("React", "19.0", VersionStatus.COMPLETED, {
        pages: [{ url: `${SOURCE_URL}/guide`, depth: 0, etag: null }],
      });
      const reading = deferred();
      const gate = deferred();
      const readOptions = store.getScraperOptions.bind(store);
      vi.spyOn(store, "getScraperOptions").mockImplementationOnce(async (...args) => {
        reading.resolve();
        await gate.promise;
        return readOptions(...args);
      });

      const refreshed = manager.enqueueRefreshJob("React", "19.0");
      // The refresh has read the version and its pages but registered no job yet
      await reading.promise;
      const removed = manager.removeVersion("React", "19.0");
      await new Promise((resolve) => setImmediate(resolve));
      gate.resolve();
      const jobId = await refreshed;
      await removed;

      expect(await statusOf(jobId)).toBe(PipelineJobStatus.CANCELLED);
      expect(await store.listLibraries()).toEqual([]);
    });

    it("holds an enqueue of the same version until the removal is done", async () => {
      await seedVersion("React", "19.0", VersionStatus.COMPLETED);
      const gate = deferred();
      const remove = store.removeVersion.bind(store);
      vi.spyOn(store, "removeVersion").mockImplementationOnce(async (...args) => {
        await gate.promise;
        return remove(...args);
      });
      const claim = vi.spyOn(store, "claimVersion");

      const removed = manager.removeVersion("React", "19.0");
      const enqueued = manager.enqueueScrapeJob(
        "React",
        "19.0",
        scrapeOptions("React", "19.0"),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(claim).not.toHaveBeenCalled();

      gate.resolve();
      await removed;
      // The version is gone, so the default reject-version claim succeeds
      const jobId = await enqueued;
      expect(await statusOf(jobId)).toBe(PipelineJobStatus.QUEUED);
    });
  });

  describe("overwrite protection", () => {
    it.each([
      ["queued by an earlier enqueue", false],
      ["stored by an earlier run", true],
    ])("rejects a version %s and leaves its job alone", async (_label, stored) => {
      if (stored) await seedVersion("React", "19.0.0", VersionStatus.COMPLETED);
      const firstId = stored
        ? undefined
        : await manager.enqueueScrapeJob("React", "19.0.0", scrapeOptions("React"));

      await expect(
        manager.enqueueScrapeJob("react", "19.0.0", scrapeOptions("react")),
      ).rejects.toBeInstanceOf(VersionAlreadyExistsError);

      const jobs = await manager.getJobs();
      expect(jobs.map((job) => job.id)).toEqual(firstId ? [firstId] : []);
      if (firstId) expect(await statusOf(firstId)).toBe(PipelineJobStatus.QUEUED);
    });

    it("appends into an existing version, since appending clears nothing", async () => {
      await seedVersion("React", "19.0.0", VersionStatus.COMPLETED);

      const jobId = await manager.enqueueScrapeJob(
        "React",
        "19.0.0",
        scrapeOptions("React", "19.0.0", { clean: false }),
      );

      expect(await statusOf(jobId)).toBe(PipelineJobStatus.QUEUED);
    });

    it("still rejects an append when the caller refuses an existing library", async () => {
      await seedVersion("React", "18.0.0", VersionStatus.COMPLETED);

      await expect(
        manager.enqueueScrapeJob(
          "React",
          "19.0.0",
          scrapeOptions("React", "19.0.0", { clean: false }),
          { onExisting: "reject-library" },
        ),
      ).rejects.toBeInstanceOf(LibraryAlreadyExistsError);
    });

    it("reports a job under the library's stored display name", async () => {
      await seedVersion("React", "18.0.0", VersionStatus.COMPLETED);

      const jobId = await manager.enqueueScrapeJob(
        "react",
        "19.0.0",
        scrapeOptions("react"),
      );

      expect((await manager.getJob(jobId))?.library).toBe("React");
    });
  });

  describe("replacing a job in flight", () => {
    // The store buckets by folded library name and normalized version label, so
    // two jobs that differ only in spelling would clean and write one bucket in
    // parallel, the second deleting what the first had written.
    it("supersedes a queued job for the same library and version however it is spelled", async () => {
      // A distinct library per case, so the cases do not supersede each other.
      const cases = [
        {
          label: "the same library and version",
          first: ["libA", "1.0"],
          second: ["libA", "1.0"],
        },
        {
          label: "an unversioned library",
          first: ["libB", undefined],
          second: ["libB", null],
        },
        {
          label: "a differently spelled version",
          first: ["libC", " LATEST "],
          second: ["libC", "latest"],
        },
        {
          label: "a differently cased library",
          first: ["LibD", "1.0"],
          second: [" libd ", "1.0"],
        },
      ] as const;

      for (const { label, first, second } of cases) {
        const firstId = await manager.enqueueScrapeJob(
          first[0],
          first[1],
          scrapeOptions(first[0]),
        );
        const secondId = await manager.enqueueScrapeJob(
          second[0],
          second[1],
          scrapeOptions(second[0]),
          { onExisting: "replace" },
        );

        expect.soft(await statusOf(firstId), label).toBe(PipelineJobStatus.CANCELLED);
        expect.soft(await statusOf(secondId), label).toBe(PipelineJobStatus.QUEUED);
      }
    });

    it("supersedes a running job for the same library and version, then runs the new one", async () => {
      const release = holdScrapes();
      await manager.start();
      const firstId = await manager.enqueueScrapeJob(
        "libA",
        "1.0",
        scrapeOptions("libA"),
      );
      await reachStatus(firstId, PipelineJobStatus.RUNNING);

      const secondId = await manager.enqueueScrapeJob(
        "libA",
        "1.0",
        scrapeOptions("libA"),
        { onExisting: "replace" },
      );
      await manager.waitForJobCompletion(firstId);
      await reachStatus(secondId, PipelineJobStatus.RUNNING);
      release();
      await manager.waitForJobCompletion(secondId);

      expect(await statusOf(firstId)).toBe(PipelineJobStatus.CANCELLED);
      expect(await statusOf(secondId)).toBe(PipelineJobStatus.COMPLETED);
    });

    it("keeps the superseded job's last page out of the new job's version", async () => {
      // With room for both, the new job could otherwise start next to the old one
      manager = createManager({ concurrency: 2 });
      const write = holdPageWrite();
      await manager.start();
      const firstId = await manager.enqueueScrapeJob(
        "libA",
        "1.0",
        scrapeOptions("libA"),
      );
      await write.writing;

      const replaced = manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"), {
        onExisting: "replace",
      });
      await new Promise((resolve) => setImmediate(resolve));
      write.release();
      const secondId = await replaced;
      await manager.waitForJobCompletion(secondId);
      await manager.waitForJobCompletion(firstId);

      const versionId = await store.ensureVersion({ library: "libA", version: "1.0" });
      expect(await store.getPagesByVersionId(versionId)).toEqual([]);
    });

    it("keeps jobs for different versions of a library", async () => {
      const firstId = await manager.enqueueScrapeJob(
        "libA",
        "1.0",
        scrapeOptions("libA"),
      );
      await manager.enqueueScrapeJob("libA", "2.0", scrapeOptions("libA", "2.0"));

      expect(await statusOf(firstId)).toBe(PipelineJobStatus.QUEUED);
    });
  });

  describe("running jobs", () => {
    it("runs an enqueued job to completion, announcing each status change", async () => {
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await manager.waitForJobCompletion(jobId);

      expect(
        statusEvents.filter((job) => job.id === jobId).map((job) => job.status),
      ).toEqual([
        PipelineJobStatus.QUEUED,
        PipelineJobStatus.RUNNING,
        PipelineJobStatus.COMPLETED,
      ]);
      const job = await manager.getJob(jobId);
      expect(job?.startedAt).toBeInstanceOf(Date);
      expect(job?.finishedAt).toBeInstanceOf(Date);
      const versionId = await store.ensureVersion({ library: "libA", version: "1.0" });
      expect((await store.getVersionById(versionId))?.status).toBe(
        VersionStatus.COMPLETED,
      );
    });

    it("fails the job when the scrape throws, and rejects its completion", async () => {
      scrape.mockRejectedValue(new Error("fail"));
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await expect(manager.waitForJobCompletion(jobId)).rejects.toThrow("fail");

      const job = await manager.getJob(jobId);
      expect(job?.status).toBe(PipelineJobStatus.FAILED);
      expect(job?.error?.message).toBe("fail");
      const versionId = await store.ensureVersion({ library: "libA", version: "1.0" });
      expect(await store.getVersionById(versionId)).toMatchObject({
        status: VersionStatus.FAILED,
        error_message: "fail",
      });
    });

    it("starts the next queued job when a job finishes at concurrency 1", async () => {
      const release = holdScrapes();
      await manager.start();
      const firstId = await manager.enqueueScrapeJob(
        "libA",
        "1.0",
        scrapeOptions("libA"),
      );
      const secondId = await manager.enqueueScrapeJob(
        "libB",
        "1.0",
        scrapeOptions("libB"),
      );
      await reachStatus(firstId, PipelineJobStatus.RUNNING);

      expect(await statusOf(secondId)).toBe(PipelineJobStatus.QUEUED);

      release();
      await manager.waitForJobCompletion(firstId);
      await manager.waitForJobCompletion(secondId);
      expect(await statusOf(secondId)).toBe(PipelineJobStatus.COMPLETED);
    });

    it("runs jobs in parallel up to the configured concurrency", async () => {
      manager = createManager({ concurrency: 2 });
      holdScrapes();
      await manager.start();
      const firstId = await manager.enqueueScrapeJob(
        "libA",
        "1.0",
        scrapeOptions("libA"),
      );
      const secondId = await manager.enqueueScrapeJob(
        "libB",
        "1.0",
        scrapeOptions("libB"),
      );

      await reachStatus(firstId, PipelineJobStatus.RUNNING);
      await reachStatus(secondId, PipelineJobStatus.RUNNING);
    });

    it("leaves jobs queued after stop and runs them on the next start", async () => {
      await manager.start();
      await manager.stop();

      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      expect(await statusOf(jobId)).toBe(PipelineJobStatus.QUEUED);
      expect(scrape).not.toHaveBeenCalled();

      await manager.start();
      await manager.waitForJobCompletion(jobId);
      expect(await statusOf(jobId)).toBe(PipelineJobStatus.COMPLETED);
    });

    it("keeps jobs enqueued before start() out of interrupted-job recovery", async () => {
      manager = createManager({ interruptedJobs: "recover" });
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      anHourLater();

      await manager.start();
      await manager.waitForJobCompletion(jobId);

      expect(await statusOf(jobId)).toBe(PipelineJobStatus.COMPLETED);
      expect(await manager.getJobs()).toHaveLength(1);
    });
  });

  describe("progress", () => {
    function scrapeReporting(...events: ScraperProgressEvent[]) {
      scrape.mockImplementation(async (_options, onProgress) => {
        for (const event of events) {
          await onProgress(event);
        }
        return { rejections: [] };
      });
    }

    it("keeps the latest progress on the job, in the store and on the event bus", async () => {
      const progressEvents: PublicScraperProgressEvent[] = [];
      eventBus.on(EventType.JOB_PROGRESS, ({ progress }) => {
        progressEvents.push(progress);
      });
      scrapeReporting(progress(1, 4), progress(3, 4));
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await manager.waitForJobCompletion(jobId);

      expect(await manager.getJob(jobId)).toMatchObject({
        progress: progress(3, 4),
        progressPages: 3,
        progressMaxPages: 4,
        progressPagesIndexed: 2,
      });
      const versionId = await store.ensureVersion({ library: "libA", version: "1.0" });
      expect(await store.getVersionById(versionId)).toMatchObject({
        progress_pages: 3,
        progress_max_pages: 4,
      });
      expect(progressEvents).toEqual([progress(1, 4), progress(3, 4)]);
    });

    it("leaves the processed page content out of the public job", async () => {
      const publicProgress: Array<PublicScraperProgressEvent | null> = [];
      eventBus.on(EventType.JOB_PROGRESS, ({ job, progress }) => {
        publicProgress.push(job.progress, progress);
      });
      scrapeReporting(storedPage("/first"));
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await manager.waitForJobCompletion(jobId);

      const [listed] = await manager.getJobs();
      expect((await manager.getJob(jobId))?.progress).toMatchObject({
        currentUrl: `${SOURCE_URL}/first`,
        outcome: PageOutcome.Stored,
        result: null,
      });
      expect(listed.progress?.result).toBeNull();
      expect(publicProgress.map((event) => event?.result)).toEqual([null, null]);
    });

    describe("custom request headers", () => {
      const SECRET = "Bearer s3cret-token";
      const withHeaders = () => ({
        ...scrapeOptions("libA"),
        headers: { Authorization: SECRET },
      });

      it("leaves them out of getJob, getJobs and job events", async () => {
        const reportedJobs: PipelineJob[] = [];
        eventBus.on(EventType.JOB_PROGRESS, ({ job }) => {
          reportedJobs.push(job);
        });
        scrapeReporting(progress(1, 1));
        await manager.start();
        const jobId = await manager.enqueueScrapeJob("libA", "1.0", withHeaders());
        await manager.waitForJobCompletion(jobId);

        reportedJobs.push(...statusEvents, ...(await manager.getJobs()));
        const job = await manager.getJob(jobId);
        if (job) reportedJobs.push(job);

        expect(job?.scraperOptions?.url).toBe(SOURCE_URL);
        expect(reportedJobs.length).toBeGreaterThan(3);
        expect(JSON.stringify(reportedJobs)).not.toContain(SECRET);
      });

      it("still sends them with the scrape and keeps them in the stored options", async () => {
        await manager.start();
        const jobId = await manager.enqueueScrapeJob("libA", "1.0", withHeaders());
        await manager.waitForJobCompletion(jobId);

        expect(scrape.mock.calls[0][0].headers).toEqual({ Authorization: SECRET });
        const versionId = await store.ensureVersion({ library: "libA", version: "1.0" });
        expect((await store.getScraperOptions(versionId))?.options.headers).toEqual({
          Authorization: SECRET,
        });
      });
    });

    it("keeps progress and completes the job when the store cannot record progress", async () => {
      vi.spyOn(store, "updateVersionProgress").mockRejectedValue(new Error("DB error"));
      scrapeReporting(progress(2, 5));
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await manager.waitForJobCompletion(jobId);

      expect(await manager.getJob(jobId)).toMatchObject({
        status: PipelineJobStatus.COMPLETED,
        progressPages: 2,
        progressMaxPages: 5,
      });
    });
  });

  describe("storing pages", () => {
    function scrapeReporting(...events: ScraperProgressEvent[]) {
      scrape.mockImplementation(async (_options, onProgress) => {
        for (const event of events) {
          await onProgress(event);
        }
        return { rejections: [] };
      });
    }

    /** The URLs the store holds for `library`@1.0. */
    async function storedUrls(library: string): Promise<string[]> {
      const versionId = await store.ensureVersion({ library, version: "1.0" });
      return (await store.getPagesByVersionId(versionId)).map((page) => page.url).sort();
    }

    it("keeps an explicit library favicon when another entry page declares none", async () => {
      const first = storedPage();
      await manager.start();
      scrapeReporting({
        ...first,
        depth: 0,
        result: first.result && {
          ...first.result,
          faviconUrl: "https://example.com/real.png",
        },
      });
      const firstJob = await manager.enqueueScrapeJob(
        "libA",
        "1.0",
        scrapeOptions("libA"),
      );
      await manager.waitForJobCompletion(firstJob);
      expect((await store.listLibraries())[0]?.faviconUrl).toBe(
        "https://example.com/real.png",
      );

      scrapeReporting({ ...storedPage(), depth: 0 });
      const secondJob = await manager.enqueueScrapeJob(
        "libA",
        "2.0",
        scrapeOptions("libA", "2.0"),
      );
      await manager.waitForJobCompletion(secondJob);
      expect((await store.listLibraries())[0]?.faviconUrl).toBe(
        "https://example.com/real.png",
      );
    });

    it("stores the page a stored progress event carries", async () => {
      scrapeReporting(storedPage());
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await manager.waitForJobCompletion(jobId);

      expect(await statusOf(jobId)).toBe(PipelineJobStatus.COMPLETED);
      expect(await storedUrls("libA")).toEqual([`${SOURCE_URL}/guide`]);
    });

    it.each([
      ["storing content", "addScrapeResultByVersionId", storedPage("/first")],
      ["recording an empty page", "addEmptyPageByVersionId", emptyPage("/first")],
    ] as const)(
      "reports a failure %s and continues the job",
      async (_label, method, failingPage) => {
        vi.spyOn(store, method).mockRejectedValueOnce(new Error("Database error"));
        vi.mocked(logger.warn).mockClear();
        scrapeReporting(failingPage, storedPage("/second"));
        await manager.start();

        const jobId = await manager.enqueueScrapeJob(
          "libA",
          "1.0",
          scrapeOptions("libA"),
        );
        await manager.waitForJobCompletion(jobId);

        expect(await statusOf(jobId)).toBe(PipelineJobStatus.COMPLETED);
        expect(await storedUrls("libA")).toEqual([`${SOURCE_URL}/second`]);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("Database error"),
        );
      },
    );

    // Leaving the documents of a deleted page behind would corrupt the index.
    it("fails the job when it cannot delete a page the source no longer serves", async () => {
      const versionId = await seedVersion("libA", "1.0", VersionStatus.COMPLETED, {
        pages: [{ url: `${SOURCE_URL}/gone`, depth: 1, etag: null }],
      });
      const [page] = await store.getPagesByVersionId(versionId);
      vi.spyOn(store, "deletePage").mockRejectedValueOnce(new Error("Database error"));
      scrapeReporting({
        ...progress(1, 1),
        currentUrl: `${SOURCE_URL}/gone`,
        outcome: PageOutcome.Absent,
        deleted: true,
        pageId: page?.id,
      });
      await manager.start();

      const jobId = await manager.enqueueRefreshJob("libA", "1.0");

      await expect(manager.waitForJobCompletion(jobId)).rejects.toThrow("Database error");
      expect((await manager.getJob(jobId))?.error?.message).toBe("Database error");
      expect(await storedUrls("libA")).toEqual([`${SOURCE_URL}/gone`]);
    });

    it("stores nothing for a stored outcome without content or for a failed page", async () => {
      const versionId = await seedVersion("libA", "1.0", VersionStatus.COMPLETED, {
        pages: [{ url: `${SOURCE_URL}/kept`, depth: 1, etag: '"v1"' }],
      });
      const [page] = await store.getPagesByVersionId(versionId);
      const writes = [
        vi.spyOn(store, "addScrapeResultByVersionId"),
        vi.spyOn(store, "addEmptyPageByVersionId"),
        vi.spyOn(store, "deletePage"),
      ];
      scrapeReporting(
        { ...progress(1, 2), outcome: PageOutcome.Stored, result: null },
        { ...progress(2, 2), outcome: PageOutcome.Failed, pageId: page?.id },
      );
      await manager.start();

      const jobId = await manager.enqueueRefreshJob("libA", "1.0");
      await manager.waitForJobCompletion(jobId);

      expect(await statusOf(jobId)).toBe(PipelineJobStatus.COMPLETED);
      for (const write of writes) expect(write).not.toHaveBeenCalled();
      expect(await store.getPagesByVersionId(versionId)).toEqual([page]);
    });

    it("stops a cancelled job at its next page without storing or reporting it", async () => {
      const progressEvents: PublicScraperProgressEvent[] = [];
      eventBus.on(EventType.JOB_PROGRESS, ({ progress }) => {
        progressEvents.push(progress);
      });
      scrape.mockImplementation(async (_options, onProgress) => {
        const [job] = await manager.getJobs();
        if (job) await manager.cancelJob(job.id);
        await onProgress(storedPage());
        return { rejections: [] };
      });
      await manager.start();

      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await manager.waitForJobCompletion(jobId);

      expect(await statusOf(jobId)).toBe(PipelineJobStatus.CANCELLED);
      expect(await storedUrls("libA")).toEqual([]);
      expect(progressEvents).toEqual([]);
    });
  });

  describe("cancellation", () => {
    it("cancels a queued job, resolves its completion and never runs it", async () => {
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));

      await manager.cancelJob(jobId);
      await manager.start();

      await expect(manager.waitForJobCompletion(jobId)).resolves.toBeUndefined();
      const job = await manager.getJob(jobId);
      expect(job?.status).toBe(PipelineJobStatus.CANCELLED);
      expect(job?.finishedAt).toBeInstanceOf(Date);
      expect(scrape).not.toHaveBeenCalled();
    });

    it("cancels a running job through its signal and resolves its completion", async () => {
      holdScrapes();
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await reachStatus(jobId, PipelineJobStatus.RUNNING);

      await manager.cancelJob(jobId);

      await expect(manager.waitForJobCompletion(jobId)).resolves.toBeUndefined();
      expect(
        statusEvents.filter((job) => job.id === jobId).map((job) => job.status),
      ).toEqual([
        PipelineJobStatus.QUEUED,
        PipelineJobStatus.RUNNING,
        PipelineJobStatus.CANCELLING,
        PipelineJobStatus.CANCELLED,
      ]);
      const versionId = await store.ensureVersion({ library: "libA", version: "1.0" });
      expect((await store.getVersionById(versionId))?.status).toBe(
        VersionStatus.CANCELLED,
      );
    });

    it("leaves a finished job as it is", async () => {
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await manager.waitForJobCompletion(jobId);

      await manager.cancelJob(jobId);

      expect(await statusOf(jobId)).toBe(PipelineJobStatus.COMPLETED);
    });

    it("ignores cancelling an unknown job id but rejects waiting for it", async () => {
      await expect(manager.cancelJob("unknown")).resolves.toBeUndefined();
      await expect(manager.waitForJobCompletion("unknown")).rejects.toBeInstanceOf(
        PipelineStateError,
      );
    });
  });

  describe("job metrics", () => {
    let provider: TestMeterProvider;

    beforeEach(() => {
      provider = new TestMeterProvider();
      provider.register();
    });

    afterEach(() => {
      provider.unregister();
    });

    /** How many jobs of one kind ended in one status. */
    function finished(kind: string, status: string): number {
      return provider.sum("docs_mcp.jobs.finished", {
        "docs_mcp.job.kind": kind,
        "docs_mcp.job.status": status,
      });
    }

    /** How many durations were recorded for one kind and status. */
    function timed(kind: string, status: string): number {
      return provider.of("docs_mcp.jobs.duration", {
        "docs_mcp.job.kind": kind,
        "docs_mcp.job.status": status,
      }).length;
    }

    it("counts a completed scrape and times it", async () => {
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await manager.waitForJobCompletion(jobId);

      expect(finished("scrape", "completed")).toBe(1);
      expect(timed("scrape", "completed")).toBe(1);
    });

    it("counts a failed scrape and times it", async () => {
      scrape.mockRejectedValue(new Error("fail"));
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await expect(manager.waitForJobCompletion(jobId)).rejects.toThrow("fail");

      expect(finished("scrape", "failed")).toBe(1);
      expect(timed("scrape", "failed")).toBe(1);
      expect(finished("scrape", "completed")).toBe(0);
    });

    it("counts a job cancelled while queued, with no duration since it never started", async () => {
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));

      await manager.cancelJob(jobId);

      expect(finished("scrape", "cancelled")).toBe(1);
      expect(timed("scrape", "cancelled")).toBe(0);
    });

    it("counts a job cancelled while running, with its duration", async () => {
      holdScrapes();
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await reachStatus(jobId, PipelineJobStatus.RUNNING);

      await manager.cancelJob(jobId);
      await manager.waitForJobCompletion(jobId);

      expect(finished("scrape", "cancelled")).toBe(1);
      expect(timed("scrape", "cancelled")).toBe(1);
    });

    it("counts a refresh under its own kind", async () => {
      await seedVersion("libA", "1.0", VersionStatus.COMPLETED, {
        pages: [{ url: `${SOURCE_URL}/page`, depth: 0, etag: null }],
      });
      await manager.start();

      const jobId = await manager.enqueueRefreshJob("libA", "1.0");
      await manager.waitForJobCompletion(jobId);

      expect(finished("refresh", "completed")).toBe(1);
      expect(timed("refresh", "completed")).toBe(1);
      expect(finished("scrape", "completed")).toBe(0);
    });

    it("counts a job once when its final status is set again", async () => {
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await manager.waitForJobCompletion(jobId);
      // No public path sets a final status twice. The guard is what keeps a
      // repeat from counting a job again, so this drives the private step.
      const internals = manager as unknown as {
        jobMap: Map<string, InternalPipelineJob>;
        updateJobStatus(
          job: InternalPipelineJob,
          status: PipelineJobStatus,
        ): Promise<void>;
      };
      const job = internals.jobMap.get(jobId);
      if (!job) throw new Error("the job is not tracked");

      await internals.updateJobStatus(job, PipelineJobStatus.COMPLETED);

      expect(finished("scrape", "completed")).toBe(1);
    });

    it("carries nothing the caller supplied: no library, version or URL", async () => {
      await manager.start();
      const jobId = await manager.enqueueScrapeJob(
        "secretlib",
        "9.9.9",
        scrapeOptions("secretlib", "9.9.9"),
      );
      await manager.waitForJobCompletion(jobId);

      expect(JSON.stringify(provider.measurements)).not.toMatch(
        /secretlib|9\.9\.9|example\.com/,
      );
    });

    it("counts each page under the outcome the scraper reported", async () => {
      const events = [
        storedPage("/a"),
        storedPage("/b"),
        { ...progress(3, 4), outcome: PageOutcome.Unchanged },
        { ...progress(4, 4), outcome: PageOutcome.Skipped },
      ];
      scrape.mockImplementation(async (_options, onProgress) => {
        for (const event of events) {
          await onProgress(event);
        }
        return { rejections: [] };
      });
      await manager.start();

      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await manager.waitForJobCompletion(jobId);

      const pages = provider.of("docs_mcp.pages.processed");
      expect(pages.map((m) => m.attributes)).toEqual([
        { "docs_mcp.outcome": "stored" },
        { "docs_mcp.outcome": "stored" },
        { "docs_mcp.outcome": "unchanged" },
        { "docs_mcp.outcome": "skipped" },
      ]);
      expect(pages.every((m) => m.value === 1)).toBe(true);
    });

    it("reports queued, running and cancelling jobs to a reader, and stops when the manager stops", async () => {
      holdScrapes();
      const jobA = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await manager.enqueueScrapeJob("libB", "1.0", scrapeOptions("libB"));
      expect(provider.observables.has("docs_mcp.jobs.active")).toBe(false);

      await manager.start();
      await reachStatus(jobA, PipelineJobStatus.RUNNING);

      // Concurrency is 1 in this suite: one job runs and the other waits
      const observed = await provider.collect("docs_mcp.jobs.active");
      expect(observed).toEqual([
        { value: 1, attributes: { "docs_mcp.job.status": "queued" } },
        { value: 1, attributes: { "docs_mcp.job.status": "running" } },
        { value: 0, attributes: { "docs_mcp.job.status": "cancelling" } },
      ]);

      await manager.stop();
      expect(await provider.collect("docs_mcp.jobs.active")).toEqual([]);
    });

    it("counts a job under cancelling from the cancel until it ends", async () => {
      const write = holdPageWrite();
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await write.writing;

      await manager.cancelJob(jobId);

      expect(await provider.collect("docs_mcp.jobs.active")).toEqual([
        { value: 0, attributes: { "docs_mcp.job.status": "queued" } },
        { value: 0, attributes: { "docs_mcp.job.status": "running" } },
        { value: 1, attributes: { "docs_mcp.job.status": "cancelling" } },
      ]);

      write.release();
      await manager.waitForJobCompletion(jobId).catch(() => {});
      expect(await provider.collect("docs_mcp.jobs.active")).toEqual([
        { value: 0, attributes: { "docs_mcp.job.status": "queued" } },
        { value: 0, attributes: { "docs_mcp.job.status": "running" } },
        { value: 0, attributes: { "docs_mcp.job.status": "cancelling" } },
      ]);
    });

    it("finishes a job although the meter throws", async () => {
      new ThrowingMeterProvider().register();
      await manager.start();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));

      await manager.waitForJobCompletion(jobId);

      expect(await statusOf(jobId)).toBe(PipelineJobStatus.COMPLETED);
    });
  });

  describe("clearCompletedJobs", () => {
    it("removes finished jobs, keeps the others and announces the change", async () => {
      const jobListChanges = vi.fn();
      eventBus.on(EventType.JOB_LIST_CHANGE, jobListChanges);
      scrape.mockRejectedValueOnce(new Error("fail"));
      await manager.start();
      const failedId = await manager.enqueueScrapeJob(
        "libA",
        "1.0",
        scrapeOptions("libA"),
      );
      await manager.waitForJobCompletion(failedId).catch(() => {});
      const completedId = await manager.enqueueScrapeJob(
        "libB",
        "1.0",
        scrapeOptions("libB"),
      );
      await manager.waitForJobCompletion(completedId);
      await manager.stop();
      const cancelledId = await manager.enqueueScrapeJob(
        "libC",
        "1.0",
        scrapeOptions("libC"),
      );
      await manager.cancelJob(cancelledId);
      const queuedId = await manager.enqueueScrapeJob(
        "libD",
        "1.0",
        scrapeOptions("libD"),
      );

      const cleared = await manager.clearCompletedJobs();

      expect(cleared).toBe(3);
      expect((await manager.getJobs()).map((job) => job.id)).toEqual([queuedId]);
      expect(jobListChanges).toHaveBeenCalledOnce();
    });

    it("returns 0 and announces nothing when no job has finished", async () => {
      const jobListChanges = vi.fn();
      eventBus.on(EventType.JOB_LIST_CHANGE, jobListChanges);
      await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));

      expect(await manager.clearCompletedJobs()).toBe(0);
      expect(jobListChanges).not.toHaveBeenCalled();
    });
  });

  describe("enqueueRefreshJob", () => {
    const pages = [
      { url: `${SOURCE_URL}/deep`, depth: 5, etag: '"deep"' },
      { url: `${SOURCE_URL}/shallow`, depth: 0, etag: null },
    ];

    it("re-checks every stored page of an unversioned library", async () => {
      await seedVersion("libA", "", VersionStatus.COMPLETED, {
        pages,
        options: { maxDepth: 2, maxPages: 50 },
      });

      const jobId = await manager.enqueueRefreshJob("libA", null);

      const job = await manager.getJob(jobId);
      expect(job?.version).toBeNull();
      expect(job?.scraperOptions).toMatchObject({ isRefresh: true, maxDepth: 2 });
      const queue = job?.scraperOptions?.initialQueue ?? [];
      expect(queue).toHaveLength(2);
      expect(queue).toEqual(
        expect.arrayContaining(
          pages.map((page) =>
            expect.objectContaining({
              url: page.url,
              depth: page.depth,
              etag: page.etag,
              pageId: expect.any(Number),
            }),
          ),
        ),
      );
    });

    it("rejects an empty version without a stored source, using its stored name", async () => {
      const cases = [
        { stored: "libA", requested: "libA", version: "1.0", message: "libA@1.0" },
        { stored: "libB", requested: "libB", version: undefined, message: "libB@latest" },
        { stored: "React", requested: "react", version: "1.0.0", message: "React@1.0.0" },
      ];

      for (const { stored, requested, version, message } of cases) {
        await seedVersion(stored, version ?? "", VersionStatus.COMPLETED, {
          options: null,
        });

        await expect
          .soft(manager.enqueueRefreshJob(requested, version), message)
          .rejects.toThrow(`No pages found for ${message}`);
      }
    });

    it.each([
      VersionStatus.FAILED,
      VersionStatus.CANCELLED,
      VersionStatus.RUNNING,
      VersionStatus.QUEUED,
    ])("re-checks every stored page of a %s version without its ETag", async (status) => {
      await seedVersion("libA", "1.0", status, { pages, options: { maxDepth: 2 } });

      const jobId = await manager.enqueueRefreshJob("libA", "1.0");

      const options = (await manager.getJob(jobId))?.scraperOptions;
      expect(options).toMatchObject({ url: SOURCE_URL, isRefresh: true, maxDepth: 2 });
      expect(options?.initialQueue?.map(({ url, etag }) => ({ url, etag }))).toEqual(
        expect.arrayContaining(pages.map(({ url }) => ({ url, etag: null }))),
      );
    });

    it("scrapes a failed or queued version without pages from scratch with its stored options", async () => {
      // A distinct library per case, so no case finds another's job.
      const cases = [
        { library: "libA", status: VersionStatus.FAILED },
        { library: "libB", status: VersionStatus.QUEUED },
      ];

      for (const { library, status } of cases) {
        await seedVersion(library, "1.0", status, { options: { maxDepth: 2 } });

        const jobId = await manager.enqueueRefreshJob(library, "1.0");

        const options = (await manager.getJob(jobId))?.scraperOptions;
        expect.soft(options, status).toMatchObject({ url: SOURCE_URL, maxDepth: 2 });
        expect.soft(options?.isRefresh, status).toBeUndefined();
        expect.soft(options?.initialQueue, status).toBeUndefined();
      }
    });

    it("rejects an unknown library without creating it", async () => {
      await expect(manager.enqueueRefreshJob("Reakt", "")).rejects.toBeInstanceOf(
        LibraryNotFoundInStoreError,
      );

      expect(await store.listLibraries()).toEqual([]);
      expect(await manager.getJobs()).toEqual([]);
    });

    it("rejects refreshing an incomplete version without stored options", async () => {
      await seedVersion("libA", "1.0", VersionStatus.FAILED, { pages, options: null });

      await expect(manager.enqueueRefreshJob("libA", "1.0")).rejects.toThrow(
        "No stored scraper options found for libA@1.0",
      );
    });

    it.each([
      ["keeps stored preserveHashes", { preserveHashes: true }, undefined, true],
      ["overrides stored preserveHashes", { preserveHashes: true }, false, false],
    ])("%s", async (_label, stored, override, expected) => {
      await seedVersion("libA", "1.0", VersionStatus.COMPLETED, {
        pages: [{ url: `${SOURCE_URL}/#/guide`, depth: 0, etag: null }],
        options: stored,
      });

      const jobId = await manager.enqueueRefreshJob("libA", "1.0", {
        preserveHashes: override,
      });

      expect((await manager.getJob(jobId))?.scraperOptions?.preserveHashes).toBe(
        expected,
      );
    });

    it("defaults scrapeMode to auto when the stored options predate it", async () => {
      // The seeded options carry no scrapeMode, like those written before it was stored.
      await seedVersion("libA", "1.0", VersionStatus.COMPLETED, {
        pages: [{ url: `${SOURCE_URL}/page`, depth: 0, etag: null }],
        options: { preserveHashes: true },
      });

      const jobId = await manager.enqueueRefreshJob("libA", "1.0");

      expect((await manager.getJob(jobId))?.scraperOptions?.scrapeMode).toBe(
        ScrapeMode.Auto,
      );
    });
  });

  describe("interrupted jobs on start", () => {
    /** Seeds a RUNNING and a QUEUED version that no process has written for an hour. */
    async function seedInterrupted() {
      const runningId = await seedVersion("lib-a", "1.0", VersionStatus.RUNNING);
      const queuedId = await seedVersion("lib-b", "2.0", VersionStatus.QUEUED);
      anHourLater();
      return { runningId, queuedId };
    }

    /** How long a version must go unwritten to count as interrupted. */
    function bound() {
      return interruptedAfterMs(appConfig.scraper.jobHeartbeatMs);
    }

    it("re-enqueues them when set to recover them", async () => {
      await seedInterrupted();
      manager = createManager({ interruptedJobs: "recover" });
      holdScrapes();

      await manager.start();

      const jobs = await manager.getJobs();
      expect(jobs.map((job) => [job.library, job.version, job.sourceUrl])).toEqual(
        expect.arrayContaining([
          ["lib-a", "1.0", SOURCE_URL],
          ["lib-b", "2.0", SOURCE_URL],
        ]),
      );
      expect(jobs).toHaveLength(2);
    });

    it("marks a version failed when recovery cannot re-enqueue it", async () => {
      const versionId = await seedVersion("lib-a", "1.0", VersionStatus.RUNNING, {
        options: null,
      });
      anHourLater();
      manager = createManager({ interruptedJobs: "recover" });

      await manager.start();

      expect(await store.getVersionById(versionId)).toMatchObject({
        status: VersionStatus.FAILED,
        error_message: expect.stringContaining("Recovery failed"),
      });
      expect(await manager.getJobs()).toEqual([]);
    });

    it("marks them failed without enqueueing when set to fail them", async () => {
      const { runningId, queuedId } = await seedInterrupted();
      manager = createManager({ interruptedJobs: "fail" });

      await manager.start();

      for (const versionId of [runningId, queuedId]) {
        expect(await store.getVersionById(versionId)).toMatchObject({
          status: VersionStatus.FAILED,
          error_message: "Job interrupted",
        });
      }
      expect(await manager.getJobs()).toEqual([]);
    });

    it("leaves them as they are when set to leave them", async () => {
      const { runningId, queuedId } = await seedInterrupted();
      manager = createManager({ interruptedJobs: "leave" });

      await manager.start();

      expect(await store.getVersionById(runningId)).toMatchObject({
        status: VersionStatus.RUNNING,
      });
      expect(await store.getVersionById(queuedId)).toMatchObject({
        status: VersionStatus.QUEUED,
      });
      expect(await manager.getJobs()).toEqual([]);
    });

    it("does not recover a version another process failed after it was read", async () => {
      const versionId = await seedVersion("lib-a", "1.0", VersionStatus.RUNNING);
      anHourLater();
      const read = store.getVersionsByStatus.bind(store);
      vi.spyOn(store, "getVersionsByStatus").mockImplementationOnce(async (statuses) => {
        const versions = await read(statuses);
        // A server starting at the same time fails it between this read and the claim
        await store.updateVersionStatus(
          versionId,
          VersionStatus.FAILED,
          "Job interrupted",
        );
        return versions;
      });
      manager = createManager({ interruptedJobs: "recover" });

      await manager.start();

      expect(await manager.getJobs()).toEqual([]);
      expect(await store.getVersionById(versionId)).toMatchObject({
        status: VersionStatus.FAILED,
        error_message: "Job interrupted",
      });
    });

    it("fails a version written within the bound once it stays unwritten past it", async () => {
      const versionId = await seedVersion("lib-a", "1.0", VersionStatus.RUNNING);
      fakeTimers();
      manager = createManager({ interruptedJobs: "fail" });
      const libraryChanged = vi.fn();
      eventBus.on(EventType.LIBRARY_CHANGE, libraryChanged);

      await manager.start();

      // Written within the bound, so it is left alone while the manager starts.
      expect((await store.getVersionById(versionId))?.status).toBe(VersionStatus.RUNNING);
      expect(libraryChanged).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(bound());

      expect(await store.getVersionById(versionId)).toMatchObject({
        status: VersionStatus.FAILED,
        error_message: "Job interrupted",
      });
      // Views are told about the failure.
      expect(libraryChanged).toHaveBeenCalled();
    });

    it("stops deciding on recently written versions once stopped", async () => {
      const versionId = await seedVersion("lib-a", "1.0", VersionStatus.RUNNING);
      fakeTimers();
      manager = createManager({ interruptedJobs: "fail" });

      await manager.start();
      await manager.stop();
      await vi.advanceTimersByTimeAsync(bound());

      expect((await store.getVersionById(versionId))?.status).toBe(VersionStatus.RUNNING);
    });
  });

  describe("heartbeat", () => {
    let markAlive: MockInstance<DocumentManagementService["markVersionsAlive"]>;

    beforeEach(async () => {
      markAlive = vi.spyOn(store, "markVersionsAlive");
      fakeTimers();
      await manager.start();
    });

    /** Starts a job that runs until the test ends, and returns its version. */
    async function startHeldJob(): Promise<number | undefined> {
      holdScrapes();
      const jobId = await manager.enqueueScrapeJob("libA", "1.0", scrapeOptions("libA"));
      await reachStatus(jobId, PipelineJobStatus.RUNNING);
      return (await manager.getJob(jobId))?.versionId;
    }

    it("marks the versions of its unfinished jobs alive on every interval", async () => {
      const versionId = await startHeldJob();

      await vi.advanceTimersByTimeAsync(2 * appConfig.scraper.jobHeartbeatMs);

      expect(markAlive.mock.calls).toEqual([[[versionId]], [[versionId]]]);
    });

    it("stops marking jobs alive once stopped", async () => {
      await startHeldJob();

      await manager.stop();
      await vi.advanceTimersByTimeAsync(2 * appConfig.scraper.jobHeartbeatMs);

      expect(markAlive).not.toHaveBeenCalled();
    });
  });
});
