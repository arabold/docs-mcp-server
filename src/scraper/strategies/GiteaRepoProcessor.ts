import type { AppConfig } from "../../utils/config";
import { logger } from "../../utils/logger";
import { MimeTypeUtils } from "../../utils/mimeTypeUtils";
import { HttpFetcher } from "../fetcher";
import { FetchStatus, type RawContent } from "../fetcher/types";
import { PipelineFactory } from "../pipelines/PipelineFactory";
import type { ContentPipeline, PipelineResult } from "../pipelines/types";
import type { QueueItem } from "../types";
import { ScrapeMode, type ScraperOptions } from "../types";
import type { ProcessItemResult } from "./BaseScraperStrategy";
import { rethrowAsGiteaAuthError } from "./gitea-auth";

/** What a Gitea web URL names with its `/src/<kind>/<ref>` part. */
export type GiteaRefKind = "branch" | "tag" | "commit";

/** A repository at one ref on one Gitea or Forgejo host. */
export interface GiteaRepoRef {
  /** Scheme and host of the instance, e.g. `https://git.example.org`. */
  origin: string;
  owner: string;
  repo: string;
  /** Whether `ref` is a branch, a tag or a commit. */
  kind: GiteaRefKind;
  /** The branch or tag name, or the commit SHA. May contain slashes. Used in page URLs and labels only. */
  ref: string;
  /**
   * The commit `ref` pointed at when the scrape started. Tree and raw file
   * requests use it, so a ref with slashes never appears in their paths and one
   * scrape reads one snapshot.
   */
  commitSha: string;
}

/** An entry of the Gitea git tree API. */
export interface GiteaTreeItem {
  path: string;
  /** `blob` is a file, `tree` a folder, `commit` a submodule. */
  type: string;
  sha: string;
  size?: number;
}

/** One page of the Gitea git tree API. */
export interface GiteaTreeResponse {
  sha?: string;
  tree?: GiteaTreeItem[] | null;
  truncated?: boolean;
}

/**
 * Percent-encodes each segment of a repository path, keeping the slashes.
 *
 * @param path A repository path or a ref name, with `/` between segments.
 * @returns The path as it appears in a URL.
 */
export function encodeRepoPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/**
 * Builds the web URL a repository file is stored under:
 * `https://<host>/<owner>/<repo>/src/<branch|tag|commit>/<ref>/<path>`.
 *
 * @param target The repository and ref.
 * @param filePath The file's path in the repository.
 * @returns A clickable URL that stays the same across refreshes.
 */
export function giteaPageUrl(target: GiteaRepoRef, filePath: string): string {
  return `${giteaWebPrefix(target)}${encodeRepoPath(filePath)}`;
}

/**
 * Builds the URL up to the path of a file in the repository, ending in `/`.
 *
 * @param target The repository and ref.
 * @returns The prefix every stored page URL of this repository and ref starts with.
 */
export function giteaWebPrefix(target: GiteaRepoRef): string {
  const { origin, owner, repo, kind, ref } = target;
  return `${origin}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/src/${kind}/${encodeRepoPath(ref)}/`;
}

/**
 * Builds a URL of the instance's REST API for a repository.
 *
 * @param target The repository (the ref is not used).
 * @param suffix What follows `/repos/<owner>/<repo>`, such as `/git/trees/main`.
 * @returns The API URL.
 */
export function giteaApiUrl(
  target: Pick<GiteaRepoRef, "origin" | "owner" | "repo">,
  suffix = "",
): string {
  const { origin, owner, repo } = target;
  return `${origin}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
}

/**
 * GiteaRepoProcessor fetches and processes single files of a Gitea or Forgejo
 * repository. A file is read through the raw file API at the scrape's commit, with
 * the stored ETag so an unchanged file answers 304, and is stored under its web
 * URL.
 *
 * This processor is stateless; the strategy tells it which repository file to
 * process.
 */
export class GiteaRepoProcessor {
  private readonly httpFetcher: HttpFetcher;
  private readonly pipelines: ContentPipeline[];

  constructor(config: AppConfig) {
    this.httpFetcher = new HttpFetcher(config.scraper);
    this.pipelines = PipelineFactory.createStandardPipelines(config);
  }

  /**
   * Fetches the raw content of a file through the Gitea raw file API.
   */
  private async fetchFileContent(
    target: GiteaRepoRef,
    filePath: string,
    etag?: string | null,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<RawContent> {
    const rawUrl = `${giteaApiUrl(target, `/raw/${encodeRepoPath(filePath)}`)}?ref=${encodeURIComponent(target.commitSha)}`;

    let rawContent: RawContent;
    try {
      rawContent = await this.httpFetcher.fetch(rawUrl, { signal, etag, headers });
    } catch (error) {
      rethrowAsGiteaAuthError(error, `${target.owner}/${target.repo}`);
      throw error;
    }

    // Override a generic 'text/plain' or 'application/octet-stream' MIME type with file extension-based detection
    const detectedMimeType = MimeTypeUtils.detectMimeTypeFromPath(filePath);
    if (
      detectedMimeType &&
      (rawContent.mimeType === "text/plain" ||
        rawContent.mimeType === "application/octet-stream")
    ) {
      return { ...rawContent, mimeType: detectedMimeType };
    }

    return rawContent;
  }

  /**
   * Processes one repository file.
   *
   * @param item The queue item; its ETag makes the request conditional.
   * @param target The repository and ref the file belongs to.
   * @param filePath The file's path in the repository.
   * @param options Scraper options for this crawl.
   * @param headers Authentication headers for the instance.
   * @param signal Cancels the request.
   * @returns The processed page, or the fetch status (not modified, not found) for the crawl to act on.
   */
  async process(
    item: QueueItem,
    target: GiteaRepoRef,
    filePath: string,
    options: ScraperOptions,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<ProcessItemResult> {
    const rawContent = await this.fetchFileContent(
      target,
      filePath,
      item.etag,
      headers,
      signal,
    );

    // Return the status directly - BaseScraperStrategy handles NOT_MODIFIED and NOT_FOUND
    if (rawContent.status !== FetchStatus.SUCCESS) {
      return { url: item.url, links: [], status: rawContent.status };
    }

    let processed: PipelineResult | undefined;

    for (const pipeline of this.pipelines) {
      const contentBuffer = Buffer.isBuffer(rawContent.content)
        ? rawContent.content
        : Buffer.from(rawContent.content);
      if (pipeline.canProcess(rawContent.mimeType || "text/plain", contentBuffer)) {
        logger.debug(
          `Selected ${pipeline.constructor.name} for content type "${rawContent.mimeType}" (${filePath})`,
        );

        // Force 'fetch' mode: raw files (e.g., HTML) have no dependencies
        // served next to them, so rendering them in a browser adds nothing
        // over direct parsing.
        const fetchOptions = { ...options, scrapeMode: ScrapeMode.Fetch };

        processed = await pipeline.process(rawContent, fetchOptions, this.httpFetcher);
        break;
      }
    }

    if (!processed) {
      logger.warn(
        `⚠️  Unsupported content type "${rawContent.mimeType}" for file ${filePath}. Skipping processing.`,
      );
      return { url: item.url, links: [], status: FetchStatus.SKIPPED };
    }

    for (const err of processed.errors ?? []) {
      logger.warn(`⚠️  Processing error for ${filePath}: ${err.message}`);
    }

    // Use filename as fallback if title is empty or not a string
    const filename = filePath.split("/").pop() || "Untitled";

    return {
      url: giteaPageUrl(target, filePath),
      title: processed.title?.trim() || filename || "Untitled",
      etag: rawContent.etag,
      lastModified: rawContent.lastModified,
      sourceContentType: rawContent.mimeType,
      contentType: processed.contentType || rawContent.mimeType,
      content: processed,
      links: [], // Always return empty links array for individual files
      status: FetchStatus.SUCCESS,
    };
  }

  /**
   * Cleanup resources used by this processor.
   */
  async cleanup(): Promise<void> {
    await Promise.allSettled(this.pipelines.map((pipeline) => pipeline.close()));
  }
}
