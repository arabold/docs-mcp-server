import fs from "node:fs/promises";
import path from "node:path";
import type { ProgressCallback } from "../../types";
import { ScraperAccessPolicy } from "../../utils/accessPolicy";
import { type ArchiveAdapter, getArchiveAdapter } from "../../utils/archive";
import type { AppConfig } from "../../utils/config";
import { logger } from "../../utils/logger";
import { MimeTypeUtils } from "../../utils/mimeTypeUtils";
import { FileFetcher } from "../fetcher";
import { FetchStatus, type RawContent } from "../fetcher/types";
import { PipelineFactory } from "../pipelines/PipelineFactory";
import type { ContentPipeline, PipelineResult } from "../pipelines/types";
import type { QueueItem, ScraperOptions, ScraperProgressEvent } from "../types";
import { findRepositoryRootAbove, GitignoreFilter } from "../utils/gitignore";
import { BaseScraperStrategy, type ProcessItemResult } from "./BaseScraperStrategy";

/**
 * Orders two names by Unicode code point, which is the byte order of their
 * UTF-8 encoding, so the result is the same on every platform and locale.
 */
function compareCodePoints(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/**
 * LocalFileStrategy handles crawling and scraping of local files and folders using file:// URLs.
 *
 * Files are routed to the appropriate pipeline based on their detected MIME type:
 * `text/*` content (HTML, Markdown, plain text, source code such as `.js`/`.ts`/`.tsx`/`.css`)
 * is handled by the text/HTML/Markdown/source-code pipelines, while binary documents
 * (PDF, Office, OpenDocument, RTF, eBooks, Jupyter notebooks) are handled by the
 * `DocumentPipeline`. Other binary formats (images, etc.) fall through unprocessed
 * and are logged as unsupported.
 *
 * Supports include/exclude filters and percent-encoded paths.
 */
export class LocalFileStrategy extends BaseScraperStrategy {
  private readonly fileFetcher: FileFetcher;
  private readonly pipelines: ContentPipeline[];
  private readonly accessPolicy: ScraperAccessPolicy;
  private gitignoreFilter: GitignoreFilter | null = null;

  constructor(config: AppConfig) {
    super(config);
    this.fileFetcher = new FileFetcher(config.scraper);
    this.pipelines = PipelineFactory.createStandardPipelines(config);
    this.accessPolicy = new ScraperAccessPolicy(config.scraper.security);
  }

  async scrape(
    options: ScraperOptions,
    progressCallback: ProgressCallback<ScraperProgressEvent>,
    signal?: AbortSignal,
  ): Promise<void> {
    this.gitignoreFilter = null;

    if (options.respectGitignore) {
      const resolvedRoot = await this.accessPolicy.resolveFileAccess(
        options.url,
        options.internalAllowedFileRoots,
      );
      try {
        const rootStats = await fs.stat(resolvedRoot.filePath);
        if (rootStats.isDirectory()) {
          this.gitignoreFilter = new GitignoreFilter(resolvedRoot.filePath);
          await this.warnAboutRulesAboveRoot(resolvedRoot.filePath);
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw error;
        }
      }
    }

    await super.scrape(options, progressCallback, signal);
  }

  /**
   * Warns when the indexed folder sits below a repository root, because the
   * rules in that repository's own `.gitignore` will not be applied. Only
   * `.gitignore` files at or below the indexed folder are read, so this is the
   * case where results differ most visibly from what `git status` would show.
   */
  private async warnAboutRulesAboveRoot(rootDirectory: string): Promise<void> {
    const repositoryRoot = await findRepositoryRootAbove(rootDirectory);
    if (!repositoryRoot) {
      return;
    }

    logger.warn(
      `⚠️  ${rootDirectory} is inside the Git repository at ${repositoryRoot}. ` +
        `Only .gitignore files at or below the indexed folder are applied, so any ` +
        `rules higher up in that repository are ignored. Index the repository root ` +
        `to apply them.`,
    );
  }

  /**
   * Whether a path is excluded by the active `.gitignore` cascade.
   *
   * Git records a symlink as a blob and never as a directory, so a
   * directory-only rule (`link/`) never matches one however it resolves —
   * only a plain path rule (`link`) does. Testing links as paths therefore
   * both matches Git and means a gitignored link is skipped without its
   * target ever being touched.
   *
   * A symlink to a directory that the crawler does follow still has its
   * *contents* pruned by a directory-only rule, because the enclosing
   * directory is matched as a directory when its rule context is built.
   */
  private async isGitignored(
    targetPath: string,
    stats: Awaited<ReturnType<typeof fs.lstat>>,
  ): Promise<boolean> {
    return (
      this.gitignoreFilter?.isIgnored(
        targetPath,
        !stats.isSymbolicLink() && stats.isDirectory(),
      ) ?? false
    );
  }

  /**
   * Result for a path skipped by `.gitignore`. A page already in the index
   * reports as deleted so the refresh removes it; one that was never indexed
   * simply contributes nothing.
   */
  private gitignoredResult(item: QueueItem): ProcessItemResult {
    return {
      url: item.url,
      links: [],
      status: item.pageId === undefined ? FetchStatus.SUCCESS : FetchStatus.NOT_FOUND,
    };
  }

  async processItem(
    item: QueueItem,
    options: ScraperOptions,
    _signal?: AbortSignal,
  ): Promise<ProcessItemResult> {
    const resolvedAccess = await this.accessPolicy.resolveFileAccess(
      item.url,
      options.internalAllowedFileRoots,
    );
    const filePath = resolvedAccess.filePath;

    let stats: Awaited<ReturnType<typeof fs.stat>> | null = null;
    let archivePath: string | null = null;
    let innerPath: string | null = null;
    let archiveAdapter: ArchiveAdapter | null = null;

    try {
      try {
        // With filtering on, look at the link itself first: a gitignored
        // symlink must be skipped without resolving what it points at.
        const pathStats = this.gitignoreFilter
          ? await fs.lstat(filePath)
          : await fs.stat(filePath);

        if (await this.isGitignored(filePath, pathStats)) {
          logger.debug(`Skipping gitignored path: ${filePath}`);
          return this.gitignoredResult(item);
        }

        stats = pathStats.isSymbolicLink() ? await fs.stat(filePath) : pathStats;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          // File not found or path component is not a directory (maybe archive traversal)
          // Check if it's a virtual path inside an archive
          const resolved = await this.resolveVirtualPath(filePath);
          if (resolved.archive && resolved.inner && resolved.adapter) {
            archivePath = resolved.archive;
            innerPath = resolved.inner;
            archiveAdapter = resolved.adapter;
          } else {
            logger.info(`✓ File deleted or not available: ${filePath}`);
            return {
              url: item.url,
              links: [],
              status: FetchStatus.NOT_FOUND,
            };
          }
        } else {
          throw error;
        }
      }

      // An archive member has no filesystem entry of its own, so the physical
      // archive decides for everything inside it.
      if (
        !stats &&
        archivePath &&
        this.gitignoreFilter &&
        (await this.gitignoreFilter.isIgnored(archivePath, false))
      ) {
        logger.debug(`Skipping gitignored path: ${archivePath}`);
        return this.gitignoredResult(item);
      }

      // Handle physical directory
      if (stats?.isDirectory()) {
        // Pages get their row ids in crawl order, which search uses to break
        // score ties. fs.readdir happens to return names in byte order on
        // macOS and Linux but in NTFS order (case-insensitive) on Windows, and
        // Node promises neither, so sort explicitly to crawl the same way on
        // every platform.
        const contents = (await fs.readdir(filePath)).sort(compareCodePoints);
        const visibleContents = this.config.scraper.security.fileAccess.includeHidden
          ? contents
          : contents.filter((name) => !name.startsWith("."));
        // Only return links that pass shouldProcessUrl
        const linkEntries = await Promise.all(
          visibleContents.map(async (name) => {
            const entryPath = path.join(filePath, name);
            const followSymlinks = this.config.scraper.security.fileAccess.followSymlinks;
            let entryStats: Awaited<ReturnType<typeof fs.lstat>> | null = null;

            if (!followSymlinks || this.gitignoreFilter) {
              entryStats = await fs.lstat(entryPath).catch(() => null);
            }

            if (!followSymlinks && entryStats?.isSymbolicLink()) {
              return null;
            }

            if (this.gitignoreFilter) {
              // An entry we cannot stat is skipped rather than failing the
              // whole directory: it may have been removed mid-crawl, or sit in
              // a directory that is listable but not searchable.
              if (!entryStats) {
                logger.debug(`Skipping unreadable directory entry: ${entryPath}`);
                return null;
              }

              if (await this.isGitignored(entryPath, entryStats)) {
                logger.debug(`Skipping gitignored path: ${entryPath}`);
                return null;
              }
            }

            // Construct valid file URL using URL class to ensure proper encoding and structure
            const url = new URL(`file://${entryPath.replace(/\\/g, "/")}`);
            // Ensure we always have file:/// format (empty host)
            if (url.hostname !== "") {
              url.pathname = `/${url.hostname}${url.pathname}`;
              url.hostname = "";
            }

            return url.href;
          }),
        );
        const links = linkEntries
          .filter((url): url is string => Boolean(url))
          .filter((url) => {
            const allowed = this.shouldProcessUrl(url, options);
            if (!allowed) {
              logger.debug(`Skipping out-of-scope link: ${url}`);
            }
            return allowed;
          });

        logger.debug(
          `Found ${links.length} files in ${filePath} (from ${visibleContents.length} entries)`,
        );
        return { url: item.url, links, isContainer: true, status: FetchStatus.SUCCESS };
      }

      // Check if the file itself is an archive (Root Archive)
      if (stats?.isFile()) {
        const adapter = await getArchiveAdapter(filePath);
        if (adapter) {
          logger.info(`📦 Detected archive file: ${filePath}`);
          try {
            const links: string[] = [];
            for await (const entry of adapter.listEntries()) {
              // Validate entry path to prevent Zip Slip
              if (entry.path.includes("..")) {
                logger.warn(`⚠️  Skipping unsafe archive entry path: ${entry.path}`);
                continue;
              }

              // Create virtual URL: file:///path/to/archive.zip/entry/path
              // Ensure entry path doesn't start with / to avoid double slash issues
              const entryPath = entry.path.replace(/^\//, "");

              // Normalize windows separators if any in entry path (rare in standard zips but possible in display)
              const fullVirtualPath = path.join(filePath, entryPath).replace(/\\/g, "/");
              const virtualUrl = new URL(`file://${fullVirtualPath}`);
              if (virtualUrl.hostname !== "") {
                virtualUrl.pathname = `/${virtualUrl.hostname}${virtualUrl.pathname}`;
                virtualUrl.hostname = "";
              }

              if (
                this.shouldProcessUrl(virtualUrl.href, options) &&
                this.isVisibleArchiveEntry(entry.path)
              ) {
                links.push(virtualUrl.href);
              }
            }
            logger.debug(`Found ${links.length} entries in archive ${filePath}`);
            return {
              url: item.url,
              links,
              isContainer: true,
              status: FetchStatus.SUCCESS,
            };
          } catch (err) {
            logger.error(`❌ Failed to list archive ${filePath}: ${err}`);
            // Treat as binary file or fail?
            // If listing fails, maybe just fall through to standard processing (which will likely ignore it)
          } finally {
            await adapter.close();
          }
        }
      }

      // Handle Virtual Archive Path (inner file)
      if (archivePath && innerPath && archiveAdapter) {
        // Validate inner path for Zip Slip
        if (innerPath.includes("..")) {
          logger.warn(`⚠️  Detected unsafe virtual path traversal: ${innerPath}`);
          return {
            url: item.url,
            links: [],
            status: FetchStatus.NOT_FOUND,
          };
        }
        return await this.processArchiveEntry(
          item,
          archivePath,
          innerPath,
          archiveAdapter,
          options,
        );
      }

      const rawContent: RawContent = await this.fileFetcher.fetch(item.url, {
        etag: item.etag,
      });

      // Handle NOT_MODIFIED status (file hasn't changed)
      if (rawContent.status === FetchStatus.NOT_MODIFIED) {
        logger.debug(`✓ File unchanged: ${filePath}`);
        return { url: rawContent.source, links: [], status: FetchStatus.NOT_MODIFIED };
      }

      return await this.processContent(item.url, filePath, rawContent, options);
    } finally {
      if (archiveAdapter) {
        await archiveAdapter.close();
      }
    }
  }

  /**
   * Resolves a path that might be inside an archive.
   * Returns the archive path and the inner path if found.
   */
  private async resolveVirtualPath(fullPath: string): Promise<{
    archive: string | null;
    inner: string | null;
    adapter: ArchiveAdapter | null;
  }> {
    let currentPath = fullPath;
    while (
      currentPath !== "/" &&
      currentPath !== "." &&
      path.dirname(currentPath) !== currentPath
    ) {
      const dirname = path.dirname(currentPath);

      try {
        const stats = await fs.stat(currentPath);
        if (stats.isFile()) {
          // Found a file part of the path. Check if it is an archive.
          const adapter = await getArchiveAdapter(currentPath);
          if (adapter) {
            // We return the OPEN adapter to avoid reopening it
            const inner = fullPath
              .substring(currentPath.length)
              .replace(/^\/+/, "")
              .replace(/^\\+/, "");
            return { archive: currentPath, inner, adapter };
          }
        }
        // If it exists and is not an archive (or is a dir), then the path is just wrong/missing
        // because we started from a full path that didn't exist (ENOENT), and walked up.
        // If we hit a real directory or real file that isn't an archive, we stop.
        return { archive: null, inner: null, adapter: null };
      } catch (_e) {
        // Path segment doesn't exist, go up
        currentPath = dirname;
      }
    }
    return { archive: null, inner: null, adapter: null };
  }

  private isVisibleArchiveEntry(entryPath: string): boolean {
    if (this.config.scraper.security.fileAccess.includeHidden) {
      return true;
    }

    return !entryPath
      .split(/[\\/]+/)
      .filter(Boolean)
      .some((segment) => segment.startsWith("."));
  }

  private async processArchiveEntry(
    item: QueueItem,
    archivePath: string,
    innerPath: string,
    adapter: ArchiveAdapter,
    options: ScraperOptions,
  ): Promise<ProcessItemResult> {
    logger.debug(`Reading archive entry: ${innerPath} inside ${archivePath}`);

    try {
      const contentBuffer = await adapter.getContent(innerPath);

      // Detect mime type based on inner filename using MimeTypeUtils for consistent detection
      const mimeType =
        MimeTypeUtils.detectMimeTypeFromPath(innerPath) || "application/octet-stream";

      const rawContent: RawContent = {
        source: item.url,
        content: contentBuffer,
        mimeType,
        status: FetchStatus.SUCCESS,
        lastModified: new Date().toISOString(), // Archive entries don't easily give mod time in generic way, defaulting
        etag: undefined, // Could hash content?
      };

      return this.processContent(
        item.url,
        `${archivePath}/${innerPath}`,
        rawContent,
        options,
      );
    } catch (err) {
      logger.warn(
        `⚠️  Failed to read archive entry "${innerPath}" from archive "${archivePath}": ${err}`,
      );
      console.error(`DEBUG ERROR: ${err}`); // Force output to console
      return {
        url: item.url,
        links: [],
        status: FetchStatus.NOT_FOUND,
      };
    }
  }

  private async processContent(
    _url: string,
    displayPath: string,
    rawContent: RawContent,
    options: ScraperOptions,
  ): Promise<ProcessItemResult> {
    let processed: PipelineResult | undefined;

    for (const pipeline of this.pipelines) {
      if (pipeline.canProcess(rawContent.mimeType, rawContent.content)) {
        logger.debug(
          `Selected ${pipeline.constructor.name} for content type "${rawContent.mimeType}" (${displayPath})`,
        );
        processed = await pipeline.process(rawContent, options, this.fileFetcher);
        break;
      }
    }

    if (!processed) {
      logger.warn(
        `⚠️  Unsupported content type "${rawContent.mimeType}" for file ${displayPath}. Skipping processing.`,
      );
      return { url: rawContent.source, links: [], status: FetchStatus.SKIPPED };
    }

    for (const err of processed.errors ?? []) {
      logger.warn(`⚠️  Processing error for ${displayPath}: ${err.message}`);
    }

    // Use filename as fallback if title is empty or not a string
    const filename = path.basename(displayPath);
    const title = processed.title?.trim() || filename || null;

    // For local files, we don't follow links (no crawling within file content)
    // Return empty links array
    return {
      url: rawContent.source,
      title: title,
      etag: rawContent.etag,
      lastModified: rawContent.lastModified,
      sourceContentType: rawContent.mimeType,
      contentType: processed.contentType || rawContent.mimeType,
      content: processed,
      links: [],
      status: FetchStatus.SUCCESS,
    };
  }

  /**
   * Cleanup resources used by this strategy, specifically the pipeline browser instances.
   */
  async cleanup(): Promise<void> {
    await Promise.allSettled(this.pipelines.map((pipeline) => pipeline.close()));
  }
}
