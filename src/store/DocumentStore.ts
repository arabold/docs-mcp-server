import { existsSync, statSync } from "node:fs";
import type { Database as DatabaseType } from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import type { ScrapeResult, ScraperOptions } from "../scraper/types";
import { withoutRunOnlyOptions } from "../scraper/types";
import type { AppConfig } from "../utils/config";
import { logger } from "../utils/logger";
import { MimeTypeUtils } from "../utils/mimeTypeUtils";
import { compareVersionsDescending } from "../utils/version";
import { applyMigrations, assertMigrationsApplied } from "./applyMigrations";
import {
  escapeLikePattern,
  parseMetadata,
  parseMetadataArray,
  type SearchConfig,
  searchVersionContent,
} from "./documentSearch";
import type { EmbeddingModelConfig } from "./embeddings/EmbeddingConfig";
import {
  ModelConfigurationError,
  UnsupportedProviderError,
} from "./embeddings/EmbeddingFactory";
import {
  ConnectionError,
  EmbeddingModelChangedError,
  InvalidLibraryNameError,
  LibraryAlreadyExistsError,
  LibraryBusyError,
  quoteName,
  StoreError,
  VersionAlreadyExistsError,
} from "./errors";
import { openDatabase } from "./openDatabase";
import {
  getActivityHistory as queryActivityHistory,
  listVersionChunks as queryVersionChunks,
  getVersionComposition as queryVersionComposition,
  getVersionStats as queryVersionStats,
} from "./storeAnalytics";
import type {
  ActivityHistory,
  CompactResult,
  DbChunkMetadata,
  DbChunkRank,
  LibraryVersionSummary,
  ListVersionChunksOptions,
  ListVersionChunksResult,
  PageListItem,
  ResolvedVersion,
  StoredScraperOptions,
  VersionChunkStats,
  VersionComposition,
} from "./types";
import {
  type DbLibraryVersion,
  type DbPage,
  type DbPageChunk,
  type DbQueryResult,
  type DbVersion,
  type DbVersionWithLibrary,
  denormalizeVersionName,
  describeLibraryNameProblem,
  type ExistingTargetPolicy,
  normalizeLibraryDisplayName,
  normalizeLibraryName,
  normalizeVersionLabel,
  normalizeVersionName,
  parseStoredTimestamp,
  type VersionScraperOptions,
  VersionStatus,
} from "./types";
import { buildEmbeddingInput, VectorIndex } from "./VectorIndex";

/**
 * Whether a competing representation should be turned away.
 *
 * A page reachable as both a published Markdown file and an HTML page produces
 * two writes under one identity, and which arrives last is an accident of crawl
 * order. Markdown the site publishes is what its authors wrote for machine
 * consumption, so it wins; converting HTML ourselves is the fallback for sites
 * offering nothing better. A `.md` URL answered as `text/plain` counts as
 * Markdown — see `WebScraperStrategy.asMarkdownRepresentation`.
 *
 * Only applies between representations seen in the same crawl. A first write
 * for an identity always lands, so a later crawl's answer supersedes an earlier
 * crawl's rather than being blocked by it.
 */
function losesToStoredRepresentation(
  stored: PageIdRow | undefined,
  incomingSourceContentType: string | null | undefined,
  isAdditionalRepresentation: boolean | undefined,
): boolean {
  if (!stored || !isAdditionalRepresentation) return false;
  return (
    MimeTypeUtils.isMarkdown(stored.source_content_type ?? "") &&
    !MimeTypeUtils.isMarkdown(incomingSourceContentType ?? "")
  );
}

/** The row `getPageId` returns. Declared once so its two readers agree. */
interface PageIdRow {
  id: number;
  source_content_type: string | null;
}

/** The row `getPageEmbeddings` returns: a stored vector with the parts of the text it was requested for. */
interface PageEmbeddingRow {
  title: string | null;
  content: string;
  metadata: string;
  embedding: Buffer;
}

/**
 * Manages document storage and retrieval using SQLite with vector and full-text search capabilities.
 * Provides direct access to SQLite with prepared statements to store and query document
 * embeddings along with their metadata. Supports versioned storage of documents for different
 * libraries, enabling version-specific document retrieval and searches.
 */
export class DocumentStore {
  private readonly config: AppConfig;
  private readonly dbPath: string;
  private readonly db: DatabaseType;
  private readonly vectorIndex: VectorIndex;
  private readonly searchConfig: SearchConfig;
  private readonly readOnly: boolean;

  /**
   * Returns the active embedding configuration if vector search is enabled,
   * or null if embeddings are disabled (no config provided or credentials unavailable).
   */
  getActiveEmbeddingConfig(): EmbeddingModelConfig | null {
    return this.vectorIndex.getActiveEmbeddingConfig();
  }

  private preparedStatements: ReturnType<DocumentStore["buildStatements"]> | undefined;

  private get statements() {
    if (!this.preparedStatements) {
      throw new StoreError("DocumentStore is not initialized");
    }
    return this.preparedStatements;
  }

  /**
   * Opens the database at `dbPath`; {@link initialize} prepares it for use.
   *
   * @param dbPath - Path of the database file, or `:memory:`
   * @param appConfig - Resolved application configuration
   * @param options.readOnly - Open the database read-only and never write to
   *   it, so several read-only servers can share a store with one worker.
   * @throws {StoreError} In read-only mode, when the database is in memory or does not exist yet
   */
  constructor(
    dbPath: string,
    appConfig: AppConfig,
    options: { readOnly?: boolean } = {},
  ) {
    if (!dbPath) {
      throw new StoreError("Missing required database path");
    }
    this.dbPath = dbPath;
    this.config = appConfig;
    this.readOnly = options.readOnly ?? false;
    this.searchConfig = {
      weightVec: this.config.search.weightVec,
      weightFts: this.config.search.weightFts,
      overfetchFactor: this.config.search.overfetchFactor,
      vectorMultiplier: this.config.search.vectorMultiplier,
    };

    if (this.readOnly && dbPath === ":memory:") {
      throw new StoreError("An in-memory database cannot be opened read-only");
    }
    if (this.readOnly && !existsSync(dbPath)) {
      throw new StoreError(
        `No database at ${dbPath}. Start the worker or a server without read-only mode once to create it, then restart this one.`,
      );
    }

    // Only establish database connection in constructor. Read-only, SQLite
    // itself refuses any write, so a code path that still writes fails loudly.
    this.db = openDatabase(dbPath, this.readOnly ? { readonly: true } : {});
    this.vectorIndex = new VectorIndex(this.db, appConfig, { readOnly: this.readOnly });
  }

  /**
   * Sets up prepared statements for database queries
   */
  private prepareStatements(): void {
    this.preparedStatements = this.buildStatements();
  }

  private buildStatements() {
    return {
      getById: this.db.prepare<[bigint]>(
        `SELECT d.id, d.page_id, d.content, json(d.metadata) as metadata, d.sort_order, d.created_at, p.url, p.title, p.source_content_type, p.content_type, p.content_url 
         FROM documents d
         JOIN pages p ON d.page_id = p.id
         WHERE d.id = ?`,
      ),
      // Updated for new schema
      insertDocument: this.db.prepare<[number, string, string, number]>(
        "INSERT INTO documents (page_id, content, metadata, sort_order) VALUES (?, ?, ?, ?)",
      ),
      insertEmbedding: this.db.prepare<[Buffer, bigint]>(
        "UPDATE documents SET embedding = ? WHERE id = ?",
      ),
      insertPage: this.db.prepare<
        [
          number,
          string,
          string,
          string | null,
          string | null,
          string | null,
          string | null,
          number | null,
          string | null,
        ]
      >(
        "INSERT INTO pages (version_id, url, title, etag, last_modified, source_content_type, content_type, depth, content_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(version_id, url) DO UPDATE SET title = excluded.title, source_content_type = excluded.source_content_type, content_type = excluded.content_type, etag = excluded.etag, last_modified = excluded.last_modified, depth = excluded.depth, content_url = excluded.content_url",
      ),
      // Returns the row shape described by `PageIdRow`.
      getPageId: this.db.prepare<[number, string]>(
        "SELECT id, source_content_type FROM pages WHERE version_id = ? AND url = ?",
      ),
      // The byte length leaves out chunks without a vector and vectors of another dimension.
      getPageEmbeddings: this.db.prepare<[number, string, number]>(
        `SELECT p.title, d.content, json(d.metadata) AS metadata, d.embedding
         FROM pages p
         JOIN documents d ON d.page_id = p.id
         WHERE p.version_id = ? AND p.url = ?
           AND typeof(d.embedding) = 'blob' AND length(d.embedding) = ?`,
      ),
      // Plain insert: callers look the library up first, inside the same transaction.
      insertLibrary: this.db.prepare<[string, string]>(
        "INSERT INTO libraries (name, display_name) VALUES (?, ?)",
      ),
      getLibraryIdByName: this.db.prepare<[string]>(
        "SELECT id, display_name FROM libraries WHERE name = ?",
      ),
      renameLibrary: this.db.prepare<[string, string, number]>(
        "UPDATE libraries SET name = ?, display_name = ? WHERE id = ?",
      ),
      setLibraryFaviconByVersionId: this.db.prepare<[string, number]>(
        "UPDATE libraries SET favicon_url = ? WHERE id = (SELECT library_id FROM versions WHERE id = ?)",
      ),
      getActiveVersionStatusesByLibraryId: this.db.prepare<[number]>(
        "SELECT DISTINCT status FROM versions WHERE library_id = ? AND status IN ('queued', 'running', 'updating')",
      ),
      getLibraryById: this.db.prepare<[number]>("SELECT * FROM libraries WHERE id = ?"),
      // New version-related statements
      insertVersion: this.db.prepare<[number, string]>(
        "INSERT INTO versions (library_id, name, status) VALUES (?, ?, 'not_indexed') ON CONFLICT(library_id, name) DO NOTHING",
      ),
      markVersionQueued: this.db.prepare<[number]>(
        "UPDATE versions SET status = 'queued' WHERE id = ?",
      ),
      resolveVersionId: this.db.prepare<[number, string]>(
        "SELECT id FROM versions WHERE library_id = ? AND name = ?",
      ),
      getVersionById: this.db.prepare<[number]>("SELECT * FROM versions WHERE id = ?"),
      deleteDocuments: this.db.prepare<[string, string]>(
        `DELETE FROM documents 
         WHERE page_id IN (
           SELECT p.id FROM pages p
           JOIN versions v ON p.version_id = v.id
           JOIN libraries l ON v.library_id = l.id
           WHERE l.name = ? AND COALESCE(v.name, '') = COALESCE(?, '')
         )`,
      ),
      deleteDocumentsByPageId: this.db.prepare<[number]>(
        "DELETE FROM documents WHERE page_id = ?",
      ),
      hasDocumentsByPageId: this.db.prepare<[number]>(
        "SELECT 1 FROM documents WHERE page_id = ? LIMIT 1",
      ),
      deletePage: this.db.prepare<[number]>("DELETE FROM pages WHERE id = ?"),
      deletePages: this.db.prepare<[string, string]>(
        `DELETE FROM pages 
         WHERE version_id IN (
           SELECT v.id FROM versions v
           JOIN libraries l ON v.library_id = l.id
           WHERE l.name = ? AND COALESCE(v.name, '') = COALESCE(?, '')
         )`,
      ),
      deleteDocumentsByVersionId: this.db.prepare<[number]>(
        "DELETE FROM documents WHERE page_id IN (SELECT id FROM pages WHERE version_id = ?)",
      ),
      deletePagesByVersionId: this.db.prepare<[number]>(
        "DELETE FROM pages WHERE version_id = ?",
      ),
      queryVersions: this.db.prepare<[string]>(
        `SELECT DISTINCT v.name
         FROM versions v
         JOIN libraries l ON v.library_id = l.id
         WHERE l.name = ?
         ORDER BY v.name`,
      ),
      checkExists: this.db.prepare<[string, string]>(
        `SELECT d.id FROM documents d
         JOIN pages p ON d.page_id = p.id
         JOIN versions v ON p.version_id = v.id
         JOIN libraries l ON v.library_id = l.id
         WHERE l.name = ?
         AND COALESCE(v.name, '') = COALESCE(?, '')
         LIMIT 1`,
      ),
      // Library/version aggregation including versions without documents and status/progress fields
      queryLibraryVersions: this.db.prepare<[]>(
        `SELECT
          l.display_name as library,
          COALESCE(v.name, '') as version,
          v.id as versionId,
          v.status as status,
          v.error_message as errorMessage,
          v.progress_pages as progressPages,
          v.progress_max_pages as progressMaxPages,
          v.progress_pages_indexed as progressPagesIndexed,
          v.source_url as sourceUrl,
          l.favicon_url as faviconUrl,
          -- "Last indexed" = when the version was last (re)indexed. Use the
          -- version's updated_at (bumped on every status/progress change during
          -- a run, including refreshes) rather than MIN(p.created_at), which is
          -- the *first*-index time and never moves on refresh. Fall back to the
          -- oldest page for versions that predate status tracking.
          COALESCE(v.updated_at, MIN(p.created_at)) as indexedAt,
          -- Counts kept per page by migration 020's triggers, so the listing
          -- never reads the documents table. UNIQUE(version_id, url) makes
          -- each page of a version a distinct URL.
          COALESCE(SUM(p.chunk_count), 0) as documentCount,
          COUNT(p.id) as uniqueUrlCount
        FROM versions v
        JOIN libraries l ON v.library_id = l.id
        LEFT JOIN pages p ON p.version_id = v.id
        GROUP BY v.id
        ORDER BY l.name, version`,
      ),
      getChildChunks: this.db.prepare<
        [string, string, string, number, string, bigint, number]
      >(`
        SELECT d.id, d.page_id, d.content, json(d.metadata) as metadata, d.sort_order, d.created_at, p.url, p.title, p.source_content_type, p.content_type, p.content_url FROM documents d
        JOIN pages p ON d.page_id = p.id
        JOIN versions v ON p.version_id = v.id
        JOIN libraries l ON v.library_id = l.id
        WHERE l.name = ?
        AND COALESCE(v.name, '') = COALESCE(?, '')
        AND p.url = ?
        -- A child's path is the parent's path plus one element. Compare the path
        -- without its last element as JSON instead of using LIKE, so ["AB","X"]
        -- is never a child of ["A"] and % or _ in a segment stay literal.
        -- The length check keeps an empty-path chunk from matching an empty parent.
        AND json_array_length(json_extract(d.metadata, '$.path')) = ?
        AND json_remove(json_extract(d.metadata, '$.path'), '$[#-1]') = json(?)
        AND d.sort_order > (SELECT sort_order FROM documents WHERE id = ?)
        ORDER BY d.sort_order
        LIMIT ?
      `),
      getPrecedingSiblings: this.db.prepare<
        [string, string, string, bigint, string, number]
      >(`
        SELECT d.id, d.page_id, d.content, json(d.metadata) as metadata, d.sort_order, d.created_at, p.url, p.title, p.source_content_type, p.content_type, p.content_url FROM documents d
        JOIN pages p ON d.page_id = p.id
        JOIN versions v ON p.version_id = v.id
        JOIN libraries l ON v.library_id = l.id
        WHERE l.name = ?
        AND COALESCE(v.name, '') = COALESCE(?, '')
        AND p.url = ?
        AND d.sort_order < (SELECT sort_order FROM documents WHERE id = ?)
        AND json_extract(d.metadata, '$.path') = ?
        ORDER BY d.sort_order DESC
        LIMIT ?
      `),
      getSubsequentSiblings: this.db.prepare<
        [string, string, string, bigint, string, number]
      >(`
        SELECT d.id, d.page_id, d.content, json(d.metadata) as metadata, d.sort_order, d.created_at, p.url, p.title, p.source_content_type, p.content_type, p.content_url FROM documents d
        JOIN pages p ON d.page_id = p.id
        JOIN versions v ON p.version_id = v.id
        JOIN libraries l ON v.library_id = l.id
        WHERE l.name = ?
        AND COALESCE(v.name, '') = COALESCE(?, '')
        AND p.url = ?
        AND d.sort_order > (SELECT sort_order FROM documents WHERE id = ?)
        AND json_extract(d.metadata, '$.path') = ?
        ORDER BY d.sort_order
        LIMIT ?
      `),
      getParentChunk: this.db.prepare<[string, string, string, string, bigint]>(`
        SELECT d.id, d.page_id, d.content, json(d.metadata) as metadata, d.sort_order, d.created_at, p.url, p.title, p.source_content_type, p.content_type, p.content_url FROM documents d
        JOIN pages p ON d.page_id = p.id
        JOIN versions v ON p.version_id = v.id
        JOIN libraries l ON v.library_id = l.id
        WHERE l.name = ?
        AND COALESCE(v.name, '') = COALESCE(?, '')
        AND p.url = ?
        AND json_extract(d.metadata, '$.path') = ?
        AND d.sort_order < (SELECT sort_order FROM documents WHERE id = ?)
        ORDER BY d.sort_order DESC
        LIMIT 1
      `),
      // Status tracking statements
      updateVersionStatus: this.db.prepare<[string, string | null, number]>(
        "UPDATE versions SET status = ?, error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ),
      updateVersionProgress: this.db.prepare<[number, number, number | null, number]>(
        "UPDATE versions SET progress_pages = ?, progress_max_pages = ?, progress_pages_indexed = COALESCE(?, progress_pages_indexed), updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ),
      getVersionsByStatus: this.db.prepare<[string]>(
        "SELECT v.*, l.display_name as library_name FROM versions v JOIN libraries l ON v.library_id = l.id WHERE v.status IN (SELECT value FROM json_each(?))",
      ),
      markVersionsAlive: this.db.prepare<[string]>(
        `UPDATE versions SET updated_at = CURRENT_TIMESTAMP
         WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('queued', 'running')`,
      ),
      claimInterruptedVersion: this.db.prepare<[number, string | null]>(
        `UPDATE versions SET updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status IN ('queued', 'running') AND updated_at IS ?`,
      ),
      // Scraper options statements
      updateVersionScraperOptions: this.db.prepare<[string, string, number]>(
        "UPDATE versions SET source_url = ?, scraper_options = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      ),
      unsetClearPending: this.db.prepare<[number]>(
        "UPDATE versions SET scraper_options = json_remove(scraper_options, '$.clearPending') WHERE id = ?",
      ),
      getVersionWithOptions: this.db.prepare<[number]>(
        "SELECT * FROM versions WHERE id = ?",
      ),
      getVersionsBySourceUrl: this.db.prepare<[string]>(
        "SELECT v.*, l.display_name as library_name FROM versions v JOIN libraries l ON v.library_id = l.id WHERE v.source_url = ? ORDER BY v.created_at DESC",
      ),
      // Version and library deletion statements
      deleteVersionById: this.db.prepare<[number]>("DELETE FROM versions WHERE id = ?"),
      deleteLibraryById: this.db.prepare<[number]>("DELETE FROM libraries WHERE id = ?"),
      countVersionsByLibraryId: this.db.prepare<[number]>(
        "SELECT COUNT(*) as count FROM versions WHERE library_id = ?",
      ),
      getVersionId: this.db.prepare<[string, string]>(
        `SELECT v.id, v.library_id, l.display_name FROM versions v
         JOIN libraries l ON v.library_id = l.id
         WHERE l.name = ? AND COALESCE(v.name, '') = COALESCE(?, '')`,
      ),
      getPagesByVersionId: this.db.prepare<[number]>(
        "SELECT * FROM pages WHERE version_id = ?",
      ),
    };
  }

  /**
   * Reads the stored embedding model and dimension from the metadata table.
   * Returns null for each value that doesn't exist (e.g., first run or pre-metadata database).
   */
  getEmbeddingMetadata(): { model: string | null; dimension: string | null } {
    return this.vectorIndex.getMetadata();
  }

  /**
   * Persists the active embedding model and dimension to the metadata table.
   */
  setEmbeddingMetadata(model: string, dimension: number): void {
    this.vectorIndex.setMetadata(model, dimension);
  }

  /**
   * Compares the configured embedding model and dimension against stored metadata.
   * Throws EmbeddingModelChangedError if either has changed since the last run.
   */
  checkEmbeddingModelChange(): void {
    this.vectorIndex.checkModelChange();
  }

  /**
   * Invalidates all existing embedding vectors after a confirmed model/dimension change.
   */
  invalidateAllVectors(newModel: string, newDimension: number): void {
    this.vectorIndex.invalidateAllVectors(newModel, newDimension);
  }

  /**
   * Initializes database connection and ensures readiness
   */
  async initialize(): Promise<void> {
    try {
      // 1. Load extensions first (moved before migrations)
      sqliteVec.load(this.db);

      // 2. Apply migrations (after extensions are loaded, includes metadata table creation).
      //    A read-only store only checks that the worker has applied them all.
      if (this.readOnly) {
        assertMigrationsApplied(this.db);
        this.configureReadOnlyConnection();
      } else {
        await applyMigrations(this.db, {
          maxRetries: this.config.db.migrationMaxRetries,
          retryDelayMs: this.config.db.migrationRetryDelayMs,
        });
      }

      // 3. Resolve the effective vector dimension before metadata checks or table DDL.
      await this.vectorIndex.resolveEffectiveDimension();

      // 4. Check embedding model/dimension metadata for changes.
      //    Throws EmbeddingModelChangedError if mismatch detected.
      this.checkModelChange();

      // 5. Create vector table at runtime with resolved dimension.
      //    Must run before prepareStatements() because triggers on `documents`
      //    reference `documents_vec`.
      this.vectorIndex.ensureVectorTable();

      // 6. Initialize prepared statements (after vec table exists)
      this.prepareStatements();

      // 7. Initialize embeddings client (persists model identity on success)
      await this.vectorIndex.initialize();
    } catch (error) {
      // Re-throw StoreError, ModelConfigurationError, and UnsupportedProviderError directly
      if (
        error instanceof StoreError ||
        error instanceof ModelConfigurationError ||
        error instanceof UnsupportedProviderError
      ) {
        throw error;
      }
      throw new ConnectionError("Failed to initialize database connection", error);
    }
  }

  /**
   * Compares the embedding model with the stored one during initialization.
   * Read-only, a change cannot be confirmed here, since confirming it rewrites
   * every vector, so it ends in a plain StoreError instead of the prompt.
   */
  private checkModelChange(): void {
    try {
      this.vectorIndex.checkModelChange();
    } catch (error) {
      if (this.readOnly && error instanceof EmbeddingModelChangedError) {
        throw new StoreError(
          `The embedding model differs from the one the store was built with ` +
            `(${error.previousModel} → ${error.currentModel}). A read-only server cannot ` +
            `confirm the change: use the worker's embedding model, or confirm the change on the worker and restart this server.`,
        );
      }
      throw error;
    }
  }

  /**
   * Applies the per-connection settings a read-only connection can take. They
   * change nothing in the database file; the journal mode stays whatever the
   * worker set.
   */
  private configureReadOnlyConnection(): void {
    this.db.pragma("busy_timeout = 30000");
    this.db.pragma("mmap_size = 268435456");
    this.db.pragma("cache_size = -64000");
  }

  /**
   * Resolves a model change by invalidating all vectors and completing initialization.
   * Called by the CLI layer after the user confirms a model/dimension change.
   * Assumes initialize() was previously called and threw EmbeddingModelChangedError.
   *
   * @throws {StoreError} When the store is read-only
   */
  async resolveModelChange(): Promise<void> {
    if (this.readOnly) {
      throw new StoreError("A read-only store cannot resolve an embedding model change");
    }
    await this.vectorIndex.resolveEffectiveDimension({ ignoreStoredMetadata: true });

    const currentModel =
      this.vectorIndex.currentIdentity() ?? this.config.app.embeddingModel;
    const currentDimension = this.vectorIndex.dimension;

    // Invalidate all existing vectors and update metadata
    this.vectorIndex.invalidateAllVectors(currentModel, currentDimension);

    // Reconcile vector table, prepare statements, and initialize embeddings client
    this.vectorIndex.ensureVectorTable();
    this.prepareStatements();
    await this.vectorIndex.initialize();
  }

  /**
   * Gracefully closes database connections
   */
  async shutdown(): Promise<void> {
    this.db.close();
  }

  /**
   * Combined on-disk size of the database file plus WAL and SHM sidecars.
   */
  private getOnDiskSizeBytes(): number {
    if (this.dbPath === ":memory:") {
      return 0;
    }

    let total = 0;
    for (const filePath of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      try {
        total += statSync(filePath).size;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
    }
    return total;
  }

  /**
   * Runs VACUUM with temp storage on disk so large stores do not duplicate the
   * compacted database in process memory.
   */
  private vacuumWithFileTempStore(): void {
    const prevTempStore = Number(this.db.pragma("temp_store", { simple: true }) ?? 0);
    this.db.pragma("temp_store = FILE");
    try {
      this.db.exec("VACUUM");
    } finally {
      this.db.pragma(`temp_store = ${prevTempStore}`);
    }
  }

  /**
   * Reclaims unused SQLite pages and truncates the WAL file.
   * In-memory databases are skipped.
   *
   * VACUUM takes an exclusive lock and blocks readers, so it runs only when
   * `vacuum` is not `false` (the explicit compact path). After deletes, pass
   * `{ vacuum: false }` to checkpoint with PASSIVE, which never waits on
   * readers or writers.
   *
   * The explicit path also merges the FTS5 index first. FTS5 records deletes
   * as markers in new index segments, so removed text keeps occupying live
   * pages until a merge drops it; only then does VACUUM see those pages as free.
   *
   * @param options.force Always VACUUM even if no free pages are detected
   * @param options.vacuum When `false`, only run a non-blocking WAL checkpoint
   * @returns Size before/after compaction and whether VACUUM ran
   */
  async compact(options?: { force?: boolean; vacuum?: boolean }): Promise<CompactResult> {
    if (this.dbPath === ":memory:") {
      return {
        skipped: true,
        vacuumed: false,
        beforeBytes: 0,
        afterBytes: 0,
        reclaimedBytes: 0,
      };
    }

    try {
      const force = options?.force === true;
      const allowVacuum = options?.vacuum !== false;
      const beforeBytes = this.getOnDiskSizeBytes();

      if (allowVacuum) {
        this.db.exec("INSERT INTO documents_fts(documents_fts) VALUES('optimize')");
      }

      // PASSIVE never waits; TRUNCATE is reserved for the exclusive compact path.
      this.db.pragma(
        allowVacuum ? "wal_checkpoint(TRUNCATE)" : "wal_checkpoint(PASSIVE)",
      );

      const freelistCount = Number(
        this.db.pragma("freelist_count", { simple: true }) ?? 0,
      );
      const shouldVacuum = allowVacuum && (force || freelistCount > 0);

      if (shouldVacuum) {
        this.vacuumWithFileTempStore();
        this.db.pragma("journal_mode = WAL");
        this.db.pragma("wal_autocheckpoint = 1000");
        this.db.pragma("wal_checkpoint(TRUNCATE)");
      }

      const afterBytes = this.getOnDiskSizeBytes();
      return {
        skipped: false,
        vacuumed: shouldVacuum,
        beforeBytes,
        afterBytes,
        reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
      };
    } catch (error) {
      throw new ConnectionError("Failed to compact document store", error);
    }
  }

  /**
   * Resolves a library name and version string to version_id.
   * Creates library and version records if they don't exist, in one transaction.
   */
  async resolveVersionId(library: string, version: string): Promise<number> {
    return (await this.claimVersion(library, version, "replace")).versionId;
  }

  /**
   * Creates or verifies the library and version an indexing job writes into.
   *
   * Runs as one IMMEDIATE transaction with no `await` inside, so the database
   * decides a race: two connections claiming the same target cannot both win.
   *
   * @param library Library name as submitted; its display name is kept when the library is new.
   * @param version Version label; normalized like every other write.
   * @param policy What to do when the library or version already exists.
   * @returns The version id and the library's stored display name.
   * @throws {LibraryAlreadyExistsError} Policy `reject-library` and the library exists.
   * @throws {VersionAlreadyExistsError} Policy `reject-version` and the version exists.
   * @throws {InvalidLibraryNameError} The library is new and its name fails validation.
   */
  async claimVersion(
    library: string,
    version: string,
    policy: ExistingTargetPolicy,
    options?: { markQueued?: boolean },
  ): Promise<ResolvedVersion> {
    // Last point every write passes through: apply the single version label
    // contract here so an entry point that forgets to normalize cannot create a
    // duplicate bucket (e.g. " 1.0.0 " alongside "1.0.0").
    const label = normalizeVersionLabel(version);
    const storedVersion = denormalizeVersionName(label);

    const claim = this.db.transaction((): ResolvedVersion => {
      const libraryRow = this.getOrCreateLibraryRow(library, policy === "reject-library");

      // Insert-or-ignore; inside the IMMEDIATE transaction, an insert that
      // changed nothing means the version already exists.
      const inserted = this.statements.insertVersion.run(libraryRow.id, storedVersion);
      if (inserted.changes === 0 && policy === "reject-version") {
        throw new VersionAlreadyExistsError(libraryRow.displayName, label);
      }

      const versionIdRow = this.statements.resolveVersionId.get(
        libraryRow.id,
        storedVersion,
      ) as { id: number } | undefined;
      if (!versionIdRow) {
        throw new StoreError(
          `Failed to resolve version_id for library: ${quoteName(library)}, version: ${quoteName(version)}`,
        );
      }
      if (options?.markQueued) {
        // Reserve the version for the job being enqueued, inside the claim
        // transaction: a concurrent renameLibrary sees an active status and
        // refuses, instead of letting the resumed job recreate the old library.
        const current = this.statements.getVersionById.get(versionIdRow.id) as {
          status: string;
        };
        this.statements.markVersionQueued.run(versionIdRow.id);
        return {
          versionId: versionIdRow.id,
          library: libraryRow.displayName,
          previousStatus: current.status as VersionStatus,
        };
      }
      return { versionId: versionIdRow.id, library: libraryRow.displayName };
    });
    return claim.immediate();
  }

  /**
   * Looks up a version without creating anything, with its library's display name.
   *
   * @param library Library name in any casing or padding.
   * @param version Version label; empty for unversioned documentation.
   * @returns The version id and the library's stored display name, or `null`
   *   when the library or version does not exist.
   */
  async findVersion(library: string, version: string): Promise<ResolvedVersion | null> {
    const row = this.statements.getVersionId.get(
      normalizeLibraryName(library),
      normalizeVersionLabel(version),
    ) as { id: number; display_name: string } | undefined;
    return row ? { versionId: row.id, library: row.display_name } : null;
  }

  /**
   * The single place a library row is created. Must run inside a transaction
   * together with the version insert that accompanies it.
   *
   * @param library Library name as submitted.
   * @param mustBeNew Whether an existing library is an error (explicit "Add library").
   * @throws {LibraryAlreadyExistsError} `mustBeNew` and the library exists.
   * @throws {InvalidLibraryNameError} The library is new and its name fails validation.
   */
  private getOrCreateLibraryRow(
    library: string,
    mustBeNew: boolean,
  ): { id: number; displayName: string } {
    const key = normalizeLibraryName(library);
    const existing = this.statements.getLibraryIdByName.get(key) as
      | { id: number; display_name: string }
      | undefined;
    if (existing) {
      if (mustBeNew) {
        throw new LibraryAlreadyExistsError(existing.display_name);
      }
      return { id: existing.id, displayName: existing.display_name };
    }

    const displayName = normalizeLibraryDisplayName(library);
    const problem = describeLibraryNameProblem(displayName);
    if (problem) {
      throw new InvalidLibraryNameError(displayName, problem);
    }
    const result = this.statements.insertLibrary.run(key, displayName);
    return { id: Number(result.lastInsertRowid), displayName };
  }

  /**
   * Retrieves all unique versions for a specific library
   */
  async queryUniqueVersions(library: string): Promise<string[]> {
    try {
      const rows = this.statements.queryVersions.all(
        normalizeLibraryName(library),
      ) as Array<{
        name: string | null;
      }>;
      return rows.map((row) => normalizeVersionName(row.name));
    } catch (error) {
      throw new ConnectionError("Failed to query versions", error);
    }
  }

  /**
   * Updates the status of a version record in the database.
   * @param versionId The version ID to update
   * @param status The new status to set
   * @param errorMessage Optional error message for failed statuses
   */
  async updateVersionStatus(
    versionId: number,
    status: VersionStatus,
    errorMessage?: string,
  ): Promise<void> {
    try {
      this.statements.updateVersionStatus.run(status, errorMessage ?? null, versionId);
    } catch (error) {
      throw new StoreError(`Failed to update version status: ${error}`);
    }
  }

  /**
   * Puts a version's status back, but only while it is still `queued`.
   * Used to undo the reservation a claim made when the enqueue fails before a
   * job is registered, without overwriting a status a job wrote in the meantime.
   *
   * @param versionId The version ID to restore
   * @param status The status the version had before the claim reserved it
   * @returns Whether the restore changed the version's row
   */
  async restoreVersionStatusIfQueued(
    versionId: number,
    status: VersionStatus,
  ): Promise<boolean> {
    try {
      const result = this.db
        .prepare(
          "UPDATE versions SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?",
        )
        .run(status, versionId, VersionStatus.QUEUED);
      return result.changes > 0;
    } catch (error) {
      throw new StoreError(`Failed to restore version status: ${error}`);
    }
  }

  /**
   * Updates the progress counters for a version being indexed.
   * @param versionId The version ID to update
   * @param pages Current number of pages processed
   * @param maxPages Total number of pages to process
   */
  async updateVersionProgress(
    versionId: number,
    pages: number,
    maxPages: number,
    /** Omit or pass null to leave the stored value untouched. */
    pagesIndexed: number | null = null,
  ): Promise<void> {
    try {
      this.statements.updateVersionProgress.run(pages, maxPages, pagesIndexed, versionId);
    } catch (error) {
      throw new StoreError(`Failed to update version progress: ${error}`);
    }
  }

  /**
   * Retrieves versions by their status.
   * @param statuses Array of statuses to filter by
   * @returns Array of version records matching the statuses
   */
  async getVersionsByStatus(statuses: VersionStatus[]): Promise<DbVersionWithLibrary[]> {
    try {
      const statusJson = JSON.stringify(statuses);
      const rows = this.statements.getVersionsByStatus.all(
        statusJson,
      ) as DbVersionWithLibrary[];
      return rows;
    } catch (error) {
      throw new StoreError(`Failed to get versions by status: ${error}`);
    }
  }

  /**
   * Marks the jobs of versions alive for other processes on the store, by
   * setting their `updated_at` to now. Versions no longer QUEUED or RUNNING are
   * left unchanged.
   * @param versionIds The versions whose jobs are alive
   * @throws {StoreError} When the write fails
   */
  async markVersionsAlive(versionIds: number[]): Promise<void> {
    try {
      this.statements.markVersionsAlive.run(JSON.stringify(versionIds));
    } catch (error) {
      throw new StoreError(`Failed to mark versions alive: ${error}`);
    }
  }

  /**
   * Claims a version an earlier run left QUEUED or RUNNING, provided nothing
   * has written it since its `updated_at` was read, by setting `updated_at` to
   * now. Of several processes acting on the same read only one succeeds, and
   * the others treat the version as recently written. The read must be older
   * than a second, the resolution of `updated_at`, for the claim to change it.
   * @param versionId The version to claim
   * @param updatedAt The `updated_at` the caller read
   * @returns Whether the claim succeeded
   * @throws {StoreError} When the write fails
   */
  async claimInterruptedVersion(
    versionId: number,
    updatedAt: string | null,
  ): Promise<boolean> {
    try {
      return (
        this.statements.claimInterruptedVersion.run(versionId, updatedAt).changes > 0
      );
    } catch (error) {
      throw new StoreError(`Failed to claim interrupted version: ${error}`);
    }
  }

  /**
   * Retrieves a version by its ID.
   * @param versionId The version ID to retrieve
   * @returns The version record, or null if not found
   */
  async getVersionById(versionId: number): Promise<DbVersion | null> {
    try {
      const row = this.statements.getVersionById.get(versionId) as DbVersion | undefined;
      return row || null;
    } catch (error) {
      throw new StoreError(`Failed to get version by ID: ${error}`);
    }
  }

  /**
   * Retrieves a library by its ID.
   * @param libraryId The library ID to retrieve
   * @returns The library record, or null if not found
   */
  async getLibraryById(libraryId: number): Promise<{ id: number; name: string } | null> {
    try {
      const row = this.statements.getLibraryById.get(libraryId) as
        | { id: number; name: string }
        | undefined;
      return row || null;
    } catch (error) {
      throw new StoreError(`Failed to get library by ID: ${error}`);
    }
  }

  /**
   * Stores the favicon URL on the library that owns `versionId`.
   *
   * Addressing by version id keeps the write on the claimed library after a
   * rename.
   *
   * @param versionId The version whose library receives the icon
   * @param faviconUrl Absolute HTTP(S) URL of the icon
   */
  async setLibraryFaviconByVersionId(
    versionId: number,
    faviconUrl: string,
  ): Promise<void> {
    try {
      this.statements.setLibraryFaviconByVersionId.run(faviconUrl, versionId);
    } catch (error) {
      throw new StoreError(`Failed to store library favicon: ${error}`);
    }
  }

  /**
   * Retrieves a library by its name.
   * @param name The library name to retrieve
   * @returns The library record, or null if not found
   */
  async getLibrary(
    name: string,
  ): Promise<{ id: number; name: string; displayName: string } | null> {
    try {
      const normalizedName = normalizeLibraryName(name);
      const row = this.statements.getLibraryIdByName.get(normalizedName) as
        | { id: number; display_name: string }
        | undefined;
      if (!row) {
        return null;
      }
      return { id: row.id, name: normalizedName, displayName: row.display_name };
    } catch (error) {
      throw new StoreError(`Failed to get library by name: ${error}`);
    }
  }

  /**
   * Renames a library in place: one transaction updates the lookup key and the
   * display name, leaving versions, pages, chunks and embeddings untouched.
   *
   * Runs as one IMMEDIATE transaction with no `await` inside, mirroring
   * {@link claimVersion}: the database decides a race, and a rename cannot
   * interleave with a concurrent claim or another rename.
   *
   * @param library Current library name, in any casing or padding.
   * @param newName New name as entered; the trimmed form becomes the display name.
   * @returns The previous and new display names, or `null` when the library does not exist.
   * @throws {InvalidLibraryNameError} The new name fails validation.
   * @throws {LibraryAlreadyExistsError} A different library already uses the new name.
   * @throws {LibraryBusyError} The library has an indexing job in flight.
   */
  async renameLibrary(
    library: string,
    newName: string,
  ): Promise<{ oldName: string; newName: string } | null> {
    const displayName = normalizeLibraryDisplayName(newName);
    const problem = describeLibraryNameProblem(displayName);
    if (problem) {
      throw new InvalidLibraryNameError(displayName, problem);
    }
    const oldKey = normalizeLibraryName(library);
    const newKey = normalizeLibraryName(newName);

    const rename = this.db.transaction(
      (): { oldName: string; newName: string } | null => {
        const row = this.statements.getLibraryIdByName.get(oldKey) as
          | { id: number; display_name: string }
          | undefined;
        if (!row) {
          return null;
        }
        const active = this.statements.getActiveVersionStatusesByLibraryId.all(
          row.id,
        ) as Array<{ status: string }>;
        if (active.length > 0) {
          throw new LibraryBusyError(
            row.display_name,
            active.map((a) => a.status),
          );
        }
        if (newKey !== oldKey) {
          const conflict = this.statements.getLibraryIdByName.get(newKey) as
            | { id: number; display_name: string }
            | undefined;
          if (conflict) {
            throw new LibraryAlreadyExistsError(conflict.display_name);
          }
        }
        this.statements.renameLibrary.run(newKey, displayName, row.id);
        return { oldName: row.display_name, newName: displayName };
      },
    );
    return rename.immediate();
  }

  /**
   * Deletes a library by its ID.
   * This should only be called when the library has no remaining versions.
   * @param libraryId The library ID to delete
   */
  async deleteLibrary(libraryId: number): Promise<void> {
    try {
      this.statements.deleteLibraryById.run(libraryId);
    } catch (error) {
      throw new StoreError(`Failed to delete library: ${error}`);
    }
  }

  /**
   * Stores scraper options for a version to enable reproducible indexing.
   * Options of a scrape that clears the version first are marked
   * `clearPending` until {@link deletePagesByVersionId} has cleared it.
   * @param versionId The version ID to update
   * @param options Complete scraper options used for indexing
   */
  async storeScraperOptions(versionId: number, options: ScraperOptions): Promise<void> {
    try {
      // Extract source URL and exclude runtime-only fields using destructuring
      const {
        url: source_url,
        library: _library,
        version: _version,
        ...scraper_options
      } = withoutRunOnlyOptions(options);

      const clearPending = !options.isRefresh && options.clean !== false;
      const optionsJson = JSON.stringify(
        clearPending ? { ...scraper_options, clearPending } : scraper_options,
      );
      this.statements.updateVersionScraperOptions.run(source_url, optionsJson, versionId);
    } catch (error) {
      throw new StoreError(`Failed to store scraper options: ${error}`);
    }
  }

  /**
   * Retrieves stored scraping configuration (source URL and options) for a version.
   * Returns null when no source URL is recorded (not re-indexable).
   */
  async getScraperOptions(versionId: number): Promise<StoredScraperOptions | null> {
    try {
      const row = this.statements.getVersionWithOptions.get(versionId) as
        | DbVersion
        | undefined;

      if (!row?.source_url) {
        return null;
      }

      let parsed: VersionScraperOptions & { clearPending?: boolean } = {};
      if (row.scraper_options) {
        try {
          parsed = JSON.parse(row.scraper_options);
        } catch (e) {
          logger.warn(`⚠️  Invalid scraper_options JSON for version ${versionId}: ${e}`);
        }
      }

      const { clearPending = false, ...options } = parsed;
      return { sourceUrl: row.source_url, options, clearPending };
    } catch (error) {
      throw new StoreError(`Failed to get scraper options: ${error}`);
    }
  }

  /**
   * Finds versions that were indexed from the same source URL.
   * Useful for finding similar configurations or detecting duplicates.
   * @param url Source URL to search for
   * @returns Array of versions with the same source URL
   */
  async findVersionsBySourceUrl(url: string): Promise<DbVersionWithLibrary[]> {
    try {
      const rows = this.statements.getVersionsBySourceUrl.all(
        url,
      ) as DbVersionWithLibrary[];
      return rows;
    } catch (error) {
      throw new StoreError(`Failed to find versions by source URL: ${error}`);
    }
  }

  /**
   * Verifies existence of documents for a specific library version
   */
  async checkDocumentExists(library: string, version: string): Promise<boolean> {
    try {
      const normalizedVersion = normalizeVersionLabel(version);
      const result = this.statements.checkExists.get(
        normalizeLibraryName(library),
        normalizedVersion,
      );
      return result !== undefined;
    } catch (error) {
      throw new ConnectionError("Failed to check document existence", error);
    }
  }

  /**
   * Retrieves a mapping of all libraries to their available versions with details.
   */
  async queryLibraryVersions(): Promise<Map<string, Array<LibraryVersionSummary>>> {
    try {
      const rows = this.statements.queryLibraryVersions.all() as DbLibraryVersion[];
      const libraryMap = new Map<string, Array<LibraryVersionSummary>>();

      for (const row of rows) {
        // Process all rows, including those where version is "" (unversioned)
        const library = row.library;
        if (!libraryMap.has(library)) {
          libraryMap.set(library, []);
        }

        // Format indexedAt to ISO string if available
        const indexedAtISO = row.indexedAt
          ? new Date(parseStoredTimestamp(row.indexedAt)).toISOString()
          : null;

        libraryMap.get(library)?.push({
          version: row.version,
          versionId: row.versionId,
          // Preserve raw string status here; DocumentManagementService will cast to VersionStatus
          status: row.status,
          errorMessage: row.errorMessage,
          progressPages: row.progressPages,
          progressMaxPages: row.progressMaxPages,
          progressPagesIndexed: row.progressPagesIndexed ?? null,
          sourceUrl: row.sourceUrl,
          faviconUrl: row.faviconUrl,
          documentCount: row.documentCount,
          uniqueUrlCount: row.uniqueUrlCount,
          indexedAt: indexedAtISO,
        });
      }

      // Sort versions within each library: descending (latest first), unversioned is "latest"
      for (const versions of libraryMap.values()) {
        versions.sort((a, b) => compareVersionsDescending(a.version, b.version));
      }

      return libraryMap;
    } catch (error) {
      throw new ConnectionError("Failed to query library versions", error);
    }
  }

  /**
   * Removes the row a refreshed page was read from, when it is not the row now
   * being written.
   *
   * A refresh carries the id of the page it is re-fetching, and that page can
   * move: a redirect renames it, and resolving a `.md` URL to the page it
   * represents folds it onto another row. Either way the old row is stale. When
   * the id names the row being written it is the same page, not a stale one, and
   * deleting it would throw away the very content the write is competing with.
   *
   * Runs inside the caller's transaction so the decision and the write cannot be
   * separated by another representation landing in between.
   *
   * @param previousPageId Page the refresh item was read from, if any.
   * @param current The row presently stored under the URL being written.
   */
  private retirePreviousPage(
    previousPageId: number | undefined,
    current: PageIdRow | undefined,
  ): void {
    if (previousPageId === undefined || previousPageId === current?.id) return;
    this.statements.deleteDocumentsByPageId.run(previousPageId);
    const deleted = this.statements.deletePage.run(previousPageId);
    if (deleted.changes > 0) {
      logger.debug(`Retired page ${previousPageId}, superseded by another URL`);
    }
  }

  /**
   * Records a page that exists but holds no content.
   *
   * A successful fetch that yields no extractable text is a statement about the
   * page, not an absence of information, so it replaces whatever was stored
   * rather than leaving stale content behind. Callers withhold `etag` and
   * `lastModified` when extraction failed, which keeps the next refresh
   * unconditional instead of caching a failure against the server's validator.
   *
   * @param library Library name.
   * @param version Version string.
   * @param depth Crawl depth the page was found at.
   * @param page Page identity and optional validators.
   */
  async addEmptyPage(
    library: string,
    version: string,
    depth: number,
    page: {
      url: string;
      contentUrl?: string;
      title: string;
      sourceContentType: string | null;
      contentType: string | null;
      etag: string | null;
      lastModified: string | null;
      isAdditionalRepresentation?: boolean;
    },
    previousPageId?: number,
  ): Promise<void> {
    try {
      const versionId = await this.resolveVersionId(library, version);
      this.addEmptyPageToVersion(versionId, depth, page, previousPageId);
    } catch (error) {
      throw new StoreError(`Failed to record empty page: ${error}`);
    }
  }

  /**
   * Records a page that exists but holds no content under a version the
   * caller has already resolved.
   *
   * Addressing by version id keeps a claimed job's write on the version it
   * claimed: resolving by name instead would recreate the library under its
   * old name when a rename landed after the claim.
   *
   * @param versionId ID of the version the page belongs to.
   * @param depth Crawl depth the page was found at.
   * @param page Page identity and optional validators.
   * @param previousPageId Page a refresh read this page from, retired when the
   *   write lands under a different row.
   */
  async addEmptyPageByVersionId(
    versionId: number,
    depth: number,
    page: {
      url: string;
      contentUrl?: string;
      title: string;
      sourceContentType: string | null;
      contentType: string | null;
      etag: string | null;
      lastModified: string | null;
      isAdditionalRepresentation?: boolean;
    },
    previousPageId?: number,
  ): Promise<void> {
    try {
      this.addEmptyPageToVersion(versionId, depth, page, previousPageId);
    } catch (error) {
      throw new StoreError(`Failed to record empty page: ${error}`);
    }
  }

  /**
   * Writes the empty-page record for a resolved version, in one transaction.
   *
   * @param versionId ID of the version the page belongs to.
   * @param depth Crawl depth the page was found at.
   * @param page Page identity and optional validators.
   * @param previousPageId Page a refresh read this page from, if any.
   */
  private addEmptyPageToVersion(
    versionId: number,
    depth: number,
    page: {
      url: string;
      contentUrl?: string;
      title: string;
      sourceContentType: string | null;
      contentType: string | null;
      etag: string | null;
      lastModified: string | null;
      isAdditionalRepresentation?: boolean;
    },
    previousPageId?: number,
  ): void {
    this.db.transaction(() => {
      const current = this.statements.getPageId.get(versionId, page.url) as
        | PageIdRow
        | undefined;

      // An empty additional representation reached during the same crawl must
      // not erase an already-stored representation that has indexed chunks —
      // even when the empty twin carries a preferred MIME type (e.g. an empty
      // `.md` twin arriving after a rich HTML page). A plain (non-competing)
      // write from a later crawl still clears chunks normally.
      const storedHasContent =
        current !== undefined &&
        page.isAdditionalRepresentation === true &&
        this.statements.hasDocumentsByPageId.get(current.id) !== undefined;
      if (
        storedHasContent ||
        losesToStoredRepresentation(
          current,
          page.sourceContentType,
          page.isAdditionalRepresentation,
        )
      ) {
        logger.debug(
          `Keeping stored ${current?.source_content_type} representation of ${page.url}; ignoring empty ${page.sourceContentType} version`,
        );
        this.retirePreviousPage(previousPageId, current);
        return;
      }

      this.retirePreviousPage(previousPageId, current);

      this.statements.insertPage.run(
        versionId,
        page.url,
        page.title || "",
        page.etag,
        page.lastModified,
        page.sourceContentType,
        page.contentType,
        depth,
        page.contentUrl ?? null,
      );

      // Clear any chunks the page had before it became empty. Without this the
      // old content keeps matching searches while the row carries the new
      // validator, so the next refresh answers 304 and it never self-corrects.
      //
      // `current` is reused when it exists: `insertPage` upserts, so the row
      // keeps its id. Only a page that did not exist before needs looking up.
      const stored =
        current ??
        (this.statements.getPageId.get(versionId, page.url) as PageIdRow | undefined);
      if (stored) {
        this.statements.deleteDocumentsByPageId.run(stored.id);
      }
    })();
  }

  /**
   * Stores documents with library and version metadata, generating embeddings
   * for vector similarity search. Uses the new pages table to normalize page-level
   * metadata and avoid duplication across document chunks.
   */
  async addDocuments(
    library: string,
    version: string,
    depth: number,
    result: ScrapeResult,
    previousPageId?: number,
  ): Promise<void> {
    try {
      if (result.chunks.length === 0) {
        return;
      }

      // Resolve library and version IDs (creates them if they don't exist)
      const versionId = await this.resolveVersionId(library, version);
      await this.addDocumentsToVersion(versionId, depth, result, previousPageId);
    } catch (error) {
      if (error instanceof StoreError) {
        throw error;
      }
      throw new ConnectionError("Failed to add documents to store", error);
    }
  }

  /**
   * Stores documents under a version the caller has already resolved,
   * generating embeddings for vector similarity search.
   *
   * Addressing by version id keeps a claimed job's write on the version it
   * claimed: resolving by name instead would recreate the library under its
   * old name when a rename landed after the claim.
   *
   * @param versionId ID of the version the documents belong to.
   * @param depth Crawl depth the page was found at.
   * @param result The scrape result to store.
   * @param previousPageId Page a refresh read this content from, retired when
   *   the write lands under a different row.
   */
  async addDocumentsByVersionId(
    versionId: number,
    depth: number,
    result: ScrapeResult,
    previousPageId?: number,
  ): Promise<void> {
    try {
      await this.addDocumentsToVersion(versionId, depth, result, previousPageId);
    } catch (error) {
      if (error instanceof StoreError) {
        throw error;
      }
      throw new ConnectionError("Failed to add documents to store", error);
    }
  }

  /**
   * Writes one page of documents under a resolved version: retires the row a
   * refresh read the page from, replaces the page's chunks, and stores new
   * embeddings when vector search is enabled.
   *
   * @param versionId ID of the version the documents belong to.
   * @param depth Crawl depth the page was found at.
   * @param result The scrape result to store.
   * @param previousPageId Page a refresh read this content from, if any.
   */
  private async addDocumentsToVersion(
    versionId: number,
    depth: number,
    result: ScrapeResult,
    previousPageId?: number,
  ): Promise<void> {
    const { title, url, chunks } = result;
    if (chunks.length === 0) {
      return;
    }
    const existingPage = this.statements.getPageId.get(versionId, url) as
      | PageIdRow
      | undefined;

    // Checked here as an optimisation only — a write that is going to be
    // dropped should not first pay for a billed embedding round-trip. The
    // authoritative check is repeated inside the write transaction below,
    // because this snapshot is taken before the embedding await and a
    // concurrent write for the same identity can land in between.
    //
    // Taken only when this write has no previous row to retire. Retiring has
    // to happen inside that transaction, so returning early with one pending
    // would strand it: the losing write is the only thing that knows the old
    // spelling folded into this identity, and the row would stay searchable
    // and lose again on every later refresh.
    if (
      previousPageId === undefined &&
      losesToStoredRepresentation(
        existingPage,
        result.sourceContentType,
        result.isAdditionalRepresentation,
      )
    ) {
      logger.debug(
        `Keeping stored ${existingPage?.source_content_type} representation of ${url}; ignoring ${result.sourceContentType} version`,
      );
      return;
    }

    // Generate embeddings in batch only if vector search is enabled. A chunk without text,
    // such as the anchor the code splitter opens a nested declaration with, has nothing to
    // embed and gets no vector.
    const embeddable = chunks.filter((chunk) => chunk.content.length > 0);
    const paddedEmbeddings = this.vectorIndex.isEnabled
      ? await this.vectorIndex.embedPageChunks(
          url,
          title,
          embeddable,
          this.getStoredEmbeddings(versionId, url),
        )
      : [];

    // Insert documents in a transaction
    const transaction = this.db.transaction((): boolean => {
      // Re-read inside the transaction. The snapshot above predates the
      // embedding await, so when both representations of one identity are
      // processed concurrently each can observe no row, and both would insert
      // — leaving two chunk sets under one page. Reading and writing in the
      // same synchronous transaction closes that window.
      const current = this.statements.getPageId.get(versionId, url) as
        | PageIdRow
        | undefined;

      if (
        losesToStoredRepresentation(
          current,
          result.sourceContentType,
          result.isAdditionalRepresentation,
        )
      ) {
        logger.debug(
          `Keeping stored ${current?.source_content_type} representation of ${url}; ignoring ${result.sourceContentType} version`,
        );
        // The row this write came from is still retired below: this crawl has
        // decided that URL folds into `url`, so leaving it would keep a second
        // copy of the page under its old spelling.
        this.retirePreviousPage(previousPageId, current);
        return false;
      }

      this.retirePreviousPage(previousPageId, current);

      if (current) {
        const deleted = this.statements.deleteDocumentsByPageId.run(current.id);
        if (deleted.changes > 0) {
          logger.debug(`Deleted ${deleted.changes} existing documents for URL: ${url}`);
        }
      }

      // Extract content type from metadata if available
      const sourceContentType = result.sourceContentType || result.contentType || null;
      const contentType = result.contentType || result.sourceContentType || null;

      // Extract etag from document metadata if available
      const etag = result.etag || null;

      // Extract lastModified from document metadata if available
      const lastModified = result.lastModified || null;

      // Insert or update page record
      this.statements.insertPage.run(
        versionId,
        url,
        title || "",
        etag,
        lastModified,
        sourceContentType,
        contentType,
        depth,
        // NULL means "retrieved from its own URL"; the strategy reports this
        // only when the two genuinely differ.
        result.contentUrl ?? null,
      );

      // Query for the page ID since we can't use RETURNING
      const insertedPage = this.statements.getPageId.get(versionId, url) as
        | PageIdRow
        | undefined;
      if (!insertedPage) {
        throw new StoreError(`Failed to get page ID for URL: ${url}`);
      }
      const pageId = insertedPage.id;

      // Then insert document chunks linked to their pages
      let embeddingIndex = 0;
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];

        // Insert document chunk
        const result = this.statements.insertDocument.run(
          pageId,
          chunk.content,
          JSON.stringify({
            types: chunk.types,
            level: chunk.section.level,
            path: chunk.section.path,
          } satisfies DbChunkMetadata),
          i, // sort_order within this page
        );
        const rowId = result.lastInsertRowid;

        // Insert into vector table only if vector search is enabled
        if (
          this.vectorIndex.isEnabled &&
          paddedEmbeddings.length > 0 &&
          chunk.content.length > 0
        ) {
          this.statements.insertEmbedding.run(
            Buffer.from(new Float32Array(paddedEmbeddings[embeddingIndex++]).buffer),
            BigInt(rowId),
          );
        }
      }
      return true;
    });

    transaction();
  }

  /**
   * Reads the vectors a page holds, so writing the page again can keep those
   * whose text is the same. Confirming a model change clears every vector, so
   * none of the previous model is found here.
   *
   * @param versionId ID of the version the page belongs to.
   * @param url URL the page is stored under.
   * @returns Vectors by the text they were requested for, empty for a new page.
   */
  private getStoredEmbeddings(versionId: number, url: string): Map<string, number[]> {
    const rows = this.statements.getPageEmbeddings.all(
      versionId,
      url,
      this.vectorIndex.dimension * Float32Array.BYTES_PER_ELEMENT,
    ) as PageEmbeddingRow[];
    return new Map(
      rows.map(({ title, content, metadata, embedding }) => {
        const { path } = JSON.parse(metadata) as DbChunkMetadata;
        // Copied, because a Buffer can start at an offset Float32Array does not accept
        const vector = new Float32Array(new Uint8Array(embedding).buffer);
        return [buildEmbeddingInput(url, title ?? "", path, content), Array.from(vector)];
      }),
    );
  }

  /**
   * Removes documents and pages matching specified library and version.
   * This consolidated method deletes both documents and their associated pages.
   * @returns Number of documents deleted
   */
  async deletePages(library: string, version: string): Promise<number> {
    try {
      return this.deleteVersionContent(
        normalizeLibraryName(library),
        normalizeVersionLabel(version),
      );
    } catch (error) {
      throw new ConnectionError("Failed to delete documents", error);
    }
  }

  /**
   * Deletes a version's documents, then its pages (documents reference pages).
   * Synchronous so it can run inside a caller's transaction.
   * @returns The number of documents deleted.
   */
  private deleteVersionContent(libraryKey: string, version: string): number {
    const { changes } = this.statements.deleteDocuments.run(libraryKey, version);
    this.statements.deletePages.run(libraryKey, version);
    return changes;
  }

  /**
   * Removes documents and pages belonging to a version the caller has
   * already resolved, and with them the `clearPending` mark of its options.
   *
   * Addressing by version id keeps a claimed job's clear on the version it
   * claimed: resolving by name instead would silently delete nothing when a
   * rename landed after the claim.
   *
   * @param versionId ID of the version whose content is removed.
   * @returns Number of documents deleted.
   */
  async deletePagesByVersionId(versionId: number): Promise<number> {
    try {
      return this.db.transaction(() => {
        this.statements.unsetClearPending.run(versionId);
        return this.deleteVersionContentById(versionId);
      })();
    } catch (error) {
      throw new ConnectionError("Failed to delete documents", error);
    }
  }

  /**
   * Deletes a version's documents by ID, then its pages (documents reference
   * pages). Synchronous so it can run inside a caller's transaction.
   * @returns The number of documents deleted.
   */
  private deleteVersionContentById(versionId: number): number {
    const { changes } = this.statements.deleteDocumentsByVersionId.run(versionId);
    this.statements.deletePagesByVersionId.run(versionId);
    return changes;
  }

  /**
   * Deletes a page and all its associated document chunks.
   * Performs manual deletion in the correct order to satisfy foreign key constraints:
   * 1. Delete document chunks (page_id references pages.id)
   * 2. Delete page record
   *
   * This method is used during refresh operations when a page returns 404 Not Found.
   */
  async deletePage(pageId: number): Promise<void> {
    try {
      // Delete documents first (due to foreign key constraint)
      const docResult = this.statements.deleteDocumentsByPageId.run(pageId);
      logger.debug(`Deleted ${docResult.changes} document(s) for page ID ${pageId}`);

      // Then delete the page record
      const pageResult = this.statements.deletePage.run(pageId);
      if (pageResult.changes > 0) {
        logger.debug(`Deleted page record for page ID ${pageId}`);
      }
    } catch (error) {
      throw new ConnectionError(`Failed to delete page ${pageId}`, error);
    }
  }

  /**
   * Retrieves all pages for a specific version ID with their metadata.
   * Used for refresh operations to get existing pages with their ETags and depths.
   * @returns Array of page records
   */
  async getPagesByVersionId(versionId: number): Promise<DbPage[]> {
    try {
      const result = this.statements.getPagesByVersionId.all(versionId) as DbPage[];
      return result;
    } catch (error) {
      throw new ConnectionError("Failed to get pages by version ID", error);
    }
  }

  /**
   * Counts the searchable chunks a version holds, from the per-page counts.
   *
   * @param versionId The version's row id.
   * @returns The number of chunks stored for the version.
   */
  async countChunksByVersionId(versionId: number): Promise<number> {
    try {
      const row = this.db
        .prepare(
          "SELECT COALESCE(SUM(chunk_count), 0) AS chunks FROM pages WHERE version_id = ?",
        )
        .get(versionId) as { chunks: number };
      return row.chunks;
    } catch (error) {
      throw new ConnectionError("Failed to count chunks by version ID", error);
    }
  }

  /**
   * Finds pages whose URL or content URL equals one of the candidates.
   *
   * @param library Library name.
   * @param version Version label.
   * @param candidates URLs to match exactly.
   * @returns Page URLs, pages matched by `url` before pages matched by `content_url`.
   */
  async findPageUrls(
    library: string,
    version: string,
    candidates: string[],
  ): Promise<string[]> {
    if (candidates.length === 0) return [];
    try {
      const placeholders = candidates.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT p.url FROM pages p
           JOIN versions v ON p.version_id = v.id
           JOIN libraries l ON v.library_id = l.id
           WHERE l.name = ? AND COALESCE(v.name, '') = ?
             AND (p.url IN (${placeholders}) OR p.content_url IN (${placeholders}))
           ORDER BY p.url IN (${placeholders}) DESC, p.id ASC`,
        )
        .all(
          normalizeLibraryName(library),
          normalizeVersionLabel(version),
          ...candidates,
          ...candidates,
          ...candidates,
        ) as Array<{ url: string }>;
      return rows.map((row) => row.url);
    } catch (error) {
      throw new ConnectionError("Failed to find pages by URL", error);
    }
  }

  /**
   * Finds pages whose URL, ignoring trailing slashes, ends with one of the suffixes.
   *
   * @param library Library name.
   * @param version Version label.
   * @param suffixes URL endings, matched literally.
   * @param limit Maximum number of URLs to return.
   * @returns Matching page URLs, shortest first.
   */
  async findPageUrlsBySuffix(
    library: string,
    version: string,
    suffixes: string[],
    limit: number,
  ): Promise<string[]> {
    if (suffixes.length === 0) return [];
    try {
      const conditions = suffixes
        .map(() => "rtrim(p.url, '/') LIKE '%' || ? ESCAPE '\\'")
        .join(" OR ");
      const rows = this.db
        .prepare(
          `SELECT p.url FROM pages p
           JOIN versions v ON p.version_id = v.id
           JOIN libraries l ON v.library_id = l.id
           WHERE l.name = ? AND COALESCE(v.name, '') = ? AND (${conditions})
           ORDER BY LENGTH(p.url) ASC, p.id ASC
           LIMIT ?`,
        )
        .all(
          normalizeLibraryName(library),
          normalizeVersionLabel(version),
          ...suffixes.map((suffix) => escapeLikePattern(suffix)),
          limit,
        ) as Array<{ url: string }>;
      return rows.map((row) => row.url);
    } catch (error) {
      throw new ConnectionError("Failed to find pages by URL suffix", error);
    }
  }

  /**
   * Lists the pages of a library version, ordered by crawl depth and then URL.
   *
   * @param library Library name.
   * @param version Version label.
   * @param options `contains` keeps only URLs containing the text; `limit` and `offset` paginate.
   * @returns The requested pages and the total number of matching pages.
   */
  async listPages(
    library: string,
    version: string,
    options: { contains?: string; limit?: number; offset?: number },
  ): Promise<{ total: number; pages: PageListItem[] }> {
    try {
      const filter = options.contains ? "AND p.url LIKE '%' || ? || '%' ESCAPE '\\'" : "";
      const params: unknown[] = [
        normalizeLibraryName(library),
        normalizeVersionLabel(version),
        ...(options.contains ? [escapeLikePattern(options.contains)] : []),
      ];
      const from = `FROM pages p
        JOIN versions v ON p.version_id = v.id
        JOIN libraries l ON v.library_id = l.id
        WHERE l.name = ? AND COALESCE(v.name, '') = ? ${filter}`;

      const { total } = this.db
        .prepare(`SELECT COUNT(*) AS total ${from}`)
        .get(...params) as { total: number };
      const pages = this.db
        .prepare(
          `SELECT p.url, p.title, p.depth ${from}
           ORDER BY p.depth ASC NULLS LAST, p.url ASC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, options.limit ?? -1, options.offset ?? 0) as PageListItem[];
      return { total, pages };
    } catch (error) {
      throw new ConnectionError("Failed to list pages", error);
    }
  }

  /**
   * Completely removes a library version and all associated documents.
   * Optionally removes the library if no other versions remain.
   * @param library Library name
   * @param version Version string (empty string for unversioned)
   * @param removeLibraryIfEmpty Whether to remove the library if no versions remain
   * @returns Object with counts of deleted documents, version deletion status, and library deletion status
   */
  async removeVersion(
    library: string,
    version: string,
    removeLibraryIfEmpty = true,
  ): Promise<{
    documentsDeleted: number;
    versionDeleted: boolean;
    libraryDeleted: boolean;
  }> {
    try {
      const normalizedLibrary = normalizeLibraryName(library);
      const normalizedVersion = normalizeVersionLabel(version);

      // One transaction for every delete, so a failure part-way through cannot
      // leave a library without versions, or a version without its pages.
      const remove = this.db.transaction(() => {
        const versionResult = this.statements.getVersionId.get(
          normalizedLibrary,
          normalizedVersion,
        ) as { id: number; library_id: number } | undefined;

        if (!versionResult) {
          // Version doesn't exist, return zero counts
          return { documentsDeleted: 0, versionDeleted: false, libraryDeleted: false };
        }

        const { id: versionId, library_id: libraryId } = versionResult;

        // Delete in order to respect foreign key constraints:
        // 1. documents (page_id → pages.id)
        // 2. pages (version_id → versions.id)
        // 3. versions (library_id → libraries.id)
        // 4. libraries (if empty)
        const documentsDeleted = this.deleteVersionContent(
          normalizedLibrary,
          normalizedVersion,
        );

        const versionDeleted =
          this.statements.deleteVersionById.run(versionId).changes > 0;

        let libraryDeleted = false;
        if (removeLibraryIfEmpty && versionDeleted) {
          const countResult = this.statements.countVersionsByLibraryId.get(libraryId) as
            | { count: number }
            | undefined;
          if ((countResult?.count ?? 0) === 0) {
            libraryDeleted = this.statements.deleteLibraryById.run(libraryId).changes > 0;
          }
        }

        return { documentsDeleted, versionDeleted, libraryDeleted };
      });
      return remove.immediate();
    } catch (error) {
      throw new ConnectionError("Failed to remove version", error);
    }
  }

  /**
   * Retrieves a document by its ID.
   * @param id The ID of the document.
   * @returns The document, or null if not found.
   */
  async getById(id: string): Promise<DbPageChunk | null> {
    try {
      const row = this.statements.getById.get(BigInt(id)) as DbQueryResult<DbPageChunk>;
      if (!row) {
        return null;
      }

      return parseMetadata(row);
    } catch (error) {
      throw new ConnectionError(`Failed to get document by ID ${id}`, error);
    }
  }

  /**
   * Finds documents matching a text query using hybrid search when vector search is enabled,
   * or falls back to full-text search only when vector search is disabled.
   * Uses Reciprocal Rank Fusion for hybrid search or simple FTS ranking for fallback mode.
   */
  async findByContent(
    library: string,
    version: string,
    query: string,
    limit: number,
  ): Promise<(DbPageChunk & DbChunkRank)[]> {
    try {
      if (!query || typeof query !== "string" || query.trim().length === 0) {
        return [];
      }

      const normalizedVersion = normalizeVersionLabel(version);
      const versionRow = this.statements.getVersionId.get(
        normalizeLibraryName(library),
        normalizedVersion,
      ) as { id: number; library_id: number } | undefined;

      if (!versionRow) {
        return [];
      }

      return await searchVersionContent(this.db, {
        libraryId: versionRow.library_id,
        versionId: versionRow.id,
        query,
        limit,
        searchConfig: this.searchConfig,
        embedQuery: this.vectorIndex.isEnabled
          ? (q) => this.vectorIndex.embedQuery(q)
          : undefined,
      });
    } catch (error) {
      throw new ConnectionError(
        `Failed to find documents by content with query "${query}"`,
        error,
      );
    }
  }

  /**
   * Finds the child chunks of a chunk: the chunks on the same page, after it in
   * document order, whose path extends its path by exactly one element.
   *
   * @param library Library name.
   * @param version Version label.
   * @param id ID of the parent chunk.
   * @param limit Maximum number of children to return.
   * @returns The children in document order, or an empty array if the parent does not exist.
   */
  async findChildChunks(
    library: string,
    version: string,
    id: string,
    limit: number,
  ): Promise<DbPageChunk[]> {
    try {
      const parent = await this.getById(id);
      if (!parent) {
        return [];
      }

      const parentPath = parent.metadata.path ?? [];
      const normalizedVersion = normalizeVersionLabel(version);

      const result = this.statements.getChildChunks.all(
        normalizeLibraryName(library),
        normalizedVersion,
        parent.url,
        parentPath.length + 1,
        JSON.stringify(parentPath),
        BigInt(id),
        limit,
      ) as Array<DbPageChunk>;

      return parseMetadataArray(result);
    } catch (error) {
      throw new ConnectionError(`Failed to find child chunks for ID ${id}`, error);
    }
  }

  /**
   * Finds preceding sibling chunks of a given document.
   */
  async findPrecedingSiblingChunks(
    library: string,
    version: string,
    id: string,
    limit: number,
  ): Promise<DbPageChunk[]> {
    try {
      const reference = await this.getById(id);
      if (!reference) {
        return [];
      }

      const normalizedVersion = normalizeVersionLabel(version);

      const result = this.statements.getPrecedingSiblings.all(
        normalizeLibraryName(library),
        normalizedVersion,
        reference.url,
        BigInt(id),
        JSON.stringify(reference.metadata.path),
        limit,
      ) as Array<DbPageChunk>;

      return parseMetadataArray(result).reverse();
    } catch (error) {
      throw new ConnectionError(
        `Failed to find preceding sibling chunks for ID ${id}`,
        error,
      );
    }
  }

  /**
   * Finds subsequent sibling chunks of a given document.
   */
  async findSubsequentSiblingChunks(
    library: string,
    version: string,
    id: string,
    limit: number,
  ): Promise<DbPageChunk[]> {
    try {
      const reference = await this.getById(id);
      if (!reference) {
        return [];
      }

      const normalizedVersion = normalizeVersionLabel(version);

      const result = this.statements.getSubsequentSiblings.all(
        normalizeLibraryName(library),
        normalizedVersion,
        reference.url,
        BigInt(id),
        JSON.stringify(reference.metadata.path),
        limit,
      ) as Array<DbPageChunk>;

      return parseMetadataArray(result);
    } catch (error) {
      throw new ConnectionError(
        `Failed to find subsequent sibling chunks for ID ${id}`,
        error,
      );
    }
  }

  /**
   * Finds the parent chunk of a given document.
   * Returns null if no parent is found or if there's a database error.
   * Database errors are logged but not thrown to maintain consistent behavior.
   */
  async findParentChunk(
    library: string,
    version: string,
    id: string,
  ): Promise<DbPageChunk | null> {
    try {
      const child = await this.getById(id);
      if (!child) {
        return null;
      }

      const path = child.metadata.path ?? [];
      const parentPath = path.slice(0, -1);

      if (parentPath.length === 0) {
        return null;
      }

      const normalizedVersion = normalizeVersionLabel(version);
      const result = this.statements.getParentChunk.get(
        normalizeLibraryName(library),
        normalizedVersion,
        child.url,
        JSON.stringify(parentPath),
        BigInt(id),
      ) as DbQueryResult<DbPageChunk>;

      if (!result) {
        return null;
      }

      return parseMetadata(result);
    } catch (error) {
      logger.warn(`Failed to find parent chunk for ID ${id}: ${error}`);
      return null;
    }
  }

  /**
   * Fetches multiple documents by their IDs in a single call.
   * Returns an array of DbPageChunk objects, sorted by their sort_order.
   */
  async findChunksByIds(
    library: string,
    version: string,
    ids: string[],
  ): Promise<DbPageChunk[]> {
    if (!ids.length) return [];
    try {
      const normalizedVersion = normalizeVersionLabel(version);
      // Use parameterized query for variable number of IDs
      const placeholders = ids.map(() => "?").join(",");
      const stmt = this.db.prepare(
        `SELECT d.id, d.page_id, d.content, json(d.metadata) as metadata, d.sort_order, d.created_at, p.url, p.title, p.source_content_type, p.content_type, p.content_url FROM documents d
         JOIN pages p ON d.page_id = p.id
         JOIN versions v ON p.version_id = v.id
         JOIN libraries l ON v.library_id = l.id
         WHERE l.name = ? 
           AND COALESCE(v.name, '') = COALESCE(?, '')
           AND d.id IN (${placeholders}) 
         ORDER BY d.sort_order`,
      );
      const rows = stmt.all(
        normalizeLibraryName(library),
        normalizedVersion,
        ...ids,
      ) as DbPageChunk[];
      return parseMetadataArray(rows);
    } catch (error) {
      throw new ConnectionError("Failed to fetch documents by IDs", error);
    }
  }

  /**
   * Fetches all document chunks for a specific URL within a library and version.
   * Returns DbPageChunk objects sorted by their sort_order for proper reassembly.
   */
  async findChunksByUrl(
    library: string,
    version: string,
    url: string,
  ): Promise<DbPageChunk[]> {
    try {
      const normalizedVersion = normalizeVersionLabel(version);
      const stmt = this.db.prepare(
        `SELECT d.id, d.page_id, d.content, json(d.metadata) as metadata, d.sort_order, d.created_at, p.url, p.title, p.source_content_type, p.content_type, p.content_url FROM documents d
         JOIN pages p ON d.page_id = p.id
         JOIN versions v ON p.version_id = v.id
         JOIN libraries l ON v.library_id = l.id
         WHERE l.name = ? 
           AND COALESCE(v.name, '') = COALESCE(?, '')
           AND p.url = ?
         ORDER BY d.sort_order`,
      );
      const rows = stmt.all(
        normalizeLibraryName(library),
        normalizedVersion,
        url,
      ) as DbPageChunk[];
      return parseMetadataArray(rows);
    } catch (error) {
      throw new ConnectionError(`Failed to fetch documents by URL ${url}`, error);
    }
  }

  /**
   * Lists stored chunks for a library version with pagination and an optional
   * case-insensitive content filter. Powers the admin dashboard's chunk explorer.
   */
  async listVersionChunks(
    library: string,
    version: string,
    options: ListVersionChunksOptions,
  ): Promise<ListVersionChunksResult> {
    try {
      const normalizedVersion = normalizeVersionLabel(version);
      const versionRow = this.statements.getVersionId.get(
        normalizeLibraryName(library),
        normalizedVersion,
      ) as { id: number; library_id: number } | undefined;

      if (!versionRow) {
        return { chunks: [], total: 0 };
      }

      return queryVersionChunks(this.db, versionRow.id, options);
    } catch (error) {
      throw new ConnectionError("Failed to list version chunks", error);
    }
  }

  /**
   * Computes aggregate chunk/page/embedding statistics for a library version,
   * for the chunk explorer's header strip.
   */
  async getVersionStats(library: string, version: string): Promise<VersionChunkStats> {
    try {
      const normalizedVersion = normalizeVersionLabel(version);
      const versionRow = this.statements.getVersionId.get(
        normalizeLibraryName(library),
        normalizedVersion,
      ) as { id: number; library_id: number } | undefined;

      if (!versionRow) {
        return {
          pageCount: 0,
          chunkCount: 0,
          avgChunksPerPage: null,
          avgTokensPerChunk: null,
          embeddedChunkCount: 0,
        };
      }

      return queryVersionStats(this.db, versionRow.id);
    } catch (error) {
      throw new ConnectionError("Failed to get version stats", error);
    }
  }

  /**
   * Returns per-day indexing activity over the trailing `days`-day window.
   */
  async getActivityHistory(days: number): Promise<ActivityHistory> {
    try {
      return queryActivityHistory(this.db, days);
    } catch (error) {
      throw new ConnectionError("Failed to get activity history", error);
    }
  }

  /**
   * Returns a per-version content-type breakdown: pages grouped by MIME type.
   */
  async getVersionComposition(
    library: string,
    version: string,
  ): Promise<VersionComposition> {
    try {
      const versionRow = this.statements.getVersionId.get(
        normalizeLibraryName(library),
        normalizeVersionLabel(version),
      ) as { id: number } | undefined;

      if (!versionRow) return { mimeTypes: [] };

      return queryVersionComposition(this.db, versionRow.id);
    } catch (error) {
      throw new ConnectionError("Failed to get version composition", error);
    }
  }
}
