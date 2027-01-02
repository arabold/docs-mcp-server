/**
 * End-to-end tests for vector search: scrape -> split -> embed -> index -> search.
 *
 * Runs the real pipeline and store against a temporary SQLite database. The
 * OpenAI embeddings endpoint is answered by `test/mock-server.ts`, which embeds
 * text as hashed character trigrams: deterministic, and close for texts that
 * share words or parts of words.
 *
 * `beforeAll` indexes a few small Markdown pages once. Every test only reads.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { HttpResponse, http } from "msw";
import { openDatabase } from "../src/store/openDatabase";
import * as sqliteVec from "sqlite-vec";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventBusService } from "../src/events";
import { type Backend, openBackend } from "../src/services/backend";
import { LibraryNotFoundInStoreError } from "../src/store";
import { ScrapeTool } from "../src/tools/ScrapeTool";
import { SearchTool } from "../src/tools/SearchTool";
import { loadConfig } from "../src/utils/config";
import { server } from "./mock-server";

const LIBRARY = "search-fixtures";
const VERSION = "1.0.0";
const EMBEDDINGS_URL = "https://api.openai.com/v1/embeddings";

/** The pages the suite indexes, one topic each. */
const PAGES: Record<string, string> = {
  "authentication.md": [
    "# Authentication",
    "",
    "Every request must carry an API token in the Authorization header. Tokens",
    "are created on the account settings page and can be revoked at any time.",
    "Requests without a valid token are rejected with status 401.",
  ].join("\n"),
  "caching.md": [
    "# Caching",
    "",
    "Responses are cached for five minutes. Send Cache-Control: no-cache to",
    "bypass the cache, or call the purge endpoint to invalidate every cached",
    "entry at once.",
  ].join("\n"),
  "deployment.md": [
    "# Deployment",
    "",
    "Build the container image from the provided Dockerfile and run it behind a",
    "reverse proxy. Set the PORT environment variable to change the port the",
    "server listens on.",
  ].join("\n"),
};

describe("Vector search E2E", () => {
  let tempDir: string;
  /** `file://` URL of the directory the pages are written to. */
  let docsUrl: string;
  let backend: Backend | undefined;
  let searchTool: SearchTool;

  beforeAll(async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubEnv("OPENAI_API_BASE", undefined);

    // realpath, because the file access policy refuses symlinked paths and the
    // macOS temp dir sits behind one (/var -> /private/var).
    tempDir = mkdtempSync(path.join(realpathSync(tmpdir()), "vector-search-e2e-"));
    const docsDir = path.join(tempDir, "docs");
    mkdirSync(docsDir);
    for (const [name, content] of Object.entries(PAGES)) {
      writeFileSync(path.join(docsDir, name), content);
    }
    docsUrl = pathToFileURL(docsDir).href;

    const appConfig = loadConfig();
    appConfig.app.storePath = tempDir;
    appConfig.app.embeddingModel = "openai:text-embedding-3-small";
    appConfig.scraper.security.fileAccess.allowedRoots = [docsDir];

    const eventBus = new EventBusService();
    const opened = await openBackend({ appConfig, eventBus, jobs: { interruptedJobs: "fail" } });
    backend = opened;

    await new ScrapeTool(opened.pipeline, appConfig.scraper).execute({
      library: LIBRARY,
      version: VERSION,
      url: docsUrl,
      waitForCompletion: true,
    });

    searchTool = new SearchTool(opened.docService);
  });

  afterAll(async () => {
    await backend?.close();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
    vi.unstubAllEnvs();
  });

  it("stores one vector for every embedded chunk", () => {
    const db = openDatabase(path.join(tempDir, "documents.db"), { readonly: true });
    try {
      sqliteVec.load(db);
      const { chunkCount } = db
        .prepare(
          "SELECT COUNT(*) AS chunkCount FROM documents WHERE embedding IS NOT NULL",
        )
        .get() as { chunkCount: number };
      const { vectorCount } = db
        .prepare("SELECT COUNT(*) AS vectorCount FROM documents_vec")
        .get() as { vectorCount: number };

      expect(chunkCount).toBeGreaterThan(0);
      expect(vectorCount).toBe(chunkCount);
    } finally {
      db.close();
    }
  });

  it("returns the page that contains a phrase from its text", async () => {
    const { results } = await searchTool.execute({
      library: LIBRARY,
      version: VERSION,
      query: "revoked at any time",
    });

    expect(results[0]?.url).toBe(`${docsUrl}/authentication.md`);
    expect(results[0]?.content).toContain("revoked at any time");
  });

  it("finds the page a query is about when it matches no keyword", async () => {
    // Every word is misspelled, so full-text search matches nothing and only
    // the vector side of the hybrid search can return a page.
    const { results } = await searchTool.execute({
      library: LIBRARY,
      version: VERSION,
      query: "autentication tokn",
    });

    expect(results.map((result) => result.url)).toContain(`${docsUrl}/authentication.md`);
  });

  // Blocked: rows full-text search did not match still get an FTS rank (by row order).
  it.todo("ranks the closest page first for a query that matches no keyword");

  it("searches an indexed version when exactMatch is set", async () => {
    const { results } = await searchTool.execute({
      library: LIBRARY,
      version: VERSION,
      query: "reverse proxy",
      exactMatch: true,
    });

    expect(results[0]?.url).toBe(`${docsUrl}/deployment.md`);
  });

  it("returns no results for an exact version that is not indexed", async () => {
    const { results } = await searchTool.execute({
      library: LIBRARY,
      version: "999.999.999",
      query: "reverse proxy",
      exactMatch: true,
    });

    expect(results).toEqual([]);
  });

  it("returns keyword-only results with one request when the embedding provider rejects the query", async () => {
    let requests = 0;
    server.use(
      http.post(EMBEDDINGS_URL, () => {
        requests++;
        return HttpResponse.json(
          { error: { message: "Unauthorized: invalid key sk-secret" } },
          { status: 401 },
        );
      }),
    );

    const result = await searchTool.execute({
      library: LIBRARY,
      version: VERSION,
      query: "revoked at any time",
    });

    expect(requests).toBe(1);
    expect(result.results[0]?.url).toBe(`${docsUrl}/authentication.md`);
    expect(result.warning).toBe(
      "Keyword-only results: the embedding provider rejected the request.",
    );
    expect(JSON.stringify(result)).not.toContain("sk-secret");
  });

  it("names the retry time in the keyword-only warning for a rate-limited query", async () => {
    server.use(
      http.post(EMBEDDINGS_URL, () =>
        HttpResponse.json(
          { error: { message: "Rate limit reached" } },
          { status: 429, headers: { "retry-after": "9" } },
        ),
      ),
    );

    const result = await searchTool.execute({
      library: LIBRARY,
      version: VERSION,
      query: "revoked at any time",
    });

    expect(result.results[0]?.url).toBe(`${docsUrl}/authentication.md`);
    expect(result.warning).toBe(
      "Keyword-only results: the embedding provider is rate limiting requests (try again in 9 seconds).",
    );
  });

  it("fails with the fallback reason when keyword search finds nothing either", async () => {
    server.use(
      http.post(EMBEDDINGS_URL, () =>
        HttpResponse.json({ error: { message: "Unauthorized" } }, { status: 401 }),
      ),
    );

    await expect(
      searchTool.execute({
        library: LIBRARY,
        version: VERSION,
        query: "autentication tokn",
      }),
    ).rejects.toThrow(
      "No matching documentation found and semantic search is unavailable: the embedding provider rejected the request.",
    );
  });

  it("suggests the closest library name when the library is unknown", async () => {
    await expect(
      searchTool.execute({ library: "search-fixture", query: "reverse proxy" }),
    ).rejects.toThrow(new LibraryNotFoundInStoreError("search-fixture", [LIBRARY]));
  });
});
