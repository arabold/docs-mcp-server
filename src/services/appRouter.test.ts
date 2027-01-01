import { TRPCError } from "@trpc/server";
import { describe, expect, it, vi } from "vitest";
import type { EventBusService } from "../events";
import type { IPipeline } from "../pipeline/trpc/interfaces";
import type { ScraperOptions } from "../scraper/types";
import type { IDocumentManagement } from "../store/trpc/interfaces";
import { appRouter, createAppRouterContext, READ_ONLY_MESSAGE } from "./appRouter";
import type { SystemInfo } from "./systemInfo";

const OPTIONS: ScraperOptions = { url: "https://x.dev", library: "x", version: "" };

/** A caller on a server started with `readOnly`, backed by mocks that record writes. */
function setup(readOnly: boolean) {
  const pipeline = {
    enqueueScrapeJob: vi.fn().mockResolvedValue("job-1"),
    enqueueRefreshJob: vi.fn().mockResolvedValue("job-2"),
    getJobs: vi.fn().mockResolvedValue([]),
    cancelJob: vi.fn().mockResolvedValue(undefined),
    clearCompletedJobs: vi.fn().mockResolvedValue(0),
    removeVersion: vi.fn().mockResolvedValue(undefined),
    removeLibrary: vi.fn().mockResolvedValue(undefined),
  };
  const docService = {
    listLibraries: vi.fn().mockResolvedValue([]),
    validateLibraryExists: vi.fn().mockResolvedValue(undefined),
    renameLibrary: vi.fn().mockResolvedValue(undefined),
    compact: vi.fn().mockResolvedValue(undefined),
    updateVersionStatus: vi.fn().mockResolvedValue(undefined),
    updateVersionProgress: vi.fn().mockResolvedValue(undefined),
    storeScraperOptions: vi.fn().mockResolvedValue(undefined),
  };
  const caller = appRouter.createCaller(
    createAppRouterContext({
      pipeline: pipeline as unknown as IPipeline,
      docService: docService as unknown as IDocumentManagement,
      eventBus: {} as EventBusService,
      systemInfo: { readOnly } as SystemInfo,
    }),
  );
  return { caller, pipeline, docService };
}

describe("appRouter on a read-only server", () => {
  it("refuses every write with FORBIDDEN and leaves the backend untouched", async () => {
    const { caller, pipeline, docService } = setup(true);
    const writes: Array<[string, () => Promise<unknown>]> = [
      [
        "enqueueScrapeJob",
        () => caller.enqueueScrapeJob({ library: "x", options: OPTIONS }),
      ],
      ["enqueueRefreshJob", () => caller.enqueueRefreshJob({ library: "x" })],
      ["cancelJob", () => caller.cancelJob({ id: "job-1" })],
      ["clearCompletedJobs", () => caller.clearCompletedJobs()],
      ["removeDocs", () => caller.removeDocs({ library: "x" })],
      ["removeLibrary", () => caller.removeLibrary({ library: "x" })],
      ["renameLibrary", () => caller.renameLibrary({ library: "x", newName: "y" })],
      ["compact", () => caller.compact()],
      [
        "updateVersionStatus",
        () => caller.updateVersionStatus({ versionId: 1, status: "completed" }),
      ],
      [
        "updateVersionProgress",
        () => caller.updateVersionProgress({ versionId: 1, pages: 1, maxPages: 2 }),
      ],
      [
        "storeScraperOptions",
        () => caller.storeScraperOptions({ versionId: 1, options: {} }),
      ],
    ];

    for (const [name, call] of writes) {
      const error = await call().catch((e: unknown) => e);
      expect.soft(error, name).toBeInstanceOf(TRPCError);
      expect
        .soft(error, name)
        .toMatchObject({ code: "FORBIDDEN", message: READ_ONLY_MESSAGE });
    }
    // A new mutation must be added here or to the reads the check lets through
    const procedures = appRouter._def.procedures as Record<
      string,
      { _def?: { type?: string } }
    >;
    const mutations = Object.entries(procedures)
      .filter(([, procedure]) => procedure._def?.type === "mutation")
      .map(([name]) => name)
      .sort();
    expect(mutations).toEqual(
      [...writes.map(([name]) => name), "validateLibraryExists"].sort(),
    );

    for (const mock of [...Object.values(pipeline), ...Object.values(docService)]) {
      if (mock === pipeline.getJobs || mock === docService.listLibraries) continue;
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it("still answers reads and the read-only validateLibraryExists mutation", async () => {
    const { caller, docService } = setup(true);

    await expect(caller.listLibraries()).resolves.toEqual([]);
    await expect(caller.getJobs()).resolves.toEqual({ jobs: [] });
    await expect(caller.validateLibraryExists({ library: "x" })).resolves.toEqual({
      ok: true,
    });
    expect(docService.validateLibraryExists).toHaveBeenCalledWith("x");
  });
});

describe("appRouter on a writable server", () => {
  it("passes writes through", async () => {
    const { caller, pipeline } = setup(false);

    await expect(
      caller.enqueueScrapeJob({ library: "x", options: OPTIONS }),
    ).resolves.toMatchObject({ jobId: "job-1" });
    expect(pipeline.enqueueScrapeJob).toHaveBeenCalledOnce();
  });
});
