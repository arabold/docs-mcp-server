import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as sqliteVec from "sqlite-vec";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScrapeResult } from "../../src/scraper/types";
import { DocumentStore } from "../../src/store/DocumentStore";
import { openDatabase } from "../../src/store/openDatabase";
import { loadConfig } from "../../src/utils/config";
import { holdsVectorForEveryChunk } from "./vector-coverage";

// The provider is replaced, so the store is built by the real indexing path
// without an embedding request
vi.mock("../../src/store/embeddings/EmbeddingFactory", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/store/embeddings/EmbeddingFactory")
  >()),
  createEmbeddingModel: () => ({
    embedQuery: async () => new Array(1536).fill(0.1),
    embedDocuments: async (texts: string[]) => texts.map(() => new Array(1536).fill(0.1)),
  }),
}));

const PAGES = ["alpha", "beta", "gamma"];

/** A page of one chunk. */
function page(name: string): ScrapeResult {
  const content = `Text of the ${name} page`;
  return {
    url: `https://example.com/${name}`,
    title: name,
    sourceContentType: "text/html",
    contentType: "text/html",
    textContent: content,
    links: [],
    errors: [],
    chunks: [{ types: ["text"], content, section: { level: 0, path: [name] } }],
  };
}

describe("holdsVectorForEveryChunk", () => {
  let dir: string;
  let dbPath: string;

  /** Indexes the pages into the store file, with or without an embedding model. */
  async function index(embeddingModel: string): Promise<void> {
    const config = loadConfig();
    config.app.embeddingModel = embeddingModel;
    const store = new DocumentStore(dbPath, config);
    await store.initialize();
    for (const name of PAGES) await store.addDocuments("lib", "", 1, page(name));
    await store.shutdown();
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "vector-coverage-"));
    dbPath = path.join(dir, "documents.db");
    vi.stubEnv("OPENAI_API_KEY", "test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is true for a store indexed with an embedding model", async () => {
    await index("openai:text-embedding-3-small");

    expect(holdsVectorForEveryChunk(dbPath)).toBe(true);
  });

  it("is false for a store indexed without one", async () => {
    await index("");

    expect(holdsVectorForEveryChunk(dbPath)).toBe(false);
  });

  it("is false when one chunk has no vector", async () => {
    await index("openai:text-embedding-3-small");
    const db = openDatabase(dbPath);
    sqliteVec.load(db);
    try {
      db.exec("DELETE FROM documents_vec WHERE rowid = (SELECT MIN(id) FROM documents)");
    } finally {
      db.close();
    }

    expect(holdsVectorForEveryChunk(dbPath)).toBe(false);
  });
});
