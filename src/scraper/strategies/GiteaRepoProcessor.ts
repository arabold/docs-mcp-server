import type { AppConfig } from "../../utils/config";
import { HttpFetcher } from "../fetcher";
import type { RawContent } from "../fetcher/types";
import { PipelineFactory } from "../pipelines/PipelineFactory";
import type { ContentPipeline } from "../pipelines/types";
import type { QueueItem, ScraperOptions } from "../types";
import type { ProcessItemResult } from "./BaseScraperStrategy";
import { rethrowAsGiteaAuthError } from "./gitea-auth";
import { processRepositoryFile, withDetectedMimeType } from "./repositoryFileProcessing";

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
      rethrowAsGiteaAuthError(error, `${target.owner}/${target.repo}`, target.origin);
      throw error;
    }

    // Override a generic 'text/plain' or 'application/octet-stream' MIME type with file extension-based detection
    return withDetectedMimeType(rawContent, filePath);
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

    return processRepositoryFile({
      item,
      rawContent,
      filePath,
      pageUrl: giteaPageUrl(target, filePath),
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
