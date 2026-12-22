import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBusService } from "../../events";
import type { Chunk } from "../../splitter/types";
import { loadConfig } from "../../utils/config";
import { DocumentManagementService } from "../DocumentManagementService";
import { dataRouter } from "./router";

/**
 * Builds a minimal chunk list for seeding a page via `addScrapeResult`.
 */
function buildChunks(contents: string[]): Chunk[] {
  return contents.map((content, index) => ({
    types: ["text"],
    content,
    section: { level: 0, path: [`section${index}`] },
  }));
}

/**
 * Integration tests for the data router's own behavior (input validation and
 * defaults) plus one round trip per procedure, through a real
 * `DocumentManagementService` and a real in-memory SQLite store — no mocks.
 */
describe("dataRouter", () => {
  let docService: DocumentManagementService;
  let caller: ReturnType<typeof dataRouter.createCaller>;

  beforeEach(async () => {
    const appConfig = loadConfig();
    appConfig.app.storePath = ":memory:";
    appConfig.app.embeddingModel = ""; // FTS-only: no external credentials required

    const eventBus = new EventBusService();
    docService = new DocumentManagementService(eventBus, appConfig);
    await docService.initialize();
    caller = dataRouter.createCaller({ docService });

    // Page 1: two chunks
    await docService.addScrapeResult("router-test-lib", "1.0.0", 1, {
      url: "https://example.com/page1",
      title: "Page 1",
      sourceContentType: "text/html",
      contentType: "text/html",
      textContent: "irrelevant",
      links: [],
      errors: [],
      chunks: buildChunks(["Alpha content about routers", "Beta content about switches"]),
    });

    // Page 2: one chunk
    await docService.addScrapeResult("router-test-lib", "1.0.0", 1, {
      url: "https://example.com/page2",
      title: "Page 2",
      sourceContentType: "text/html",
      contentType: "text/html",
      textContent: "irrelevant",
      links: [],
      errors: [],
      chunks: buildChunks(["Gamma content about gateways"]),
    });
  });

  afterEach(async () => {
    await docService.shutdown();
  });

  it("passes each procedure's input to the service and returns its result", async () => {
    // A limit below the rows left after the offset, so a dropped limit shows.
    const window = await caller.listVersionChunks({
      library: "router-test-lib",
      version: "1.0.0",
      limit: 1,
      offset: 1,
    });
    expect(window.total).toBe(3);
    expect(window.chunks.map((chunk) => chunk.content)).toEqual([
      "Beta content about switches",
    ]);
    // A filter only one chunk matches, so a dropped filter shows.
    const filtered = await caller.listVersionChunks({
      library: "router-test-lib",
      version: "1.0.0",
      filter: "gateways",
    });
    expect(filtered.total).toBe(1);
    expect(filtered.chunks.map((chunk) => chunk.content)).toEqual([
      "Gamma content about gateways",
    ]);

    expect(
      await caller.getVersionStats({ library: "router-test-lib", version: "1.0.0" }),
    ).toMatchObject({ pageCount: 2, chunkCount: 3, embeddedChunkCount: 0 });
    expect(
      await caller.getVersionStats({ library: "router-test-lib", version: "9.9.9" }),
    ).toEqual({
      pageCount: 0,
      chunkCount: 0,
      avgChunksPerPage: null,
      avgTokensPerChunk: null,
      embeddedChunkCount: 0,
    });

    expect(await caller.compact({ force: true })).toMatchObject({
      skipped: true,
      vacuumed: false,
    });

    expect(
      await caller.getPageContent({
        library: "router-test-lib",
        version: "1.0.0",
        pathOrUrl: "/page1",
        options: { maxChars: 20 },
      }),
    ).toMatchObject({
      url: "https://example.com/page1",
      title: "Page 1",
      content: "Alpha content about routers",
      totalChunks: 2,
      nextChunk: 1,
    });

    const pages = await caller.listPages({
      library: "router-test-lib",
      version: "1.0.0",
      options: { contains: "page2", limit: 10, offset: 0 },
    });
    expect(pages.total).toBe(1);
    expect(pages.pages.map((page) => page.url)).toEqual(["https://example.com/page2"]);
    expect(pages.hasMore).toBe(false);
  });

  it("rejects line options out of range with BAD_REQUEST", async () => {
    const read = (options: Record<string, unknown>) =>
      caller.getPageContent({
        library: "router-test-lib",
        version: "1.0.0",
        pathOrUrl: "/page1",
        options,
      });
    const cases: [label: string, options: Record<string, unknown>][] = [
      ["lineStart 0", { lineStart: 0 }],
      ["lineEnd below lineStart", { lineStart: 5, lineEnd: 4 }],
      ["an empty contains", { contains: "" }],
      ["contextLines 21", { contains: "a", contextLines: 21 }],
      ["contextLines without contains", { contextLines: 1 }],
      ["startChunk with a line option", { startChunk: 1, lineStart: 1 }],
    ];

    for (const [label, options] of cases) {
      await expect
        .soft(read(options), label)
        .rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  it("passes valid line options to the service", async () => {
    const result = await caller.getPageContent({
      library: "router-test-lib",
      version: "1.0.0",
      pathOrUrl: "/page1",
      options: { contains: "SWITCHES", contextLines: 0, maxChars: 500 },
    });

    expect(result.content).toBe("> Lines 3-3\n3: Beta content about switches");
    expect(result.lines).toMatchObject({ totalLines: 3, matchCount: 1, nextLine: null });
  });

  it("defaults the chunk explorer limit to 50 when omitted", async () => {
    await docService.addScrapeResult("router-test-lib", "1.0.0", 1, {
      url: "https://example.com/page3",
      title: "Page 3",
      sourceContentType: "text/html",
      contentType: "text/html",
      textContent: "irrelevant",
      links: [],
      errors: [],
      chunks: buildChunks(Array.from({ length: 48 }, (_, i) => `Filler chunk ${i}`)),
    });

    const result = await caller.listVersionChunks({
      library: "router-test-lib",
      version: "1.0.0",
    });

    expect(result.total).toBe(51);
    expect(result.chunks).toHaveLength(50);
  });

  it("rejects empty or blank required input with BAD_REQUEST", async () => {
    const cases: [label: string, call: () => Promise<unknown>][] = [
      [
        "an empty library for listVersionChunks",
        () => caller.listVersionChunks({ library: "", version: "1.0.0" }),
      ],
      [
        "an empty library for getPageContent",
        () => caller.getPageContent({ library: "", pathOrUrl: "/page1" }),
      ],
      [
        "an empty pathOrUrl",
        () => caller.getPageContent({ library: "router-test-lib", pathOrUrl: "" }),
      ],
      // A whitespace-only pathOrUrl is rejected instead of passed on as empty
      [
        "a whitespace-only pathOrUrl",
        () => caller.getPageContent({ library: "router-test-lib", pathOrUrl: "   " }),
      ],
    ];

    for (const [label, call] of cases) {
      await expect.soft(call(), label).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  it("answers a missing library or version with NOT_FOUND", async () => {
    const cases: [label: string, call: () => Promise<unknown>][] = [
      [
        "findBestVersion for an unknown library",
        () => caller.findBestVersion({ library: "no-such-lib" }),
      ],
      [
        "findBestVersion for a version the library lacks",
        () =>
          caller.findBestVersion({ library: "router-test-lib", targetVersion: "9.x" }),
      ],
      [
        "validateLibraryExists for an unknown library",
        () => caller.validateLibraryExists({ library: "no-such-lib" }),
      ],
    ];

    for (const [label, call] of cases) {
      await expect.soft(call(), label).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
  });
});
