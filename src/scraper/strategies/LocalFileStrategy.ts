import fs from "node:fs/promises";
import path from "node:path";
import type { ProgressCallback } from "../../types";
import { fileUrlToPathLoose, ScraperAccessPolicy } from "../../utils/accessPolicy";
import { type ArchiveAdapter, getArchiveAdapter } from "../../utils/archive";
import type { AppConfig } from "../../utils/config";
import { logger } from "../../utils/logger";
import { MimeTypeUtils } from "../../utils/mimeTypeUtils";
import { escapeFilePath, type UrlNormalizerOptions } from "../../utils/url";
import { FileFetcher } from "../fetcher";
import { FetchStatus, type RawContent } from "../fetcher/types";
import { PipelineFactory } from "../pipelines/PipelineFactory";
import type { ContentPipeline, PipelineResult } from "../pipelines/types";
import type {
  LinkRejection,
  QueueItem,
  ScraperOptions,
  ScraperProgressEvent,
  ScrapeSummary,
} from "../types";
import {
  findRepositoryRootAbove,
  GitignoreFilter,
  isMissingPathError,
} from "../utils/gitignore";
import { evaluateUrlPatterns } from "../utils/patternMatcher";
import { BaseScraperStrategy, type ProcessItemResult } from "./BaseScraperStrategy";

/**
 * Orders two names by Unicode code point, which is the byte order of their
 * UTF-8 encoding, so the result is the same on every platform and locale.
 */
function compareCodePoints(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/**
 * Returns the `file:///` URL the crawl records for a local path.
 */
function toFileUrl(filePath: string): string {
  // Constructed with the URL class for proper encoding, then forced to an
  // empty host so the URL always reads `file:///...`.
  const url = new URL(`file://${escapeFilePath(filePath.replace(/\\/g, "/"))}`);
  if (url.hostname !== "") {
    url.pathname = `/${url.hostname}${url.pathname}`;
    url.hostname = "";
  }
  return url.href;
}

/**
 * Returns true if an archive entry path attempts Zip-Slip traversal (`..` path
 * segment) or specifies a Windows drive prefix, while permitting legitimate
 * filenames or directories containing consecutive dots (e.g. `a..b.md`,
 * `v1..v2/notes.md`).
 */
export function isUnsafeArchivePath(entryPath: string): boolean {
  const normalized = entryPath.replace(/\\/g, "/");
  if (/^[a-zA-Z]:/.test(normalized)) {
    return true;
  }
  return normalized.split("/").some((segment) => segment === "..");
}

/**
 * Returns the path segments of `target` below `root`, an empty list when they
 * are the same path, or null when `target` is not inside `root`.
 */
function relativeSegments(root: string, target: string): string[] | null {
  const relative = path.relative(root, target);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return relative.split(path.sep).filter(Boolean);
}

/**
 * What `lstat` tells about a path's own entry: whether it is a symlink or a
 * directory, `"missing"` when it does not exist, such as a member inside an
 * archive, or `"unreadable"` when it cannot be looked at.
 */
type EntryLookup = { symlink: boolean; directory: boolean } | "missing" | "unreadable";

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
  /**
   * Each path's own entry, per crawl. Siblings share their ancestors, so each
   * directory is looked at once rather than once for every entry below it.
   */
  private readonly entryLookups = new Map<string, Promise<EntryLookup>>();
  /** The `.gitignore` rules of this crawl, when `respectGitignore` is on. */
  private gitignoreFilter: GitignoreFilter | null = null;

  constructor(config: AppConfig) {
    super(config);
    this.fileFetcher = new FileFetcher(config.scraper);
    this.pipelines = PipelineFactory.createStandardPipelines(config);
    this.accessPolicy = new ScraperAccessPolicy(config.scraper.security);
  }

  protected override getUrlNormalizerOptions(
    scrapeOptions: ScraperOptions,
  ): UrlNormalizerOptions {
    // Local directories are container entries that yield child file links rather
    // than serving index.html themselves. Keep index filenames distinct so
    // `file:///dir/index.html` does not collapse onto the already-visited
    // `file:///dir` directory URL and get silently dropped.
    return {
      ...super.getUrlNormalizerOptions(scrapeOptions),
      removeIndex: false,
    };
  }

  async processItem(
    item: QueueItem,
    options: ScraperOptions,
    _signal?: AbortSignal,
  ): Promise<ProcessItemResult> {
    const resolvedAccess = await this.accessPolicy.resolveFileAccess(
      item.url,
      item.internalAllowedFileRoots,
    );
    const filePath = resolvedAccess.filePath;

    let stats: Awaited<ReturnType<typeof fs.stat>> | null = null;
    let archivePath: string | null = null;
    let innerPath: string | null = null;
    let archiveAdapter: ArchiveAdapter | null = null;

    try {
      try {
        stats = await fs.stat(filePath);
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

      // Handle physical directory
      if (stats?.isDirectory()) {
        // Pages get their row ids in crawl order, which search uses to break
        // score ties. fs.readdir happens to return names in byte order on
        // macOS and Linux but in NTFS order (case-insensitive) on Windows, and
        // Node promises neither, so sort explicitly to crawl the same way on
        // every platform.
        const contents = (await fs.readdir(filePath)).sort(compareCodePoints);
        // Hidden entries and symlinks are left out when the crawl admits links,
        // by `getExclusion`, so a refresh applies the same rule to stored pages.
        const links = contents.map((name) => {
          return toFileUrl(path.join(filePath, name));
        });

        logger.debug(`Found ${links.length} entries in ${filePath}`);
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
              if (isUnsafeArchivePath(entry.path)) {
                logger.warn(`⚠️  Skipping unsafe archive entry path: ${entry.path}`);
                continue;
              }

              // Create virtual URL: file:///path/to/archive.zip/entry/path
              // Ensure entry path doesn't start with / to avoid double slash issues
              const entryPath = entry.path.replace(/^\//, "");

              // Normalize windows separators if any in entry path (rare in standard zips but possible in display)
              const fullVirtualPath = path.join(filePath, entryPath).replace(/\\/g, "/");
              links.push(toFileUrl(fullVirtualPath));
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
        if (isUnsafeArchivePath(innerPath)) {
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

  /**
   * Judges a folder or archive by the exclude patterns only, since include
   * patterns name files. Excludes, besides what the patterns exclude, the
   * files the crawl would not reach: anything inside a folder or archive below the crawl root that an
   * exclude pattern names, anything below the crawl root with a hidden path
   * segment unless `includeHidden` is on, and anything reached through a
   * symlink below the crawl root unless `followSymlinks` is on, and anything
   * the crawl root's `.gitignore` files name when `respectGitignore` is on.
   * Archive members count their path inside the archive as segments.
   *
   * Segments at or above the crawl root are the user's own choice and are not
   * judged; the access policy decides whether that root may be read at all.
   *
   * @param url The `file://` URL to judge.
   * @param options Scraper options for this crawl.
   * @param context Internal allowlist roots the item carries.
   * @returns Why the crawl must not admit the URL, or null when it may.
   */
  protected override async getExclusion(
    url: string,
    options: ScraperOptions,
    context: { internalAllowedFileRoots?: string[] },
  ): Promise<LinkRejection | null> {
    const root = path.resolve(fileUrlToPathLoose(options.url));
    let segments: string[] | null;
    try {
      segments = relativeSegments(root, path.resolve(fileUrlToPathLoose(url)));
    } catch {
      // A malformed percent escape names no path below the root.
      segments = null;
    }

    // Before anything follows a link to its target: a gitignored link is
    // skipped without resolving it.
    if (segments && (await this.isGitignored(root, segments))) {
      return { check: "gitignore" };
    }

    // Include patterns name files, so a folder or archive is judged by the
    // exclude patterns only: `**/*.md` must not keep the crawl out of `sub/`.
    const patternRejection = (await this.isContainer(url))
      ? evaluateUrlPatterns(url, {
          excludePatterns: options.excludePatterns,
          rootDirectory: this.getPatternRootDirectory(url, options, context),
        })
      : await super.getExclusion(url, options, context);
    if (patternRejection) {
      return patternRejection;
    }

    if (!segments) {
      return null;
    }

    // A crawl reaches the file through each folder or archive below the root
    // and does not enter one an exclude pattern names, such as `**/private`.
    let ancestor = root;
    for (const segment of segments.slice(0, -1)) {
      ancestor = path.join(ancestor, segment);
      const ancestorUrl = toFileUrl(ancestor);
      const rejection = evaluateUrlPatterns(ancestorUrl, {
        excludePatterns: options.excludePatterns,
        rootDirectory: this.getPatternRootDirectory(ancestorUrl, options, context),
      });
      if (rejection) {
        return rejection;
      }
    }

    const { includeHidden, followSymlinks } = this.config.scraper.security.fileAccess;
    if (!includeHidden && segments.some((segment) => segment.startsWith("."))) {
      return { check: "hidden" };
    }

    if (!followSymlinks) {
      let current = root;
      for (const segment of segments) {
        current = path.join(current, segment);
        const entry = await this.lookUpEntry(current);
        if (typeof entry === "object" && entry.symlink) return { check: "symlink" };
      }
    }

    return null;
  }

  /**
   * Tells whether `url` names a folder or an archive, which the crawl enters
   * rather than indexes. A path that does not exist is neither.
   */
  private async isContainer(url: string): Promise<boolean> {
    try {
      const filePath = fileUrlToPathLoose(url);
      const stats = await fs.stat(filePath);
      return stats.isDirectory() || (await getArchiveAdapter(filePath)) !== null;
    } catch {
      return false;
    }
  }

  /**
   * Whether the active `.gitignore` rules name a path below the crawl root.
   * Symlinks are tested as plain paths, because Git records them as blobs, so a
   * directory-only rule (`link/`) never matches one. An archive member has no
   * entry of its own, so the archive file decides for it, as Git never looks
   * inside one. An entry that cannot be looked at is tested as a file, so the
   * rules still apply and anything else reports its own error when fetched.
   */
  private async isGitignored(root: string, segments: string[]): Promise<boolean> {
    if (!this.gitignoreFilter) {
      return false;
    }

    // The nearest path with an entry of its own: the target itself, or for an
    // archive member the archive file it sits in.
    for (let depth = segments.length; depth > 0; depth--) {
      const candidate = path.join(root, ...segments.slice(0, depth));
      const entry = await this.lookUpEntry(candidate);
      if (entry === "missing") continue;
      if (depth < segments.length && typeof entry === "object" && entry.directory) {
        break;
      }
      // `lstat` reports a symlink as a symlink, never as a directory.
      const isDirectory = typeof entry === "object" && entry.directory;
      return this.gitignoreFilter.isIgnored(candidate, isDirectory);
    }

    // A path that no longer exists, such as a deleted page on a refresh.
    return this.gitignoreFilter.isIgnored(path.join(root, ...segments), false);
  }

  /** Looks up a path's own entry, once per crawl. */
  private lookUpEntry(filePath: string): Promise<EntryLookup> {
    let lookup = this.entryLookups.get(filePath);
    if (!lookup) {
      lookup = fs.lstat(filePath).then(
        (stats): EntryLookup => ({
          symlink: stats.isSymbolicLink(),
          directory: stats.isDirectory(),
        }),
        (error: unknown): EntryLookup =>
          isMissingPathError(error) ? "missing" : "unreadable",
      );
      this.entryLookups.set(filePath, lookup);
    }
    return lookup;
  }

  /**
   * Runs the crawl with fresh entry lookups, so a link created or removed since
   * the last run is seen, and with the `.gitignore` rules as they are now.
   *
   * @param options Scraper options for this crawl.
   * @param progressCallback Receives each item's outcome.
   * @param signal Cancels the crawl.
   * @returns Why discovered links were rejected.
   */
  override async scrape(
    options: ScraperOptions,
    progressCallback: ProgressCallback<ScraperProgressEvent>,
    signal?: AbortSignal,
  ): Promise<ScrapeSummary> {
    this.entryLookups.clear();
    this.gitignoreFilter = options.respectGitignore
      ? await this.createGitignoreFilter(options)
      : null;
    try {
      return await super.scrape(options, progressCallback, signal);
    } finally {
      this.entryLookups.clear();
      this.gitignoreFilter = null;
    }
  }

  /**
   * Builds the `.gitignore` filter for a crawl rooted at a directory, and warns
   * when that directory sits below a repository root whose rules it cannot see.
   */
  private async createGitignoreFilter(
    options: ScraperOptions,
  ): Promise<GitignoreFilter | null> {
    const { filePath } = await this.accessPolicy.resolveFileAccess(options.url);
    const root = path.resolve(filePath);
    const rootStats = await fs.stat(root).catch((error: unknown) => {
      if (isMissingPathError(error)) return null;
      throw error;
    });
    if (!rootStats?.isDirectory()) {
      return null;
    }

    const repositoryRoot = await findRepositoryRootAbove(root);
    if (repositoryRoot) {
      logger.warn(
        `⚠️  ${root} is inside the Git repository at ${repositoryRoot}. ` +
          `Only .gitignore files at or below the indexed folder are applied, so any ` +
          `rules higher up in that repository are ignored. Index the repository root ` +
          `to apply them.`,
      );
    }
    return new GitignoreFilter(root);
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
        MimeTypeUtils.detectMimeTypeFromPath(escapeFilePath(innerPath)) ||
        "application/octet-stream";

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
