import type { AppConfig } from "../utils/config";
import { createContentAssemblyStrategy } from "./assembly/ContentAssemblyStrategyFactory";
import type { DocumentStore } from "./DocumentStore";
import {
  type DbChunkRank,
  type DbPageChunk,
  normalizeVersionLabel,
  type SearchFallbackWarning,
  type SearchOutcome,
  type StoreSearchResult,
} from "./types";

/** Attaches the fallback warning only when one exists. */
function withWarning(
  outcome: SearchOutcome,
  warning?: SearchFallbackWarning,
): SearchOutcome {
  if (warning) {
    outcome.warning = warning;
  }
  return outcome;
}

export class DocumentRetrieverService {
  private documentStore: DocumentStore;
  private config: AppConfig;

  constructor(documentStore: DocumentStore, config: AppConfig) {
    this.documentStore = documentStore;
    this.config = config;
  }

  /**
   * Searches for documents and expands the context around the matches using content-type-aware strategies.
   * @param library The library name.
   * @param version The library version.
   * @param query The search query.
   * @param limit The optional limit for the initial search results.
   * @returns The search results with their content assembled according to content type,
   *          and a warning when only keyword matches were available.
   */
  async search(
    library: string,
    version: string | null | undefined,
    query: string,
    limit?: number,
  ): Promise<SearchOutcome> {
    const normalizedVersion = normalizeVersionLabel(version);

    const { results: initialResults, warning } =
      await this.documentStore.findByContentWithWarning(
        library,
        normalizedVersion,
        query,
        limit ?? 10,
      );

    if (initialResults.length === 0) {
      return withWarning({ results: [] }, warning);
    }

    // Group initial results by URL
    const resultsByUrl = this.groupResultsByUrl(initialResults);

    // Process each URL group with appropriate strategy
    const results: StoreSearchResult[] = [];
    for (const [url, urlResults] of resultsByUrl.entries()) {
      // Cluster chunks based on distance
      const clusters = this.clusterChunksByDistance(urlResults);

      // Process each cluster as a separate result
      for (const cluster of clusters) {
        const result = await this.processUrlGroup(
          library,
          normalizedVersion,
          url,
          cluster,
        );
        results.push(result);
      }
    }

    // Sort all results by score descending
    // This ensures that if a highly relevant chunk was split from a less relevant one,
    // the highly relevant one appears first in the final list.
    results.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

    return withWarning({ results }, warning);
  }

  /**
   * Groups search results by URL.
   */
  private groupResultsByUrl(
    results: (DbPageChunk & DbChunkRank)[],
  ): Map<string, (DbPageChunk & DbChunkRank)[]> {
    const resultsByUrl = new Map<string, (DbPageChunk & DbChunkRank)[]>();

    for (const result of results) {
      const url = result.url;
      if (!resultsByUrl.has(url)) {
        resultsByUrl.set(url, []);
      }
      const urlResults = resultsByUrl.get(url);
      if (urlResults) {
        urlResults.push(result);
      }
    }

    return resultsByUrl;
  }

  /**
   * Processes a group of search results from the same URL using appropriate strategy.
   */
  private async processUrlGroup(
    library: string,
    version: string,
    url: string,
    initialChunks: (DbPageChunk & DbChunkRank)[],
  ): Promise<StoreSearchResult> {
    // Extract processed and source MIME types from page-level fields.
    // Convert null to undefined for consistency.
    const mimeType =
      initialChunks.length > 0 ? (initialChunks[0].content_type ?? undefined) : undefined;
    const sourceMimeType =
      initialChunks.length > 0
        ? (initialChunks[0].source_content_type ?? undefined)
        : undefined;
    // The identity can be one this crawl derived rather than one the site
    // serves, so a caller linking to the source needs the location that
    // actually answered. Undefined when the two coincide.
    const contentUrl =
      initialChunks.length > 0 ? (initialChunks[0].content_url ?? undefined) : undefined;

    // Find the maximum score from the initial results
    const maxScore = Math.max(...initialChunks.map((chunk) => chunk.score));

    // Create appropriate assembly strategy based on content type
    const strategy = createContentAssemblyStrategy(mimeType, this.config);

    // Use strategy to select and assemble chunks
    const selectedChunks = await strategy.selectChunks(
      library,
      version,
      initialChunks,
      this.documentStore,
    );

    const content = strategy.assembleContent(selectedChunks);

    return {
      url,
      contentUrl,
      content,
      score: maxScore,
      mimeType,
      sourceMimeType,
    };
  }

  /**
   * Clusters chunks based on their sort_order distance.
   * Chunks within maxChunkDistance of each other are grouped together.
   *
   * @param chunks The list of chunks to cluster (must be from the same URL).
   * @returns An array of chunk clusters, where each cluster is an array of chunks.
   */
  private clusterChunksByDistance(
    chunks: (DbPageChunk & DbChunkRank)[],
  ): (DbPageChunk & DbChunkRank)[][] {
    if (chunks.length === 0) return [];
    if (chunks.length === 1) return [chunks];

    // Sort chunks by sort_order, then by id for deterministic stability
    const sortedChunks = [...chunks].sort((a, b) => {
      const diff = a.sort_order - b.sort_order;
      if (diff !== 0) return diff;
      return a.id.localeCompare(b.id);
    });

    const clusters: (DbPageChunk & DbChunkRank)[][] = [];
    let currentCluster: (DbPageChunk & DbChunkRank)[] = [sortedChunks[0]];
    // Ensure maxChunkDistance is non-negative
    const maxChunkDistance = Math.max(0, this.config.assembly.maxChunkDistance);

    for (let i = 1; i < sortedChunks.length; i++) {
      const currentChunk = sortedChunks[i];
      const previousChunk = sortedChunks[i - 1];

      // Check distance between current and previous chunk
      const distance = currentChunk.sort_order - previousChunk.sort_order;

      if (distance <= maxChunkDistance) {
        // Close enough - add to current cluster
        currentCluster.push(currentChunk);
      } else {
        // Too far - start new cluster
        clusters.push(currentCluster);
        currentCluster = [currentChunk];
      }
    }

    // Add the last cluster
    clusters.push(currentCluster);

    return clusters;
  }
}
