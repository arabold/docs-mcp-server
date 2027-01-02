import { LibraryNotFoundInStoreError, VersionNotFoundInStoreError } from "../store";
import type { IDocumentManagement } from "../store/trpc/interfaces";
import { libraryNamesMatch, type StoreSearchResult } from "../store/types";
import { type AppConfig, defaults } from "../utils/config";
import { logger } from "../utils/logger";
import { ValidationError } from "./errors";
import { isLibraryPattern, resolveLibraries } from "./libraryPattern";
import { type RrfWeights, rankMergedResults } from "./rankMergedResults";

export interface SearchToolOptions {
  /**
   * A library name, a comma-separated list of names, or a prefix glob such as
   * `@tanstack/*`. Omitted, every library is searched.
   */
  library?: string;
  version?: string;
  query: string;
  limit?: number;
  exactMatch?: boolean;
  /** Returns the top N results of each library instead of `limit` results in all. */
  perLibrary?: number;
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
 * Searches one library, several, or all of them; see {@link SearchToolOptions.library}.
 */
export class SearchTool {
  private docService: IDocumentManagement;
  private readonly weights: RrfWeights;

  /**
   * @param docService The document store to search.
   * @param config The weights of the two search legs, used to rank results
   *   from several libraries. Defaults to the configuration defaults.
   */
  constructor(docService: IDocumentManagement, config?: Pick<AppConfig, "search">) {
    this.docService = docService;
    this.weights = {
      weightVec: config?.search.weightVec ?? defaults.search.weightVec,
      weightFts: config?.search.weightFts ?? defaults.search.weightFts,
    };
  }

  async execute(options: SearchToolOptions): Promise<SearchToolResult> {
    const {
      library,
      version,
      query,
      limit = 5,
      exactMatch = false,
      perLibrary,
    } = options;

    // Validate required inputs
    if (library !== undefined && (typeof library !== "string" || library.trim() === "")) {
      throw new ValidationError(
        "Library must be a non-empty string. Omit it to search every library.",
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

    if (
      perLibrary !== undefined &&
      (typeof perLibrary !== "number" ||
        !Number.isInteger(perLibrary) ||
        perLibrary < 1 ||
        perLibrary > 100)
    ) {
      throw new ValidationError(
        "perLibrary must be a whole number between 1 and 100.",
        this.constructor.name,
      );
    }

    // A plain name takes the single-library path without listing the index,
    // so its output and errors are what they always were.
    const names =
      library !== undefined && !isLibraryPattern(library)
        ? [library]
        : resolveLibraries(
            library,
            (await this.docService.listLibraries()).map((entry) => entry.library),
            this.constructor.name,
          );

    try {
      if (names.length === 1) {
        const results = await this.searchLibrary(
          names[0],
          version,
          query,
          perLibrary ?? limit,
          exactMatch,
        );
        return { results: results.map(withoutAbsoluteScores) };
      }

      return await this.searchLibraries(names, {
        version,
        query,
        limit,
        exactMatch,
        perLibrary,
      });
    } catch (error) {
      logger.error(
        `❌ Search failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
      throw error;
    }
  }

  /**
   * Searches several libraries and returns their results as one list ranked by
   * absolute relevance, or grouped by library when `perLibrary` is set.
   * A library with nothing to search for the request is left out: no matching
   * version and no unversioned documents, or nothing indexed yet.
   */
  private async searchLibraries(
    names: string[],
    options: Required<Pick<SearchToolOptions, "query" | "limit" | "exactMatch">> &
      Pick<SearchToolOptions, "version" | "perLibrary">,
  ): Promise<SearchToolResult> {
    const { version, query, limit, exactMatch, perLibrary } = options;
    if (exactMatch && (!version || version === "latest")) {
      throw new ValidationError("An exact match needs a version.", this.constructor.name);
    }

    logger.info(`🔍 Searching ${names.length} libraries for: ${query}`);
    const perLibraryResults: StoreSearchResult[][] = [];
    for (const name of names) {
      try {
        const results = await this.searchLibrary(
          name,
          version,
          query,
          perLibrary ?? limit,
          exactMatch,
        );
        perLibraryResults.push(results.map((result) => ({ ...result, library: name })));
      } catch (error) {
        if (!isNothingToSearch(error)) {
          throw error;
        }
        logger.debug(
          `Skipped ${name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (perLibraryResults.length === 0) {
      throw new ValidationError(
        version
          ? `None of the ${names.length} libraries has a version matching '${version}'.`
          : `None of the ${names.length} libraries has an indexed version.`,
        this.constructor.name,
      );
    }

    const candidates = perLibraryResults.flat();
    const ranked =
      perLibrary === undefined
        ? rankMergedResults(candidates, this.weights).slice(0, limit)
        : candidates;
    logger.info(`✅ Found ${ranked.length} matching results`);
    return { results: ranked.map(withoutAbsoluteScores) };
  }

  /** Searches one library, resolving the version as `search_docs` always has. */
  private async searchLibrary(
    library: string,
    version: string | undefined,
    query: string,
    limit: number,
    exactMatch: boolean,
  ): Promise<StoreSearchResult[]> {
    // When exactMatch is true, version must be specified and not 'latest'
    if (exactMatch && (!version || version === "latest")) {
      // Get available *detailed* versions for error message
      await this.docService.validateLibraryExists(library);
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

    // 1. Validate library exists first
    await this.docService.validateLibraryExists(library);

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
    logger.info(`✅ Found ${results.length} matching results`);

    return results;
  }
}

/**
 * Whether a library has nothing to search: the store says so, or a remote
 * worker does, as a tRPC `NOT_FOUND` that has lost the store's error class.
 */
function isNothingToSearch(error: unknown): boolean {
  return (
    error instanceof VersionNotFoundInStoreError ||
    error instanceof LibraryNotFoundInStoreError ||
    (error as { data?: { code?: unknown } } | null)?.data?.code === "NOT_FOUND"
  );
}

/** Drops the scores that only the ranking of several libraries needs. */
function withoutAbsoluteScores(result: StoreSearchResult): StoreSearchResult {
  const { vecScore, ftsScore, ...rest } = result;
  return rest;
}
