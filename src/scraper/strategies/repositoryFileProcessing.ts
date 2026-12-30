import { logger } from "../../utils/logger";
import { MimeTypeUtils } from "../../utils/mimeTypeUtils";
import type { HttpFetcher } from "../fetcher";
import { FetchStatus, type RawContent } from "../fetcher/types";
import type { ContentPipeline, PipelineResult } from "../pipelines/types";
import type { QueueItem } from "../types";
import { ScrapeMode, type ScraperOptions } from "../types";
import type { ProcessItemResult } from "./BaseScraperStrategy";

/**
 * Replaces a generic `text/plain` or `application/octet-stream` MIME type of a
 * raw repository file with the one its file extension implies. Git hosts serve
 * raw files with a generic type, so the extension is the better evidence.
 *
 * @param rawContent The raw file as the host served it.
 * @param filePath The file's path in the repository.
 * @returns The content with the detected MIME type, or the content unchanged.
 */
export function withDetectedMimeType(
  rawContent: RawContent,
  filePath: string,
): RawContent {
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

/** What {@link processRepositoryFile} needs to turn a fetched file into a page. */
export interface RepositoryFileInput {
  /** The queue item the file was fetched for. */
  item: QueueItem;
  /** The fetched file; its MIME type is already the detected one. */
  rawContent: RawContent;
  /** The file's path in the repository. */
  filePath: string;
  /** The URL the page is stored under. */
  pageUrl: string;
  /** Scraper options for this crawl. */
  options: ScraperOptions;
  /** The pipelines to choose from, in order of preference. */
  pipelines: ContentPipeline[];
  /** The fetcher the pipelines use for the resources of a file. */
  httpFetcher: HttpFetcher;
}

/**
 * Turns a fetched repository file into a stored page. It picks the first
 * pipeline that accepts the content, processes it, and builds the result the
 * crawl stores. GitHub and Gitea repositories share it.
 *
 * Pipelines run in `fetch` mode: raw files (such as HTML) have no dependencies
 * served next to them, so rendering them in a browser adds nothing over direct
 * parsing.
 *
 * @param input The fetched file and where it belongs.
 * @returns The page, or the fetch status (not modified, not found) or `SKIPPED` for the crawl to act on.
 */
export async function processRepositoryFile(
  input: RepositoryFileInput,
): Promise<ProcessItemResult> {
  const { item, rawContent, filePath, pageUrl, options, pipelines, httpFetcher } = input;

  // Return the status directly - BaseScraperStrategy handles NOT_MODIFIED and NOT_FOUND
  if (rawContent.status !== FetchStatus.SUCCESS) {
    return { url: item.url, links: [], status: rawContent.status };
  }

  let processed: PipelineResult | undefined;

  for (const pipeline of pipelines) {
    const contentBuffer = Buffer.isBuffer(rawContent.content)
      ? rawContent.content
      : Buffer.from(rawContent.content);
    if (pipeline.canProcess(rawContent.mimeType || "text/plain", contentBuffer)) {
      logger.debug(
        `Selected ${pipeline.constructor.name} for content type "${rawContent.mimeType}" (${filePath})`,
      );

      const fetchOptions = { ...options, scrapeMode: ScrapeMode.Fetch };
      processed = await pipeline.process(rawContent, fetchOptions, httpFetcher);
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
    url: pageUrl,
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
