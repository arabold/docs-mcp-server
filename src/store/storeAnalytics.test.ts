import type { Database as DatabaseType, Statement } from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScrapeResult } from "../scraper/types";
import type { Chunk } from "../splitter/types";
import { type AppConfig, loadConfig } from "../utils/config";
import { DocumentStore } from "./DocumentStore";

vi.mock("./embeddings/EmbeddingFactory", async () => {
  const actual = await vi.importActual<typeof import("./embeddings/EmbeddingFactory")>(
    "./embeddings/EmbeddingFactory",
  );

  return {
    ...actual,
    createEmbeddingModel: () => ({
      embedQuery: vi.fn(async () => new Array(1536).fill(0.1)),
      embedDocuments: vi.fn(async (texts: string[]) =>
        texts.map(() => new Array(1536).fill(0.1)),
      ),
    }),
  };
});

function configWith(embeddingModel: string): AppConfig {
  const config = loadConfig();
  config.app.embeddingModel = embeddingModel;
  return config;
}

function createScrapeResult(
  title: string,
  url: string,
  content: string,
  path: string[] = [],
): ScrapeResult {
  const chunks: Chunk[] = [
    {
      types: ["text"],
      content,
      section: { level: 0, path },
    },
  ];

  return {
    url,
    title,
    sourceContentType: "text/html",
    contentType: "text/html",
    textContent: content,
    links: [],
    errors: [],
    chunks,
  } satisfies ScrapeResult;
}

async function queryPlanOf<T>(
  store: DocumentStore,
  sqlFragment: string,
  action: () => Promise<T>,
): Promise<{ result: T; plan: string[] }> {
  // @ts-expect-error Accessing private property for testing
  const db: DatabaseType = store.db;
  const statementPrototype: Statement = Object.getPrototypeOf(db.prepare("SELECT 1"));
  const all = vi.spyOn(statementPrototype, "all");
  let result: T;
  let captured: { source: string; params: unknown[] } | undefined;
  try {
    result = await action();
    const statements = all.mock.contexts as Statement[];
    const call = statements.findIndex((statement) =>
      statement.source.includes(sqlFragment),
    );
    if (call >= 0) {
      captured = { source: statements[call].source, params: all.mock.calls[call] };
    }
  } finally {
    all.mockRestore();
  }
  if (!captured) {
    throw new Error(`No statement containing "${sqlFragment}" ran`);
  }
  const plan = db
    .prepare(`EXPLAIN QUERY PLAN ${captured.source}`)
    .all(...captured.params) as { detail: string }[];
  return { result, plan: plan.map((row) => row.detail) };
}

describe("storeAnalytics - Chunk Explorer", () => {
  let store: DocumentStore;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (store) {
      await store.shutdown();
    }
  });

  describe("without embeddings", () => {
    beforeEach(async () => {
      store = new DocumentStore(":memory:", configWith(""));
      await store.initialize();

      await store.addDocuments(
        "testlib",
        "1.0.0",
        1,
        createScrapeResult(
          "React Hooks Guide",
          "https://example.com/react-hooks",
          "React hooks are a powerful feature for state management.",
          ["React", "Hooks"],
        ),
      );
    });

    it("reports no embeddings and no active embedding config when vector search is disabled", async () => {
      expect(store.getActiveEmbeddingConfig()).toBeNull();

      const result = await store.listVersionChunks("testlib", "1.0.0", { limit: 10 });
      expect(result.chunks.length).toBeGreaterThan(0);
      for (const chunk of result.chunks) {
        expect(chunk.hasEmbedding).toBe(false);
        expect(chunk.tokenCount).toBeNull();
      }

      const stats = await store.getVersionStats("testlib", "1.0.0");
      expect(stats.embeddedChunkCount).toBe(0);
      expect(stats.avgTokensPerChunk).toBeNull();
    });
  });

  describe("listVersionChunks and getVersionStats", () => {
    const library = "chunk-explorer-test";
    const version = "1.0.0";

    beforeEach(async () => {
      vi.stubEnv("OPENAI_API_KEY", "test-key-for-chunk-explorer");
      store = new DocumentStore(":memory:", configWith("openai:text-embedding-3-small"));
      await store.initialize();

      await store.addDocuments(library, version, 1, {
        ...createScrapeResult(
          "Guide",
          "https://example.com/guide",
          "Introduction to widgets",
          ["intro"],
        ),
        chunks: [
          {
            types: ["text"],
            content: "Introduction to widgets",
            section: { level: 0, path: ["intro"] },
          },
          {
            types: ["text"],
            content: "Widgets are configurable",
            section: { level: 0, path: ["config"] },
          },
          {
            types: ["text"],
            content: "Advanced widget usage",
            section: { level: 0, path: ["advanced"] },
          },
        ],
      });

      await store.addDocuments(
        library,
        version,
        1,
        createScrapeResult(
          "Reference",
          "https://example.com/reference",
          "Reference material about gadgets",
          ["reference"],
        ),
      );
    });

    it("paginates chunks and reports position/total within each page", async () => {
      const firstPage = await store.listVersionChunks(library, version, {
        limit: 2,
        offset: 0,
      });
      expect(firstPage.total).toBe(4);
      expect(firstPage.chunks).toHaveLength(2);

      const secondPage = await store.listVersionChunks(library, version, {
        limit: 2,
        offset: 2,
      });
      expect(secondPage.total).toBe(4);
      expect(secondPage.chunks).toHaveLength(2);

      const firstIds = firstPage.chunks.map((c) => c.id);
      const secondIds = secondPage.chunks.map((c) => c.id);
      expect(firstIds.some((id) => secondIds.includes(id))).toBe(false);

      const allChunks = [...firstPage.chunks, ...secondPage.chunks];

      const guideChunks = allChunks.filter((c) => c.url === "https://example.com/guide");
      expect(guideChunks).toHaveLength(3);
      expect(guideChunks.map((c) => c.chunkIndex).sort((a, b) => a - b)).toEqual([
        1, 2, 3,
      ]);
      for (const chunk of guideChunks) {
        expect(chunk.pageChunkCount).toBe(3);
      }

      const referenceChunks = allChunks.filter(
        (c) => c.url === "https://example.com/reference",
      );
      expect(referenceChunks).toHaveLength(1);
      expect(referenceChunks[0].chunkIndex).toBe(1);
      expect(referenceChunks[0].pageChunkCount).toBe(1);
    });

    it("reports mimeType, charCount, hasEmbedding, and never fabricates tokenCount", async () => {
      const result = await store.listVersionChunks(library, version, { limit: 10 });
      expect(result.chunks).toHaveLength(4);

      for (const chunk of result.chunks) {
        expect(chunk.mimeType).toBe("text/html");
        expect(chunk.charCount).toBe(chunk.content.length);
        expect(chunk.charCount).toBeGreaterThan(0);
        expect(chunk.tokenCount).toBeNull();
        expect(chunk.hasEmbedding).toBe(true);
      }
    });

    it("filters chunks by a case-insensitive content substring", async () => {
      const result = await store.listVersionChunks(library, version, {
        limit: 10,
        filter: "WIDGET",
      });

      expect(result.total).toBe(3);
      expect(result.chunks.every((c) => c.content.toLowerCase().includes("widget"))).toBe(
        true,
      );
    });

    it("preserves stored page chunkIndex and pageChunkCount when a content filter matches a subset of a page", async () => {
      const result = await store.listVersionChunks(library, version, {
        limit: 10,
        filter: "Advanced",
      });

      expect(result.total).toBe(1);
      expect(result.chunks).toHaveLength(1);
      expect(result.chunks[0]).toMatchObject({
        url: "https://example.com/guide",
        content: "Advanced widget usage",
        chunkIndex: 3,
        pageChunkCount: 3,
      });
    });

    it("treats LIKE wildcard characters in the filter as literal text", async () => {
      await store.addDocuments(
        library,
        version,
        1,
        createScrapeResult(
          "Promo",
          "https://example.com/promo",
          "Use code A100 for a discount",
          ["promo"],
        ),
      );

      const result = await store.listVersionChunks(library, version, {
        limit: 10,
        filter: "1%0",
      });

      expect(result.total).toBe(0);
      expect(result.chunks).toEqual([]);
    });

    it("computes aggregate stats for the version", async () => {
      const stats = await store.getVersionStats(library, version);

      expect(stats.pageCount).toBe(2);
      expect(stats.chunkCount).toBe(4);
      expect(stats.avgChunksPerPage).toBe(2);
      expect(stats.avgTokensPerChunk).toBeNull();
      expect(stats.embeddedChunkCount).toBe(4);
    });

    it("returns no chunks and zeroed stats for a version that doesn't exist", async () => {
      expect(await store.listVersionChunks(library, "9.9.9", { limit: 10 })).toEqual({
        chunks: [],
        total: 0,
      });

      const stats = await store.getVersionStats(library, "9.9.9");

      expect(stats).toEqual({
        pageCount: 0,
        chunkCount: 0,
        avgChunksPerPage: null,
        avgTokensPerChunk: null,
        embeddedChunkCount: 0,
      });
    });
  });

  describe("getActivityHistory and getVersionComposition", () => {
    beforeEach(async () => {
      store = new DocumentStore(":memory:", configWith(""));
      await store.initialize();
    });

    it("aggregates per-day indexing activity from page and chunk timestamps", async () => {
      await store.addDocuments(
        "activitylib",
        "1.0.0",
        1,
        createScrapeResult("Page One", "https://example.com/one", "First activity page", [
          "a",
        ]),
      );
      await store.addDocuments(
        "activitylib",
        "1.0.0",
        1,
        createScrapeResult(
          "Page Two",
          "https://example.com/two",
          "Second activity page",
          ["b"],
        ),
      );

      const history = await store.getActivityHistory(7);

      expect(history.days).toHaveLength(7);
      expect(history.totalPages).toBe(2);
      expect(history.totalChunks).toBe(2);
      const summedPages = history.days.reduce((sum, day) => sum + day.pages, 0);
      const summedChunks = history.days.reduce((sum, day) => sum + day.chunks, 0);
      expect(summedPages).toBe(2);
      expect(summedChunks).toBe(2);
      expect(history.days[history.days.length - 1]).toMatchObject({
        pages: 2,
        chunks: 2,
      });
      expect(history.since <= history.until).toBe(true);
    });

    it("counts a page's chunks on the day the page was first indexed", async () => {
      const page = ["Page", "https://example.com/page"] as const;
      await store.addDocuments(
        "activitylib",
        "1.0.0",
        1,
        createScrapeResult(...page, "v1"),
      );
      // @ts-expect-error Accessing private property for testing
      store.db.prepare("UPDATE pages SET created_at = datetime('now', '-3 days')").run();
      await store.addDocuments(
        "activitylib",
        "1.0.0",
        1,
        createScrapeResult(...page, "v2"),
      );

      const history = await store.getActivityHistory(7);

      expect(history.days.at(-4)).toMatchObject({ pages: 1, chunks: 1 });
      expect(history.days.at(-1)).toMatchObject({ pages: 0, chunks: 0 });
    });

    it("counts activity through indexes instead of scanning pages or documents", async () => {
      const { plan } = await queryPlanOf(store, "WITH RECURSIVE calendar", () =>
        store.getActivityHistory(90),
      );

      expect(plan).toContain(
        "SEARCH p USING COVERING INDEX idx_pages_created_at (created_at>?)",
      );
      expect(plan).toContain(
        "SEARCH c USING COVERING INDEX idx_documents_sort_order (page_id=?)",
      );
    });

    it("clamps the activity window and zero-fills empty stores", async () => {
      const history = await store.getActivityHistory(0);
      expect(history.days).toHaveLength(1);
      expect(history.totalPages).toBe(0);
      expect(history.totalChunks).toBe(0);
      expect(history.days[0]).toMatchObject({ pages: 0, chunks: 0 });
    });

    it("computes a per-version content-type breakdown, empty for an unknown version", async () => {
      await store.addDocuments(
        "complib",
        "1.0.0",
        1,
        createScrapeResult(
          "Comp One",
          "https://example.com/comp-one",
          "Composition page one content",
          ["a"],
        ),
      );
      await store.addDocuments(
        "complib",
        "1.0.0",
        1,
        createScrapeResult(
          "Comp Two",
          "https://example.com/comp-two",
          "Composition page two content",
          ["b"],
        ),
      );

      const comp = await store.getVersionComposition("complib", "1.0.0");

      const mimePages = comp.mimeTypes.reduce((sum, m) => sum + m.pages, 0);
      expect(mimePages).toBe(2);
      expect(comp.mimeTypes[0]?.label).toContain("text/html");

      expect((await store.getVersionComposition("nope", "9.9.9")).mimeTypes).toEqual([]);
    });
  });
});
