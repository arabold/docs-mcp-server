import path from "node:path";
import Fuse from "fuse.js";
import semver from "semver";
import type { EventBusService } from "../events";
import { EventType } from "../events";
import { PipelineFactory } from "../scraper/pipelines/PipelineFactory";
import type { ContentPipeline } from "../scraper/pipelines/types";
import type { ScrapeResult, ScraperOptions } from "../scraper/types";
import type { Chunk } from "../splitter/types";
import { telemetry } from "../telemetry";
import type { AppConfig } from "../utils/config";
import { logger } from "../utils/logger";
import { formatBytes } from "../utils/string";
import { normalizeUrl } from "../utils/url";
import {
  isSemanticVersion,
  type SemanticVersionCandidate,
  sortVersionsDescending,
  toVersionCandidates,
  VERSION_REQUEST_PATTERN,
  type VersionCandidate,
} from "../utils/version";
import { createContentAssemblyStrategy } from "./assembly/ContentAssemblyStrategyFactory";
import { DocumentRetrieverService } from "./DocumentRetrieverService";
import { DocumentStore } from "./DocumentStore";
import type { EmbeddingModelConfig } from "./embeddings/EmbeddingConfig";
import {
  AmbiguousPageInStoreError,
  LibraryNotFoundInStoreError,
  PageNotFoundInStoreError,
  StoreError,
  VersionNotFoundInStoreError,
} from "./errors";
import { DEFAULT_CONTEXT_LINES, selectPageLines } from "./pageLines";
import type {
  ActivityHistory,
  CompactResult,
  DbPageChunk,
  DbVersionWithLibrary,
  EmbeddingConfigInfo,
  FindVersionResult,
  LibrarySummary,
  ListPagesOptions,
  ListPagesResult,
  ListVersionChunksOptions,
  ListVersionChunksResult,
  PageContentOptions,
  PageContentResult,
  ResolvedVersion,
  ScraperConfig,
  StoreSearchResult,
  VersionChunkStats,
  VersionComposition,
  VersionRef,
  VersionStatus,
  VersionSummary,
} from "./types";
import {
  type ExistingTargetPolicy,
  normalizeVersionLabel,
  normalizeVersionRef,
} from "./types";

/** Upper bound on the pages listed when a path matches more than one. */
const MAX_AMBIGUOUS_PAGE_MATCHES = 10;

/**
 * Returns the distinct spellings a stored URL may use for `value`: as given,
 * encoded, and percent-decoded.
 */
function spellingsOf(value: string, encode: (value: string) => string): string[] {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Not valid percent-encoding; the other spellings still apply.
  }
  return [...new Set([value, encode(value), decoded])];
}

/**
 * Percent-encodes a path the way URL parsing does when the scraper stores a URL.
 * Hash-only routes are left alone because they carry no path.
 */
function encodePath(path: string): string {
  if (!path.startsWith("/")) return path;
  const url = new URL(path, "http://placeholder");
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Turns a page path into the URL ending to match: rooted at `/` (hash routes
 * excepted), without trailing slashes. Empty for the root path.
 */
function toPathSuffix(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return "";
  return trimmed.startsWith("/") || trimmed.startsWith("#") ? trimmed : `/${trimmed}`;
}

/**
 * Provides semantic search capabilities across different versions of library documentation.
 * Uses content-type-specific pipelines for processing and splitting content.
 */
export class DocumentManagementService {
  private readonly appConfig: AppConfig;
  private readonly store: DocumentStore;
  private readonly documentRetriever: DocumentRetrieverService;
  private readonly pipelines: ContentPipeline[];
  private readonly eventBus: EventBusService;

  /**
   * Creates the service over the store in `appConfig.app.storePath`.
   *
   * @param eventBus - Bus for document and job events
   * @param appConfig - Resolved application configuration
   * @param options.readOnly - Open the store read-only (see {@link DocumentStore})
   */
  constructor(
    eventBus: EventBusService,
    appConfig: AppConfig,
    options: { readOnly?: boolean } = {},
  ) {
    this.appConfig = appConfig;
    this.eventBus = eventBus;
    const storePath = this.appConfig.app.storePath;
    if (!storePath) {
      throw new Error("storePath is required when not using a remote server");
    }
    // Handle special :memory: case for in-memory databases (primarily for testing)
    const dbPath =
      storePath === ":memory:" ? ":memory:" : path.join(storePath, "documents.db");

    logger.debug(`Using database path: ${dbPath}`);

    // Directory creation is handled by the centralized path resolution

    this.store = new DocumentStore(dbPath, this.appConfig, {
      readOnly: options.readOnly,
    });
    this.documentRetriever = new DocumentRetrieverService(this.store, this.appConfig);

    // Initialize content pipelines for different content types including universal TextPipeline fallback
    this.pipelines = PipelineFactory.createStandardPipelines(this.appConfig);
  }

  /**
   * Returns the active embedding configuration if vector search is enabled,
   * or null if embeddings are disabled.
   */
  getActiveEmbeddingConfig(): EmbeddingModelConfig | null {
    return this.store.getActiveEmbeddingConfig();
  }

  async getEmbeddingConfigInfo(): Promise<EmbeddingConfigInfo | null> {
    const config = this.getActiveEmbeddingConfig();
    return config
      ? {
          provider: config.provider,
          model: config.model,
          dimensions: config.dimensions,
        }
      : null;
  }

  /**
   * Initializes the underlying document store.
   */
  async initialize(): Promise<void> {
    await this.store.initialize();
  }

  /**
   * Resolves a confirmed embedding model change by invalidating all vectors
   * and completing the initialization that was interrupted by EmbeddingModelChangedError.
   */
  async resolveModelChange(): Promise<void> {
    await this.store.resolveModelChange();
  }

  /**
   * Shuts down the underlying document store and cleans up pipeline resources.
   */

  async shutdown(): Promise<void> {
    logger.debug("Shutting down store manager");

    // Cleanup all pipelines to prevent resource leaks (e.g., browser instances)
    await Promise.allSettled(this.pipelines.map((pipeline) => pipeline.close()));

    await this.store.shutdown();
  }

  // Status tracking methods for pipeline integration

  /**
   * Gets versions by their current status.
   */
  async getVersionsByStatus(statuses: VersionStatus[]): Promise<DbVersionWithLibrary[]> {
    return this.store.getVersionsByStatus(statuses);
  }

  /**
   * Marks the jobs of QUEUED or RUNNING versions alive for other processes on
   * the store.
   * @param versionIds The versions whose jobs are alive
   * @throws {StoreError} When the write fails
   */
  async markVersionsAlive(versionIds: number[]): Promise<void> {
    return this.store.markVersionsAlive(versionIds);
  }

  /**
   * Claims a version an earlier run left QUEUED or RUNNING, if nothing has
   * written it since `updatedAt` was read; see {@link DocumentStore.claimInterruptedVersion}.
   * @returns Whether the claim succeeded
   */
  async claimInterruptedVersion(
    versionId: number,
    updatedAt: string | null,
  ): Promise<boolean> {
    return this.store.claimInterruptedVersion(versionId, updatedAt);
  }

  /**
   * Puts a version's status back, but only while it is still `queued`, and tells
   * views the library list changed when the restore actually changed the version.
   *
   * @param versionId The version ID to restore
   * @param status The status the version had before the claim reserved it
   * @returns Whether the restore changed the version's row
   */
  async restoreVersionStatusIfQueued(
    versionId: number,
    status: VersionStatus,
  ): Promise<boolean> {
    const restored = await this.store.restoreVersionStatusIfQueued(versionId, status);
    if (restored) {
      this.eventBus.emit(EventType.LIBRARY_CHANGE, undefined);
    }
    return restored;
  }

  /**
   * Updates the status of a version, and tells views the library list changed.
   */
  async updateVersionStatus(
    versionId: number,
    status: VersionStatus,
    errorMessage?: string,
  ): Promise<void> {
    await this.store.updateVersionStatus(versionId, status, errorMessage);
    this.eventBus.emit(EventType.LIBRARY_CHANGE, undefined);
  }

  /**
   * Updates the progress of a version being indexed.
   */
  async updateVersionProgress(
    versionId: number,
    pages: number,
    maxPages: number,
    pagesIndexed: number | null = null,
  ): Promise<void> {
    return this.store.updateVersionProgress(versionId, pages, maxPages, pagesIndexed);
  }

  /**
   * Stores scraper options for a version to enable reproducible indexing.
   */
  async storeScraperOptions(versionId: number, options: ScraperOptions): Promise<void> {
    return this.store.storeScraperOptions(versionId, options);
  }

  /**
   * Retrieves stored scraper options for a version.
   */
  /**
   * Retrieves stored scraping configuration for a version.
   */
  async getScraperOptions(versionId: number): Promise<ScraperConfig | null> {
    return this.store.getScraperOptions(versionId);
  }

  /**
   * Ensures a library/version exists using a VersionRef and returns version ID.
   * The `VersionRef` form of {@link ensureLibraryAndVersion}.
   */
  async ensureVersion(ref: VersionRef): Promise<number> {
    return this.ensureLibraryAndVersion(ref.library, ref.version);
  }

  /**
   * Creates or verifies the library and version an indexing job writes into, atomically.
   * See {@link DocumentStore.claimVersion} for the policy semantics and errors.
   */
  async claimVersion(
    library: string,
    version: string,
    policy: ExistingTargetPolicy,
    options?: { markQueued?: boolean },
  ): Promise<ResolvedVersion> {
    return this.store.claimVersion(library, version, policy, options);
  }

  /**
   * Looks up a version that must already exist, without creating anything.
   *
   * @returns The version id and the library's stored display name.
   * @throws {LibraryNotFoundInStoreError} When the library does not exist (with suggestions).
   * @throws {VersionNotFoundInStoreError} When the library exists but the version does not.
   */
  async requireVersion(ref: VersionRef): Promise<ResolvedVersion> {
    const found = await this.store.findVersion(ref.library, ref.version);
    if (found) {
      return found;
    }
    throw await this.versionNotFound(ref.library, normalizeVersionLabel(ref.version));
  }

  /**
   * Builds the version-not-found error for a version that does not resolve,
   * naming the library as it is stored.
   * @throws {LibraryNotFoundInStoreError} When the library itself is missing (with suggestions).
   */
  private async versionNotFound(
    library: string,
    version: string,
  ): Promise<VersionNotFoundInStoreError> {
    const { displayName } = await this.requireLibrary(library);
    return new VersionNotFoundInStoreError(
      displayName,
      version,
      await this.listAvailableLabels(library),
    );
  }

  /**
   * Stores the favicon URL on the library that owns `versionId`.
   *
   * @param versionId The version whose library receives the icon
   * @param faviconUrl Absolute HTTP(S) URL of the icon
   */
  async setLibraryFaviconByVersionId(
    versionId: number,
    faviconUrl: string,
  ): Promise<void> {
    await this.store.setLibraryFaviconByVersionId(versionId, faviconUrl);
  }

  /**
   * Returns enriched library summaries including version status/progress and counts.
   * Uses existing store APIs; keeps DB details encapsulated.
   */
  async listLibraries(): Promise<LibrarySummary[]> {
    const libMap = await this.store.queryLibraryVersions();
    const summaries: LibrarySummary[] = [];
    for (const [library, versions] of libMap) {
      const vs = await Promise.all(
        versions.map(async (v) => {
          const scraperOptions = await this.store.getScraperOptions(v.versionId);
          return {
            id: v.versionId,
            ref: { library, version: v.version },
            status: v.status as VersionStatus,
            errorMessage: v.errorMessage,
            // Include progress only while indexing is active; set undefined for COMPLETED
            progress:
              v.status === "completed"
                ? undefined
                : { pages: v.progressPages, maxPages: v.progressMaxPages },
            counts: { documents: v.documentCount, uniqueUrls: v.uniqueUrlCount },
            indexedAt: v.indexedAt,
            sourceUrl: v.sourceUrl ?? undefined,
            preserveHashes: scraperOptions?.options.preserveHashes,
          } satisfies VersionSummary;
        }),
      );
      summaries.push({
        library,
        versions: vs,
        faviconUrl: versions[0]?.faviconUrl ?? null,
      });
    }
    return summaries;
  }

  /**
   * Finds versions that were indexed from the same source URL.
   */
  async findVersionsBySourceUrl(url: string): Promise<DbVersionWithLibrary[]> {
    return this.store.findVersionsBySourceUrl(url);
  }

  /**
   * Validates if a library exists in the store.
   * Checks if the library record exists in the database, regardless of whether it has versions or documents.
   * Throws LibraryNotFoundInStoreError with suggestions if the library is not found.
   * @param library The name of the library to validate.
   * @throws {LibraryNotFoundInStoreError} If the library does not exist.
   */
  async validateLibraryExists(library: string): Promise<void> {
    logger.info(`🔎 Validating existence of library: ${library}`);

    await this.requireLibrary(library);

    logger.info(`✅ Library '${library}' confirmed to exist.`);
  }

  /**
   * Looks up a library that must exist, without creating anything.
   * @throws {LibraryNotFoundInStoreError} When it does not (with suggestions).
   */
  private async requireLibrary(library: string): Promise<{ displayName: string }> {
    const libraryRecord = await this.store.getLibrary(library);
    if (!libraryRecord) {
      throw await this.libraryNotFound(library);
    }
    return libraryRecord;
  }

  /** Builds the library-not-found error, suggesting similarly named libraries. */
  private async libraryNotFound(library: string): Promise<LibraryNotFoundInStoreError> {
    logger.warn(`⚠️  Library '${library}' not found.`);

    // Library doesn't exist; suggest from the stored display names
    const libraryNames = [...(await this.store.queryLibraryVersions()).keys()];

    let suggestions: string[] = [];
    if (libraryNames.length > 0) {
      const fuse = new Fuse(libraryNames, {
        threshold: 0.7, // Adjust threshold for desired fuzziness (0=exact, 1=match anything)
      });
      const results = fuse.search(library.toLowerCase());
      // Take top 3 suggestions
      suggestions = results.slice(0, 3).map((result) => result.item);
      logger.info(`🔍 Found suggestions: ${suggestions.join(", ")}`);
    }

    return new LibraryNotFoundInStoreError(library, suggestions);
  }

  /**
   * Renames a library in place, keeping its versions and indexed content.
   *
   * @param library Current library name.
   * @param newName New name as entered; its trimmed form becomes the display name.
   * @returns The previous and new display names.
   * @throws {LibraryNotFoundInStoreError} If the library does not exist.
   */
  async renameLibrary(
    library: string,
    newName: string,
  ): Promise<{ oldName: string; newName: string }> {
    logger.info(`✏️ Renaming library: ${library} -> ${newName}`);

    const renamed = await this.store.renameLibrary(library, newName);
    if (!renamed) {
      throw await this.libraryNotFound(library);
    }

    this.eventBus.emit(EventType.LIBRARY_CHANGE, undefined);
    logger.info(`✅ Renamed '${renamed.oldName}' to '${renamed.newName}'.`);
    return renamed;
  }

  /**
   * Returns every label stored for a library — semantic versions and opaque tags
   * alike — in canonical display order.
   *
   * Dropping tags here is what made documentation indexed as "latest" or
   * "stable" unreachable. The empty label is excluded because it represents
   * unversioned content, which is tracked separately.
   */
  async listVersions(library: string): Promise<string[]> {
    const versions = await this.store.queryUniqueVersions(library);
    return sortVersionsDescending(versions.filter((v) => v !== ""));
  }

  /**
   * Checks if documents exist for a given library and optional version.
   * If version is omitted, checks for documents without a specific version.
   */
  async exists(library: string, version?: string | null): Promise<boolean> {
    const normalizedVersion = normalizeVersionLabel(version);
    return this.store.checkDocumentExists(library, normalizedVersion);
  }

  /**
   * Lists every label stored for a library, for inclusion in error messages.
   *
   * Unlike {@link listVersions} this is not filtered or ordered for matching —
   * it is what a caller may ask for, including opaque tags the resolver could
   * not rank.
   *
   * @param library Library name.
   * @returns Every stored label, including the empty unversioned label.
   */
  private async listAvailableLabels(library: string): Promise<string[]> {
    return this.store.queryUniqueVersions(library);
  }

  /**
   * Resolves a requested version against a library's stored labels.
   *
   * The ladder is ordered so that the most specific answer wins:
   *
   * 1. A literal match on a stored label, so any indexed bucket is always
   *    reachable by the name it was indexed under — including an opaque tag.
   * 2. Semantic version matching over the version-tier labels, ranking
   *    prereleases as ordinary versions.
   * 3. A library's single opaque tag, when it has no semantic versions at all.
   *
   * @param candidates Classified labels stored for the library.
   * @param targetVersion The version the caller requested, if any.
   * @returns The stored label to use, or `null` when nothing resolves.
   * @throws {VersionNotFoundInStoreError} When only tags exist and several are
   *   available, so no single one can be called newest.
   */
  private resolveVersionLabel(
    candidates: VersionCandidate[],
    targetVersion?: string,
  ): string | null {
    const requested = normalizeVersionLabel(targetVersion);

    // Rung 1: literal match.
    if (requested !== "") {
      const literal = candidates.find((c) => c.stored === requested);
      if (literal) {
        return literal.stored;
      }
    }

    // Rung 2: semantic version matching.
    const versions = candidates.filter(isSemanticVersion);
    if (versions.length > 0) {
      const matched = this.matchSemanticVersion(versions, requested);
      if (matched) {
        return matched;
      }
    }

    // Rung 3: a lone opaque tag, only when the caller expressed no preference
    // and there is no semantic version to rank ahead of it. With no semantic
    // versions every candidate is a tag, so one candidate means one tag.
    if (requested === "" && versions.length === 0 && candidates.length === 1) {
      return candidates[0].stored;
    }

    return null;
  }

  /**
   * Matches a request against semantic-version labels.
   *
   * A request naming a specific version matches that version or the highest one
   * below it, because older documentation is more useful than none. Prereleases
   * are ranked as ordinary versions: `includePrerelease` keeps semver from
   * skipping a prerelease that is the closest available match, which matters for
   * documentation in a way it does not for installing packages.
   *
   * @param versions Semantic-version candidates for the library.
   * @param requested Normalized request; empty means no preference.
   * @returns The stored label of the best match, or `null` when none matches.
   */
  private matchSemanticVersion(
    versions: SemanticVersionCandidate[],
    requested: string,
  ): string | null {
    const normalizedCandidates = versions.map((c) => c.normalized);
    const options: semver.RangeOptions = { includePrerelease: true };

    let range: string;
    if (requested === "" || requested === "latest") {
      range = "*";
    } else if (semver.valid(requested)) {
      // An exact version: allow matching it OR any older version
      range = `${requested} || <=${requested}`;
    } else if (VERSION_REQUEST_PATTERN.test(requested)) {
      // A partial version or X-range ("1", "1.2", "1.x"): already a valid range
      range = requested;
    } else {
      logger.warn(`⚠️  Invalid target version format: ${requested}`);
      return null;
    }

    const best = semver.maxSatisfying(normalizedCandidates, range, options);
    if (!best) {
      return null;
    }

    // Map the winning normalized version back to a stored label. Several labels
    // can normalize to the same version ("1.20" and "1.20.0"); rung 1 already
    // handled a caller asking for one by name, so prefer the strict spelling.
    const matches = versions.filter((c) => c.normalized === best);
    return (matches.find((c) => c.strict) ?? matches[0]).stored;
  }

  /**
   * Finds the most appropriate stored label for a requested version.
   *
   * Resolution itself lives in {@link resolveVersionLabel}; this adds the
   * unversioned bucket, which a resolved label always outranks, and the error
   * raised when neither produces anything.
   *
   * @param library Library name.
   * @param targetVersion The version requested, if any.
   * @returns The resolved label (or `null`) and whether unversioned docs exist.
   * @throws {VersionNotFoundInStoreError} When nothing resolves and no
   *   unversioned documentation exists.
   * @throws {LibraryNotFoundInStoreError} When the library does not exist (with suggestions).
   */
  async findBestVersion(
    library: string,
    targetVersion?: string,
  ): Promise<FindVersionResult> {
    const libraryAndVersion = `${library}${targetVersion ? `@${targetVersion}` : ""}`;
    logger.info(`🔍 Finding best version for ${libraryAndVersion}`);

    // Unversioned content is tracked separately from labelled buckets, so check
    // for it before any label handling.
    const hasUnversioned = await this.store.checkDocumentExists(library, "");
    const labels = await this.listVersions(library);

    if (labels.length === 0) {
      if (hasUnversioned) {
        logger.info(`ℹ️ Unversioned documents exist for ${library}`);
        return { bestMatch: null, hasUnversioned: true };
      }
      logger.warn(`⚠️  No versions found for ${library}`);
      // Throws when the library itself is missing. One that exists can still be
      // empty, for example after a scrape that failed before storing anything.
      const { displayName } = await this.requireLibrary(library);
      throw new VersionNotFoundInStoreError(displayName, targetVersion ?? "", []);
    }

    const candidates = toVersionCandidates(labels);
    const bestMatch = this.resolveVersionLabel(candidates, targetVersion);

    if (bestMatch) {
      logger.info(`✅ Found best match version ${bestMatch} for ${libraryAndVersion}`);
    } else {
      logger.warn(`⚠️  No matching version found for ${libraryAndVersion}`);
    }

    // A resolved label always wins over the unversioned bucket, so indexed
    // documentation is never silently skipped. Only when nothing resolves does
    // unversioned content come into play, and failing that we report the error.
    if (!bestMatch && !hasUnversioned) {
      throw await this.versionNotFound(library, targetVersion ?? "");
    }

    return { bestMatch, hasUnversioned };
  }

  /**
   * Removes all documents for a specific library and optional version.
   * If version is omitted, removes documents without a specific version.
   */
  async removeAllDocuments(library: string, version?: string | null): Promise<void> {
    const normalizedVersion = normalizeVersionLabel(version);
    logger.info(
      `🗑️ Removing all documents from ${library}@${normalizedVersion || "latest"} store`,
    );
    const count = await this.store.deletePages(library, normalizedVersion);
    logger.info(`🗑️ Deleted ${count} documents`);
    await this.compactAfterDelete();

    // Emit library change event
    this.eventBus.emit(EventType.LIBRARY_CHANGE, undefined);
  }

  /**
   * Removes all documents for a version the caller has already resolved.
   * Used by the scraping pipeline, whose jobs clear the version they
   * claimed before scraping.
   *
   * Addressing by version id keeps the clear on the claimed version:
   * resolving by name instead would silently delete nothing when a rename
   * landed after the claim.
   *
   * @param versionId ID of the version whose documents are removed.
   */
  async removeAllDocumentsByVersionId(versionId: number): Promise<void> {
    logger.info(`🗑️ Removing all documents from version ${versionId} store`);
    const count = await this.store.deletePagesByVersionId(versionId);
    logger.info(`🗑️ Deleted ${count} documents`);
    await this.compactAfterDelete();

    // Emit library change event
    this.eventBus.emit(EventType.LIBRARY_CHANGE, undefined);
  }

  /**
   * Deletes a page and all its associated document chunks.
   * This is used during refresh operations when a page returns 404 Not Found.
   */
  async deletePage(pageId: number): Promise<void> {
    logger.debug(`Deleting page ID: ${pageId}`);
    await this.store.deletePage(pageId);

    // Emit library change event
    this.eventBus.emit(EventType.LIBRARY_CHANGE, undefined);
  }

  /**
   * Retrieves all pages for a specific version ID with their metadata.
   * Used for refresh operations to get existing pages with their ETags and depths.
   */
  async getPagesByVersionId(versionId: number): Promise<
    Array<{
      id: number;
      url: string;
      etag: string | null;
      depth: number | null;
      content_url: string | null;
    }>
  > {
    return this.store.getPagesByVersionId(versionId);
  }

  /**
   * Counts the searchable chunks a version holds.
   *
   * @param versionId The version's row id.
   * @returns The number of chunks stored for the version.
   */
  async countChunksByVersionId(versionId: number): Promise<number> {
    return this.store.countChunksByVersionId(versionId);
  }

  /**
   * Completely removes a library version and all associated documents.
   * Also removes the library if no other versions remain.
   * If the specified version doesn't exist but the library exists with no versions, removes the library.
   * @param library Library name
   * @param version Version string (null/undefined for unversioned)
   */
  async removeVersion(library: string, version?: string | null): Promise<void> {
    const normalizedVersion = normalizeVersionLabel(version);
    logger.debug(`Removing version: ${library}@${normalizedVersion || "latest"}`);

    const result = await this.store.removeVersion(library, normalizedVersion, true);

    logger.info(`🗑️ Removed ${result.documentsDeleted} documents`);

    if (result.versionDeleted && result.libraryDeleted) {
      logger.info(`🗑️ Completely removed library ${library} (was last version)`);
    } else if (result.versionDeleted) {
      logger.info(`🗑️ Removed version ${library}@${normalizedVersion || "latest"}`);
    } else {
      // Version not found - check if library exists but is empty (has no versions)
      logger.warn(`⚠️  Version ${library}@${normalizedVersion || "latest"} not found`);

      const libraryRecord = await this.store.getLibrary(library);
      if (libraryRecord) {
        // Library exists - check if it has any versions
        const versions = await this.store.queryUniqueVersions(library);
        if (versions.length === 0) {
          // Library exists but has no versions - delete the library itself
          logger.info(`🗑️ Library ${library} has no versions, removing library record`);
          await this.store.deleteLibrary(libraryRecord.id);
          logger.info(`🗑️ Completely removed library ${library} (had no versions)`);
        }
      }
    }

    await this.compactAfterDelete();

    // Emit library change event
    this.eventBus.emit(EventType.LIBRARY_CHANGE, undefined);
  }

  /**
   * Reclaims unused SQLite pages and truncates the WAL file.
   * VACUUM takes an exclusive lock; use the CLI/`compact` mutation when idle.
   *
   * @param options.force Always VACUUM even if no free pages are detected
   * @param options.vacuum When `false`, only run a non-blocking WAL checkpoint
   */
  async compact(options?: { force?: boolean; vacuum?: boolean }): Promise<CompactResult> {
    const result = await this.store.compact(options);
    if (result.skipped) {
      logger.info("🧹 Skipped compaction for in-memory store");
    } else if (result.vacuumed) {
      logger.info(
        `🧹 Compacted store: ${formatBytes(result.beforeBytes)} → ${formatBytes(result.afterBytes)} (reclaimed ${formatBytes(result.reclaimedBytes)})`,
      );
    } else if (result.reclaimedBytes > 0) {
      logger.info(
        `🧹 Checkpointed store: ${formatBytes(result.beforeBytes)} → ${formatBytes(result.afterBytes)} (reclaimed ${formatBytes(result.reclaimedBytes)})`,
      );
    } else if (options?.vacuum === false) {
      logger.info("🧹 Checkpointed WAL after delete");
    } else {
      logger.info("🧹 No free pages to reclaim");
    }
    return result;
  }

  /**
   * Best-effort WAL checkpoint after a bulk delete. Does not VACUUM, so readers
   * stay unblocked. Remove succeeds even if the checkpoint fails.
   */
  private async compactAfterDelete(): Promise<void> {
    try {
      await this.compact({ force: false, vacuum: false });
    } catch (error) {
      logger.error(
        `❌ Failed to checkpoint store after delete: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Records a page that exists but holds no content, replacing anything stored
   * for it previously.
   *
   * @param library Library name.
   * @param version Version string (null/undefined for unversioned).
   * @param depth Crawl depth the page was found at.
   * @param page Page identity and optional validators.
   */
  async addEmptyPage(
    library: string,
    version: string | null | undefined,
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
    if (!page.url) {
      throw new StoreError("Empty page metadata must include a valid URL");
    }
    await this.store.addEmptyPage(
      library,
      normalizeVersionLabel(version),
      depth,
      page,
      previousPageId,
    );
    this.eventBus.emit(EventType.LIBRARY_CHANGE, undefined);
  }

  /**
   * Records a page that exists but holds no content under a version the
   * caller has already resolved, replacing anything stored for it
   * previously. Used by the scraping pipeline, whose jobs write to the
   * version they claimed.
   *
   * Addressing by version id keeps the write on the claimed version:
   * resolving by name instead would recreate the library under its old name
   * when a rename landed after the claim.
   *
   * @param versionId ID of the version the page belongs to.
   * @param depth Crawl depth the page was found at.
   * @param page Page identity and optional validators.
   * @param previousPageId Page a refresh read this page from, retired by the
   *   store when the write lands under a different row.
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
    if (!page.url) {
      throw new StoreError("Empty page metadata must include a valid URL");
    }
    await this.store.addEmptyPageByVersionId(versionId, depth, page, previousPageId);
    this.eventBus.emit(EventType.LIBRARY_CHANGE, undefined);
  }

  /**
   * Adds pre-processed content directly to the store.
   * This method is used when content has already been processed by a pipeline,
   * avoiding redundant processing. Used primarily by the scraping pipeline.
   *
   * @param library Library name
   * @param version Version string (null/undefined for unversioned)
   * @param processed Pre-processed content with chunks already created
   * @param previousPageId Page a refresh read this content from, retired by the
   *   store when the write lands under a different row.
   */
  async addScrapeResult(
    library: string,
    version: string | null | undefined,
    depth: number,
    result: ScrapeResult,
    previousPageId?: number,
  ): Promise<void> {
    const normalizedVersion = normalizeVersionLabel(version);
    await this.storeScrapeResult(
      result,
      () =>
        this.store.addDocuments(
          library,
          normalizedVersion,
          depth,
          result,
          previousPageId,
        ),
      { library, libraryVersion: normalizedVersion || null },
    );
  }

  /**
   * Adds pre-processed content directly to a version the caller has already
   * resolved. Used by the scraping pipeline, whose jobs write to the version
   * they claimed.
   *
   * Addressing by version id keeps the write on the claimed version:
   * resolving by name instead would recreate the library under its old name
   * when a rename landed after the claim.
   *
   * @param versionId ID of the version the content belongs to.
   * @param depth Crawl depth the page was found at.
   * @param result Pre-processed content with chunks already created.
   * @param previousPageId Page a refresh read this content from, retired by
   *   the store when the write lands under a different row.
   */
  async addScrapeResultByVersionId(
    versionId: number,
    depth: number,
    result: ScrapeResult,
    previousPageId?: number,
  ): Promise<void> {
    const versionRow = await this.store.getVersionById(versionId);
    if (!versionRow) {
      throw new StoreError(
        `Cannot add processed content to unknown version ID: ${versionId}`,
      );
    }
    const libraryRow = await this.store.getLibraryById(versionRow.library_id);
    await this.storeScrapeResult(
      result,
      () => this.store.addDocumentsByVersionId(versionId, depth, result, previousPageId),
      {
        library: libraryRow?.name ?? "",
        libraryVersion: normalizeVersionLabel(versionRow.name) || null,
      },
    );
  }

  /**
   * Stores pre-processed content through the given write, emitting the
   * library change event on success and tracking failures with native error
   * tracking.
   *
   * @param result Pre-processed content with chunks already created.
   * @param write The store write to perform.
   * @param ref Library and version labels for error tracking.
   */
  private async storeScrapeResult(
    result: ScrapeResult,
    write: () => Promise<void>,
    ref: { library: string; libraryVersion: string | null },
  ): Promise<void> {
    const processingStart = performance.now();
    const { url, title, chunks, contentType } = result;
    if (!url) {
      throw new StoreError("Processed content metadata must include a valid URL");
    }

    logger.info(`📚 Adding processed content: ${title || url}`);

    if (chunks.length === 0) {
      logger.warn(`⚠️  No chunks in processed content for ${url}. Skipping.`);
      return;
    }

    try {
      logger.info(`✂️  Storing ${chunks.length} pre-split chunks`);

      // Add split documents to store
      await write();

      // Emit library change event after adding documents
      this.eventBus.emit(EventType.LIBRARY_CHANGE, undefined);
    } catch (error) {
      // Track processing failures with native error tracking
      const processingTime = performance.now() - processingStart;

      if (error instanceof Error) {
        telemetry.captureException(error, {
          mimeType: contentType,
          contentSizeBytes: chunks.reduce(
            (sum: number, chunk: Chunk) => sum + chunk.content.length,
            0,
          ),
          processingTimeMs: Math.round(processingTime),
          library: ref.library,
          libraryVersion: ref.libraryVersion,
          context: "processed_content_storage",
          component: DocumentManagementService.constructor.name,
        });
      }

      throw error;
    }
  }

  /**
   * Searches for documentation content across versions.
   * Uses hybrid search (vector + FTS).
   * If version is omitted, searches documents without a specific version.
   */
  async searchStore(
    library: string,
    version: string | null | undefined,
    query: string,
    limit = 5,
  ): Promise<StoreSearchResult[]> {
    const normalizedVersion = normalizeVersionLabel(version);
    return this.documentRetriever.search(library, normalizedVersion, query, limit);
  }

  /**
   * Reads consecutive chunks of a stored page, assembled for the page's content type.
   *
   * The page is identified by its URL, the URL its content was fetched from, or a
   * path matching the end of exactly one page URL. Only whole chunks are returned,
   * so the content never ends inside a code block; `nextChunk` tells the caller
   * where to continue.
   *
   * With `lineStart`, `lineEnd` or `contains`, the page is read by line instead:
   * all chunks are assembled once, and `content` holds the numbered lines that
   * were selected, with the selection itself in `lines`.
   *
   * @param library Library name.
   * @param version Version or version range, resolved like `findBestVersion`.
   * @param pathOrUrl Page URL or path.
   * @param options `startChunk` to continue reading, `maxChars` to bound the size;
   *   `lineStart`, `lineEnd`, `contains` and `contextLines` to read by line.
   * @returns The assembled window and its position within the page.
   * @throws PageNotFoundInStoreError when no page matches, with similar pages as suggestions.
   * @throws AmbiguousPageInStoreError when a path matches more than one page.
   */
  async getPageContent(
    library: string,
    version: string | null | undefined,
    pathOrUrl: string,
    options: PageContentOptions = {},
  ): Promise<PageContentResult> {
    const resolved = await this.resolvePageVersion(library, version);
    const url = await this.findPageUrl(resolved.library, resolved.version, pathOrUrl);
    const chunks = await this.store.findChunksByUrl(library, resolved.version, url);
    const contentType = chunks[0]?.content_type ?? null;
    const strategy = createContentAssemblyStrategy(contentType, this.appConfig);

    if (
      options.lineStart !== undefined ||
      options.lineEnd !== undefined ||
      options.contains !== undefined
    ) {
      const { content, selection } = selectPageLines(strategy.assembleContent(chunks), {
        lineStart: options.lineStart,
        lineEnd: options.lineEnd,
        contains: options.contains,
        contextLines: options.contextLines ?? DEFAULT_CONTEXT_LINES,
        maxChars: options.maxChars,
      });
      return {
        url,
        title: chunks[0]?.title ?? null,
        contentType,
        content,
        startChunk: 0,
        totalChunks: chunks.length,
        nextChunk: null,
        lines: selection,
      };
    }

    const startChunk = options.startChunk ?? 0;
    const maxChars = options.maxChars ?? Number.POSITIVE_INFINITY;
    const window: DbPageChunk[] = [];
    for (const chunk of chunks.slice(startChunk)) {
      // The first chunk is always included so every call makes progress.
      if (
        window.length > 0 &&
        strategy.assembleContent([...window, chunk]).length > maxChars
      ) {
        break;
      }
      window.push(chunk);
    }
    const end = startChunk + window.length;

    return {
      url,
      title: chunks[0]?.title ?? null,
      contentType,
      content: strategy.assembleContent(window),
      startChunk,
      totalChunks: chunks.length,
      nextChunk: end < chunks.length ? end : null,
    };
  }

  /**
   * Lists the stored pages of a library version.
   *
   * @param library Library name.
   * @param version Version or version range, resolved like `findBestVersion`.
   * @param options `contains` filters URLs; `limit` (default 50) and `offset` paginate.
   * @returns One page of results and whether more follow.
   */
  async listPages(
    library: string,
    version: string | null | undefined,
    options: ListPagesOptions = {},
  ): Promise<ListPagesResult> {
    const resolved = await this.resolvePageVersion(library, version);
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;
    const { total, pages } = await this.store.listPages(library, resolved.version, {
      contains: options.contains,
      limit,
      offset,
    });
    return {
      library: resolved.library,
      version: resolved.version,
      total,
      pages,
      limit,
      offset,
      hasMore: offset + pages.length < total,
    };
  }

  /**
   * Validates the library and resolves the version label whose pages to read.
   * @returns The library's stored display name and the resolved version label.
   * @throws {LibraryNotFoundInStoreError} When the library does not exist (with suggestions).
   */
  private async resolvePageVersion(
    library: string,
    version: string | null | undefined,
  ): Promise<{ library: string; version: string }> {
    const { displayName } = await this.requireLibrary(library);
    const { bestMatch } = await this.findBestVersion(library, version ?? undefined);
    return { library: displayName, version: bestMatch ?? "" };
  }

  /**
   * Resolves a page URL or path to the URL of exactly one stored page.
   * `library` is the stored display name, which the not-found and ambiguous
   * errors repeat.
   *
   * An absolute URL must equal a stored URL; a path must match the end of one.
   * Each is tried as given, spelled the way the scraper stores URLs, and decoded,
   * and then again without its fragment and query.
   */
  private async findPageUrl(
    library: string,
    version: string,
    pathOrUrl: string,
  ): Promise<string> {
    const isAbsolute = /^[a-z][a-z\d+.-]*:\/\//i.test(pathOrUrl);
    const withoutAnchor = pathOrUrl.replace(/[?#].*$/, "");

    for (const input of new Set([pathOrUrl, withoutAnchor])) {
      if (isAbsolute) {
        const [url] = await this.store.findPageUrls(
          library,
          version,
          spellingsOf(input, (value) => normalizeUrl(value, { removeHash: false })),
        );
        if (url) return url;
        continue;
      }

      const suffix = toPathSuffix(input);
      if (!suffix) continue;
      const urls = await this.store.findPageUrlsBySuffix(
        library,
        version,
        spellingsOf(suffix, encodePath),
        MAX_AMBIGUOUS_PAGE_MATCHES,
      );
      if (urls.length === 1) return urls[0];
      if (urls.length > 1) {
        throw new AmbiguousPageInStoreError(library, version, pathOrUrl, urls);
      }
    }

    throw new PageNotFoundInStoreError(
      library,
      version,
      pathOrUrl,
      await this.suggestPages(library, version, withoutAnchor),
    );
  }

  /**
   * Suggests up to three pages for input that matched none: pages whose URL
   * contains its last path segment, or else the top-level pages.
   */
  private async suggestPages(
    library: string,
    version: string,
    input: string,
  ): Promise<string[]> {
    const keyword = input.split("/").filter(Boolean).pop() ?? "";
    if (keyword.length >= 2) {
      const { pages } = await this.store.listPages(library, version, {
        contains: keyword,
        limit: 3,
      });
      if (pages.length > 0) return pages.map((page) => page.url);
    }
    const { pages } = await this.store.listPages(library, version, { limit: 3 });
    return pages.map((page) => page.url);
  }

  // Deprecated simple listing removed: enriched listLibraries() is canonical

  /**
   * Ensures a library and version exist in the database and returns the version ID.
   * Creates the library and version records if they don't exist.
   */
  async ensureLibraryAndVersion(library: string, version: string): Promise<number> {
    // Same resolution as addDocuments, which creates the library and version if
    // they don't exist. Both halves go through as submitted: the store computes
    // the lookup key, normalizes the version, and keeps a new library's display name.
    return this.store.resolveVersionId(library, version);
  }

  /**
   * Retrieves a version by its ID from the database.
   */
  async getVersionById(versionId: number) {
    return this.store.getVersionById(versionId);
  }

  /**
   * Retrieves a library by its ID from the database.
   */
  async getLibraryById(libraryId: number) {
    return this.store.getLibraryById(libraryId);
  }

  /**
   * Lists stored chunks for a library version with pagination and an optional
   * content filter. Powers the admin dashboard's chunk explorer.
   * @param ref Library/version reference; normalized before querying the store.
   * @param options Pagination (`limit`, defaults to 50; `offset`) and optional content `filter`.
   */
  async listVersionChunks(
    ref: VersionRef,
    options: Partial<ListVersionChunksOptions> = {},
  ): Promise<ListVersionChunksResult> {
    const normalized = normalizeVersionRef(ref);
    return this.store.listVersionChunks(normalized.library, normalized.version, {
      limit: options.limit ?? 50,
      offset: options.offset,
      filter: options.filter,
    });
  }

  /**
   * Computes aggregate chunk/page/embedding statistics for a library version,
   * for the chunk explorer's header strip.
   * @param ref Library/version reference; normalized before querying the store.
   */
  async getVersionStats(ref: VersionRef): Promise<VersionChunkStats> {
    const normalized = normalizeVersionRef(ref);
    return this.store.getVersionStats(normalized.library, normalized.version);
  }

  /**
   * Returns per-day indexing activity across the whole store over a trailing
   * window, derived from stored page/chunk creation timestamps. Powers the
   * Overview "Indexing activity" chart.
   * @param days Window length in days; defaults to 90, clamped to 1..366.
   */
  async getActivityHistory(days = 90): Promise<ActivityHistory> {
    return this.store.getActivityHistory(days);
  }

  /**
   * Computes a per-version content-type breakdown (pages grouped by MIME type)
   * for the library-detail Content types panel.
   * @param ref Library/version reference; normalized before querying the store.
   */
  async getVersionComposition(ref: VersionRef): Promise<VersionComposition> {
    const normalized = normalizeVersionRef(ref);
    return this.store.getVersionComposition(normalized.library, normalized.version);
  }
}
