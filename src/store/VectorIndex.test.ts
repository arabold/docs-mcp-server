import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Embeddings } from "@langchain/core/embeddings";
import type { Database as DatabaseType } from "better-sqlite3";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockedFunction,
  vi,
} from "vitest";
import type { ScrapeResult } from "../scraper/types";
import type { Chunk } from "../splitter/types";
import { type AppConfig, loadConfig, markVectorDimensionSource } from "../utils/config";
import { logger } from "../utils/logger";
import { DocumentStore } from "./DocumentStore";
import { EmbeddingConfig } from "./embeddings/EmbeddingConfig";
import { createEmbeddingModel } from "./embeddings/EmbeddingFactory";
import { FixedDimensionEmbeddings } from "./embeddings/FixedDimensionEmbeddings";
import { RateLimitedEmbeddings } from "./embeddings/RateLimitedEmbeddings";
import {
  DimensionError,
  EmbeddingError,
  EmbeddingModelChangedError,
  StoreError,
} from "./errors";
import { QUERY_EMBEDDING_CACHE_SIZE } from "./VectorIndex";

const mockEmbeddingDimension = vi.hoisted(() => ({ value: 1536 }));
const mockEmbeddingCalls = vi.hoisted(() => ({ query: 0, documents: 0 }));

vi.mock("./embeddings/EmbeddingFactory", async () => {
  const actual = await vi.importActual<typeof import("./embeddings/EmbeddingFactory")>(
    "./embeddings/EmbeddingFactory",
  );

  const deterministicVector = (text: string) => {
    const words = text.toLowerCase().split(/\s+/);
    const embedding = new Array(mockEmbeddingDimension.value).fill(0);
    words.forEach((word, wordIndex) => {
      const wordHash = Array.from(word).reduce(
        (acc, char) => acc + char.charCodeAt(0),
        0,
      );
      const baseIndex = (wordHash % 100) * 15;
      for (let i = 0; i < 15; i++) {
        const index = (baseIndex + i) % mockEmbeddingDimension.value;
        embedding[index] += 1.0 / (wordIndex + 1);
      }
    });
    const magnitude = Math.sqrt(embedding.reduce((sum, val) => sum + val * val, 0));
    return magnitude > 0 ? embedding.map((val) => val / magnitude) : embedding;
  };

  return {
    ...actual,
    createEmbeddingModel: vi.fn(() => ({
      embedQuery: vi.fn(async (text: string) => {
        mockEmbeddingCalls.query += 1;
        return deterministicVector(text);
      }),
      embedDocuments: vi.fn(async (texts: string[]) => {
        mockEmbeddingCalls.documents += 1;
        return texts.map(deterministicVector);
      }),
    })),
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

function embeddingsOf(store: DocumentStore): Embeddings {
  // @ts-expect-error Accessing private property for testing
  const embeddings: Embeddings | null = store.vectorIndex.client;
  if (!embeddings) {
    throw new Error("Embeddings are not enabled for this store");
  }
  return embeddings;
}

describe("VectorIndex - Batch Processing and Retry", () => {
  let store: DocumentStore;
  let appConfig: AppConfig;

  beforeEach(async () => {
    mockEmbeddingDimension.value = 1536;
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    appConfig = configWith("openai:text-embedding-3-small");
    store = new DocumentStore(":memory:", appConfig);
    await store.initialize();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (store) {
      await store.shutdown();
    }
  });

  describe("Embedding Batch Processing", () => {
    let mockEmbedDocuments: MockedFunction<Embeddings["embedDocuments"]>;

    beforeEach(() => {
      mockEmbeddingDimension.value = 1536;
      mockEmbedDocuments = vi.mocked(embeddingsOf(store).embedDocuments);
      mockEmbedDocuments.mockClear();
    });

    it("splits a page's chunks into batches within batchChars and batchSize, embedding every chunk", async () => {
      // Five 15 KB chunks add up to more than batchChars (50 000), so one page
      // needs several batches. Neither the URL nor the path holds "Batch", so
      // only the indexed title can match the full-text query below.
      const page = createScrapeResult("Batch Guide", "https://example.com/big-page", "");
      page.chunks = Array.from({ length: 5 }, (_, i) => ({
        types: ["text"],
        content: `${String.fromCharCode(97 + i)}`.repeat(15_000),
        section: { level: 0, path: [`part${i}`] },
      }));
      await store.addDocuments("batchtest", "1.0.0", 1, page);

      const batches = mockEmbedDocuments.mock.calls.map(([texts]) => texts);
      expect(batches.length).toBeGreaterThan(1);
      for (const texts of batches) {
        expect(texts.join("").length).toBeLessThanOrEqual(
          appConfig.embeddings.batchChars,
        );
        expect(texts.length).toBeLessThanOrEqual(appConfig.embeddings.batchSize);
      }
      expect(batches.flat()).toHaveLength(5);
      const { chunks } = await store.listVersionChunks("batchtest", "1.0.0", {
        limit: 10,
      });
      expect(chunks.map((chunk) => chunk.hasEmbedding)).toEqual([
        true,
        true,
        true,
        true,
        true,
      ]);

      // The title column is indexed for full-text search
      const results = await store.findByContent("batchtest", "1.0.0", "Batch", 10);
      expect(results).toHaveLength(5);
      expect(results.every((result) => result.fts_rank !== undefined)).toBe(true);
    });

    it("matches new vectors to their chunks when reused ones lie between them across batches", async () => {
      // @ts-expect-error Accessing private property for testing
      const db: DatabaseType = store.db;
      const vectorsOf = (version: string) =>
        db
          .prepare(
            `SELECT hex(d.embedding) FROM documents d
             JOIN pages p ON d.page_id = p.id JOIN versions v ON p.version_id = v.id
             WHERE v.name = ? ORDER BY d.sort_order`,
          )
          .pluck()
          .all(version);
      const pageOf = (letters: string) => {
        const page = createScrapeResult("Guide", "https://example.com/big-page", "");
        page.chunks = Array.from(letters, (letter, i) => ({
          types: ["text"],
          // The mocked vector depends on the sum of the character codes modulo 100
          content: letter.repeat(14_999),
          section: { level: 0, path: [`part${i}`] },
        }));
        return page;
      };
      await store.addDocuments("mixed", "1.0.0", 1, pageOf("abcdefg"));
      mockEmbedDocuments.mockClear();

      await store.addDocuments("mixed", "1.0.0", 1, pageOf("tbudvwx"));

      const batches = mockEmbedDocuments.mock.calls.map(([texts]) => texts);
      expect(batches.length).toBeGreaterThan(1);
      expect(batches.flat()).toHaveLength(5);
      await store.addDocuments("mixed", "2.0.0", 1, pageOf("tbudvwx"));
      const vectors = vectorsOf("1.0.0");
      expect(new Set(vectors).size).toBe(7);
      expect(vectors).toEqual(vectorsOf("2.0.0"));
    });

    it("rejects a response with fewer vectors than texts and stores no document", async () => {
      mockEmbedDocuments.mockResolvedValueOnce([]);

      await expect(
        store.addDocuments(
          "shortlib",
          "1.0.0",
          1,
          createScrapeResult("Short", "https://example.com/short", "Some text"),
        ),
      ).rejects.toThrow(EmbeddingError);

      expect(await store.checkDocumentExists("shortlib", "1.0.0")).toBe(false);
    });

    it("should include proper document headers in embedding text", async () => {
      await store.addDocuments(
        "testlib",
        "1.0.0",
        1,
        createScrapeResult("Test Title", "https://example.com/test", "Test content", [
          "path",
          "to",
          "doc",
        ]),
      );

      expect(mockEmbedDocuments).toHaveBeenCalledTimes(1);
      const embeddedText = mockEmbedDocuments.mock.calls[0][0][0];

      expect(embeddedText).toContain("<title>Test Title</title>");
      expect(embeddedText).toContain("<url>https://example.com/test</url>");
      expect(embeddedText).toContain("<path>path / to / doc</path>");
      expect(embeddedText).toContain("Test content");
    });
  });

  describe("Embedding Retry Logic", () => {
    let mockEmbedDocuments: MockedFunction<Embeddings["embedDocuments"]>;
    let callCount: number;

    beforeEach(() => {
      callCount = 0;
      mockEmbedDocuments = vi.mocked(embeddingsOf(store).embedDocuments);
      mockEmbedDocuments.mockClear();
    });

    it("splits a batch in half until the provider accepts it", async () => {
      mockEmbedDocuments.mockImplementation(async (texts: string[]) => {
        if (texts.length > 1) {
          throw new Error("maximum context length exceeded");
        }
        return texts.map(() => new Array(1536).fill(0.1));
      });

      const result = createScrapeResult("Multi Split", "https://example.com/multi", "");
      result.chunks = [1, 2, 3, 4].map((n) => ({
        types: ["text"],
        content: `Chunk ${n}`,
        section: { level: 0, path: [`s${n}`] },
      }));

      await store.addDocuments("multisplit", "1.0.0", 1, result);

      expect(mockEmbedDocuments.mock.calls.map(([texts]) => texts.length)).toEqual([
        4, 2, 2, 1, 1, 1, 1,
      ]);
      const { chunks } = await store.listVersionChunks("multisplit", "1.0.0", {
        limit: 10,
      });
      expect(chunks.map((chunk) => chunk.hasEmbedding)).toEqual([true, true, true, true]);
    });

    it("halves an oversized single text from a split batch until the provider accepts it", async () => {
      const maxTextLength = 800;
      const singleTexts: string[] = [];
      mockEmbedDocuments.mockImplementation(async (texts: string[]) => {
        if (texts.length === 1) {
          singleTexts.push(texts[0]);
        }

        if (texts.length > 1 || texts[0].length > maxTextLength) {
          throw new Error("maximum context length exceeded");
        }

        return texts.map(() => new Array(1536).fill(0.1));
      });

      const result = createScrapeResult(
        "Split Then Truncate",
        "https://example.com/split-then-truncate",
        "regular chunk",
        ["test"],
      );
      result.chunks = [
        { types: ["text"], content: "regular chunk", section: { level: 0, path: ["a"] } },
        {
          // Several times over the limit, so one halving is not enough.
          types: ["text"],
          content: `oversized ${"x".repeat(10000)}`,
          section: { level: 0, path: ["b"] },
        },
      ];

      await store.addDocuments("splittruncatetest", "1.0.0", 1, result);

      const oversizedAttempts = singleTexts.filter((text) => text.includes("oversized"));
      expect(oversizedAttempts.map((text) => text.length > maxTextLength)).toEqual([
        true,
        true,
        true,
        true,
        false,
      ]);
      for (let i = 1; i < oversizedAttempts.length; i++) {
        expect.soft(oversizedAttempts[i - 1].startsWith(oversizedAttempts[i])).toBe(true);
      }
      expect(await store.checkDocumentExists("splittruncatetest", "1.0.0")).toBe(true);
    });

    it("should detect various size error messages", async () => {
      const sizeErrorMessages = [
        "maximum context length exceeded",
        "input is too long",
        "token limit reached",
        "input is too large",
        "text exceeds the limit",
        "max token count exceeded",
        "400 Malformed input request: expected maxLength: 50000, actual: 60085, please reformat your input and try again.",
      ];

      for (const errorMsg of sizeErrorMessages) {
        callCount = 0;
        mockEmbedDocuments.mockClear();

        mockEmbedDocuments.mockImplementation(async (texts: string[]) => {
          callCount++;
          if (callCount === 1) {
            throw new Error(errorMsg);
          }
          return texts.map(() => new Array(1536).fill(0.1));
        });

        const testLib = `errortest-${sizeErrorMessages.indexOf(errorMsg)}`;
        await store.addDocuments(
          testLib,
          "1.0.0",
          1,
          createScrapeResult(
            "Error Test",
            `https://example.com/${testLib}`,
            "Test content",
            ["test"],
          ),
        );

        expect(callCount).toBeGreaterThan(1);
        expect(await store.checkDocumentExists(testLib, "1.0.0")).toBe(true);
      }
    });

    it("wraps a provider error in a message with the page, the batch and a hint, without retrying", async () => {
      const cases: [label: string, url: string, error: Error, expected: string[]][] = [
        [
          "a network error",
          "https://example.com/network-error",
          new Error("Network error: connection refused"),
          [
            "Failed to generate embeddings",
            "https://example.com/network-error",
            "embedding service appears unreachable",
            "Network error: connection refused",
          ],
        ],
        [
          "a malformed provider response",
          "https://example.com/malformed-response",
          new TypeError("Cannot read properties of undefined (reading '0')"),
          [
            "Failed to generate embeddings",
            "https://example.com/malformed-response",
            "openai:text-embedding-3-small",
            "Batch 1",
            "Verify embedding provider configuration",
            "request size",
            "backend logs",
            "Cannot read properties of undefined",
          ],
        ],
        [
          "an unrelated bad request",
          "https://example.com/bad-request",
          new Error("400 Malformed input request: expected a string for input"),
          [
            "Failed to generate embeddings",
            "https://example.com/bad-request",
            "Malformed input request: expected a string for input",
          ],
        ],
      ];

      for (const [label, url, providerError, expected] of cases) {
        mockEmbedDocuments.mockReset();
        mockEmbedDocuments.mockRejectedValue(providerError);

        const error = await store
          .addDocuments(label, "1.0.0", 1, createScrapeResult(label, url, "Test content"))
          .catch((e: unknown) => e);

        const message = error instanceof Error ? error.message : String(error);
        for (const part of expected) {
          expect.soft(message, label).toContain(part);
        }
        expect.soft(mockEmbedDocuments, label).toHaveBeenCalledTimes(1);
      }
    });

    it("should fail after retry if truncated text still too large", async () => {
      mockEmbedDocuments.mockRejectedValue(
        new Error("maximum context length exceeded - even after truncation"),
      );

      await expect(
        store.addDocuments(
          "alwaysfail",
          "1.0.0",
          1,
          createScrapeResult(
            "Always Fail",
            "https://example.com/always-fail",
            "x".repeat(100000),
            ["test"],
          ),
        ),
      ).rejects.toThrow("maximum context length exceeded");

      expect(mockEmbedDocuments).toHaveBeenCalled();
    });

    it("stores the vectors for chunks that succeed after a size error splits them", async () => {
      mockEmbedDocuments.mockImplementation(async (texts: string[]) => {
        if (texts.length > 2) {
          throw new Error("maximum context length exceeded");
        }
        return texts.map(() => new Array(1536).fill(0.1));
      });

      const result = createScrapeResult("Split Success", "https://example.com/split", "");
      result.chunks = [1, 2, 3, 4].map((n) => ({
        types: ["text"],
        content: `Chunk ${n}`,
        section: { level: 0, path: [`s${n}`] },
      }));

      await store.addDocuments("splitsuccess", "1.0.0", 1, result);

      const { chunks } = await store.listVersionChunks("splitsuccess", "1.0.0", {
        limit: 10,
      });
      expect(chunks.map((chunk) => chunk.hasEmbedding)).toEqual([true, true, true, true]);
    });

    it("retries a 429 and stores the vectors on success", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(1);
      let documentCalls = 0;
      class ThrottledOnceEmbeddings extends Embeddings {
        constructor() {
          super({});
        }
        async embedQuery(): Promise<number[]> {
          return new Array(1536).fill(0.1);
        }
        async embedDocuments(texts: string[]): Promise<number[][]> {
          documentCalls++;
          if (documentCalls === 1) {
            throw Object.assign(new Error("429 Too Many Requests"), { status: 429 });
          }
          return texts.map(() => new Array(1536).fill(0.1));
        }
      }
      // The store gets its limiter from the limits VectorIndex hands the factory.
      vi.mocked(createEmbeddingModel).mockImplementationOnce((_spec, runtime) => {
        if (!runtime?.config) {
          throw new Error("VectorIndex did not pass the embeddings config");
        }
        return new RateLimitedEmbeddings(new ThrottledOnceEmbeddings(), runtime.config);
      });
      const throttledStore = new DocumentStore(":memory:", appConfig);
      try {
        await throttledStore.initialize();

        const added = throttledStore.addDocuments(
          "ratelimitretry",
          "1.0.0",
          1,
          createScrapeResult(
            "Rate Limit Retry",
            "https://example.com/ratelimit",
            "content",
          ),
        );
        await vi.advanceTimersByTimeAsync(1000);
        await added;

        const { chunks } = await throttledStore.listVersionChunks(
          "ratelimitretry",
          "1.0.0",
          { limit: 10 },
        );
        expect(chunks.map((chunk) => chunk.hasEmbedding)).toEqual([true]);
        expect(documentCalls).toBe(2);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
        await throttledStore.shutdown();
      }
    });
  });

  describe("Query embedding", () => {
    function embedQuery(query: string): Promise<number[]> {
      // @ts-expect-error Accessing private property for testing
      return store.vectorIndex.embedQuery(query);
    }

    let queryEmbeddings: MockedFunction<Embeddings["embedQuery"]>;

    beforeEach(() => {
      queryEmbeddings = vi.mocked(embeddingsOf(store).embedQuery);
      queryEmbeddings.mockClear();
    });

    it("embeds the same query once, also when asked at the same time", async () => {
      const [first, second] = await Promise.all([
        embedQuery("reverse proxy"),
        embedQuery("reverse proxy"),
      ]);
      const third = await embedQuery("reverse proxy");

      expect(queryEmbeddings).toHaveBeenCalledTimes(1);
      expect(second).toEqual(first);
      expect(third).toEqual(first);
    });

    it("hands each caller its own vector", async () => {
      const first = await embedQuery("reverse proxy");
      first.fill(0);

      expect(await embedQuery("reverse proxy")).not.toEqual(first);
    });

    it("embeds a different query again", async () => {
      const proxy = await embedQuery("reverse proxy");
      const cache = await embedQuery("cache control");

      expect(queryEmbeddings).toHaveBeenCalledTimes(2);
      expect(cache).not.toEqual(proxy);
    });

    it("asks again after a failed request", async () => {
      queryEmbeddings.mockRejectedValueOnce(new Error("429 Too Many Requests"));

      await expect(embedQuery("reverse proxy")).rejects.toThrow("429 Too Many Requests");
      await expect(embedQuery("reverse proxy")).resolves.toHaveLength(1536);
      expect(queryEmbeddings).toHaveBeenCalledTimes(2);
    });

    it("embeds each of several queries once when searches over several libraries run at the same time", async () => {
      const queries = ["reverse proxy", "cache control", "rate limit"];
      const libraries = 5;

      // Interleaved like concurrent searches: each library asks for each query.
      const vectors = await Promise.all(
        Array.from({ length: libraries }, () =>
          queries.map((query) => embedQuery(query)),
        ).flat(),
      );

      expect(queryEmbeddings).toHaveBeenCalledTimes(queries.length);
      expect(vectors).toHaveLength(libraries * queries.length);
    });

    it("does not keep a failed request when another query is asked meanwhile", async () => {
      queryEmbeddings.mockRejectedValueOnce(new Error("429 Too Many Requests"));

      const failed = embedQuery("reverse proxy");
      const other = embedQuery("cache control");

      await expect(failed).rejects.toThrow("429 Too Many Requests");
      await other;
      await embedQuery("reverse proxy");
      await embedQuery("cache control");

      // reverse proxy (failed), cache control, reverse proxy again; cache control stays cached.
      expect(queryEmbeddings).toHaveBeenCalledTimes(3);
    });

    it("drops the least recently used query once the cache is full", async () => {
      const queries = Array.from(
        { length: QUERY_EMBEDDING_CACHE_SIZE + 1 },
        (_, index) => `query ${index}`,
      );
      for (const query of queries.slice(0, QUERY_EMBEDDING_CACHE_SIZE)) {
        await embedQuery(query);
      }
      // Using the oldest query again makes the second one the least recently used.
      await embedQuery(queries[0]);
      expect(queryEmbeddings).toHaveBeenCalledTimes(QUERY_EMBEDDING_CACHE_SIZE);

      await embedQuery(queries[QUERY_EMBEDDING_CACHE_SIZE]);
      expect(queryEmbeddings).toHaveBeenCalledTimes(QUERY_EMBEDDING_CACHE_SIZE + 1);

      await embedQuery(queries[0]);
      expect(queryEmbeddings).toHaveBeenCalledTimes(QUERY_EMBEDDING_CACHE_SIZE + 1);

      await embedQuery(queries[1]);
      expect(queryEmbeddings).toHaveBeenCalledTimes(QUERY_EMBEDDING_CACHE_SIZE + 2);
    });
  });

  describe("Embedding Client Creation", () => {
    it("passes the embeddings config to the factory", () => {
      const options = vi.mocked(createEmbeddingModel).mock.calls.at(-1)?.[1];

      expect(options?.config).toBe(appConfig.embeddings);
      expect(options?.vectorDimension).toBe(appConfig.embeddings.vectorDimension);
    });
  });
});

/**
 * Tests for embedding model change safety:
 * metadata persistence, change detection, vector invalidation, ensureVectorTable.
 */
describe("VectorIndex - Embedding Model Change Safety", () => {
  let store: DocumentStore;
  let originalApiKey: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    mockEmbeddingDimension.value = 1536;
    mockEmbeddingCalls.query = 0;
    mockEmbeddingCalls.documents = 0;
    tempDir = mkdtempSync(join(tmpdir(), "docs-mcp-store-"));
    originalApiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "test-key-for-model-change-safety";
  });

  afterEach(async () => {
    if (store) {
      await store.shutdown();
    }
    if (originalApiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = originalApiKey;
    }
    EmbeddingConfig.resetInstance();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function createStore(
    modelSpec: string,
    dimension?: number,
    dbPath = ":memory:",
  ): Promise<DocumentStore> {
    const cfg = loadConfig();
    if (modelSpec) {
      const embeddingConfig = EmbeddingConfig.parseEmbeddingConfig(modelSpec);
      cfg.app.embeddingModel = embeddingConfig.modelSpec;
    } else {
      cfg.app.embeddingModel = "";
    }
    if (dimension !== undefined) {
      cfg.embeddings.vectorDimension = dimension;
      markVectorDimensionSource(cfg, true);
    }
    const s = new DocumentStore(dbPath, cfg);
    await s.initialize();
    return s;
  }

  it("reads no embedding metadata before any is written, then the latest written", async () => {
    store = await createStore("");
    expect(store.getEmbeddingMetadata()).toEqual({ model: null, dimension: null });

    store.setEmbeddingMetadata("openai:text-embedding-3-small", 1536);
    expect(store.getEmbeddingMetadata()).toEqual({
      model: "openai:text-embedding-3-small",
      dimension: "1536",
    });

    store.setEmbeddingMetadata("openai:text-embedding-ada-002", 768);
    expect(store.getEmbeddingMetadata()).toEqual({
      model: "openai:text-embedding-ada-002",
      dimension: "768",
    });
  });

  describe("checkEmbeddingModelChange", () => {
    it("throws EmbeddingModelChangedError when the stored model or dimension differs", async () => {
      store = await createStore("openai:text-embedding-3-small");
      const cases: [label: string, model: string, dimension: number][] = [
        ["another model", "openai:text-embedding-ada-002", 1536],
        ["another dimension", "openai:text-embedding-3-small", 768],
      ];

      for (const [label, model, dimension] of cases) {
        store.setEmbeddingMetadata(model, dimension);
        expect
          .soft(() => store.checkEmbeddingModelChange(), label)
          .toThrow(EmbeddingModelChangedError);
      }
    });

    it("reports no change for a match, a first run without metadata, or FTS-only mode", async () => {
      store = await createStore("openai:text-embedding-3-small");
      expect(() => store.checkEmbeddingModelChange()).not.toThrow();
      await store.shutdown();

      const dbPath = join(tempDir, "first-run.sqlite");
      store = await createStore("", undefined, dbPath);
      expect(store.getEmbeddingMetadata().model).toBeNull();
      await store.shutdown();
      store = await createStore("openai:text-embedding-3-small", undefined, dbPath);
      expect(store.getEmbeddingMetadata().model).toBe("openai:text-embedding-3-small");
      await store.shutdown();

      store = await createStore("");
      store.setEmbeddingMetadata("openai:text-embedding-3-small", 1536);
      expect(() => store.checkEmbeddingModelChange()).not.toThrow();
    });

    it("should not throw after restarting with an auto-detected unknown model dimension", async () => {
      mockEmbeddingDimension.value = 1024;
      store = await createStore("openai:custom-1024-model");

      expect(store.getEmbeddingMetadata().dimension).toBe("1024");
      expect(() => store.checkEmbeddingModelChange()).not.toThrow();
    });

    it("reports no current dimension for a changed model whose dimension is not known yet", async () => {
      const dbPath = join(tempDir, "changed-to-unknown.sqlite");
      store = await createStore("openai:text-embedding-3-small", undefined, dbPath);
      await store.shutdown();

      const cfg = loadConfig();
      cfg.app.embeddingModel = "openai:custom-unprobed-model";
      store = new DocumentStore(dbPath, cfg);
      const error = await store.initialize().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(EmbeddingModelChangedError);
      expect(error).toMatchObject({ previousDimension: "1536", currentDimension: null });
    });
  });

  describe("embedding request settings", () => {
    const MODEL = "openai:cohere-embed-v4";
    const SPLIT = {
      documentRequestParams: { input_type: "search_document" },
      queryRequestParams: { input_type: "search_query" },
    };

    /** Opens the store at `dbPath` with the given `embeddings` settings. */
    async function openWith(
      dbPath: string,
      settings: Partial<AppConfig["embeddings"]> = {},
    ): Promise<DocumentStore> {
      const cfg = loadConfig();
      cfg.app.embeddingModel = MODEL;
      Object.assign(cfg.embeddings, settings);
      const opened = new DocumentStore(dbPath, cfg);
      await opened.initialize();
      return opened;
    }

    it("stores the plain model specification when every setting has its default", async () => {
      store = await openWith(join(tempDir, "plain.sqlite"));

      expect(store.getEmbeddingMetadata().model).toBe(MODEL);
    });

    it("stores the settings that change the vectors with the model", async () => {
      store = await openWith(join(tempDir, "split.sqlite"), SPLIT);

      expect(store.getEmbeddingMetadata().model).toBe(
        `${MODEL} [documentRequestParams={"input_type":"search_document"}]`,
      );
    });

    it.each([
      ["adding the params", {}, SPLIT],
      ["removing the params", SPLIT, {}],
      [
        "changing a document param",
        SPLIT,
        { ...SPLIT, documentRequestParams: { input_type: "classification" } },
      ],
    ] as const)(
      "detects a change of document params as a model change: %s",
      async (label, from, to) => {
        const dbPath = join(tempDir, `changing-${label.replace(/\s+/g, "-")}.sqlite`);
        rmSync(dbPath, { force: true });
        store = await openWith(dbPath, from);
        await store.shutdown();

        const error = await openWith(dbPath, to).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(EmbeddingModelChangedError);
      },
    );

    it("starts without a prompt when the settings are unchanged", async () => {
      const dbPath = join(tempDir, "unchanged.sqlite");
      store = await openWith(dbPath, SPLIT);
      await store.shutdown();

      store = await openWith(dbPath, SPLIT);

      expect(() => store.checkEmbeddingModelChange()).not.toThrow();
    });

    it("does not trigger a model change when only queryRequestParams changes", async () => {
      const dbPath = join(tempDir, "query-change.sqlite");
      store = await openWith(dbPath, SPLIT);
      await store.shutdown();

      store = await openWith(dbPath, {
        ...SPLIT,
        queryRequestParams: { input_type: "classification" },
      });

      expect(() => store.checkEmbeddingModelChange()).not.toThrow();
    });

    it("keeps a database written before the settings existed", async () => {
      const dbPath = join(tempDir, "legacy.sqlite");
      store = await openWith(dbPath);
      store.setEmbeddingMetadata(MODEL, 1536);
      await store.shutdown();

      store = await openWith(dbPath);

      expect(store.getEmbeddingMetadata().model).toBe(MODEL);
    });

    it("ignores the settings for a provider that does not apply them", async () => {
      const dbPath = join(tempDir, "titan.sqlite");
      vi.stubEnv("AWS_PROFILE", "test");
      vi.stubEnv("BEDROCK_AWS_REGION", "us-east-1");

      const cfg = loadConfig();
      cfg.app.embeddingModel = "aws:amazon.titan-embed-text-v2:0";
      cfg.embeddings.documentRequestParams = SPLIT.documentRequestParams;
      store = new DocumentStore(dbPath, cfg);
      await store.initialize();

      expect(store.getEmbeddingMetadata().model).toBe("aws:amazon.titan-embed-text-v2:0");

      vi.unstubAllEnvs();
    });
  });

  it("invalidateAllVectors drops every embedding and records the new model and dimension", async () => {
    store = await createStore("openai:text-embedding-3-small");
    await store.addDocuments(
      "testlib",
      "1.0.0",
      1,
      createScrapeResult(
        "Test Doc",
        "https://example.com/test",
        "Some test content for embedding invalidation",
      ),
    );
    expect((await store.getVersionStats("testlib", "1.0.0")).embeddedChunkCount).toBe(1);

    store.invalidateAllVectors("openai:text-embedding-ada-002", 768);

    expect((await store.getVersionStats("testlib", "1.0.0")).embeddedChunkCount).toBe(0);
    expect(store.getEmbeddingMetadata()).toEqual({
      model: "openai:text-embedding-ada-002",
      dimension: "768",
    });
    // @ts-expect-error Accessing private property for testing
    const ddl = store.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents_vec'",
      )
      .get() as { sql: string };
    expect(ddl.sql).toContain("FLOAT[768]");
    expect(ddl.sql).toContain("library_id INTEGER partition key");
    expect(ddl.sql).toContain("version_id INTEGER partition key");
  });

  describe("ensureVectorTable", () => {
    it("should create table with configured dimension and no backfill", async () => {
      store = await createStore("openai:text-embedding-3-small");

      // @ts-expect-error Accessing private property for testing
      const ddl = store.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents_vec'",
        )
        .get() as { sql: string };
      expect(ddl).toBeDefined();
      expect(ddl.sql).toContain("1536");
      expect(ddl.sql).toContain("library_id INTEGER partition key");
      expect(ddl.sql).toContain("version_id INTEGER partition key");

      // @ts-expect-error Accessing private property for testing
      const count = store.db
        .prepare("SELECT COUNT(*) as cnt FROM documents_vec")
        .get() as { cnt: number };
      expect(count.cnt).toBe(0);
    });

    it("creates the table with the probed dimension for models without a known one", async () => {
      const cases: [label: string, model: string, dimension: number][] = [
        ["an unknown OpenAI-compatible model", "openai:custom-1024-model", 1024],
        ["a variable-dimension known model", "openai:NovaSearch/stella_en_400M_v5", 6144],
      ];

      for (const [label, model, dimension] of cases) {
        mockEmbeddingDimension.value = dimension;
        const probed = await createStore(model);
        try {
          // @ts-expect-error Accessing private property for testing
          const ddl = probed.db
            .prepare(
              "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents_vec'",
            )
            .get() as { sql: string };
          expect.soft(ddl.sql, label).toContain(`FLOAT[${dimension}]`);
          expect.soft(probed.getEmbeddingMetadata(), label).toEqual({
            model,
            dimension: String(dimension),
          });
        } finally {
          await probed.shutdown();
        }
      }
    });

    it("reuses the stored dimension for models without a known one, without probing again", async () => {
      const cases: [label: string, model: string, stored: number, probed: number][] = [
        ["an unknown model", "openai:custom-locked-model", 1024, 2048],
        [
          "a variable-dimension known model",
          "openai:NovaSearch/stella_en_400M_v5",
          6144,
          8192,
        ],
      ];

      for (const [index, [label, model, stored, probed]] of cases.entries()) {
        const dbPath = join(tempDir, `locked-${index}.sqlite`);
        mockEmbeddingCalls.query = 0;
        mockEmbeddingDimension.value = stored;
        const firstStore = await createStore(model, undefined, dbPath);
        expect.soft(mockEmbeddingCalls.query, label).toBe(1);
        expect
          .soft(firstStore.getEmbeddingMetadata().dimension, label)
          .toBe(String(stored));
        await firstStore.shutdown();

        mockEmbeddingCalls.query = 0;
        mockEmbeddingDimension.value = probed;
        const reopened = await createStore(model, undefined, dbPath);
        try {
          expect.soft(mockEmbeddingCalls.query, label).toBe(0);
          expect.soft(reopened.getEmbeddingMetadata(), label).toEqual({
            model,
            dimension: String(stored),
          });
          // @ts-expect-error Accessing private property for testing
          const ddl = reopened.db
            .prepare(
              "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents_vec'",
            )
            .get() as { sql: string };
          expect.soft(ddl.sql, label).toContain(`FLOAT[${stored}]`);
        } finally {
          await reopened.shutdown();
        }
      }
    });

    it("should respect explicit vector dimension overrides for unknown models", async () => {
      mockEmbeddingDimension.value = 1024;
      store = await createStore("openai:custom-1024-model", 1536);

      // @ts-expect-error Accessing private property for testing
      const ddl = store.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents_vec'",
        )
        .get() as { sql: string };
      expect(ddl.sql).toContain("1536");

      const metadata = store.getEmbeddingMetadata();
      expect(metadata.dimension).toBe("1536");
    });

    it("truncates the vectors of a truncating model behind the rate limiter instead of failing", async () => {
      vi.stubEnv("GOOGLE_API_KEY", "test-key");
      class WideEmbeddings extends Embeddings {
        constructor() {
          super({});
        }
        async embedQuery(): Promise<number[]> {
          return new Array(3072).fill(0.1);
        }
        async embedDocuments(texts: string[]): Promise<number[][]> {
          return texts.map(() => new Array(3072).fill(0.1));
        }
      }
      // The real factory wraps every client in the limiter, a Gemini client in the
      // dimension wrapper first.
      vi.mocked(createEmbeddingModel).mockImplementationOnce(
        () =>
          new RateLimitedEmbeddings(
            new FixedDimensionEmbeddings(
              new WideEmbeddings(),
              768,
              "gemini:gemini-embedding-001",
              true,
            ),
            { rateLimitRetryBudgetMs: 1000 },
          ),
      );

      try {
        store = await createStore("gemini:gemini-embedding-001", 768);

        expect(store.getEmbeddingMetadata()).toEqual({
          model: "gemini:gemini-embedding-001",
          dimension: "768",
        });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("fails the startup dimension probe with the provider's 429 instead of a timeout", async () => {
      class ThrottledEmbeddings extends Embeddings {
        constructor() {
          super({});
        }
        async embedQuery(): Promise<number[]> {
          throw Object.assign(new Error("429 Too Many Requests"), { status: 429 });
        }
        async embedDocuments(): Promise<number[][]> {
          throw Object.assign(new Error("429 Too Many Requests"), { status: 429 });
        }
      }
      vi.mocked(createEmbeddingModel).mockImplementationOnce(
        () =>
          new RateLimitedEmbeddings(new ThrottledEmbeddings(), {
            rateLimitRetryBudgetMs: 300_000,
          }),
      );

      await expect(createStore("openai:custom-throttled-model")).rejects.toThrow(
        /429 Too Many Requests/,
      );
    });

    it("should reject explicit dimensions smaller than non-MRL model output", async () => {
      mockEmbeddingDimension.value = 1024;

      await expect(createStore("openai:custom-1024-model", 256)).rejects.toThrow(
        DimensionError,
      );
      store = await createStore("");
    });

    it("rejects a dimension that is not a positive integer, whether probed or looked up", async () => {
      EmbeddingConfig.setKnownModelDimensions("invalid-known-dimension-model", 0);
      mockEmbeddingDimension.value = 0;
      const cases: [model: string, message: string][] = [
        [
          "openai:empty-vector-model",
          "Invalid detected embedding dimension from embedding provider probe: 0. Must be a positive integer.",
        ],
        [
          "openai:invalid-known-dimension-model",
          "Invalid detected embedding dimension from known model dimension lookup: 0. Must be a positive integer.",
        ],
      ];

      for (const [model, message] of cases) {
        await expect.soft(createStore(model), model).rejects.toThrow(message);
      }
      store = await createStore("");
    });

    it("keeps the vector table and its vectors when reopened with the same model", async () => {
      const dbPath = join(tempDir, "reopen.sqlite");
      const first = await createStore("openai:text-embedding-3-small", undefined, dbPath);
      await first.addDocuments(
        "testlib",
        "1.0.0",
        1,
        createScrapeResult(
          "Test Doc",
          "https://example.com/test",
          "Content for no-op test",
        ),
      );
      await first.shutdown();
      vi.mocked(logger.info).mockClear();

      store = await createStore("openai:text-embedding-3-small", undefined, dbPath);

      expect(logger.info).not.toHaveBeenCalledWith(
        expect.stringContaining("vector index with partition-key schema"),
      );
      expect((await store.getVersionStats("testlib", "1.0.0")).embeddedChunkCount).toBe(
        1,
      );
      const [hit] = await store.findByContent("testlib", "1.0.0", "no-op test", 5);
      expect(hit.vec_rank).toBe(1);
    });

    it("should recognize partition-key columns with harmless constraint variations", async () => {
      store = await createStore("");
      const hasVectorPartitionKeys = (candidateSql: string) => {
        // @ts-expect-error Accessing private method for testing
        return store.vectorIndex.hasVectorPartitionKeys(candidateSql) as boolean;
      };

      expect(
        hasVectorPartitionKeys(`
          CREATE VIRTUAL TABLE documents_vec USING vec0(
            library_id INTEGER NOT NULL partition key,
            version_id INTEGER partition key NOT NULL,
            embedding FLOAT[1536]
          );
        `),
      ).toBe(true);
      expect(
        hasVectorPartitionKeys(`
          CREATE VIRTUAL TABLE documents_vec USING vec0(
            library_id INTEGER NOT NULL,
            version_id INTEGER partition key,
            embedding FLOAT[1536]
          );
        `),
      ).toBe(false);
      expect(
        hasVectorPartitionKeys(`
          CREATE VIRTUAL TABLE documents_vec USING vec0(
            library_id INTEGER partition key,
            version_id INTEGER NOT NULL,
            embedding FLOAT[1536]
          );
        `),
      ).toBe(false);
    });

    it("should rebuild old metadata-column vec table with current partition keys", async () => {
      store = await createStore("");

      // @ts-expect-error Accessing private property for testing
      const db = store.db;
      db.prepare("INSERT INTO libraries (name, display_name) VALUES (?, ?)").run(
        "legacyvec",
        "legacyvec",
      );
      const { id: libraryId } = db
        .prepare("SELECT id FROM libraries WHERE name = ?")
        .get("legacyvec") as { id: number };
      db.prepare("INSERT INTO versions (library_id, name) VALUES (?, ?)").run(
        libraryId,
        "1.0.0",
      );
      const { id: versionId } = db
        .prepare("SELECT id FROM versions WHERE library_id = ? AND name = ?")
        .get(libraryId, "1.0.0") as { id: number };
      db.prepare("INSERT INTO versions (library_id, name) VALUES (?, ?)").run(
        libraryId,
        "2.0.0",
      );
      const { id: staleVersionId } = db
        .prepare("SELECT id FROM versions WHERE library_id = ? AND name = ?")
        .get(libraryId, "2.0.0") as { id: number };
      const pageId = db
        .prepare("INSERT INTO pages (version_id, url, title) VALUES (?, ?, ?)")
        .run(versionId, "https://example.com/legacy", "Legacy Vec").lastInsertRowid;
      const vector = new Array(1536).fill(0).map((_, index) => (index === 0 ? 1 : 0));
      const docId = db
        .prepare(
          "INSERT INTO documents (page_id, content, metadata, sort_order) VALUES (?, ?, ?, ?)",
        )
        .run(
          pageId,
          "legacy vector content",
          JSON.stringify({ path: ["legacy"] }),
          0,
        ).lastInsertRowid;

      db.exec(`
        DROP TABLE documents_vec;
        CREATE VIRTUAL TABLE documents_vec USING vec0(
          library_id INTEGER NOT NULL,
          version_id INTEGER NOT NULL,
          embedding FLOAT[1536]
        );
      `);
      db.prepare(
        "INSERT INTO documents_vec (rowid, library_id, version_id, embedding) VALUES (?, ?, ?, ?)",
      ).run(
        BigInt(docId),
        BigInt(libraryId),
        BigInt(staleVersionId),
        JSON.stringify(vector),
      );

      // @ts-expect-error Accessing private property for testing
      store.vectorIndex.ensureVectorTable();

      const ddl = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents_vec'",
        )
        .get() as { sql: string };
      expect(ddl.sql).toContain("library_id INTEGER partition key");
      expect(ddl.sql).toContain("version_id INTEGER partition key");

      const vectorRows = db
        .prepare("SELECT COUNT(*) as cnt FROM documents_vec WHERE rowid = ?")
        .get(docId) as { cnt: number };
      expect(vectorRows.cnt).toBe(1);
      const partitionKeys = db
        .prepare("SELECT library_id, version_id FROM documents_vec WHERE rowid = ?")
        .get(docId) as { library_id: number; version_id: number };
      expect(partitionKeys.library_id).toBe(libraryId);
      expect(partitionKeys.version_id).toBe(versionId);

      const result = db
        .prepare(`
          SELECT rowid, distance
          FROM documents_vec
          WHERE library_id = ?
            AND version_id = ?
            AND embedding MATCH ?
            AND k = 1
        `)
        .get(libraryId, versionId, JSON.stringify(vector)) as
        | { rowid: number; distance: number }
        | undefined;

      expect(result?.rowid).toBe(Number(docId));
      expect(result?.distance).toBeCloseTo(0, 6);
    });
  });
});

describe("VectorIndex - read-only", () => {
  let tempDir: string;
  let dbPath: string;
  let originalApiKey: string | undefined;
  const opened: DocumentStore[] = [];

  beforeEach(() => {
    mockEmbeddingDimension.value = 1536;
    tempDir = mkdtempSync(join(tmpdir(), "docs-mcp-vec-read-only-"));
    dbPath = join(tempDir, "documents.db");
    originalApiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "test-key";
  });

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((store) => store.shutdown()));
    if (originalApiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = originalApiKey;
    }
    EmbeddingConfig.resetInstance();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Opens and initializes a store on the test database; empty `modelSpec` means FTS-only. */
  async function openStore(
    modelSpec: string,
    options: { readOnly?: boolean; dimension?: number } = {},
  ): Promise<DocumentStore> {
    const cfg = loadConfig();
    cfg.app.embeddingModel = modelSpec
      ? EmbeddingConfig.parseEmbeddingConfig(modelSpec).modelSpec
      : "";
    if (options.dimension !== undefined) {
      cfg.embeddings.vectorDimension = options.dimension;
      markVectorDimensionSource(cfg, true);
    }
    const store = new DocumentStore(dbPath, cfg, { readOnly: options.readOnly });
    opened.push(store);
    await store.initialize();
    return store;
  }

  it("records no embedding metadata", async () => {
    await openStore("");

    const reader = await openStore("openai:text-embedding-3-small", { readOnly: true });

    expect(reader.getEmbeddingMetadata()).toEqual({ model: null, dimension: null });
  });

  it("refuses a changed embedding model instead of asking to confirm it", async () => {
    await openStore("openai:text-embedding-3-small");

    const started = openStore("openai:text-embedding-ada-002", { readOnly: true });

    await expect(started).rejects.toThrow(StoreError);
    await expect(started).rejects.not.toThrow(EmbeddingModelChangedError);
    await expect(started).rejects.toThrow(/read-only server cannot confirm/);
  });

  it("refuses a vector table that vector search would need rebuilt", async () => {
    // An FTS-only writer leaves a 1536-dimension table and no model metadata
    await openStore("");
    mockEmbeddingDimension.value = 1024;

    await expect(
      openStore("openai:custom-1024-model", { readOnly: true }),
    ).rejects.toThrow(/cannot rebuild/);
  });

  it("leaves a mismatched vector table alone when vector search is off", async () => {
    await openStore("openai:text-embedding-3-small");

    await expect(
      openStore("", { readOnly: true, dimension: 768 }),
    ).resolves.toBeDefined();
  });
});
