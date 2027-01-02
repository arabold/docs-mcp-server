import { recordSearch, safely } from "../observability/metrics";
import { VersionNotFoundInStoreError } from "../store";
import type { IDocumentManagement } from "../store/trpc/interfaces";
import {
  libraryNamesMatch,
  normalizeLibraryName,
  normalizeVersionLabel,
  type StoreSearchResult,
} from "../store/types";
import { logger } from "../utils/logger";
import { ValidationError } from "./errors";

export interface SearchToolOptions {
  library: string;
  version?: string;
  query: string;
  limit?: number;
  exactMatch?: boolean;
}

export interface SearchToolResultError {
  message: string;
  availableVersions?: Array<{
    version: string;
    documentCount: number;
    uniqueUrlCount: number;
    indexedAt: string | null;
  }>;
  suggestions?: string[]; // Specific to LibraryNotFoundInStoreError
}

export interface SearchToolResult {
  results: StoreSearchResult[];
}

/**
 * Tool for searching indexed documentation.
 * Supports exact version matches and version range patterns.
 * Returns available versions when requested version is not found.
 */
export class SearchTool {
  private docService: IDocumentManagement;

  constructor(docService: IDocumentManagement) {
    this.docService = docService;
  }

  async execute(options: SearchToolOptions): Promise<SearchToolResult> {
    // Metric attributes: filled in only with what the store confirmed, never with
    // what the caller typed, so the number of series is bounded by what is indexed.
    const labels = { library: "", version: "" };
    const startedAt = performance.now();
    let result: SearchToolResult;
    try {
      result = await this.search(options, labels);
    } catch (error) {
      safely(() =>
        recordSearch(
          labels.library,
          labels.version,
          "error",
          (performance.now() - startedAt) / 1000,
          0,
        ),
      );
      throw error;
    }
    // Recorded outside the try and through `safely`, so a failure while
    // recording cannot turn a finished search into an error
    safely(() =>
      recordSearch(
        labels.library,
        labels.version,
        "ok",
        (performance.now() - startedAt) / 1000,
        result.results.length,
      ),
    );
    return result;
  }

  /**
   * Validates the request and searches.
   * @param options - The search request.
   * @param labels - Receives the metric attributes once the store has confirmed them:
   *   the library after validation, the version the search ran against.
   */
  private async search(
    options: SearchToolOptions,
    labels: { library: string; version: string },
  ): Promise<SearchToolResult> {
    const { library, version, query, limit = 5, exactMatch = false } = options;

    // Validate required inputs
    if (!library || typeof library !== "string" || library.trim() === "") {
      throw new ValidationError(
        "Library name is required and must be a non-empty string.",
        this.constructor.name,
      );
    }

    if (!query || typeof query !== "string" || query.trim() === "") {
      throw new ValidationError(
        "Query is required and must be a non-empty string.",
        this.constructor.name,
      );
    }

    if (
      limit !== undefined &&
      (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100)
    ) {
      throw new ValidationError(
        "Limit must be an integer between 1 and 100.",
        this.constructor.name,
      );
    }

    // When exactMatch is true, version must be specified and not 'latest'
    if (exactMatch && (!version || version === "latest")) {
      // Get available *detailed* versions for error message
      await this.docService.validateLibraryExists(library);
      labels.library = normalizeLibraryName(library);
      // Fetch detailed versions using listLibraries and find the specific library
      const allLibraries = await this.docService.listLibraries();
      const libraryInfo = allLibraries.find((lib) =>
        libraryNamesMatch(lib.library, library),
      );
      const availableVersions = libraryInfo
        ? libraryInfo.versions.map((v) => v.ref.version)
        : [];
      // Name the library as it is stored, not as the caller typed it
      throw new VersionNotFoundInStoreError(
        libraryInfo?.library ?? library,
        version ?? "latest",
        availableVersions,
      );
    }

    // Only for the log line and the exactMatch path; resolution takes `version`
    // as given so an omitted version stays distinct from a literal "latest".
    const resolvedVersion = version || "latest";

    logger.info(
      `🔍 Searching ${library}@${resolvedVersion} for: ${query}${exactMatch ? " (exact match)" : ""}`,
    );

    try {
      // 1. Validate library exists first
      await this.docService.validateLibraryExists(library);
      labels.library = normalizeLibraryName(library);

      // 2. Proceed with version finding and searching
      let versionToSearch: string | null | undefined = resolvedVersion;

      if (!exactMatch) {
        // Pass the request through untouched. Substituting "latest" here would
        // change the answer, not just the wording: since labels resolve
        // literally first, a library holding a bucket named "latest" would
        // match that tag instead of its newest version, and search_docs would
        // disagree with find_version for the same request.
        const versionResult = await this.docService.findBestVersion(library, version);
        // bestMatch is null only when nothing resolved and unversioned content
        // exists; searchStore normalizes null to "" and searches that bucket.
        versionToSearch = versionResult.bestMatch;
        labels.version = versionResult.bestMatch ?? "";
      }
      // If exactMatch is true, versionToSearch remains the originally provided version.

      // Note: versionToSearch can be string | null | undefined here.
      // searchStore handles null/undefined by normalizing to "".
      const results = await this.docService.searchStore(
        library,
        versionToSearch,
        query,
        limit,
      );
      if (exactMatch && results.length > 0) {
        // The version exists in the store: the search found content under it
        labels.version = normalizeVersionLabel(version);
      }
      logger.info(`✅ Found ${results.length} matching results`);

      return { results };
    } catch (error) {
      logger.error(
        `❌ Search failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
      throw error;
    }
  }
}
