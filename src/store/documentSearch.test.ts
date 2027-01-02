import type { Embeddings } from "@langchain/core/embeddings";
import type { Database as DatabaseType, Statement } from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScrapeResult } from "../scraper/types";
import type { Chunk } from "../splitter/types";
import { type AppConfig, loadConfig } from "../utils/config";
import { logger } from "../utils/logger";
import { DocumentRetrieverService } from "./DocumentRetrieverService";
import { DocumentStore } from "./DocumentStore";

const mockEmbeddingDimension = vi.hoisted(() => ({ value: 1536 }));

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
    createEmbeddingModel: () => ({
      embedQuery: vi.fn(async (text: string) => deterministicVector(text)),
      embedDocuments: vi.fn(async (texts: string[]) => texts.map(deterministicVector)),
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

function embeddingsOf(store: DocumentStore): Embeddings {
  // @ts-expect-error Accessing private property for testing
  const embeddings: Embeddings | null = store.vectorIndex.client;
  if (!embeddings) {
    throw new Error("Embeddings are not enabled for this store");
  }
  return embeddings;
}

/**
 * Runs `action` and returns its result together with the query plan of the
 * first statement it ran whose SQL contains `sqlFragment`, bound to the same
 * parameters. Throws when no such statement ran.
 */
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

/**
 * Asserts that a full-text plan filters by version from the covering indexes
 * before it reads any document, and that the match runs once rather than once
 * per chunk id (`0:=M` means SQLite handed the id list to FTS5).
 */
function expectVersionFilteredFullTextPlan(plan: string[]): void {
  expect(plan).toContainEqual(expect.stringMatching(/^SCAN f VIRTUAL TABLE INDEX 0:M\d/));
  expect(plan).toContain(
    "SEARCH vd USING COVERING INDEX idx_documents_sort_order (page_id=?)",
  );
}

describe("documentSearch - Hybrid Search with Embeddings", () => {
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

  it("returns chunk positions, so search groups nearby chunks of a page", async () => {
    const page = createScrapeResult("Hooks", "https://example.com/hooks", "unused");
    page.chunks = ["First", "Second", "Third"].map((word, index) => ({
      types: ["text"],
      content: `${word} note about hooks.`,
      section: { level: 0, path: [`part ${index}`] },
    }));
    await store.addDocuments("grouping", "1.0.0", 1, page);

    const { results } = await new DocumentRetrieverService(store, appConfig).search(
      "grouping",
      "1.0.0",
      "hooks",
      10,
    );

    expect(results).toHaveLength(1);
  });

  it("orders results that score the same by URL, not by when they were stored", async () => {
    // Anagram URLs give both pages the same mock embedding and the same bm25 score
    for (const url of ["https://example.com/ba", "https://example.com/ab"]) {
      await store.addDocuments(
        "ties",
        "1.0.0",
        1,
        createScrapeResult("Same Title", url, "identical tie content", ["same"]),
      );
    }

    const results = await store.findByContent(
      "ties",
      "1.0.0",
      "identical tie content",
      10,
    );

    expect(results.map((result) => result.url)).toEqual([
      "https://example.com/ab",
      "https://example.com/ba",
    ]);
  });

  it("filters full-text hits by version before reading other libraries' rows", async () => {
    await store.addDocuments(
      "searchtest",
      "1.0.0",
      1,
      createScrapeResult(
        "JavaScript Programming Guide",
        "https://example.com/js-guide",
        "JavaScript programming tutorial with code examples and functions",
      ),
    );
    await store.addDocuments(
      "otherlib",
      "1.0.0",
      1,
      createScrapeResult(
        "Other JavaScript Guide",
        "https://other.example.com/js-guide",
        "JavaScript programming tutorial from another library",
      ),
    );

    const { result, plan } = await queryPlanOf(store, "fts_scores AS MATERIALIZED", () =>
      store.findByContent("searchtest", "1.0.0", "JavaScript programming", 10),
    );

    expect(result.map((r) => r.url)).toEqual(["https://example.com/js-guide"]);
    expectVersionFilteredFullTextPlan(plan);
  });

  it("falls back to full-text search and logs a warning when query embedding fails", async () => {
    await store.addDocuments(
      "fallbacklib",
      "1.0.0",
      1,
      createScrapeResult(
        "JavaScript Programming Guide",
        "https://example.com/js-guide",
        "JavaScript programming tutorial with code examples and functions",
      ),
    );

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    vi.mocked(embeddingsOf(store).embedQuery).mockRejectedValueOnce(
      new Error("ECONNREFUSED"),
    );

    try {
      const fallbackResults = await store.findByContent(
        "fallbacklib",
        "1.0.0",
        "JavaScript programming",
        10,
      );

      expect(fallbackResults.map((r) => r.url)).toEqual(["https://example.com/js-guide"]);
      expect(fallbackResults[0].fts_rank).toBe(1);
      expect(fallbackResults[0].vec_rank).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/^⚠️ {2}.*falling back to full-text search.*ECONNREFUSED/),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("returns a keyword-only warning without the provider message and logs the provider error", async () => {
    await store.addDocuments(
      "fallbacklib",
      "1.0.0",
      1,
      createScrapeResult(
        "JavaScript Programming Guide",
        "https://example.com/js-guide",
        "JavaScript programming tutorial with code examples and functions",
      ),
    );

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    vi.mocked(embeddingsOf(store).embedQuery).mockRejectedValueOnce(
      Object.assign(new Error("invalid key sk-secret at http://10.0.0.5:8080"), {
        status: 401,
      }),
    );

    try {
      const outcome = await store.findByContentWithWarning(
        "fallbacklib",
        "1.0.0",
        "JavaScript programming",
        10,
      );

      expect(outcome.results.map((r) => r.url)).toEqual(["https://example.com/js-guide"]);
      expect(outcome.results[0].fts_rank).toBe(1);
      expect(outcome.warning).toEqual({
        message: "Keyword-only results: the embedding provider rejected the request.",
        reason: "the embedding provider rejected the request",
      });
      expect(JSON.stringify(outcome.warning)).not.toContain("sk-secret");
      expect(JSON.stringify(outcome.warning)).not.toContain("10.0.0.5");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("sk-secret at http://10.0.0.5:8080"),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("names the retry time in the keyword-only warning for a rate-limited query", async () => {
    await store.addDocuments(
      "ratelimitedlib",
      "1.0.0",
      1,
      createScrapeResult(
        "JavaScript Programming Guide",
        "https://example.com/js-guide",
        "JavaScript programming tutorial with code examples and functions",
      ),
    );

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    vi.mocked(embeddingsOf(store).embedQuery).mockRejectedValueOnce(
      Object.assign(new Error("429 Too Many Requests"), {
        status: 429,
        headers: { "retry-after": "15" },
      }),
    );

    try {
      const outcome = await store.findByContentWithWarning(
        "ratelimitedlib",
        "1.0.0",
        "JavaScript programming",
        10,
      );

      expect(outcome.warning).toEqual({
        message:
          "Keyword-only results: the embedding provider is rate limiting requests (try again in 15 seconds).",
        reason:
          "the embedding provider is rate limiting requests (try again in 15 seconds)",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("returns the keyword-only warning through the retriever when embedding fails", async () => {
    await store.addDocuments(
      "retrieverfallback",
      "1.0.0",
      1,
      createScrapeResult(
        "JavaScript Programming Guide",
        "https://example.com/js-guide",
        "JavaScript programming tutorial with code examples and functions",
      ),
    );

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    vi.mocked(embeddingsOf(store).embedQuery).mockRejectedValueOnce(
      new Error("ECONNREFUSED"),
    );

    try {
      const outcome = await new DocumentRetrieverService(store, appConfig).search(
        "retrieverfallback",
        "1.0.0",
        "JavaScript programming",
        10,
      );

      expect(outcome.results.map((r) => r.url)).toEqual(["https://example.com/js-guide"]);
      expect(outcome.warning).toEqual({
        message: "Keyword-only results: the embedding provider could not be reached.",
        reason: "the embedding provider could not be reached",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("keeps the warning when full-text search finds nothing either", async () => {
    await store.addDocuments(
      "emptyfallback",
      "1.0.0",
      1,
      createScrapeResult(
        "JavaScript Programming Guide",
        "https://example.com/js-guide",
        "JavaScript programming tutorial with code examples and functions",
      ),
    );

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    vi.mocked(embeddingsOf(store).embedQuery).mockRejectedValueOnce(
      Object.assign(new Error("Unauthorized"), { status: 401 }),
    );

    try {
      const outcome = await store.findByContentWithWarning(
        "emptyfallback",
        "1.0.0",
        "nonexistentword",
        10,
      );

      expect(outcome.results).toEqual([]);
      expect(outcome.warning).toEqual({
        message: "Keyword-only results: the embedding provider rejected the request.",
        reason: "the embedding provider rejected the request",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("resumes vector search on the next query after a query embedding failure", async () => {
    await store.addDocuments(
      "fallbacklib",
      "1.0.0",
      1,
      createScrapeResult(
        "JavaScript Programming Guide",
        "https://example.com/js-guide",
        "JavaScript programming tutorial with code examples and functions",
      ),
    );

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    vi.mocked(embeddingsOf(store).embedQuery).mockRejectedValueOnce(
      new Error("ECONNREFUSED"),
    );

    try {
      await store.findByContent("fallbacklib", "1.0.0", "JavaScript programming", 10);

      const recoveredResults = await store.findByContent(
        "fallbacklib",
        "1.0.0",
        "JavaScript programming",
        10,
      );
      expect(recoveredResults.map((r) => r.url)).toEqual([
        "https://example.com/js-guide",
      ]);
      expect(recoveredResults[0].vec_rank).toBe(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("scores a chunk found by one search method with that method's RRF term alone", async () => {
    await store.shutdown();
    store = new DocumentStore(":memory:", {
      ...appConfig,
      search: {
        ...appConfig.search,
        overfetchFactor: 1,
        vectorMultiplier: 1,
        weightVec: 1,
        weightFts: 1,
      },
    });
    await store.initialize();

    const angles: Record<string, number> = {
      "https://example.com/a": 0,
      "https://example.com/b": 10,
      "https://example.com/d": 20,
      "https://example.com/c": 80,
    };
    const direction = (degrees: number) => {
      const vector = new Array(mockEmbeddingDimension.value).fill(0);
      vector[0] = Math.cos((degrees * Math.PI) / 180);
      vector[1] = Math.sin((degrees * Math.PI) / 180);
      return vector;
    };
    const embeddings = embeddingsOf(store);
    vi.mocked(embeddings.embedQuery).mockImplementation(async () => direction(0));
    vi.mocked(embeddings.embedDocuments).mockImplementation(async (texts) =>
      texts.map((text) => {
        const url = Object.keys(angles).find((u) => text.includes(`<url>${u}</url>`));
        return direction(url ? angles[url] : 90);
      }),
    );

    const pages = [
      ["A", "a", "A needle hidden somewhere in a long description of the haystack"],
      ["B", "b", "A haystack described without the word"],
      ["C", "c", "needle needle"],
      ["D", "d", "Another haystack described without the word"],
    ];
    for (const [title, path, content] of pages) {
      await store.addDocuments(
        "rrflib",
        "1.0.0",
        1,
        createScrapeResult(title, `https://example.com/${path}`, content),
      );
    }

    const results = await store.findByContent("rrflib", "1.0.0", "needle", 3);

    expect(
      results.map((r) => ({ url: r.url, vec_rank: r.vec_rank, fts_rank: r.fts_rank })),
    ).toEqual([
      { url: "https://example.com/a", vec_rank: 1, fts_rank: 2 },
      { url: "https://example.com/c", vec_rank: undefined, fts_rank: 1 },
      { url: "https://example.com/b", vec_rank: 2, fts_rank: undefined },
    ]);
    expect(results.map((r) => r.score)).toEqual([1 / 61 + 1 / 62, 1 / 61, 1 / 62]);
  });
});

describe("documentSearch - FTS-only Search and Stop Words", () => {
  let store: DocumentStore;
  let appConfig: AppConfig;

  beforeEach(() => {
    appConfig = configWith("");
  });

  afterEach(async () => {
    if (store) {
      await store.shutdown();
    }
  });

  describe("FTS-only Search", () => {
    beforeEach(async () => {
      store = new DocumentStore(":memory:", appConfig);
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
      await store.addDocuments(
        "testlib",
        "1.0.0",
        1,
        createScrapeResult(
          "TypeScript Introduction",
          "https://example.com/typescript-intro",
          "TypeScript provides excellent type safety for JavaScript.",
          ["TypeScript", "Intro"],
        ),
      );
    });

    it("returns chunk positions, so search groups nearby chunks of a page", async () => {
      const page = createScrapeResult("Hooks", "https://example.com/hooks", "unused");
      page.chunks = ["First", "Second", "Third"].map((word, index) => ({
        types: ["text"],
        content: `${word} note about hooks.`,
        section: { level: 0, path: [`part ${index}`] },
      }));
      await store.addDocuments("grouping", "1.0.0", 1, page);

      const { results } = await new DocumentRetrieverService(store, appConfig).search(
        "grouping",
        "1.0.0",
        "hooks",
        10,
      );

      expect(results).toHaveLength(1);
    });

    it("orders results that score the same by URL, not by when they were stored", async () => {
      for (const url of ["https://example.com/ba", "https://example.com/ab"]) {
        await store.addDocuments(
          "ties",
          "1.0.0",
          1,
          createScrapeResult("Same Title", url, "identical tie content", ["same"]),
        );
      }

      const results = await store.findByContent(
        "ties",
        "1.0.0",
        "identical tie content",
        10,
      );

      expect(results.map((result) => result.url)).toEqual([
        "https://example.com/ab",
        "https://example.com/ba",
      ]);
    });

    it("filters full-text hits by version before reading other libraries' rows", async () => {
      await store.addDocuments(
        "otherlib",
        "1.0.0",
        1,
        createScrapeResult(
          "Other Hooks Guide",
          "https://other.example.com/react-hooks",
          "React hooks from another library.",
        ),
      );

      const { result, plan } = await queryPlanOf(store, "documents_fts MATCH", () =>
        store.findByContent("testlib", "1.0.0", "React hooks", 5),
      );

      expect(result.map((r) => r.url)).toEqual(["https://example.com/react-hooks"]);
      expectVersionFilteredFullTextPlan(plan);
      expect(result[0].fts_rank).toBe(1);
      expect(result[0].vec_rank).toBeUndefined();
    });

    it("returns nothing for an empty query", async () => {
      expect(await store.findByContent("testlib", "1.0.0", "", 5)).toEqual([]);
    });
  });

  describe("Stop words in queries", () => {
    const hooksContent = "Hooks let function components keep state.";
    const shelfContent = "It is on the shelf and in the box.";

    beforeEach(async () => {
      store = new DocumentStore(":memory:", appConfig);
      await store.initialize();

      await store.addDocuments(
        "stopwords",
        "1.0.0",
        1,
        createScrapeResult("Hooks", "https://example.com/hooks", hooksContent),
      );
      await store.addDocuments(
        "stopwords",
        "1.0.0",
        1,
        createScrapeResult("Shelf", "https://example.com/shelf", shelfContent),
      );
    });

    const search = async (query: string) =>
      (await store.findByContent("stopwords", "1.0.0", query, 10)).map(
        (result) => result.content,
      );

    it("matches stop words only when the query has nothing else or quotes them", async () => {
      const cases: [label: string, query: string, expected: unknown][] = [
        [
          "a chunk is found by its other words when the query also has stop words",
          "What is the use of hooks?",
          [hooksContent],
        ],
        [
          "chunks do not match on stop words alone when the query has other words",
          "Is it, in the sidecar?",
          [],
        ],
        [
          "stop words match when the query has nothing else",
          "is it in the",
          [shelfContent],
        ],
        [
          "stop words match when the rest of the query is punctuation",
          "is it in the ?",
          [shelfContent],
        ],
        [
          "stop words the user put in quotes are kept",
          '"on the" hooks',
          expect.arrayContaining([hooksContent, shelfContent]),
        ],
      ];
      for (const [label, query, expected] of cases) {
        expect.soft(await search(query), label).toEqual(expected);
      }
    });
  });

  describe("Search Security", () => {
    beforeEach(async () => {
      store = new DocumentStore(":memory:", appConfig);
      await store.initialize();

      await store.addDocuments(
        "security-test",
        "1.0.0",
        1,
        createScrapeResult(
          "Programming Guide",
          "https://example.com/programming",
          "Programming computers is fun and educational for developers",
          ["programming", "guide"],
        ),
      );
      await store.addDocuments(
        "security-test",
        "1.0.0",
        1,
        createScrapeResult(
          "CLI Options",
          "https://example.com/cli-options",
          "Use the --error-on-warnings flag to fail the build on warnings.",
          ["cli", "options"],
        ),
      );
    });

    it("escapes queries with SQL, FTS syntax and special characters, finding the indexed words", async () => {
      await store.addDocuments(
        "security-test",
        "1.0.0",
        1,
        createScrapeResult(
          "Special Chars",
          "https://example.com/special",
          "Use @decorator or $variable in your code.",
          ["syntax"],
        ),
      );
      const programming = "https://example.com/programming";
      const cliOptions = "https://example.com/cli-options";
      const special = "https://example.com/special";

      const cases: [query: string, expected: string[]][] = [
        ["'; DROP TABLE documents; --", []],
        ["programming & development", [programming]],
        ["software (lifecycle)", []],
        ["price: $99.99", []],
        ["100% coverage", []],
        ["function()", []],
        ["test* wildcard", []],
        ['"@decorator"', [special]],
        ['"$variable"', [special]],
        ['"foo-bar-baz"', []],
        ['"test.method()"', []],
        ['"--error-on-warnings', [cliOptions]],
      ];

      for (const [query, expected] of cases) {
        const urls = (await store.findByContent("security-test", "1.0.0", query, 10)).map(
          (result) => result.url,
        );
        expect.soft(urls, query).toEqual(expect.arrayContaining(expected));
      }

      const normal = await store.findByContent(
        "security-test",
        "1.0.0",
        "programming",
        10,
      );
      expect(normal.map((result) => result.url)).toEqual([programming]);
    });

    it("should handle quoted strings with hyphens (issue #262)", async () => {
      const results = await store.findByContent(
        "security-test",
        "1.0.0",
        '"--error-on-warnings"',
        10,
      );

      expect(results.length).toBeGreaterThan(0);
      expect(
        results.some((result) => result.content.includes("--error-on-warnings")),
      ).toBe(true);
    });

    it("should preserve phrase search when user provides quotes", async () => {
      await store.addDocuments(
        "security-test",
        "1.0.0",
        1,
        createScrapeResult(
          "Phrase Test",
          "https://example.com/phrase",
          "The quick brown fox jumps over the lazy dog.",
          ["test"],
        ),
      );

      const phraseResults = await store.findByContent(
        "security-test",
        "1.0.0",
        '"quick brown fox"',
        10,
      );
      expect(phraseResults.length).toBeGreaterThan(0);
      expect(phraseResults[0].content).toContain("quick brown fox");
    });

    it("should support mixed quoted phrases and unquoted terms", async () => {
      await store.addDocuments(
        "security-test",
        "1.0.0",
        1,
        createScrapeResult(
          "Mixed Search Test",
          "https://example.com/mixed",
          "Modern programming requires knowledge of design patterns and best practices.",
          ["programming"],
        ),
      );

      const results = await store.findByContent(
        "security-test",
        "1.0.0",
        'programming "design patterns"',
        10,
      );

      expect(results.length).toBeGreaterThan(0);
      expect(
        results.some((result) => {
          const content = result.content.toLowerCase();
          return content.includes("programming") && content.includes("design patterns");
        }),
      ).toBe(true);
    });

    it("treats the FTS operators OR and NOT as literal keywords in unquoted position", async () => {
      await store.addDocuments(
        "security-test",
        "1.0.0",
        1,
        createScrapeResult(
          "OR Keyword Test",
          "https://example.com/or-test",
          "You can use OR conditions in your queries to match multiple terms.",
          ["queries"],
        ),
      );
      await store.addDocuments(
        "security-test",
        "1.0.0",
        1,
        createScrapeResult(
          "NOT Keyword Test",
          "https://example.com/not-test",
          "You should NOT use this approach in production code.",
          ["warnings"],
        ),
      );

      const cases: [query: string, url: string][] = [
        ['"queries" OR malicious', "https://example.com/or-test"],
        ['"production" NOT unsafe', "https://example.com/not-test"],
      ];
      for (const [query, url] of cases) {
        const results = await store.findByContent("security-test", "1.0.0", query, 10);
        expect.soft(results[0]?.url, query).toBe(url);
      }
    });
  });
});
