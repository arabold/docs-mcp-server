/**
 * End-to-end tests for searching several libraries at once: scrape -> split ->
 * embed -> index -> search, through the real pipeline and store.
 *
 * The pages are served from a mock site at a fixed origin, so every indexed URL
 * is the same on every run. The OpenAI embeddings endpoint is answered by a
 * fake that counts the query words a text contains, which makes every vector
 * and every margin between pages known in advance. `beforeAll` indexes three
 * small libraries and one without any content once; every test only reads.
 *
 * The libraries are built so that the best page of `scope-a-gateway`, which
 * sorts first, and the best page of `scope-b-deploy` both rank first in their
 * own library for the query and therefore carry the same `score`. Only their
 * absolute vector and BM25 scores tell which one answers the query: the page of
 * `scope-b-deploy` holds all four query words, the other one a single word.
 */

import { http, HttpResponse } from "msw";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBusService } from "../src/events";
import { ScrapeMode } from "../src/scraper/types";
import { type Backend, openBackend } from "../src/services/backend";
import { ScrapeTool } from "../src/tools/ScrapeTool";
import { SearchTool } from "../src/tools/SearchTool";
import { loadConfig } from "../src/utils/config";
import { server } from "./mock-server";
import { emptyPage, hubPage, leafPage } from "./mock-site";

const ORIGIN = "http://cross-library.example.com";
const VERSION = "1.0.0";
const QUERY = "reverse proxy container image";
const EMBEDDINGS_URL = "https://api.openai.com/v1/embeddings";
const EMBEDDING_DIMENSION = 1536;

/** The words of {@link QUERY}; each owns one dimension of a fake vector. */
const QUERY_WORDS = ["reverse", "proxy", "container", "image"];

/**
 * Embeds text as the count of each query word, plus one constant dimension so
 * that no vector is all zeros, normalized. The query is `[1, 1, 1, 1, 0]`, a
 * page with all four words `[1, 1, 1, 1, 1]` (cosine 0.89), a page with one
 * word `[0, 1, 0, 0, 1]` (0.35) and a page with none `[0, 0, 0, 0, 1]` (0).
 */
function fakeEmbedding(text: string): number[] {
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  const vector = new Array<number>(EMBEDDING_DIMENSION).fill(0);
  QUERY_WORDS.forEach((word, index) => {
    vector[index] = words.filter((candidate) => candidate === word).length;
  });
  vector[QUERY_WORDS.length] = text.includes("<url>") ? 1 : 0;
  const norm = Math.hypot(...vector);
  return norm === 0 ? vector.map((_, index) => (index === 0 ? 1 : 0)) : vector.map((v) => v / norm);
}

/** The pages each library holds, as path -> HTML. A library's pages are linked from `/<library>/`. */
const LIBRARIES: Record<string, Record<string, string>> = {
  "scope-a-gateway": {
    "gateway-settings": leafPage(
      "Gateway settings",
      "The legacy gateway lists the proxy among its optional settings.",
    ),
    colors: leafPage("Colors", "The palette uses blue, green and orange tones for charts."),
  },
  "scope-b-deploy": {
    deployment: leafPage(
      "Deployment",
      "Build the container image from the provided Dockerfile and run it behind a reverse proxy. Set the PORT environment variable to change the port the server listens on.",
    ),
    caching: leafPage(
      "Caching",
      "Responses are cached for five minutes. Send Cache-Control: no-cache to bypass the cache.",
    ),
  },
  "other-cache": {
    purge: leafPage("Purge", "Call the purge endpoint to invalidate every cached entry at once."),
    ttl: leafPage("Expiry", "Entries expire after the configured time to live."),
  },
};

/** A library whose only page has no text, so its scrape stores no document. */
const EMPTY_LIBRARY = "no-content-yet";

/** Serves the pages and answers embeddings with {@link fakeEmbedding}. */
function useFakes(): void {
  const pages = new Map<string, string>([[`/${EMPTY_LIBRARY}/`, emptyPage()]]);
  for (const [library, libraryPages] of Object.entries(LIBRARIES)) {
    const paths = Object.keys(libraryPages).map((name) => `/${library}/${name}`);
    pages.set(`/${library}/`, hubPage(paths, `${library} index`));
    for (const [name, html] of Object.entries(libraryPages)) {
      pages.set(`/${library}/${name}`, html);
    }
  }
  server.use(
    http.get(new RegExp(`^${ORIGIN}/`), ({ request }) => {
      const html = pages.get(new URL(request.url).pathname);
      return html === undefined
        ? new HttpResponse(null, { status: 404 })
        : new HttpResponse(html, { headers: { "Content-Type": "text/html" } });
    }),
    http.post(EMBEDDINGS_URL, async ({ request }) => {
      const body = (await request.json()) as { input: string | string[]; model?: string };
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return HttpResponse.json({
        data: inputs.map((input, index) => ({
          object: "embedding",
          embedding: fakeEmbedding(input),
          index,
        })),
        model: body.model ?? "text-embedding-3-small",
        object: "list",
        usage: { prompt_tokens: 0, total_tokens: 0 },
      });
    }),
  );
}

describe("Cross-library search E2E", () => {
  let backend: Backend | undefined;
  let searchTool: SearchTool;

  beforeAll(async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubEnv("OPENAI_API_BASE", undefined);
    useFakes();

    const appConfig = loadConfig();
    appConfig.app.storePath = ":memory:";
    appConfig.app.embeddingModel = "openai:text-embedding-3-small";

    const opened = await openBackend({
      appConfig,
      eventBus: new EventBusService(),
      jobs: { interruptedJobs: "fail" },
    });
    backend = opened;

    const scrape = new ScrapeTool(opened.pipeline, appConfig.scraper);
    for (const library of Object.keys(LIBRARIES)) {
      await scrape.execute({
        library,
        version: VERSION,
        url: `${ORIGIN}/${library}/`,
        options: { maxDepth: 1, scrapeMode: ScrapeMode.Fetch },
        waitForCompletion: true,
      });
    }
    // An unversioned library that has no document to search
    await scrape
      .execute({
        library: EMPTY_LIBRARY,
        url: `${ORIGIN}/${EMPTY_LIBRARY}/`,
        options: { maxDepth: 0, scrapeMode: ScrapeMode.Fetch },
        waitForCompletion: true,
      })
      .catch(() => undefined);

    searchTool = new SearchTool(opened.docService, appConfig);
  });

  // The default handlers are restored after every test
  beforeEach(useFakes);

  afterAll(async () => {
    await backend?.close();
    vi.unstubAllEnvs();
  });

  const pageUrl = (library: string, page: string) => `${ORIGIN}/${library}/${page}`;

  it("ranks the best match first although each library's top hit has the same score", async () => {
    const a = await searchTool.execute({ library: "scope-a-gateway", query: QUERY });
    const b = await searchTool.execute({ library: "scope-b-deploy", query: QUERY });
    // Precondition: ordering the merge by `score` cannot tell the two apart.
    expect(a.results[0].score).toBe(b.results[0].score);

    const { results } = await searchTool.execute({
      library: "scope-a-gateway,scope-b-deploy",
      query: QUERY,
    });

    expect(results[0].url).toBe(pageUrl("scope-b-deploy", "deployment"));
    expect(results[0].library).toBe("scope-b-deploy");
    expect(results.map((result) => result.library)).toContain("scope-a-gateway");
  });

  it("searches the libraries a prefix glob matches and no others", async () => {
    const { results } = await searchTool.execute({ library: "scope-*", query: QUERY });

    expect(new Set(results.map((result) => result.library))).toEqual(
      new Set(["scope-a-gateway", "scope-b-deploy"]),
    );
  });

  it("searches every library when the library is omitted", async () => {
    const { results } = await searchTool.execute({ query: QUERY, limit: 20 });

    expect(new Set(results.map((result) => result.library))).toEqual(
      new Set(Object.keys(LIBRARIES)),
    );
  });

  it("returns the top N of each library, grouped by library, when perLibrary is set", async () => {
    const { results } = await searchTool.execute({ query: QUERY, perLibrary: 1 });

    expect(results.map((result) => result.library)).toEqual([
      "other-cache",
      "scope-a-gateway",
      "scope-b-deploy",
    ]);
  });

  it("names the pattern when no library matches it", async () => {
    await expect(searchTool.execute({ library: "missing-*", query: QUERY })).rejects.toThrow(
      "No indexed library matches 'missing-*'.",
    );
  });

  it("returns a single library exactly what the store finds, without extra fields", async () => {
    const { results } = await searchTool.execute({
      library: "scope-b-deploy",
      query: QUERY,
    });

    const expected = (
      await backend?.docService.searchStore("scope-b-deploy", VERSION, QUERY, 5)
    )?.map(({ vecScore: _vec, ftsScore: _fts, ...rest }) => rest);
    expect(expected?.length).toBeGreaterThan(0);
    expect(results).toStrictEqual(expected);
  });

  it("treats a pattern that resolves to one library as a single-library search", async () => {
    const plain = await searchTool.execute({ library: "scope-b-deploy", query: QUERY });
    const glob = await searchTool.execute({ library: "scope-b-*", query: QUERY });

    expect(glob.results).toStrictEqual(plain.results);
  });

  it("leaves out a library that has nothing indexed yet", async () => {
    // Precondition: the library is listed although it holds no document
    const listed = await backend?.docService.listLibraries();
    expect(listed?.map((entry) => entry.library)).toContain(EMPTY_LIBRARY);

    const { results } = await searchTool.execute({ query: QUERY, limit: 20 });

    expect(new Set(results.map((result) => result.library))).toEqual(
      new Set(Object.keys(LIBRARIES)),
    );
    const star = await searchTool.execute({ library: "*", version: "1.x", query: QUERY });
    expect(star.results.length).toBeGreaterThan(0);
  });

  it("embeds the query once for a search over several libraries", async () => {
    const embeddedTexts: Array<string | string[]> = [];
    server.use(
      http.post(EMBEDDINGS_URL, async ({ request }) => {
        embeddedTexts.push(((await request.clone().json()) as { input: string }).input);
        return undefined;
      }),
    );

    await searchTool.execute({ query: "reverse proxy settings" });

    expect(embeddedTexts).toEqual(["reverse proxy settings"]);
  });
});
