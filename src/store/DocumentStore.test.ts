import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Embeddings } from "@langchain/core/embeddings";
import type { Database as DatabaseType } from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storeFingerprint } from "../../test/test-helpers";
import type { ScrapeResult } from "../scraper/types";
import type { Chunk } from "../splitter/types";
import { type AppConfig, loadConfig } from "../utils/config";
import { DocumentStore } from "./DocumentStore";
import {
  InvalidLibraryNameError,
  LibraryAlreadyExistsError,
  LibraryBusyError,
  StoreError,
} from "./errors";
import { VersionStatus } from "./types";

const mockEmbeddingDimension = vi.hoisted(() => ({ value: 1536 }));

// Mock only the embedding service to generate deterministic embeddings for testing
// This allows us to test storage and lifecycle while using a real SQLite database
vi.mock("./embeddings/EmbeddingFactory", async () => {
  const actual = await vi.importActual<typeof import("./embeddings/EmbeddingFactory")>(
    "./embeddings/EmbeddingFactory",
  );

  return {
    ...actual,
    createEmbeddingModel: () => ({
      embedQuery: vi.fn(async (text: string) => {
        // Generate deterministic embeddings based on text content for consistent testing
        const words = text.toLowerCase().split(/\s+/);
        const embedding = new Array(mockEmbeddingDimension.value).fill(0);

        // Create meaningful semantic relationships for testing
        words.forEach((word, wordIndex) => {
          const wordHash = Array.from(word).reduce(
            (acc, char) => acc + char.charCodeAt(0),
            0,
          );
          const baseIndex = (wordHash % 100) * 15; // Distribute across embedding dimensions

          for (let i = 0; i < 15; i++) {
            const index = (baseIndex + i) % mockEmbeddingDimension.value;
            embedding[index] += 1.0 / (wordIndex + 1); // Earlier words get higher weight
          }
        });

        // Normalize the embedding
        const magnitude = Math.sqrt(embedding.reduce((sum, val) => sum + val * val, 0));
        return magnitude > 0 ? embedding.map((val) => val / magnitude) : embedding;
      }),
      embedDocuments: vi.fn(async (texts: string[]) => {
        // Generate embeddings for each text using the same logic as embedQuery
        return texts.map((text) => {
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
        });
      }),
    }),
  };
});

/**
 * Returns a fresh config with the given embedding model, so that no describe
 * block depends on the mode another one left behind.
 */
function configWith(embeddingModel: string): AppConfig {
  const config = loadConfig();
  config.app.embeddingModel = embeddingModel;
  return config;
}

/**
 * Helper function to create minimal ScrapeResult for testing.
 * Converts simplified test data to the ScrapeResult format expected by addDocuments.
 */
function createScrapeResult(
  title: string,
  url: string,
  content: string,
  path: string[] = [],
  options?: {
    etag?: string | null;
    lastModified?: string | null;
  },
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
    etag: options?.etag,
    lastModified: options?.lastModified,
  } satisfies ScrapeResult;
}

/**
 * A source code page whose chunks include an anchor: the empty structural chunk the code
 * splitter opens a nested declaration with.
 */
function createAnchoredPage(url: string): ScrapeResult {
  const chunks: Chunk[] = [
    {
      types: ["code"],
      content: "class Outer {\n",
      section: { level: 1, path: ["Outer"] },
    },
    {
      types: ["code", "structural"],
      content: "",
      section: { level: 2, path: ["Outer", "Inner"] },
    },
    {
      types: ["code"],
      content: "  /** Handles zebra crossings. */\n  class Inner {\n",
      section: { level: 2, path: ["Outer", "Inner"] },
    },
    { types: ["code"], content: "  }\n}\n", section: { level: 1, path: ["Outer"] } },
  ];
  return {
    url,
    title: "Outer.java",
    sourceContentType: "text/x-java-source",
    contentType: "text/x-java-source",
    textContent: chunks.map((chunk) => chunk.content).join(""),
    links: [],
    errors: [],
    chunks,
  } satisfies ScrapeResult;
}

/**
 * Returns the store's embedding model, and fails the test when embeddings are
 * disabled so that an embedding test cannot pass without exercising them.
 */
function embeddingsOf(store: DocumentStore): Embeddings {
  // @ts-expect-error Accessing private property for testing
  const embeddings: Embeddings | null = store.vectorIndex.client;
  if (!embeddings) {
    throw new Error("Embeddings are not enabled for this store");
  }
  return embeddings;
}

/**
 * Tests for DocumentStore with embeddings enabled
 * Uses explicit embedding configuration and tests hybrid search functionality
 */
describe("DocumentStore - With Embeddings", () => {
  let store: DocumentStore;
  let appConfig: AppConfig;

  beforeEach(async () => {
    mockEmbeddingDimension.value = 1536;
    // The provider only needs a key to be present; the embedding model is mocked
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    appConfig = configWith("openai:text-embedding-3-small");

    // Create a fresh in-memory database for each test with explicit config
    store = new DocumentStore(":memory:", appConfig);
    await store.initialize();
  });

  afterEach(async () => {
    if (store) {
      await store.shutdown();
    }
    vi.unstubAllEnvs();
  });

  describe("Document Storage and Retrieval", () => {
    it("stores each embedding as a float32 blob identical to its indexed vector", async () => {
      await store.addDocuments(
        "bloblib",
        "1.0.0",
        1,
        createScrapeResult(
          "Blob Storage",
          "https://example.com/blob-storage",
          "Embeddings are stored in their binary form",
        ),
      );

      // @ts-expect-error Accessing private property for testing
      const db = store.db;
      const rows = db
        .prepare(`
          SELECT typeof(d.embedding) AS type, length(d.embedding) AS bytes,
                 (SELECT dv.embedding FROM documents_vec dv WHERE dv.rowid = d.id)
                   = d.embedding AS matchesIndex
          FROM documents d
        `)
        .all() as Array<{ type: string; bytes: number; matchesIndex: number }>;

      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row).toEqual({ type: "blob", bytes: 1536 * 4, matchesIndex: 1 });
      }
    });

    it("embeds only the chunks that have text and keeps the empty ones out of the vector index", async () => {
      await store.addDocuments(
        "anchorlib",
        "1.0.0",
        1,
        createAnchoredPage("https://example.com/Outer.java"),
      );

      expect(vi.mocked(embeddingsOf(store).embedDocuments).mock.calls[0][0]).toHaveLength(
        3,
      );
      // @ts-expect-error Accessing private property for testing
      const db: DatabaseType = store.db;
      const rows = db
        .prepare(
          `SELECT d.content = '' AS empty, EXISTS(SELECT 1 FROM documents_vec dv WHERE dv.rowid = d.id) AS indexed
           FROM documents d ORDER BY d.sort_order`,
        )
        .all() as Array<{ empty: number; indexed: number }>;
      expect(rows.map((row) => [row.empty, row.indexed])).toEqual([
        [0, 1],
        [1, 0],
        [0, 1],
        [0, 1],
      ]);
    });

    describe("storing a page again", () => {
      const url = "https://example.com/Outer.java";

      /** The stored chunks in page order, with their vectors as hex. */
      const storedChunks = () => {
        // @ts-expect-error Accessing private property for testing
        const db: DatabaseType = store.db;
        return db
          .prepare(
            `SELECT d.content, hex(d.embedding) AS vector,
                    (SELECT dv.embedding FROM documents_vec dv WHERE dv.rowid = d.id)
                      IS d.embedding AS matchesIndex
             FROM documents d ORDER BY d.sort_order`,
          )
          .all() as Array<{ content: string; vector: string; matchesIndex: number }>;
      };

      /** The texts sent to the provider since the last call. */
      const takeEmbeddedTexts = () => {
        const embedDocuments = vi.mocked(embeddingsOf(store).embedDocuments);
        const texts = embedDocuments.mock.calls.flatMap(([batch]) => batch);
        embedDocuments.mockClear();
        return texts;
      };

      beforeEach(async () => {
        await store.addDocuments("relib", "1.0.0", 1, createAnchoredPage(url));
        takeEmbeddedTexts();
      });

      it("keeps the vectors of an unchanged page and still updates its metadata", async () => {
        const before = storedChunks();

        await store.addDocuments("relib", "1.0.0", 2, {
          ...createAnchoredPage(url),
          etag: '"new"',
        });

        expect(takeEmbeddedTexts()).toEqual([]);
        expect(storedChunks()).toEqual(before);
        const versionId = await store.resolveVersionId("relib", "1.0.0");
        expect(await store.getPagesByVersionId(versionId)).toMatchObject([
          { url, etag: '"new"', depth: 2 },
        ]);
      });

      it("embeds only the changed chunk when the others move", async () => {
        const vectors = new Map(storedChunks().map((c) => [c.content, c.vector]));
        const page = createAnchoredPage(url);
        const [outer, anchor, inner, end] = page.chunks;
        const changed = { ...inner, content: "  class Inner { int lanes;\n" };

        await store.addDocuments("relib", "1.0.0", 1, {
          ...page,
          chunks: [end, changed, anchor, outer],
        });

        expect(takeEmbeddedTexts()).toEqual([expect.stringContaining("int lanes")]);
        const after = storedChunks();
        expect(after.map((c) => c.content)).toEqual([
          end.content,
          changed.content,
          "",
          outer.content,
        ]);
        expect(after[0].vector).toBe(vectors.get(end.content));
        expect(after[2].vector).toBe("");
        expect(after[3].vector).toBe(vectors.get(outer.content));
        expect([...vectors.values()]).not.toContain(after[1].vector);
        expect(after.every((c) => c.matchesIndex === 1)).toBe(true);
      });

      it("embeds every chunk again when the title changes", async () => {
        await store.addDocuments("relib", "1.0.0", 1, {
          ...createAnchoredPage(url),
          title: "Renamed.java",
        });

        expect(takeEmbeddedTexts()).toHaveLength(3);
      });

      it("embeds a chunk whose stored row has no vector", async () => {
        // @ts-expect-error Accessing private property for testing
        const db: DatabaseType = store.db;
        db.prepare("UPDATE documents SET embedding = NULL WHERE sort_order = 0").run();

        await store.addDocuments("relib", "1.0.0", 1, createAnchoredPage(url));

        expect(takeEmbeddedTexts()).toEqual([expect.stringContaining("class Outer")]);
        expect(storedChunks()[0]).toMatchObject({ matchesIndex: 1 });
        expect(storedChunks()[0].vector).not.toBe("");
      });

      it("does not take vectors from the same page of another version", async () => {
        await store.addDocuments("relib", "2.0.0", 1, createAnchoredPage(url));

        expect(takeEmbeddedTexts()).toHaveLength(3);
      });
    });

    it("ranks a chunk next to an empty one first in hybrid search and never returns the empty one", async () => {
      await store.addDocuments(
        "anchorlib",
        "1.0.0",
        1,
        createAnchoredPage("https://example.com/Outer.java"),
      );

      const found = await store.findByContent("anchorlib", "1.0.0", "zebra crossings", 5);

      expect(found[0].content).toBe(
        "  /** Handles zebra crossings. */\n  class Inner {\n",
      );
      expect(found.some((chunk) => chunk.content === "")).toBe(false);
    });

    it("removes a version with its pages, and the library with its last version", async () => {
      await store.addDocuments(
        "removelib",
        "1.0.0",
        1,
        createScrapeResult("V1 Doc", "https://example.com/v1", "Version 1 document"),
      );
      for (const page of ["doc1", "doc2"]) {
        await store.addDocuments(
          "removelib",
          "2.0.0",
          1,
          createScrapeResult(page, `https://example.com/${page}`, `${page} for removal`),
        );
      }

      expect(await store.removeVersion("removelib", "1.0.0", true)).toEqual({
        documentsDeleted: 1,
        versionDeleted: true,
        libraryDeleted: false,
      });
      expect(await store.checkDocumentExists("removelib", "1.0.0")).toBe(false);
      expect(await store.checkDocumentExists("removelib", "2.0.0")).toBe(true);

      expect(await store.removeVersion("removelib", "2.0.0", true)).toEqual({
        documentsDeleted: 2,
        versionDeleted: true,
        libraryDeleted: true,
      });
      expect(await store.checkDocumentExists("removelib", "2.0.0")).toBe(false);
    });

    it("stores a library favicon and returns it with the library listing", async () => {
      await store.addDocuments(
        "iconlib",
        "1.0.0",
        1,
        createScrapeResult("Home", "https://docs.example.com/", "Home page"),
      );

      const versionId = await store.resolveVersionId("iconlib", "1.0.0");
      await store.setLibraryFaviconByVersionId(
        versionId,
        "https://docs.example.com/apple.png",
      );

      expect((await store.queryLibraryVersions()).get("iconlib")?.[0]?.faviconUrl).toBe(
        "https://docs.example.com/apple.png",
      );
    });

    it("surfaces a failed version's error message in the library listing", async () => {
      await store.addDocuments(
        "errlib",
        "1.0.0",
        1,
        createScrapeResult("Err Page", "https://example.com/err", "content", ["a"]),
      );
      const versionId = await store.resolveVersionId("errlib", "1.0.0");
      await store.updateVersionStatus(
        versionId,
        VersionStatus.FAILED,
        "boom: could not fetch",
      );

      const versions = (await store.queryLibraryVersions()).get("errlib");
      expect(versions?.[0]?.status).toBe(VersionStatus.FAILED);
      expect(versions?.[0]?.errorMessage).toBe("boom: could not fetch");
    });
  });

  describe("Status Tracking and Metadata", () => {
    const backdated = "2000-01-01 00:00:00";

    async function seedStatus(status: VersionStatus): Promise<number> {
      const versionId = await store.resolveVersionId("statuslib", status);
      await store.updateVersionStatus(versionId, status);
      return versionId;
    }

    /** Sets every version's updated_at to `backdated`, as a long-silent run leaves it. */
    function backdateVersions() {
      // @ts-expect-error Accessing private property for testing
      const db: DatabaseType = store.db;
      // Without the trigger, which sets updated_at on every update, the rows can be backdated
      db.exec("DROP TRIGGER versions_updated_at");
      db.prepare("UPDATE versions SET updated_at = ?").run(backdated);
    }

    it("marks only queued and running versions alive", async () => {
      const queued = await seedStatus(VersionStatus.QUEUED);
      const running = await seedStatus(VersionStatus.RUNNING);
      const completed = await seedStatus(VersionStatus.COMPLETED);
      backdateVersions();

      await store.markVersionsAlive([queued, running, completed]);

      const updatedAt = async (versionId: number) =>
        (await store.getVersionById(versionId))?.updated_at;
      expect(await updatedAt(queued)).not.toBe(backdated);
      expect(await updatedAt(running)).not.toBe(backdated);
      expect(await updatedAt(completed)).toBe(backdated);
    });

    it("claims an interrupted version once per read", async () => {
      const running = await seedStatus(VersionStatus.RUNNING);
      backdateVersions();

      expect(await store.claimInterruptedVersion(running, backdated)).toBe(true);
      expect(await store.getVersionById(running)).toMatchObject({
        status: VersionStatus.RUNNING,
        updated_at: expect.not.stringMatching(backdated),
      });
      // Another process read the same version, but this one claimed it first
      expect(await store.claimInterruptedVersion(running, backdated)).toBe(false);
    });

    it("reports the indexed time as UTC in any time zone", async () => {
      await seedStatus(VersionStatus.COMPLETED);
      backdateVersions();
      vi.stubEnv("TZ", "America/New_York");

      const versions = (await store.queryLibraryVersions()).get("statuslib");

      expect(versions?.[0].indexedAt).toBe("2000-01-01T00:00:00.000Z");
    });
  });
});

/**
 * Common tests that work in both embedding and non-embedding modes
 * These tests focus on core database functionality
 */
describe("DocumentStore - Common Functionality", () => {
  let store: DocumentStore;
  let appConfig: AppConfig;

  // An embedding model without credentials, as on an install without an API
  // key: the store falls back to full-text search.
  beforeEach(async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    appConfig = configWith("openai:text-embedding-3-small");
    store = new DocumentStore(":memory:", appConfig);
    await store.initialize();
  });

  afterEach(async () => {
    if (store) {
      await store.shutdown();
    }
    vi.unstubAllEnvs();
  });

  describe("Library Identity", () => {
    type StatementMap = Record<string, { run: (...args: unknown[]) => unknown }>;
    const statementsOf = (target: DocumentStore) =>
      (target as unknown as { statements: StatementMap }).statements;

    const listedLibraries = async () => [...(await store.queryLibraryVersions()).keys()];

    it("stores the trimmed name as entered and keeps it on later writes", async () => {
      const first = await store.resolveVersionId(" Next.js Docs ", "");
      const second = await store.resolveVersionId("next.js docs", "");

      expect(second).toBe(first);
      expect(await listedLibraries()).toEqual(["Next.js Docs"]);
    });

    it("rejects an invalid new library name through either entry point and creates nothing", async () => {
      const cases: [label: string, create: () => Promise<unknown>][] = [
        ["an empty name", () => store.resolveVersionId("", "")],
        ["a whitespace-only name", () => store.resolveVersionId("   ", "")],
        ["a newline", () => store.resolveVersionId("React\nDocs", "")],
        ["a tab", () => store.resolveVersionId("React\tDocs", "")],
        [
          "a claim with 101 code points",
          () => store.claimVersion("a".repeat(101), "", "replace"),
        ],
      ];

      for (const [label, create] of cases) {
        await expect
          .soft(create(), label)
          .rejects.toBeInstanceOf(InvalidLibraryNameError);
      }
      expect(await listedLibraries()).toEqual([]);
    });

    it("creates a library and its first version atomically", async () => {
      vi.spyOn(statementsOf(store).insertVersion, "run").mockImplementation(() => {
        throw new Error("injected version insert failure");
      });

      await expect(store.resolveVersionId("Atomic", "1.0.0")).rejects.toThrow(
        "injected version insert failure",
      );
      vi.restoreAllMocks();

      expect(await store.getLibrary("Atomic")).toBeNull();
    });

    describe("renameLibrary", () => {
      it("renames a library in place, keeping versions and documents", async () => {
        await store.addDocuments(
          "React",
          "18.0.0",
          0,
          createScrapeResult("Doc", "https://example.com/18", "content"),
        );
        const versionId = await store.resolveVersionId("react", "18.0.0");

        const renamed = await store.renameLibrary(" react ", "Next.js Docs");

        expect(renamed).toEqual({ oldName: "React", newName: "Next.js Docs" });
        expect(await listedLibraries()).toEqual(["Next.js Docs"]);
        // Lookups under the new name resolve, in any casing
        expect(await store.findVersion("next.js docs", "18.0.0")).toEqual({
          versionId,
          library: "Next.js Docs",
        });
        expect(await store.checkDocumentExists("NEXT.JS DOCS", "18.0.0")).toBe(true);
        // The old name is gone
        expect(await store.findVersion("react", "18.0.0")).toBeNull();
      });

      it("returns null for an unknown library and creates nothing", async () => {
        expect(await store.renameLibrary("vue", "Nuxt")).toBeNull();
        expect(await listedLibraries()).toEqual([]);
      });

      it("updates only the display name when just the casing changes", async () => {
        await store.resolveVersionId("react", "");

        const renamed = await store.renameLibrary("react", "React");

        expect(renamed).toEqual({ oldName: "react", newName: "React" });
        expect(await listedLibraries()).toEqual(["React"]);
        expect(await store.findVersion("REACT", "")).toBeTruthy();
      });

      it("refuses a name another library already uses, in any casing", async () => {
        await store.resolveVersionId("React", "");
        await store.resolveVersionId("Vue", "");

        await expect(store.renameLibrary("react", " VUE ")).rejects.toThrow(
          new LibraryAlreadyExistsError("Vue"),
        );
        expect(await listedLibraries()).toEqual(["React", "Vue"]);
      });

      it("rejects an invalid new name without touching the library", async () => {
        await store.resolveVersionId("React", "");

        await expect(
          store.renameLibrary("react", "a".repeat(101)),
        ).rejects.toBeInstanceOf(InvalidLibraryNameError);
        await expect(store.renameLibrary("react", "bad\nname")).rejects.toBeInstanceOf(
          InvalidLibraryNameError,
        );
        expect(await listedLibraries()).toEqual(["React"]);
      });

      it("refuses the rename while an indexing job is in flight", async () => {
        const versionId = await store.resolveVersionId("React", "18.0.0");
        await store.updateVersionStatus(versionId, VersionStatus.RUNNING);

        await expect(store.renameLibrary("react", "next")).rejects.toThrow(
          new LibraryBusyError("React", ["running"]),
        );
        expect(await listedLibraries()).toEqual(["React"]);

        // A failed or completed version does not block the rename
        await store.updateVersionStatus(versionId, VersionStatus.COMPLETED);
        expect(await store.renameLibrary("react", "next")).toEqual({
          oldName: "React",
          newName: "next",
        });
      });

      it("refuses the rename right after a job claim, before the job status update", async () => {
        // A rename between the claim and the job's first status update would let
        // the job recreate the old library, so the claim reserves the version as
        // queued in the same transaction.
        const claimed = await store.claimVersion("react", "19.0.0", "replace", {
          markQueued: true,
        });
        expect(claimed.previousStatus).toBe(VersionStatus.NOT_INDEXED);

        await expect(store.renameLibrary("react", "next")).rejects.toThrow(
          LibraryBusyError,
        );
        expect(await listedLibraries()).toEqual(["react"]);

        // An existing version reports the status to put back if the enqueue fails
        await store.updateVersionStatus(claimed.versionId, VersionStatus.COMPLETED);
        const reclaimed = await store.claimVersion("react", "19.0.0", "replace", {
          markQueued: true,
        });
        expect(reclaimed.previousStatus).toBe(VersionStatus.COMPLETED);
      });
    });

    describe("restoreVersionStatusIfQueued", () => {
      it("restores the previous status while the version is still queued and reports the change", async () => {
        const claimed = await store.claimVersion("react", "19.0.0", "replace", {
          markQueued: true,
        });
        expect(claimed.previousStatus).toBe(VersionStatus.NOT_INDEXED);
        if (!claimed.previousStatus) {
          throw new Error("a markQueued claim carries a previous status");
        }

        const changed = await store.restoreVersionStatusIfQueued(
          claimed.versionId,
          claimed.previousStatus,
        );

        expect(changed).toBe(true);
        expect((await store.getVersionById(claimed.versionId))?.status).toBe(
          VersionStatus.NOT_INDEXED,
        );
      });

      it("reports no change once a job has taken the version over", async () => {
        const claimed = await store.claimVersion("react", "19.0.0", "replace", {
          markQueued: true,
        });
        if (!claimed.previousStatus) {
          throw new Error("a markQueued claim carries a previous status");
        }
        await store.updateVersionStatus(claimed.versionId, VersionStatus.RUNNING);

        const changed = await store.restoreVersionStatusIfQueued(
          claimed.versionId,
          claimed.previousStatus,
        );

        expect(changed).toBe(false);
        expect((await store.getVersionById(claimed.versionId))?.status).toBe(
          VersionStatus.RUNNING,
        );
      });
    });

    describe("post-claim writes across a rename", () => {
      it("lands a claimed job's write in the renamed library instead of recreating the old name", async () => {
        // The enqueue claim, as the pipeline makes it: the version is reserved
        // as queued in the claim transaction, and the job carries the claimed
        // name from here on.
        const claimed = await store.claimVersion("React", "19.0.0", "replace", {
          markQueued: true,
        });
        expect(claimed.library).toBe("React");

        // Replacing the version's previous job writes its final status through
        // the store, and `cancelled` is not an active status, so a rename can
        // observe that state and proceed while the replacement is registering.
        await store.updateVersionStatus(claimed.versionId, VersionStatus.CANCELLED);
        await expect(store.renameLibrary("React", "Next")).resolves.toEqual({
          oldName: "React",
          newName: "Next",
        });

        // The claimed job's worker stores its pages under the version it
        // claimed, addressed by ID: that is the write the pipeline funnels
        // into. (The name-addressed addDocuments keeps its resolve-or-create
        // contract for callers that have no claim.)
        await store.addDocumentsByVersionId(
          claimed.versionId,
          0,
          createScrapeResult("Doc", "https://example.com/19", "content"),
        );

        // The write belongs to the renamed library: no library reappears under
        // the old name, and the page is stored under the claimed version.
        expect(await store.findVersion("React", "19.0.0")).toBeNull();
        expect(await listedLibraries()).toEqual(["Next"]);
        expect(await store.checkDocumentExists("Next", "19.0.0")).toBe(true);
        expect(await store.getPagesByVersionId(claimed.versionId)).toHaveLength(1);
      });

      it("lands a claimed job's empty page in the renamed library instead of recreating the old name", async () => {
        const claimed = await store.claimVersion("React", "19.0.0", "replace", {
          markQueued: true,
        });
        await store.updateVersionStatus(claimed.versionId, VersionStatus.CANCELLED);
        await store.renameLibrary("React", "Next");

        // The claimed job's worker records an empty page under the version
        // it claimed, addressed by ID.
        await store.addEmptyPageByVersionId(claimed.versionId, 0, {
          url: "https://example.com/19",
          title: "Doc",
          sourceContentType: "text/html",
          contentType: "text/html",
          etag: null,
          lastModified: null,
        });

        expect(await store.findVersion("React", "19.0.0")).toBeNull();
        expect(await listedLibraries()).toEqual(["Next"]);
        expect(await store.getPagesByVersionId(claimed.versionId)).toHaveLength(1);
      });

      it("clears a claimed version's stored pages after a rename instead of missing them", async () => {
        // An earlier scrape of the version left a page behind.
        await store.addDocuments(
          "React",
          "19.0.0",
          0,
          createScrapeResult("Doc", "https://example.com/19", "content"),
        );

        const claimed = await store.claimVersion("React", "19.0.0", "replace", {
          markQueued: true,
        });
        await store.updateVersionStatus(claimed.versionId, VersionStatus.CANCELLED);
        await store.renameLibrary("React", "Next");

        // The replacement job clears the version it claimed before scraping,
        // addressed by ID.
        const deleted = await store.deletePagesByVersionId(claimed.versionId);

        expect(deleted).toBe(1);
        expect(await store.getPagesByVersionId(claimed.versionId)).toHaveLength(0);
        expect(await store.findVersion("React", "19.0.0")).toBeNull();
        expect(await listedLibraries()).toEqual(["Next"]);
        // The version itself survives the clear, under its new library.
        expect(await store.findVersion("Next", "19.0.0")).toEqual({
          versionId: claimed.versionId,
          library: "Next",
        });
      });
    });

    describe("id-addressed writes to an unknown version", () => {
      // No version in the fresh store carries this ID.
      const unknownVersionId = 999_999;

      it("fails to record an empty page for a version that does not exist", async () => {
        const error = (await store
          .addEmptyPageByVersionId(unknownVersionId, 0, {
            url: "https://example.com/missing",
            title: "Doc",
            sourceContentType: "text/html",
            contentType: "text/html",
            etag: null,
            lastModified: null,
          })
          .catch((e) => e)) as StoreError;

        // The insert hits the pages table's version foreign key, and the
        // store surfaces it as its own error instead of recreating the
        // version the way the name-addressed write would.
        expect(error).toBeInstanceOf(StoreError);
        expect(error.message).toContain("Failed to record empty page");
        expect(error.message).toContain("FOREIGN KEY constraint failed");
        expect(await listedLibraries()).toEqual([]);
      });

      it("deleting pages for a version that does not exist removes nothing", async () => {
        await expect(store.deletePagesByVersionId(unknownVersionId)).resolves.toBe(0);
      });
    });

    describe("findVersion", () => {
      it("returns null for an unknown library or version and creates nothing", async () => {
        await store.resolveVersionId("React", "18.0.0");
        const before = await store.queryLibraryVersions();

        expect(await store.findVersion("vue", "")).toBeNull();
        expect(await store.findVersion("react", "99.0.0")).toBeNull();
        expect(await store.queryLibraryVersions()).toEqual(before);
      });
    });

    describe("removeVersion", () => {
      it("rolls back every delete when a later one fails", async () => {
        await store.addDocuments(
          "React",
          "",
          0,
          createScrapeResult("Doc", "https://example.com/react", "content"),
        );
        vi.spyOn(statementsOf(store).deleteLibraryById, "run").mockImplementation(() => {
          throw new Error("injected library delete failure");
        });

        await expect(store.removeVersion("react", "")).rejects.toThrow();
        vi.restoreAllMocks();

        expect(await store.findVersion("react", "")).not.toBeNull();
        expect(await store.checkDocumentExists("react", "")).toBe(true);
        expect(
          (await store.queryLibraryVersions()).get("React")?.[0].uniqueUrlCount,
        ).toBe(1);
      });
    });

    it("lets the database arbitrate claims made through separate connections", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "docs-mcp-claim-"));
      const dbPath = join(tempDir, "claims.sqlite");
      const first = new DocumentStore(dbPath, configWith(""));
      await first.initialize();
      const second = new DocumentStore(dbPath, configWith(""));
      await second.initialize();

      try {
        const results = await Promise.allSettled([
          first.claimVersion("Svelte", "", "reject-library"),
          second.claimVersion("svelte", "", "reject-library"),
        ]);

        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const rejected = results.filter((r) => r.status === "rejected");
        expect(rejected).toHaveLength(1);
        expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
          LibraryAlreadyExistsError,
        );
      } finally {
        await first.shutdown();
        await second.shutdown();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe("Version Label Lookup Parity", () => {
    it("finds, counts and deletes a version by a padded or uppercased label", async () => {
      // Writes normalized but reads did not, so a label that differed only by
      // whitespace or case created the right row and then missed on every
      // subsequent lookup, delete and search.
      await store.addDocuments(
        "paritylib",
        "1.0.0",
        1,
        createScrapeResult("Doc", "https://example.com/p", "content", ["p"]),
      );

      for (const variant of ["1.0.0", " 1.0.0 ", "1.0.0 ", " 1.0.0"]) {
        await expect(store.checkDocumentExists("paritylib", variant)).resolves.toBe(true);
      }
      await expect(store.checkDocumentExists(" PARITYLIB ", " 1.0.0 ")).resolves.toBe(
        true,
      );

      // A tag differing only in case is the same bucket; "v1.0.0" is not,
      // because labels are stored verbatim rather than coerced.
      await store.addDocuments(
        "paritylib",
        "Stable",
        1,
        createScrapeResult("Tag", "https://example.com/t", "content", ["t"]),
      );
      await expect(store.checkDocumentExists("paritylib", " STABLE ")).resolves.toBe(
        true,
      );
      await expect(store.checkDocumentExists("paritylib", "v1.0.0")).resolves.toBe(false);

      // The delete path must reach the same row the lookup found.
      await expect(store.deletePages("paritylib", " 1.0.0 ")).resolves.toBeGreaterThan(0);
      await expect(store.checkDocumentExists("paritylib", "1.0.0")).resolves.toBe(false);
    });
  });

  describe("Version Listing Order", () => {
    it("orders each library's versions newest first, with tags last", async () => {
      // queryLibraryVersions owns this ordering; SQL sorts lexicographically,
      // so the JS comparator is what keeps 1.10.0 ahead of 1.9.0 and stops a
      // tag sorting into the version run.
      for (const version of ["1.9.0", "1.10.0", "stable", "2.0.0-beta", ""]) {
        await store.resolveVersionId("orderlib", version);
      }

      const versions = (await store.queryLibraryVersions()).get("orderlib") ?? [];
      expect(versions.map((v) => v.version)).toEqual([
        "",
        "2.0.0-beta",
        "1.10.0",
        "1.9.0",
        "stable",
      ]);
      // Unversioned leads the listing; it is not the newest *version*.
      expect(versions.filter((v) => v.version !== "")[0].version).toBe("2.0.0-beta");
    });
  });

  describe("Version Isolation", () => {
    it("should search within specific versions only", async () => {
      await store.addDocuments(
        "featuretest",
        "1.0.0",
        1,
        createScrapeResult(
          "Old Feature",
          "https://example.com/old",
          "Old feature documentation",
          ["features"],
        ),
      );
      await store.addDocuments(
        "featuretest",
        "2.0.0",
        1,
        createScrapeResult(
          "New Feature",
          "https://example.com/new",
          "New feature documentation",
          ["features"],
        ),
      );

      const v1Results = await store.findByContent("featuretest", "1.0.0", "feature", 10);
      expect(v1Results.length).toBeGreaterThan(0);
      expect(v1Results[0].title).toBe("Old Feature");

      const v2Results = await store.findByContent("featuretest", "2.0.0", "feature", 10);
      expect(v2Results.length).toBeGreaterThan(0);
      expect(v2Results[0].title).toBe("New Feature");
    });
  });

  describe("Document Management", () => {
    it("stores a chunk without text and finds the chunks around it by full-text search", async () => {
      await store.addDocuments(
        "anchorlib",
        "1.0.0",
        1,
        createAnchoredPage("https://example.com/Outer.java"),
      );

      const stored = await store.findChunksByUrl(
        "anchorlib",
        "1.0.0",
        "https://example.com/Outer.java",
      );
      expect(stored.map((chunk) => chunk.content)).toEqual([
        "class Outer {\n",
        "",
        "  /** Handles zebra crossings. */\n  class Inner {\n",
        "  }\n}\n",
      ]);
      const found = await store.findByContent("anchorlib", "1.0.0", "zebra", 5);
      expect(found.map((chunk) => chunk.metadata.path)).toEqual([["Outer", "Inner"]]);
    });

    it("should delete both documents and pages when removing all documents", async () => {
      const library = "delete-test";
      const version = "1.0.0";

      // Add multiple pages with documents
      await store.addDocuments(
        library,
        version,
        1,
        createScrapeResult("Page 1", "https://example.com/page1", "Content for page 1", [
          "section1",
        ]),
      );
      await store.addDocuments(
        library,
        version,
        1,
        createScrapeResult("Page 2", "https://example.com/page2", "Content for page 2", [
          "section2",
        ]),
      );

      // Verify both pages and documents exist
      const versionId = await store.resolveVersionId(library, version);
      const pagesBefore = await store.getPagesByVersionId(versionId);
      expect(pagesBefore.length).toBe(2);
      expect(await store.checkDocumentExists(library, version)).toBe(true);

      // Delete all documents for this version
      const deletedCount = await store.deletePages(library, version);
      expect(deletedCount).toBe(2); // Should delete 2 documents

      // Verify both documents AND pages are gone
      const pagesAfter = await store.getPagesByVersionId(versionId);
      expect(pagesAfter.length).toBe(0); // Pages should be deleted too
      expect(await store.checkDocumentExists(library, version)).toBe(false);
    });
  });

  describe("Child Chunk Lookup", () => {
    const library = "tree-lib";
    const version = "1.0.0";

    it("returns the chunks one level below the parent's path", async () => {
      const cases: [label: string, paths: string[][], expected: string[][]][] = [
        [
          "a path that only shares a text prefix with the parent is ignored",
          [["A"], ["AB", "X"], ["A", "B"]],
          [["A", "B"]],
        ],
        [
          "LIKE wildcards in path segments are literal text",
          [["a_c%"], ["abcd", "X"], ["a_c%", "Y"]],
          [["a_c%", "Y"]],
        ],
        [
          "path segments may contain quotes, backslashes or non-ASCII text",
          [['Say "hi" \\ 日本語'], ['Say "hi" \\ 日本語', "Détails"]],
          [['Say "hi" \\ 日本語', "Détails"]],
        ],
        [
          "top-level chunks are the children of a root chunk",
          [[], ["A"], [], ["A", "B"]],
          [["A"]],
        ],
      ];

      for (const [index, [label, paths, expected]] of cases.entries()) {
        const url = `https://example.com/tree-${index}`;
        await store.addDocuments(library, version, 1, {
          ...createScrapeResult("Tree", url, "tree"),
          chunks: paths.map((path) => ({
            types: ["text"],
            content: `chunk ${path.join("/")}`,
            section: { level: path.length, path },
          })),
        });
        const [parent] = await store.findChunksByUrl(library, version, url);

        const children = await store.findChildChunks(library, version, parent.id, 10);

        expect
          .soft(
            children.map((child) => child.metadata.path),
            label,
          )
          .toEqual(expected);
      }
    });
  });

  describe("Refresh Operations - getPagesByVersionId", () => {
    beforeEach(async () => {
      // Add pages with etags for building refresh queue
      await store.addDocuments(
        "refresh-queue-test",
        "1.0.0",
        1,
        createScrapeResult(
          "Page 1",
          "https://example.com/page1",
          "Content 1",
          ["section1"],
          { etag: '"etag1"', lastModified: "2023-01-01T00:00:00Z" },
        ),
      );
      await store.addDocuments(
        "refresh-queue-test",
        "1.0.0",
        1,
        createScrapeResult(
          "Page 2",
          "https://example.com/page2",
          "Content 2",
          ["section2"],
          { etag: '"etag2"', lastModified: "2023-01-02T00:00:00Z" },
        ),
      );
      await store.addDocuments(
        "refresh-queue-test",
        "1.0.0",
        1,
        createScrapeResult(
          "Page 3 No ETag",
          "https://example.com/page3",
          "Content 3",
          ["section3"],
          { etag: null, lastModified: null },
        ),
      );
    });

    it("should retrieve all pages with metadata for refresh queue building", async () => {
      const versionId = await store.resolveVersionId("refresh-queue-test", "1.0.0");
      const pages = await store.getPagesByVersionId(versionId);

      expect(
        pages
          .map(({ url, etag, last_modified, depth }) => ({
            url,
            etag,
            last_modified,
            depth,
          }))
          .sort((a, b) => a.url.localeCompare(b.url)),
      ).toEqual([
        {
          url: "https://example.com/page1",
          etag: '"etag1"',
          last_modified: "2023-01-01T00:00:00Z",
          depth: 1,
        },
        {
          url: "https://example.com/page2",
          etag: '"etag2"',
          last_modified: "2023-01-02T00:00:00Z",
          depth: 1,
        },
        { url: "https://example.com/page3", etag: null, last_modified: null, depth: 1 },
      ]);
      expect(pages.every((page) => page.id > 0)).toBe(true);

      // A version without pages has none
      const emptyVersionId = await store.resolveVersionId("empty-lib", "1.0.0");
      expect(await store.getPagesByVersionId(emptyVersionId)).toEqual([]);
    });
  });
});

describe("DocumentStore - compaction", () => {
  let store: DocumentStore | undefined;
  let tempDir: string;
  type TestDb = {
    pragma(sql: string, options?: { simple?: boolean }): unknown;
    exec(sql: string): unknown;
  };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "docs-mcp-compact-"));
  });

  afterEach(async () => {
    if (store) {
      await store.shutdown();
      store = undefined;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("skips compaction for in-memory databases", async () => {
    const cfg = loadConfig();
    cfg.app.embeddingModel = "";
    store = new DocumentStore(":memory:", cfg);
    await store.initialize();

    const result = await store.compact({ force: true });
    expect(result.skipped).toBe(true);
    expect(result.vacuumed).toBe(false);
    expect(result.reclaimedBytes).toBe(0);
  });

  it("reclaims disk space after deleting documents", async () => {
    const cfg = loadConfig();
    cfg.app.embeddingModel = "";
    store = new DocumentStore(join(tempDir, "documents.db"), cfg);
    await store.initialize();

    const payload = "x".repeat(50_000);
    for (let i = 0; i < 20; i++) {
      await store.addDocuments(
        "compactlib",
        "1.0.0",
        1,
        createScrapeResult(`Page ${i}`, `https://example.com/page-${i}`, payload),
      );
    }

    await store.deletePages("compactlib", "1.0.0");

    const result = await store.compact({ force: false });
    expect(result.skipped).toBe(false);
    expect(result.vacuumed).toBe(true);
    expect(result.afterBytes).toBeLessThan(result.beforeBytes);
    expect(result.reclaimedBytes).toBeGreaterThan(0);

    const second = await store.compact({ force: false });
    expect(second.vacuumed).toBe(false);
  });

  it("returns the store to its empty size after all pages are deleted", async () => {
    const cfg = loadConfig();
    cfg.app.embeddingModel = "";
    store = new DocumentStore(join(tempDir, "documents.db"), cfg);
    await store.initialize();
    const emptyBytes = (await store.compact({ force: true })).afterBytes;

    // Varied vocabulary gives the full-text index real weight; every page is
    // its own transaction and so its own index segment, as during a scrape.
    for (let i = 0; i < 20; i++) {
      const words = Array.from({ length: 3000 }, (_, j) => `term${i}w${j}`).join(" ");
      await store.addDocuments(
        "compactlib",
        "1.0.0",
        1,
        createScrapeResult(`Page ${i}`, `https://example.com/page-${i}`, words),
      );
    }
    await store.deletePages("compactlib", "1.0.0");

    const result = await store.compact({ force: false });
    expect(result.afterBytes - emptyBytes).toBeLessThan(64 * 1024);
  });

  it("does not vacuum when vacuum is false", async () => {
    const cfg = loadConfig();
    cfg.app.embeddingModel = "";
    store = new DocumentStore(join(tempDir, "documents.db"), cfg);
    await store.initialize();

    const payload = "x".repeat(50_000);
    for (let i = 0; i < 20; i++) {
      await store.addDocuments(
        "compactlib",
        "1.0.0",
        1,
        createScrapeResult(`Page ${i}`, `https://example.com/page-${i}`, payload),
      );
    }

    await store.deletePages("compactlib", "1.0.0");

    const result = await store.compact({ force: false, vacuum: false });
    expect(result.skipped).toBe(false);
    expect(result.vacuumed).toBe(false);
  });

  it("uses file temp storage during vacuum and restores the previous setting", async () => {
    const cfg = loadConfig();
    cfg.app.embeddingModel = "";
    store = new DocumentStore(join(tempDir, "documents.db"), cfg);
    await store.initialize();

    const db = (store as unknown as { db: TestDb }).db;
    db.pragma("temp_store = MEMORY");

    const originalExec = db.exec.bind(db);
    let tempStoreDuringVacuum: number | undefined;
    db.exec = (sql: string): unknown => {
      if (sql === "VACUUM") {
        tempStoreDuringVacuum = Number(db.pragma("temp_store", { simple: true }));
      }
      return originalExec(sql);
    };

    await store.compact({ force: true });

    expect(tempStoreDuringVacuum).toBe(1);
    expect(Number(db.pragma("temp_store", { simple: true }))).toBe(2);
  });
});

/**
 * A page can be reached both as a published Markdown file and as an HTML page —
 * one document under two URLs that resolve to a single identity. Markdown is the
 * representation the site's authors published; converting HTML ourselves is the
 * fallback for sites that offer nothing better. Writes are otherwise
 * last-one-wins, so without an explicit rule the winner would be decided by
 * crawl order.
 */
describe("DocumentStore - Markdown representation precedence", () => {
  let store: DocumentStore;

  const resultWith = (sourceContentType: string, content: string): ScrapeResult => ({
    url: "https://example.com/guide",
    title: "Guide",
    sourceContentType,
    contentType: "text/markdown",
    textContent: content,
    links: [],
    errors: [],
    chunks: [{ types: ["text"], content, section: { level: 0, path: [] } }],
  });

  /**
   * The second representation of a page reached during one crawl.
   *
   * Precedence decides between two routes to the same document, so it applies
   * only to a write the crawl has flagged as competing with one it already
   * made. A plain write is the new state of the page and always lands.
   */
  const competingWith = (sourceContentType: string, content: string): ScrapeResult => ({
    ...resultWith(sourceContentType, content),
    isAdditionalRepresentation: true,
  });

  const storedContent = async (): Promise<string[]> => {
    const results = await store.findChunksByUrl(
      "lib",
      "1.0",
      "https://example.com/guide",
    );
    return results.map((r) => r.content);
  };

  beforeEach(async () => {
    store = new DocumentStore(":memory:", configWith(""));
    await store.initialize();
  });

  afterEach(async () => {
    if (store) await store.shutdown();
  });

  it("keeps markdown whichever representation was stored first", async () => {
    const orders: [label: string, first: ScrapeResult, second: ScrapeResult][] = [
      [
        "markdown first",
        resultWith("text/markdown", "md"),
        competingWith("text/html", "html"),
      ],
      [
        "html first",
        resultWith("text/html", "html"),
        competingWith("text/markdown", "md"),
      ],
    ];

    for (const [label, first, second] of orders) {
      const orderStore = new DocumentStore(":memory:", configWith(""));
      await orderStore.initialize();
      try {
        await orderStore.addDocuments("lib", "1.0", 0, first);
        await orderStore.addDocuments("lib", "1.0", 0, second);
        const chunks = await orderStore.findChunksByUrl(
          "lib",
          "1.0",
          "https://example.com/guide",
        );
        expect
          .soft(
            chunks.map((chunk) => chunk.content),
            label,
          )
          .toEqual(["md"]);
      } finally {
        await orderStore.shutdown();
      }
    }
  });

  it("decides on the recorded type, leaving the markdown judgement upstream", async () => {
    // The store's rule is only markdown-vs-not. Whether a `.md` URL answered as
    // `text/plain` counts as Markdown is settled before the write, by
    // `WebScraperStrategy.asMarkdownRepresentation`, which restates it — so a
    // `text/plain` arriving here is a genuine plain-text page and loses to
    // stored Markdown like any other non-Markdown representation.
    await store.addDocuments("lib", "1.0", 0, resultWith("text/markdown", "md body"));
    await store.addDocuments("lib", "1.0", 0, competingWith("text/plain", "txt body"));

    expect(await storedContent()).toEqual(["md body"]);
  });

  it("lets a later crawl replace markdown with html", async () => {
    // Precedence settles a race between two routes in one crawl. A write that
    // is not competing is the page's new state, so a site that stopped
    // publishing its markdown does not freeze on the last copy we hold.
    await store.addDocuments("lib", "1.0", 0, resultWith("text/markdown", "old md"));
    await store.addDocuments("lib", "1.0", 0, resultWith("text/html", "new html"));

    expect(await storedContent()).toEqual(["new html"]);
  });

  it("retires the row a losing write came from", async () => {
    // A refresh reaches one page by two spellings. The write that loses on
    // precedence is the only thing that knows its old spelling folded into this
    // identity, so it still has to retire that row — otherwise the old one stays
    // searchable with stale content and loses again on every later refresh.
    const legacy: ScrapeResult = {
      ...resultWith("text/html", "stale html body"),
      url: "https://example.com/guide/index.html",
    };
    await store.addDocuments("lib", "1.0", 0, legacy);
    const pageByUrl = async (url: string) => {
      const versionId = await store.resolveVersionId("lib", "1.0");
      return (await store.getPagesByVersionId(versionId)).find((p) => p.url === url);
    };
    const legacyPage = await pageByUrl("https://example.com/guide/index.html");
    expect(legacyPage).toBeDefined();

    await store.addDocuments("lib", "1.0", 0, resultWith("text/markdown", "fresh md"));
    // The HTML spelling now resolves onto the same identity and loses.
    await store.addDocuments(
      "lib",
      "1.0",
      0,
      competingWith("text/html", "stale html body"),
      legacyPage?.id,
    );

    expect(await storedContent()).toEqual(["fresh md"]);
    expect(await pageByUrl("https://example.com/guide/index.html")).toBeUndefined();
  });

  it("does not retire the previous row when there is nothing to store", async () => {
    // A result with no chunks means the pipeline learned nothing. Retiring the
    // page it came from would delete indexed content and put nothing back.
    await store.addDocuments("lib", "1.0", 0, resultWith("text/markdown", "kept"));
    const versionId = await store.resolveVersionId("lib", "1.0");
    const page = (await store.getPagesByVersionId(versionId)).find(
      (p) => p.url === "https://example.com/guide",
    );
    await store.addDocuments(
      "lib",
      "1.0",
      0,
      { ...resultWith("text/html", ""), chunks: [] },
      page?.id,
    );

    expect(await storedContent()).toEqual(["kept"]);
  });

  it("still replaces a representation with a newer one of the same type", async () => {
    // The rule is about representation, not about freezing the page.
    for (const type of ["text/markdown", "text/html"]) {
      await store.addDocuments("lib", "1.0", 0, resultWith(type, `first ${type}`));
      await store.addDocuments("lib", "1.0", 0, resultWith(type, `second ${type}`));

      expect.soft(await storedContent(), type).toEqual([`second ${type}`]);
    }
  });

  it("keeps stored HTML chunks when an empty competing markdown twin arrives", async () => {
    await store.addDocuments("lib", "1.0", 0, resultWith("text/html", "rich html body"));
    await store.addEmptyPage("lib", "1.0", 0, {
      url: "https://example.com/guide",
      contentUrl: "https://example.com/guide.md",
      title: "",
      sourceContentType: "text/markdown",
      contentType: "text/markdown",
      etag: null,
      lastModified: null,
      isAdditionalRepresentation: true,
    });

    expect(await storedContent()).toEqual(["rich html body"]);
  });

  it("still clears chunks when a non-competing later crawl reports the page is empty", async () => {
    await store.addDocuments("lib", "1.0", 0, resultWith("text/html", "rich html body"));
    await store.addEmptyPage("lib", "1.0", 0, {
      url: "https://example.com/guide",
      title: "",
      sourceContentType: "text/markdown",
      contentType: "text/markdown",
      etag: null,
      lastModified: null,
    });

    expect(await storedContent()).toEqual([]);
  });
});

describe("DocumentStore - concurrent writes to one identity", () => {
  let store: DocumentStore;

  const resultWith = (sourceContentType: string, content: string): ScrapeResult => ({
    url: "https://example.com/guide",
    title: "Guide",
    sourceContentType,
    contentType: "text/markdown",
    textContent: content,
    links: [],
    errors: [],
    chunks: [{ types: ["text"], content, section: { level: 0, path: [] } }],
  });

  /**
   * The second representation of a page reached during one crawl.
   *
   * Precedence decides between two routes to the same document, so it applies
   * only to a write the crawl has flagged as competing with one it already
   * made. A plain write is the new state of the page and always lands.
   */
  const competingWith = (sourceContentType: string, content: string): ScrapeResult => ({
    ...resultWith(sourceContentType, content),
    isAdditionalRepresentation: true,
  });

  beforeEach(async () => {
    // Vector search on, so embedding introduces a real await between reading
    // the page row and writing it — which is the window the race lives in.
    mockEmbeddingDimension.value = 1536;
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    store = new DocumentStore(":memory:", configWith("openai:text-embedding-3-small"));
    await store.initialize();
  });

  afterEach(async () => {
    if (store) await store.shutdown();
    vi.unstubAllEnvs();
  });

  /**
   * Holds every embedding call open until `count` writers have reached it, so
   * they are provably in flight together. `Promise.all` alone does not guarantee
   * that: whichever chain needs fewer microtask turns can finish outright
   * before the other reads the page row, and then there is no race to observe.
   */
  function blockEmbeddingsUntilAllArrive(count: number): void {
    const embedDocuments = vi.mocked(embeddingsOf(store).embedDocuments);
    const original = embedDocuments.getMockImplementation();
    if (!original) {
      throw new Error("The embedding model mock has no implementation");
    }
    let arrived = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    embedDocuments.mockImplementation(async (texts) => {
      arrived++;
      if (arrived >= count) release();
      await gate;
      return original(texts);
    });
  }

  it("keeps one chunk set, the markdown one, when both representations are written at once", async () => {
    // Pins the observable property: two concurrent writes to one identity leave
    // one chunk set, and it is the Markdown one, whichever write is scheduled
    // first. The crawl flags whichever representation it reached second.
    //
    // It does not discriminate the in-transaction re-read that guards the
    // read-then-write window — reverting that still passes here, because
    // better-sqlite3 transactions are synchronous and a writer that enters one
    // completes before the other starts. The re-read is justified by reasoning
    // rather than by this test.
    blockEmbeddingsUntilAllArrive(4);

    await Promise.all([
      store.addDocuments(
        "markdown-first",
        "1.0",
        0,
        resultWith("text/markdown", "from markdown"),
      ),
      store.addDocuments(
        "markdown-first",
        "1.0",
        0,
        competingWith("text/html", "from html"),
      ),
      store.addDocuments("html-first", "1.0", 0, resultWith("text/html", "from html")),
      store.addDocuments(
        "html-first",
        "1.0",
        0,
        competingWith("text/markdown", "from markdown"),
      ),
    ]);

    for (const library of ["markdown-first", "html-first"]) {
      const chunks = await store.findChunksByUrl(
        library,
        "1.0",
        "https://example.com/guide",
      );
      expect
        .soft(
          chunks.map((chunk) => chunk.content),
          library,
        )
        .toEqual(["from markdown"]);
    }
  });
});

describe("DocumentStore - Page Lookup", () => {
  let store: DocumentStore;

  const addPage = (url: string, depth = 1, extra: Partial<ScrapeResult> = {}) =>
    store.addDocuments("lib", "1.0", depth, {
      ...createScrapeResult(`Title of ${url}`, url, `content of ${url}`),
      ...extra,
    });

  beforeEach(async () => {
    store = new DocumentStore(":memory:", configWith(""));
    await store.initialize();
  });

  afterEach(async () => {
    await store.shutdown();
  });

  describe("findPageUrls", () => {
    it("finds a page by the content URL it was fetched from, only in its own version", async () => {
      await addPage("https://x.dev/guide", 1, { contentUrl: "https://x.dev/guide.md" });

      expect(await store.findPageUrls("lib", "1.0", ["https://x.dev/guide.md"])).toEqual([
        "https://x.dev/guide",
      ]);
      // A library version that does not exist has no pages
      expect(await store.findPageUrls("lib", "2.0", ["https://x.dev/guide"])).toEqual([]);
    });
  });

  describe("findPageUrlsBySuffix", () => {
    it("returns every page whose URL ends with the suffix", async () => {
      await addPage("https://x.dev/v1/api");
      await addPage("https://x.dev/v2/api");
      await addPage("https://x.dev/v2/myapi");

      const urls = await store.findPageUrlsBySuffix("lib", "1.0", ["/api"], 10);

      expect(urls.sort()).toEqual(["https://x.dev/v1/api", "https://x.dev/v2/api"]);
    });

    it("ignores a trailing slash on the stored URL", async () => {
      await addPage("https://x.dev/docs/guide/");

      const urls = await store.findPageUrlsBySuffix("lib", "1.0", ["/docs/guide"], 10);

      expect(urls).toEqual(["https://x.dev/docs/guide/"]);
    });

    it("treats LIKE wildcards in the suffix as literal characters", async () => {
      await addPage("https://x.dev/docs/a_b");
      await addPage("https://x.dev/docs/axb");

      const urls = await store.findPageUrlsBySuffix("lib", "1.0", ["/docs/a_b"], 10);

      expect(urls).toEqual(["https://x.dev/docs/a_b"]);
    });
  });

  describe("listPages", () => {
    it("lists pages ordered by depth, then URL, with the total count", async () => {
      await addPage("https://x.dev/docs/b", 2);
      await addPage("https://x.dev/docs/a", 2);
      await addPage("https://x.dev/", 0);

      const result = await store.listPages("lib", "1.0", {});

      expect(result.total).toBe(3);
      expect(result.pages.map((p) => p.url)).toEqual([
        "https://x.dev/",
        "https://x.dev/docs/a",
        "https://x.dev/docs/b",
      ]);
    });

    it("returns the requested page of results", async () => {
      await addPage("https://x.dev/a");
      await addPage("https://x.dev/b");
      await addPage("https://x.dev/c");

      const result = await store.listPages("lib", "1.0", { limit: 1, offset: 1 });

      expect(result.total).toBe(3);
      expect(result.pages.map((p) => p.url)).toEqual(["https://x.dev/b"]);
    });

    it("keeps only pages whose URL contains the filter anywhere", async () => {
      await addPage("https://x.dev/docs/components/button");
      await addPage("https://x.dev/blog/components");
      await addPage("https://x.dev/docs/hooks");

      const result = await store.listPages("lib", "1.0", { contains: "components" });

      expect(result.total).toBe(2);
      expect(result.pages.map((p) => p.url).sort()).toEqual([
        "https://x.dev/blog/components",
        "https://x.dev/docs/components/button",
      ]);
    });
  });
});

describe("DocumentStore - read-only", () => {
  let tempDir: string;
  let dbPath: string;
  let writer: DocumentStore | undefined;
  let reader: DocumentStore | undefined;

  const ftsConfig = (): AppConfig => {
    const cfg = loadConfig();
    cfg.app.embeddingModel = "";
    return cfg;
  };

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "docs-mcp-read-only-"));
    dbPath = join(tempDir, "documents.db");
    writer = new DocumentStore(dbPath, ftsConfig());
    await writer.initialize();
    await writer.addDocuments(
      "readonlylib",
      "1.0.0",
      1,
      createScrapeResult(
        "Guide",
        "https://example.com/guide",
        "Replicas answer search queries",
      ),
    );
  });

  afterEach(async () => {
    await reader?.shutdown();
    await writer?.shutdown();
    reader = undefined;
    writer = undefined;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("searches a store that a writer has open without changing it", async () => {
    const before = storeFingerprint(dbPath);

    reader = new DocumentStore(dbPath, ftsConfig(), { readOnly: true });
    await reader.initialize();
    const results = await reader.findByContent("readonlylib", "1.0.0", "replicas", 10);
    await reader.shutdown();
    reader = undefined;

    expect(results.map((result) => result.content)).toContain(
      "Replicas answer search queries",
    );
    expect(storeFingerprint(dbPath)).toBe(before);
  });

  it("rejects writes", async () => {
    reader = new DocumentStore(dbPath, ftsConfig(), { readOnly: true });
    await reader.initialize();

    await expect(
      reader.addDocuments(
        "readonlylib",
        "2.0.0",
        1,
        createScrapeResult("New", "https://example.com/new", "Should not be stored"),
      ),
    ).rejects.toThrow(/readonly database/);
  });
});
