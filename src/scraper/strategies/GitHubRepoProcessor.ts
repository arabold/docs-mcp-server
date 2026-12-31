import type { AppConfig } from "../../utils/config";
import { HttpFetcher } from "../fetcher";
import type { RawContent } from "../fetcher/types";
import { PipelineFactory } from "../pipelines/PipelineFactory";
import type { ContentPipeline } from "../pipelines/types";
import type { QueueItem, ScraperOptions } from "../types";
import type { ProcessItemResult } from "./BaseScraperStrategy";
import { processRepositoryFile, withDetectedMimeType } from "./repositoryFileProcessing";

export interface GitHubRepoInfo {
  owner: string;
  repo: string;
  branch?: string;
  subPath?: string;
}

export interface GitHubTreeItem {
  path: string;
  type: "blob" | "tree";
  sha: string;
  size?: number;
  url: string;
}

export interface GitHubTreeResponse {
  sha: string;
  url: string;
  tree: GitHubTreeItem[];
  truncated: boolean;
}

/**
 * GitHubRepoProcessor handles processing individual files from GitHub repositories.
 * It processes HTTPS blob URLs (https://github.com/owner/repo/blob/branch/filepath).
 *
 * This processor is stateless and contains the core logic from GitHubRepoScraperStrategy.
 */
export class GitHubRepoProcessor {
  private readonly httpFetcher: HttpFetcher;
  private readonly pipelines: ContentPipeline[];

  constructor(config: AppConfig) {
    this.httpFetcher = new HttpFetcher(config.scraper);
    this.pipelines = PipelineFactory.createStandardPipelines(config);
  }

  /**
   * Parses an HTTPS blob URL to extract repository information.
   * Format: https://github.com/owner/repo/blob/branch/filepath
   */
  parseHttpsBlobUrl(url: string): GitHubRepoInfo & { filePath: string } {
    const parsedUrl = new URL(url);
    const segments = parsedUrl.pathname.split("/").filter(Boolean);

    // Expected format: /owner/repo/blob/branch/filepath
    if (segments.length < 5 || segments[2] !== "blob") {
      throw new Error(
        `Invalid GitHub blob URL format. Expected: https://github.com/owner/repo/blob/branch/filepath. Got: ${url}`,
      );
    }

    const owner = segments[0];
    const repo = segments[1];
    const branch = segments[3];
    const filePath = segments.slice(4).join("/");

    return { owner, repo, branch, filePath };
  }

  /**
   * Fetches the raw content of a file from GitHub.
   */
  private async fetchFileContent(
    repoInfo: GitHubRepoInfo,
    filePath: string,
    etag?: string | null,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<RawContent> {
    const { owner, repo, branch } = repoInfo;
    const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`;

    const rawContent = await this.httpFetcher.fetch(rawUrl, { signal, etag, headers });

    // Override GitHub's generic 'text/plain' or 'application/octet-stream' MIME type with file extension-based detection
    return withDetectedMimeType(rawContent, filePath);
  }

  /**
   * Processes a single GitHub repository file from an HTTPS blob URL.
   */
  async process(
    item: QueueItem,
    options: ScraperOptions,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<ProcessItemResult> {
    // Parse the HTTPS blob URL to extract repository info and file path
    const repoInfo = this.parseHttpsBlobUrl(item.url);
    const { owner, repo, branch, filePath } = repoInfo;

    // Fetch the file content from raw.githubusercontent.com
    const rawContent = await this.fetchFileContent(
      { owner, repo, branch },
      filePath,
      item.etag,
      headers,
      signal,
    );

    // Create document with GitHub-specific metadata
    return processRepositoryFile({
      item,
      rawContent,
      filePath,
      pageUrl: `https://github.com/${owner}/${repo}/blob/${branch}/${filePath}`,
      options,
      pipelines: this.pipelines,
      httpFetcher: this.httpFetcher,
    });
  }

  /**
   * Cleanup resources used by this processor.
   */
  async cleanup(): Promise<void> {
    await Promise.allSettled(this.pipelines.map((pipeline) => pipeline.close()));
  }
}
