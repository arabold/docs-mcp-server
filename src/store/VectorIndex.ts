import type { Embeddings } from "@langchain/core/embeddings";
import type { Database as DatabaseType } from "better-sqlite3";
import type { Chunk } from "../splitter/types";
import { type AppConfig, isVectorDimensionExplicit } from "../utils/config";
import { logger } from "../utils/logger";
import { EmbeddingConfig, type EmbeddingModelConfig } from "./embeddings/EmbeddingConfig";
import {
  areCredentialsAvailable,
  createEmbeddingModel,
  ModelConfigurationError,
} from "./embeddings/EmbeddingFactory";
import { embeddingIdentity } from "./embeddings/EmbeddingRequestOptions";
import { FixedDimensionEmbeddings } from "./embeddings/FixedDimensionEmbeddings";
import { RateLimitedEmbeddings } from "./embeddings/RateLimitedEmbeddings";
import {
  DimensionError,
  EmbeddingError,
  EmbeddingModelChangedError,
  StoreError,
} from "./errors";

/**
 * The shortest beginning of a text worth halving again when the provider keeps
 * rejecting it as too large. A provider that still refuses this little has a
 * limit far below any chunk size, which is a configuration fault to report
 * rather than retry.
 */
const MIN_TRUNCATED_EMBEDDING_CHARS = 256;

/**
 * How many recent query embeddings {@link VectorIndex.embedQuery} keeps. Searches
 * that run at the same time push each other out of a smaller cache and embed the
 * same query again; 20 covers the queries of a busy server at a few vectors each.
 */
export const QUERY_EMBEDDING_CACHE_SIZE = 20;

/**
 * Builds the text a chunk is embedded from: a header naming the page and the
 * section, followed by the chunk's content.
 *
 * Stored chunks are matched against new ones by this text, to decide which
 * vectors a page keeps when it is written again. The store does not record the
 * format, so vectors stored under another one pass for current ones unless a
 * change to the format invalidates them.
 *
 * @param url - Page URL.
 * @param title - Page title.
 * @param path - Section path of the chunk.
 * @param content - Chunk text.
 * @returns The text to request an embedding for.
 */
export function buildEmbeddingInput(
  url: string,
  title: string,
  path: string[] | undefined,
  content: string,
): string {
  return `<title>${title}</title>\n<url>${url}</url>\n<path>${(path || []).join(" / ")}</path>\n${content}`;
}

interface EmbeddingBatchContext {
  url: string;
  batchIndex: number;
  batchTextCount: number;
  batchChars: number;
  totalChunks: number;
}

/**
 * Manages embedding model initialization, dimension detection, model-change
 * safety, the `documents_vec` virtual table schema, and batched embedding
 * generation with retry and truncation fallback.
 *
 * Metadata and schema operations use inline `db.prepare()` calls so they can
 * run before `DocumentStore` prepares statements that reference `documents_vec`.
 */
export class VectorIndex {
  private readonly db: DatabaseType;
  private readonly config: AppConfig;
  private readonly embeddingConfig: EmbeddingModelConfig | null;
  private readonly splitterMaxChunkSize: number;
  private readonly embeddingBatchSize: number;
  private readonly embeddingBatchChars: number;
  private readonly embeddingInitTimeoutMs: number;
  private readonly readOnly: boolean;

  private embeddings: Embeddings | null = null;
  private dbDimension: number;
  private modelDimension: number | null = null;
  private vectorSearchEnabled = false;
  /**
   * The most recent query embeddings by query text, oldest first, so a search over
   * several libraries, or several searches at once, embed each query once. Holds
   * at most {@link QUERY_EMBEDDING_CACHE_SIZE} entries.
   */
  private readonly queryCache = new Map<
    string,
    { embeddings: Embeddings; vector: Promise<number[]> }
  >();

  /**
   * Creates a vector-index manager bound to an open SQLite database.
   *
   * @param db - Open better-sqlite3 database handle.
   * @param appConfig - Resolved application configuration.
   * @param options.readOnly - Leave the database unchanged: skip the metadata
   *   write and refuse to start instead of rebuilding `documents_vec`.
   */
  constructor(
    db: DatabaseType,
    appConfig: AppConfig,
    options: { readOnly?: boolean } = {},
  ) {
    this.db = db;
    this.config = appConfig;
    this.readOnly = options.readOnly ?? false;
    this.dbDimension = appConfig.embeddings.vectorDimension;
    this.splitterMaxChunkSize = appConfig.splitter.maxChunkSize;
    this.embeddingBatchSize = appConfig.embeddings.batchSize;
    this.embeddingBatchChars = appConfig.embeddings.batchChars;
    this.embeddingInitTimeoutMs = appConfig.embeddings.initTimeoutMs;
    this.embeddingConfig = this.resolveEmbeddingConfig(appConfig.app.embeddingModel);
  }

  /** Whether vector search and embedding generation are active. */
  get isEnabled(): boolean {
    return this.vectorSearchEnabled;
  }

  /** Active database vector dimension for `documents_vec`. */
  get dimension(): number {
    return this.dbDimension;
  }

  /** Active LangChain embedding client, or `null` when embeddings are disabled. */
  get client(): Embeddings | null {
    return this.embeddings;
  }

  /**
   * Returns the active embedding configuration if vector search is enabled,
   * or null if embeddings are disabled (no config provided or credentials unavailable).
   *
   * @returns The active embedding model config, or `null`.
   */
  getActiveEmbeddingConfig(): EmbeddingModelConfig | null {
    if (!this.vectorSearchEnabled || !this.embeddingConfig) {
      return null;
    }
    return this.embeddingConfig;
  }

  private resolveEmbeddingConfig(modelSpec: string): EmbeddingModelConfig | null {
    if (!modelSpec) {
      logger.debug("No embedding model specified. Embeddings are disabled.");
      return null;
    }

    try {
      logger.debug(`Resolving embedding configuration for model: ${modelSpec}`);
      return EmbeddingConfig.parseEmbeddingConfig(modelSpec);
    } catch (error) {
      logger.debug(`Failed to resolve embedding configuration: ${error}`);
      return null;
    }
  }

  /**
   * Pads a vector to the fixed database dimension by appending zeros.
   * Throws an error if the input vector is longer than the database dimension.
   *
   * @param vector - Raw embedding vector from the provider.
   * @returns Vector padded to `dimension` elements.
   */
  padVector(vector: number[]): number[] {
    if (vector.length > this.dbDimension) {
      throw new Error(
        `Vector dimension ${vector.length} exceeds database dimension ${this.dbDimension}`,
      );
    }
    if (vector.length === this.dbDimension) {
      return vector;
    }
    return [...vector, ...new Array(this.dbDimension - vector.length).fill(0)];
  }

  /**
   * Reads the stored embedding model and dimension from the metadata table.
   * Returns null for each value that doesn't exist (e.g., first run or pre-metadata database).
   *
   * @returns Stored embedding model spec and dimension string.
   */
  getMetadata(): { model: string | null; dimension: string | null } {
    const modelRow = this.db
      .prepare<[string]>("SELECT value FROM metadata WHERE key = ?")
      .get("embedding_model") as { value: string } | undefined;
    const dimensionRow = this.db
      .prepare<[string]>("SELECT value FROM metadata WHERE key = ?")
      .get("embedding_dimension") as { value: string } | undefined;
    return {
      model: modelRow?.value ?? null,
      dimension: dimensionRow?.value ?? null,
    };
  }

  /**
   * Persists the active embedding model and dimension to the metadata table.
   * Uses upsert (`INSERT ... ON CONFLICT DO UPDATE`) so it works for both
   * first-run and subsequent updates.
   *
   * @param model - Embedding model spec (e.g. `openai:text-embedding-3-small`).
   * @param dimension - Database vector dimension.
   */
  setMetadata(model: string, dimension: number): void {
    const stmt = this.db.prepare<[string, string]>(
      "INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    const persist = this.db.transaction(() => {
      stmt.run("embedding_model", model);
      stmt.run("embedding_dimension", String(dimension));
    });
    persist();
  }

  /**
   * The identity of the vectors the configured model produces: its
   * specification, plus the request options (`embeddings.documentRequestParams`)
   * that differ from their defaults, since they change the vectors of the same
   * model. This is what the metadata table stores and what a start compares with it.
   *
   * @returns The identity, or null when no embedding model is configured.
   */
  currentIdentity(): string | null {
    return this.embeddingConfig
      ? embeddingIdentity(this.embeddingConfig.modelSpec, this.config.embeddings)
      : null;
  }

  private getStoredDimensionForCurrentModel(): number | null {
    const config = this.embeddingConfig;
    if (!config) {
      return null;
    }

    const stored = this.getMetadata();
    if (stored.model !== this.currentIdentity() || stored.dimension === null) {
      return null;
    }

    const dimension = Number(stored.dimension);
    return Number.isInteger(dimension) && dimension >= 1 ? dimension : null;
  }

  /**
   * Compares the configured embedding model and dimension against stored metadata.
   * Throws {@link EmbeddingModelChangedError} if either has changed since the last run.
   *
   * Skipped when:
   * - No metadata exists (first run / upgrade from pre-metadata DB → silent initialization)
   * - No embedding model is configured (FTS-only mode)
   * - Credentials are unavailable for the configured provider (falls back to FTS-only)
   */
  checkModelChange(): void {
    if (!this.embeddingConfig) {
      return;
    }

    if (!areCredentialsAvailable(this.embeddingConfig.provider)) {
      return;
    }

    const stored = this.getMetadata();

    if (stored.model === null) {
      return;
    }

    const currentModel = embeddingIdentity(
      this.embeddingConfig.modelSpec,
      this.config.embeddings,
    );
    const currentDimension = String(this.dbDimension);

    const modelChanged = stored.model !== currentModel;
    const dimensionChanged =
      stored.dimension !== null && stored.dimension !== currentDimension;

    if (modelChanged || dimensionChanged) {
      // A changed model is not probed before confirmation, so the dimension of
      // one that is neither a known model nor configured is not known yet.
      const currentDimensionKnown =
        !modelChanged ||
        this.embeddingConfig.dimensions !== null ||
        isVectorDimensionExplicit(this.config);
      throw new EmbeddingModelChangedError(
        stored.model,
        stored.dimension,
        currentModel,
        currentDimensionKnown ? currentDimension : null,
      );
    }
  }

  /**
   * Invalidates all existing embedding vectors after a confirmed model/dimension change.
   * Sets all document embeddings to NULL, drops and recreates `documents_vec` as empty,
   * and updates the metadata with the new model and dimension.
   *
   * After invalidation, FTS search continues working; vector search returns no results
   * until libraries are re-scraped.
   *
   * @param newModel - New embedding model spec.
   * @param newDimension - New vector dimension.
   */
  invalidateAllVectors(newModel: string, newDimension: number): void {
    logger.warn(
      `⚠️  Invalidating all embedding vectors due to model/dimension change.\n` +
        `   All libraries must be re-scraped to restore vector search.\n` +
        `   Full-text search remains available for all existing documents.`,
    );

    this.db.exec("UPDATE documents SET embedding = NULL");
    this.db.exec("DROP TABLE IF EXISTS documents_vec");
    this.createVectorTable(newDimension);
    this.setMetadata(newModel, newDimension);

    logger.info(
      `✅ Embedding vectors invalidated. Metadata updated to: ${newModel} (${newDimension}d)`,
    );
  }

  /**
   * Resolves the effective database and model vector dimensions before metadata
   * checks or `documents_vec` table DDL.
   *
   * @param options.ignoreStoredMetadata - Skip stored metadata lookup (used when confirming a model change).
   */
  async resolveEffectiveDimension(
    options: { ignoreStoredMetadata?: boolean } = {},
  ): Promise<void> {
    this.validateVectorDimension(this.dbDimension);

    if (this.embeddingConfig === null) {
      return;
    }

    const config = this.embeddingConfig;
    if (!areCredentialsAvailable(config.provider)) {
      return;
    }

    try {
      const storedDimension = options.ignoreStoredMetadata
        ? null
        : this.getStoredDimensionForCurrentModel();
      if (storedDimension !== null) {
        if (!isVectorDimensionExplicit(this.config)) {
          this.dbDimension = storedDimension;
        }
        this.modelDimension = this.dbDimension;
        logger.debug(
          `Vector dimension loaded from metadata: ${this.dbDimension} for ${config.provider}:${config.model}`,
        );
        return;
      }

      const stored = this.getMetadata();
      if (
        !options.ignoreStoredMetadata &&
        stored.model !== null &&
        stored.model !== this.currentIdentity()
      ) {
        if (!isVectorDimensionExplicit(this.config) && config.dimensions !== null) {
          this.validateDetectedVectorDimension(
            config.dimensions,
            "known model dimension lookup",
          );
          this.dbDimension = config.dimensions;
          this.modelDimension = config.dimensions;
        }
        return;
      }

      let nativeDimension = config.dimensions;
      let nativeDimensionSource = "known model dimension lookup";

      if (nativeDimension === null) {
        this.embeddings = this.createEmbeddingClient(this.dbDimension);
        nativeDimension = await this.detectEmbeddingDimension(this.embeddings);
        nativeDimensionSource = "embedding provider probe";
      }

      this.validateDetectedVectorDimension(nativeDimension, nativeDimensionSource);

      if (config.dimensions === null) {
        EmbeddingConfig.setKnownModelDimensions(config.model, nativeDimension);
      }

      this.modelDimension = nativeDimension;

      if (!isVectorDimensionExplicit(this.config)) {
        this.dbDimension = nativeDimension;
        logger.info(
          `📐 Vector dimension auto-resolved to ${this.dbDimension} for ${config.provider}:${config.model}`,
        );
      }
    } catch (error) {
      this.throwEmbeddingInitializationError(error, config);
    }
  }

  /**
   * Initializes the embeddings client using the configured provider.
   * When no embedding config is provided or credentials are unavailable,
   * leaves vector search disabled for FTS-only operation.
   */
  async initialize(): Promise<void> {
    if (this.embeddingConfig === null) {
      logger.debug(
        "Embedding initialization skipped (no config provided - FTS-only mode)",
      );
      return;
    }

    const config = this.embeddingConfig;

    if (!areCredentialsAvailable(config.provider)) {
      logger.warn(
        `⚠️  No credentials found for ${config.provider} embedding provider. Vector search is disabled.\n` +
          `   Only full-text search will be available. To enable vector search, please configure the required\n` +
          `   environment variables for ${config.provider} or choose a different provider.\n` +
          `   See README.md for configuration options or run with --help for more details.`,
      );
      return;
    }

    try {
      if (this.embeddings === null) {
        this.embeddings = this.createEmbeddingClient(this.dbDimension);
      }

      const modelDimension = this.modelDimension ?? this.dbDimension;

      // For models wrapped in FixedDimensionEmbeddings with truncation enabled
      // (e.g., Gemini with MRL support), the effective output dimension is capped
      // at the target dimension. Use the effective dimension for validation.
      // The factory wraps every client in the rate limiter, so look at the client inside it.
      const client =
        this.embeddings instanceof RateLimitedEmbeddings
          ? this.embeddings.wrappedClient
          : this.embeddings;
      if (client instanceof FixedDimensionEmbeddings && client.allowTruncate) {
        this.modelDimension = Math.min(modelDimension, this.dbDimension);
      } else {
        this.modelDimension = modelDimension;
      }

      if (this.modelDimension > this.dbDimension) {
        throw new DimensionError(config.modelSpec, this.modelDimension, this.dbDimension);
      }

      this.vectorSearchEnabled = true;
      logger.debug(
        `Embeddings initialized: ${config.provider}:${config.model} (${this.dbDimension}d)`,
      );

      // checkModelChange() has already compared the stored identity, so a
      // read-only index has nothing to record
      if (!this.readOnly) {
        this.setMetadata(
          embeddingIdentity(config.modelSpec, this.config.embeddings),
          this.dbDimension,
        );
      }
    } catch (error) {
      this.throwEmbeddingInitializationError(error, config);
    }
  }

  /**
   * Creates or reconciles the `documents_vec` virtual table with the resolved
   * dimension and partition-key schema (`library_id`, `version_id`).
   *
   * Idempotent: no-op when the table already matches; otherwise rebuilds in a
   * transaction while preserving compatible vectors and backfilling from
   * `documents.embedding`. A read-only index never rebuilds: it throws when
   * the table is missing, or does not match while vector search is configured.
   *
   * @throws {StoreError} In read-only mode, when the table would need a rebuild.
   */
  ensureVectorTable(): void {
    const dim = this.dbDimension;
    this.validateVectorDimension(dim);

    const existingSql = this.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents_vec';",
      )
      .get() as { sql: string } | undefined;

    if (existingSql) {
      const match = existingSql.sql.match(/embedding\s+FLOAT\s*\[\s*(\d+)\s*]/i);
      const existingDim = match ? Number(match[1]) : null;
      if (existingDim === dim && this.hasVectorPartitionKeys(existingSql.sql)) {
        return;
      }
    }

    if (this.readOnly) {
      this.assertReadableVectorTable(existingSql !== undefined);
      return;
    }

    logger.info(
      existingSql
        ? "🔄 Rebuilding vector index with partition-key schema"
        : "🔄 Creating vector index with partition-key schema",
    );
    this.rebuildVectorTable(dim, Boolean(existingSql));
  }

  /**
   * Embeds a search query string and pads it to the database vector dimension.
   * The last {@link QUERY_EMBEDDING_CACHE_SIZE} queries are remembered, and a query
   * that is already being embedded is shared, so searching several libraries for
   * the same text, or running several searches at once, costs one embedding request
   * per query. A failed request is not remembered.
   *
   * @param query - User search query.
   * @returns Padded embedding vector.
   */
  async embedQuery(query: string): Promise<number[]> {
    const embeddings = this.embeddings;
    if (!this.vectorSearchEnabled || embeddings === null) {
      throw new StoreError("Embeddings are not initialized");
    }
    let entry = this.queryCache.get(query);
    if (entry?.embeddings === embeddings) {
      // Move to the newest position.
      this.queryCache.delete(query);
      this.queryCache.set(query, entry);
    } else {
      const vector = embeddings.embedQuery(query).then((raw) => this.padVector(raw));
      const created = { embeddings, vector };
      entry = created;
      this.queryCache.delete(query);
      this.queryCache.set(query, created);
      if (this.queryCache.size > QUERY_EMBEDDING_CACHE_SIZE) {
        const oldest = this.queryCache.keys().next();
        if (!oldest.done) {
          this.queryCache.delete(oldest.value);
        }
      }
      vector.catch(() => {
        if (this.queryCache.get(query) === created) {
          this.queryCache.delete(query);
        }
      });
    }
    return [...(await entry.vector)];
  }

  /**
   * Generates padded embeddings for all chunks of one page, respecting both
   * character and item batch limits and retrying oversized batches/chunks.
   *
   * @param url - Page URL (included in chunk header and error context).
   * @param title - Page title (included in chunk header).
   * @param chunks - Chunks to embed in order.
   * @param storedEmbeddings - Padded vectors by the input they were requested for (see
   *   {@link buildEmbeddingInput}). Chunks with the same input take theirs from here
   *   and are not sent to the provider.
   * @returns Padded embedding vector for each chunk, or empty array if vector search is disabled.
   */
  async embedPageChunks(
    url: string,
    title: string,
    chunks: Chunk[],
    storedEmbeddings?: ReadonlyMap<string, number[]>,
  ): Promise<number[][]> {
    if (!this.vectorSearchEnabled || chunks.length === 0) {
      return [];
    }

    const texts = chunks.map((chunk) =>
      buildEmbeddingInput(url, title, chunk.section.path, chunk.content),
    );

    // Compare the chunk body (without the metadata header) against maxChunkSize,
    // because the splitter's size budget applies to the content body only.
    for (let i = 0; i < chunks.length; i++) {
      const bodySize = chunks[i].content.length;
      if (bodySize > this.splitterMaxChunkSize) {
        logger.warn(
          `⚠️  Chunk ${i + 1}/${chunks.length} body exceeds max size: ${bodySize} > ${this.splitterMaxChunkSize} chars (URL: ${url})`,
        );
      }
    }

    const maxBatchChars = this.embeddingBatchChars;
    const embeddings: number[][] = new Array(texts.length);

    let currentBatch: string[] = [];
    let currentBatchPositions: number[] = [];
    let currentBatchSize = 0;
    let batchCount = 0;

    const processEmbeddingBatch = async (isFinalBatch = false) => {
      batchCount++;
      const batchTexts = currentBatch;
      const batchChars = currentBatchSize;
      logger.debug(
        `Processing ${isFinalBatch ? "final " : ""}embedding batch ${batchCount}: ${batchTexts.length} texts, ${batchChars} chars`,
      );

      try {
        const batchEmbeddings = await this.embedDocumentsWithRetry(batchTexts);
        for (const [i, vector] of batchEmbeddings.entries()) {
          embeddings[currentBatchPositions[i]] = vector;
        }
      } catch (error) {
        throw this.createEmbeddingConnectionError(error, {
          url,
          batchIndex: batchCount,
          batchTextCount: batchTexts.length,
          batchChars,
          totalChunks: chunks.length,
        });
      }

      currentBatch = [];
      currentBatchPositions = [];
      currentBatchSize = 0;
    };

    for (const [position, text] of texts.entries()) {
      const stored = storedEmbeddings?.get(text);
      if (stored) {
        embeddings[position] = stored;
        continue;
      }

      const textSize = text.length;

      if (currentBatchSize + textSize > maxBatchChars && currentBatch.length > 0) {
        await processEmbeddingBatch();
      }

      currentBatch.push(text);
      currentBatchPositions.push(position);
      currentBatchSize += textSize;

      if (currentBatch.length >= this.embeddingBatchSize) {
        await processEmbeddingBatch();
      }
    }

    if (currentBatch.length > 0) {
      await processEmbeddingBatch(true);
    }

    return embeddings.map((vector) => this.padVector(vector));
  }

  private createEmbeddingClient(vectorDimension: number): Embeddings {
    const config = this.embeddingConfig;
    if (!config) {
      throw new StoreError("Cannot create embedding client without configuration");
    }

    return createEmbeddingModel(config.modelSpec, {
      requestTimeoutMs: this.config.embeddings.requestTimeoutMs,
      vectorDimension,
      config: this.config.embeddings,
    });
  }

  private async detectEmbeddingDimension(embeddings: Embeddings): Promise<number> {
    const testPromise = embeddings.embedQuery("test");
    let timeoutId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(
          new Error(
            `Embedding service connection timed out after ${this.embeddingInitTimeoutMs / 1000} seconds`,
          ),
        );
      }, this.embeddingInitTimeoutMs);
    });

    try {
      const testVector = await Promise.race([testPromise, timeoutPromise]);
      return testVector.length;
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }

  private validateVectorDimension(dim: number): void {
    if (typeof dim !== "number" || !Number.isInteger(dim) || dim < 1) {
      throw new StoreError(
        `Invalid embeddings.vectorDimension: ${dim}. Must be a positive integer.`,
      );
    }
  }

  private validateDetectedVectorDimension(dim: number, source: string): void {
    if (typeof dim !== "number" || !Number.isInteger(dim) || dim < 1) {
      throw new StoreError(
        `Invalid detected embedding dimension from ${source}: ${dim}. Must be a positive integer.`,
      );
    }
  }

  private throwEmbeddingInitializationError(
    error: unknown,
    config: EmbeddingModelConfig,
  ): never {
    if (error instanceof Error) {
      if (
        error.message.includes("does not exist") ||
        error.message.includes("MODEL_NOT_FOUND")
      ) {
        throw new ModelConfigurationError(
          `Invalid embedding model: ${config.model}\n` +
            `   The model "${config.model}" is not available or you don't have access to it.\n` +
            "   See README.md for supported models or run with --help for more details.",
        );
      }
      if (
        error.message.includes("API key") ||
        error.message.includes("401") ||
        error.message.includes("authentication")
      ) {
        throw new ModelConfigurationError(
          `Authentication failed for ${config.provider} embedding provider\n` +
            "   Please check your API key configuration.\n" +
            "   See README.md for configuration options or run with --help for more details.",
        );
      }
      if (
        error.message.includes("timed out") ||
        error.message.includes("ECONNREFUSED") ||
        error.message.includes("ENOTFOUND") ||
        error.message.includes("ETIMEDOUT") ||
        error.message.includes("ECONNRESET") ||
        error.message.includes("network") ||
        error.message.includes("fetch failed")
      ) {
        throw new ModelConfigurationError(
          `Failed to connect to ${config.provider} embedding service\n` +
            `   ${error.message}\n` +
            `   Please check that the embedding service is running and accessible.\n` +
            `   If using a local model (e.g., Ollama), ensure the service is started.`,
        );
      }
    }

    throw error;
  }

  /**
   * Decides whether a read-only index can use a `documents_vec` table that
   * does not match the resolved schema. Without vector search, queries never
   * read the vectors, so any existing table will do.
   */
  private assertReadableVectorTable(exists: boolean): void {
    const hint =
      "Start the worker or a server without read-only mode once to update it, then restart this one.";
    if (!exists) {
      throw new StoreError(`The store has no vector table (documents_vec) yet. ${hint}`);
    }
    const vectorSearchConfigured =
      this.embeddingConfig !== null &&
      areCredentialsAvailable(this.embeddingConfig.provider);
    if (vectorSearchConfigured) {
      throw new StoreError(
        `The vector table (documents_vec) does not match ${this.dbDimension} dimensions ` +
          `with partition keys, and a read-only server cannot rebuild it. ${hint}`,
      );
    }
    logger.debug(
      "Read-only index: vector search is off, so the vector table is left as it is",
    );
  }

  private hasVectorPartitionKeys(sql: string): boolean {
    return (
      this.hasVectorPartitionKeyColumn(sql, "library_id") &&
      this.hasVectorPartitionKeyColumn(sql, "version_id")
    );
  }

  private hasVectorPartitionKeyColumn(sql: string, columnName: string): boolean {
    const quotedColumnName = columnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const columnDefinition = sql.match(
      new RegExp(
        String.raw`(?:^|[(,])\s*(?:"${quotedColumnName}"|\[${quotedColumnName}\]|${quotedColumnName})\s+([^,]*)`,
        "i",
      ),
    )?.[1];

    return (
      columnDefinition !== undefined &&
      /\bINTEGER\b/i.test(columnDefinition) &&
      /\bpartition\s+key\b/i.test(columnDefinition)
    );
  }

  private createVectorTable(dimension: number): void {
    this.db.exec(`
      CREATE VIRTUAL TABLE documents_vec USING vec0(
        library_id INTEGER partition key,
        version_id INTEGER partition key,
        embedding FLOAT[${dimension}]
      );
    `);
  }

  private backfillVectorTable(dimension: number): void {
    this.db
      .prepare<[number]>(`
        INSERT OR REPLACE INTO documents_vec (rowid, library_id, version_id, embedding)
        SELECT
          d.id,
          v.library_id,
          v.id,
          d.embedding
        FROM documents d
        JOIN pages p ON d.page_id = p.id
        JOIN versions v ON p.version_id = v.id
        WHERE d.embedding IS NOT NULL
          AND vec_length(d.embedding) = ?
          AND NOT EXISTS (
            SELECT 1 FROM documents_vec existing WHERE existing.rowid = d.id
          )
      `)
      .run(dimension);
  }

  private rebuildVectorTable(dimension: number, preserveExisting: boolean): void {
    const transaction = this.db.transaction(() => {
      this.db.exec("DROP TABLE IF EXISTS _documents_vec_migration");

      if (preserveExisting) {
        this.db
          .prepare<[number]>(`
            CREATE TABLE _documents_vec_migration AS
            SELECT
              d.id AS rowid,
              v.library_id,
              v.id AS version_id,
              dv.embedding
            FROM documents_vec dv
            JOIN documents d ON dv.rowid = d.id
            JOIN pages p ON d.page_id = p.id
            JOIN versions v ON p.version_id = v.id
            WHERE vec_length(dv.embedding) = ?
          `)
          .run(dimension);
        this.db.exec("DROP TABLE documents_vec");
      } else {
        this.db.exec(`
          CREATE TABLE _documents_vec_migration(
            rowid INTEGER PRIMARY KEY,
            library_id INTEGER NOT NULL,
            version_id INTEGER NOT NULL,
            embedding BLOB NOT NULL
          )
        `);
      }

      this.createVectorTable(dimension);

      this.db.exec(`
        INSERT OR REPLACE INTO documents_vec (rowid, library_id, version_id, embedding)
        SELECT rowid, library_id, version_id, embedding
        FROM _documents_vec_migration
      `);
      this.backfillVectorTable(dimension);
      this.db.exec("DROP TABLE _documents_vec_migration");
    });

    transaction();
  }

  private isInputSizeError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;

    const message = error.message.toLowerCase();
    return (
      message.includes("maximum context length") ||
      message.includes("too long") ||
      message.includes("token limit") ||
      message.includes("input is too large") ||
      message.includes("exceeds") ||
      message.includes("expected maxlength") || // Bedrock: "expected maxLength: N, actual: M"
      (message.includes("max") && message.includes("token"))
    );
  }

  private getEmbeddingErrorHint(error: unknown): string | null {
    if (this.isInputSizeError(error)) {
      return "The embedding input appears to exceed provider or model limits. Check model context size and reduce embedding batch size if needed.";
    }

    if (error instanceof Error) {
      const message = error.message.toLowerCase();
      if (message.includes("rate limit") || message.includes("429")) {
        return "The embedding provider appears to be rate limiting requests. Reduce concurrency or retry after the provider quota resets.";
      }
      if (
        message.includes("timed out") ||
        message.includes("econnrefused") ||
        message.includes("enotfound") ||
        message.includes("etimedout") ||
        message.includes("econnreset") ||
        message.includes("network") ||
        message.includes("fetch failed")
      ) {
        return "The embedding service appears unreachable. Check that the provider endpoint is running and accessible.";
      }
    }

    return null;
  }

  private createEmbeddingConnectionError(
    error: unknown,
    context: EmbeddingBatchContext,
  ): EmbeddingError {
    const modelSpec = this.embeddingConfig?.modelSpec ?? "unknown";
    const errorHint = this.getEmbeddingErrorHint(error);
    const providerHint = this.embeddingConfig
      ? "Verify embedding provider configuration, model availability, credentials, quota, request size, and backend logs."
      : null;
    const hints = [errorHint, providerHint].filter((hint) => hint !== null);
    const hintText = hints.length > 0 ? `\n   ${hints.join("\n   ")}` : "";

    return new EmbeddingError(
      `Failed to generate embeddings for ${context.url} using ${modelSpec}.\n` +
        `   Batch ${context.batchIndex}: ${context.batchTextCount} text(s), ${context.batchChars} chars, ${context.totalChunks} page chunk(s).\n` +
        `   Config: batchSize=${this.embeddingBatchSize}, batchChars=${this.embeddingBatchChars}, vectorDimension=${this.dbDimension}.` +
        hintText,
      error,
    );
  }

  /**
   * Creates embeddings for an array of texts with automatic retry logic for size-related errors.
   * Multi-text batches are split in half recursively; a single oversized text is
   * truncated from its beginning until accepted.
   */
  private async embedDocumentsWithRetry(
    texts: string[],
    isRetry = false,
  ): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }

    const embeddings = this.embeddings;
    if (embeddings === null) {
      throw new StoreError("Embeddings are not initialized");
    }

    try {
      return await this.requestEmbeddings(embeddings, texts);
    } catch (error) {
      if (this.isInputSizeError(error)) {
        if (texts.length > 1) {
          const midpoint = Math.floor(texts.length / 2);
          const firstHalf = texts.slice(0, midpoint);
          const secondHalf = texts.slice(midpoint);

          if (!isRetry) {
            logger.warn(
              `⚠️  Batch of ${texts.length} texts exceeded size limit, splitting into ${firstHalf.length} + ${secondHalf.length}`,
            );
          }

          const [firstEmbeddings, secondEmbeddings] = await Promise.all([
            this.embedDocumentsWithRetry(firstHalf, true),
            this.embedDocumentsWithRetry(secondHalf, true),
          ]);

          return [...firstEmbeddings, ...secondEmbeddings];
        }
        return await this.embedBeginningOf(embeddings, texts[0]);
      }

      throw error;
    }
  }

  /**
   * Requests one vector per text. Vectors are matched to texts by position, so
   * a response of another length is an error.
   */
  private async requestEmbeddings(
    embeddings: Embeddings,
    texts: string[],
  ): Promise<number[][]> {
    const vectors = await embeddings.embedDocuments(texts);
    if (vectors.length !== texts.length) {
      throw new Error(
        `Provider returned ${vectors.length} embeddings for ${texts.length} texts`,
      );
    }
    return vectors;
  }

  /**
   * Embeds the beginning of a single text the provider rejected as too large.
   * Halves repeatedly down to `MIN_TRUNCATED_EMBEDDING_CHARS`.
   */
  private async embedBeginningOf(
    embeddings: Embeddings,
    text: string,
  ): Promise<number[][]> {
    logger.warn(
      `⚠️  Single text exceeded embedding size limit (${text.length} chars), embedding its beginning only.`,
    );

    let beginning = text.substring(0, Math.floor(text.length / 2));
    let lastError: unknown;
    do {
      try {
        return await this.requestEmbeddings(embeddings, [beginning]);
      } catch (error) {
        lastError = error;
        if (!this.isInputSizeError(error)) break;
      }
      beginning = beginning.substring(0, Math.floor(beginning.length / 2));
    } while (beginning.length >= MIN_TRUNCATED_EMBEDDING_CHARS);

    logger.error(
      `❌ Failed to embed even after truncating. Original length: ${text.length}`,
    );
    throw lastError;
  }
}
