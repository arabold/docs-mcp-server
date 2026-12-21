import type {
  APIResponse,
  Browser,
  BrowserContext,
  ElementHandle,
  Frame,
  Page,
  Route,
} from "playwright";
import { ScraperAccessPolicy } from "../../utils/accessPolicy";
import { type AppConfig, defaults } from "../../utils/config";
import { firstErrorLine, RenderError } from "../../utils/errors";
import { logger } from "../../utils/logger";
import { MimeTypeUtils } from "../../utils/mimeTypeUtils";
import { withTimeout } from "../../utils/timeout";
import { isLoadableUrl } from "../../utils/url";
import { ManagedBrowser } from "../fetcher";
import {
  browserCookies,
  DEFAULT_BROWSER_USER_AGENT,
  getHeader,
  isCustomHeaderTarget,
  withoutCustomHeaders,
} from "../fetcher/headers";
import { ScrapeMode } from "../types";
import { SimpleMemoryCache } from "../utils/SimpleMemoryCache";
import { isBlockedSubresource } from "./subresourceBlocklist";
import type { ContentProcessorMiddleware, MiddlewareContext } from "./types";

/**
 * Shadow DOM mapping structure for non-invasive extraction
 */
interface ShadowMapping {
  shadowContent: string;
  hostTagName: string;
  hostClasses: string;
  hostId: string;
  hostOuterHTML: string;
  elementIndex: number;
  parentTagName: string;
  positionTop: number;
  positionLeft: number;
}

/**
 * Cached resource structure containing body and content type
 */
interface CachedResource {
  body: string;
  contentType: string;
}

/**
 * Most redirects a sub-resource fetch follows. Matches Playwright's own default
 * (20): the renderer follows redirects itself only to check every hop against
 * the access policy, not to change the allowed depth.
 */
const MAX_SUBRESOURCE_REDIRECTS = 20;

/** The Playwright objects a render opens, held where the caller can close them. */
interface RenderHandles {
  page: Page | null;
  browserContext: BrowserContext | null;
}

/**
 * Middleware to process HTML content using Playwright for rendering dynamic content,
 * *if* the scrapeMode option requires it ('playwright' or 'auto').
 * It updates `context.content` with the rendered HTML if Playwright runs.
 * Subsequent middleware (e.g., HtmlCheerioParserMiddleware) should handle parsing this content.
 *
 * This middleware also supports URLs with embedded credentials (user:password@host) and ensures
 * credentials are used for all same-origin resource requests (not just the main page) via HTTP Basic Auth.
 *
 * Custom headers from context.options.headers go to the page's requests on the site the scrape
 * asked for, and to no other site (see pageHeaders).
 */
export class HtmlPlaywrightMiddleware implements ContentProcessorMiddleware {
  private readonly managedBrowser: ManagedBrowser;
  private readonly config: AppConfig["scraper"];
  private readonly accessPolicy: ScraperAccessPolicy;

  // Static LRU cache for all fetched resources, shared across instances
  private static readonly resourceCache = new SimpleMemoryCache<string, CachedResource>(
    defaults.scraper.fetcher.maxCacheItems,
  );

  /**
   * @param config - Scraper settings (timeouts, network policy).
   * @param managedBrowser - The browser to render with; pass one to share it
   * with the browser fetcher.
   */
  constructor(config: AppConfig["scraper"], managedBrowser = new ManagedBrowser(config)) {
    this.config = config;
    this.managedBrowser = managedBrowser;
    this.accessPolicy = new ScraperAccessPolicy(config.security);
  }

  private async isRequestAllowed(url: string): Promise<boolean> {
    try {
      await this.accessPolicy.assertNetworkUrlAllowed(url);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Returns true if the request was handled (aborted) by the built-in tracker
   * blocklist; the caller should bail out of further processing in that case.
   * Returns false when the blocklist is disabled, when the request is a
   * top-level/iframe document navigation, or when no entry matches.
   */
  private async tryBlocklistAbort(route: Route, reqUrl: string): Promise<boolean> {
    if (!this.config.skipKnownTrackers) return false;
    if (route.request().resourceType() === "document") return false;
    const match = isBlockedSubresource(reqUrl);
    if (!match.blocked) return false;

    logger.debug(`Blocked sub-resource (${match.category}): ${reqUrl}`);
    try {
      await route.abort("blockedbyclient");
    } catch (error) {
      if (this.isRouteAlreadyHandledError(error)) {
        logger.debug(`Route already handled (blocklist abort): ${reqUrl}`);
        return true;
      }
      throw error;
    }
    return true;
  }

  private getPageTimeoutMs(): number {
    return this.config.pageTimeoutMs ?? defaults.scraper.pageTimeoutMs;
  }

  private getBrowserTimeoutMs(): number {
    return this.config.browserTimeoutMs ?? defaults.scraper.browserTimeoutMs;
  }

  /**
   * Upper bound for one page render. Navigation has its own timeout; the waits
   * and extraction after it share six page timeouts of headroom. Several of those
   * Playwright calls take no timeout at all, and a wedged Chromium leaves them
   * pending, so the whole render runs under this bound.
   */
  private getRenderTimeoutMs(): number {
    return this.getBrowserTimeoutMs() + 6 * this.getPageTimeoutMs();
  }

  /**
   * Closes the browser this middleware renders with.
   * Should be called during application shutdown.
   */
  async closeBrowser(): Promise<void> {
    await this.managedBrowser.close();
  }

  /**
   * Removes the page's routes and closes the page and its context, each within
   * the page timeout.
   *
   * @returns Whether the page and context closed. A route that fails to clear
   * is only logged: it says nothing about whether Chromium still responds.
   */
  private async cleanupPageAndContext(
    page: Page | null,
    browserContext: BrowserContext | null,
    source: string,
  ): Promise<boolean> {
    let closed = true;
    const timeoutMs = this.getPageTimeoutMs();

    if (page) {
      try {
        await withTimeout(
          page.unroute("**/*"),
          timeoutMs,
          `Playwright route cleanup for ${source}`,
        );
      } catch (error) {
        logger.warn(`⚠️  Playwright route cleanup failed for ${source}: ${error}`);
      }

      try {
        await withTimeout(page.close(), timeoutMs, `Playwright page close for ${source}`);
      } catch (error) {
        closed = false;
        logger.warn(`⚠️  Playwright page cleanup failed for ${source}: ${error}`);
      }
    }

    if (browserContext) {
      try {
        await withTimeout(
          browserContext.close(),
          timeoutMs,
          `Playwright browser context close for ${source}`,
        );
      } catch (error) {
        closed = false;
        logger.warn(`⚠️  Playwright context cleanup failed for ${source}: ${error}`);
      }
    }

    return closed;
  }

  /**
   * Injects the shadow DOM extractor script into the page.
   * This script performs non-invasive extraction that preserves document structure.
   * The extraction function is called just-in-time when content is actually needed, ensuring we capture
   * the final state of all shadow DOMs after page loading is complete.
   * Returns an array of shadow mappings directly (empty array = no shadow DOMs found).
   */
  private async injectShadowDOMExtractor(page: Page): Promise<void> {
    await page.addInitScript(`
      window.shadowExtractor = {
        extract() {
          // Extract shadow DOM mappings
          const shadowMappings = [];
          
          function createShadowMapping(root, depth = 0) {
            if (depth > 15) return;
            
            // Use TreeWalker to traverse in document order
            const walker = document.createTreeWalker(
              root,
              NodeFilter.SHOW_ELEMENT,
              null,
              false
            );
            
            let currentNode = walker.nextNode();
            while (currentNode) {
              const element = currentNode;
              if (element.shadowRoot) {
                try {
                  // Extract shadow DOM content without modifying anything
                  const shadowChildren = Array.from(element.shadowRoot.children);
                  const shadowHTML = shadowChildren.map(child => child.outerHTML).join('\\n');
                  
                  if (shadowHTML.trim()) {
                    // Get position info for precise insertion later
                    const rect = element.getBoundingClientRect();
                    const elementIndex = Array.from(element.parentNode?.children || []).indexOf(element);
                    
                    shadowMappings.push({
                      shadowContent: shadowHTML,
                      hostTagName: element.tagName,
                      hostClasses: element.className || '',
                      hostId: element.id || '',
                      hostOuterHTML: element.outerHTML,
                      elementIndex: elementIndex,
                      parentTagName: element.parentNode?.tagName || '',
                      positionTop: rect.top,
                      positionLeft: rect.left
                    });
                  }
                  
                  // Recursively process nested shadow DOMs
                  createShadowMapping(element.shadowRoot, depth + 1);
                  
                } catch (error) {
                  console.debug('Shadow DOM access error:', error);
                }
              }
              currentNode = walker.nextNode();
            }
          }
          
          createShadowMapping(document);
          
          return shadowMappings;
        }
      };
      
    `);
  }

  /**
   * Extracts content using either shadow DOM non-invasive extraction or standard page.content() method.
   * Returns the extracted content and the method used.
   *
   * Performs just-in-time shadow DOM extraction after all page loading is complete.
   */
  private async extractContentWithShadowDOMSupport(page: Page): Promise<{
    content: string;
    method: string;
  }> {
    // Force fresh extraction right now (when everything is loaded)
    const [shadowMappings, originalPageContent] = await Promise.all([
      page.evaluate(() => {
        // Extract fresh data right now - just-in-time extraction
        // biome-ignore lint/suspicious/noExplicitAny: no type for injected script
        return (window as any).shadowExtractor?.extract() || [];
      }),
      page.content(),
    ]);

    if (shadowMappings.length === 0) {
      // No shadow DOMs - use standard page.content()
      logger.debug("No shadow DOMs detected - using page.content()");
      return { content: originalPageContent, method: "page.content()" };
    } else {
      // Shadow DOMs found - combine content outside the browser (non-invasive)
      logger.debug(
        `Shadow DOMs detected - found ${shadowMappings.length} shadow host(s)`,
      );
      logger.debug("Combining content outside browser (non-invasive)");

      // Combine original content with shadow content outside the browser
      const finalContent = this.combineContentSafely(originalPageContent, shadowMappings);
      return { content: finalContent, method: "non-invasive shadow DOM extraction" };
    }
  }

  /**
   * Waits for common loading indicators (spinners, loaders) that are currently visible to disappear from the page or frame.
   * Only waits for selectors that are present and visible at the time of check.
   *
   * @param pageOrFrame The Playwright page or frame instance to operate on.
   */
  private async waitForLoadingToComplete(
    pageOrFrame:
      | Page
      | { waitForSelector: Page["waitForSelector"]; isVisible: Page["isVisible"] },
  ): Promise<void> {
    const commonLoadingSelectors = [
      '[class*="loading"]',
      '[class*="spinner"]',
      '[class*="loader"]',
      '[id*="loading"]',
      '[class*="preload"]',
      "#loading",
      '[aria-label*="loading" i]',
      '[aria-label*="spinner" i]',
    ];

    // Wait for all visible loading indicators in parallel
    const waitPromises: Promise<unknown>[] = [];
    for (const selector of commonLoadingSelectors) {
      try {
        // Use page.isVisible to check if any matching element is visible (legacy API, but works for any visible match)
        const isVisible = await pageOrFrame.isVisible(selector).catch(() => false);
        if (isVisible) {
          waitPromises.push(
            pageOrFrame
              .waitForSelector(selector, {
                state: "hidden",
                timeout: this.config.pageTimeoutMs,
              })
              .catch(() => {}),
          );
        }
      } catch {
        // Ignore errors (e.g., selector not found or timeout)
      }
    }
    if (waitPromises.length > 0) {
      await Promise.all(waitPromises);
    }
  }

  /**
   * Waits for all iframes on the page to load their content.
   * For each iframe, waits for the body to appear and loading indicators to disappear.
   *
   * @param page The Playwright page instance to operate on.
   */
  private async waitForIframesToLoad(page: Page): Promise<void> {
    try {
      // Get all iframe elements
      const iframes = await page.$$("iframe");
      if (iframes.length === 0) {
        return;
      }

      logger.debug(`Found ${iframes.length} iframe(s) on ${page.url()}`);

      // Wait for all iframes to load in parallel
      const iframePromises = iframes.map((iframe, index) =>
        this.processIframe(iframe, index),
      );

      await Promise.all(iframePromises);
      logger.debug(`Finished waiting for all iframes to load`);
    } catch (error) {
      logger.debug(`Error during iframe loading for ${page.url()}: ${error}`);
    }
  }

  /**
   * Processes a single iframe: validates, extracts content, and replaces in main page.
   *
   * @param iframe The iframe element handle
   * @param index The iframe index for logging
   */
  private async processIframe(
    iframe: ElementHandle<HTMLIFrameElement>,
    index: number,
  ): Promise<void> {
    try {
      const src = await iframe.getAttribute("src");
      if (this.shouldSkipIframeSrc(src)) {
        logger.debug(`Skipping iframe ${index + 1} - no valid src (${src})`);
        return;
      }

      logger.debug(`Waiting for iframe ${index + 1} to load: ${src}`);

      // Get the frame content
      const frame = await iframe.contentFrame();
      if (!frame) {
        logger.debug(`Could not access content frame for iframe ${index + 1}`);
        return;
      }

      // Wait for the iframe body to load - if this times out, skip the rest of processing
      try {
        await frame.waitForSelector("body", {
          timeout: this.config.pageTimeoutMs,
        });
      } catch {
        logger.debug(
          `Timeout waiting for body in iframe ${index + 1} - skipping content extraction`,
        );
        return;
      }

      // Wait for loading indicators in the iframe to complete (with timeout protection)
      try {
        await this.waitForLoadingToComplete(frame);
      } catch {
        logger.debug(
          `Timeout waiting for loading indicators in iframe ${index + 1} - proceeding anyway`,
        );
      }

      // Extract and replace iframe content (with timeout protection)
      let content: string | null = null;
      try {
        content = await this.extractIframeContent(frame);
      } catch (error) {
        logger.debug(`Error extracting content from iframe ${index + 1}: ${error}`);
        return;
      }

      if (content && content.trim().length > 0) {
        await this.replaceIframeWithContent(iframe, content);
        logger.debug(
          `Successfully extracted and replaced content for iframe ${index + 1}: ${src}`,
        );
      } else {
        logger.debug(`Iframe ${index + 1} body content is empty: ${src}`);
      }

      logger.debug(`Successfully loaded iframe ${index + 1}: ${src}`);
    } catch (error) {
      logger.debug(`Error processing iframe ${index + 1}: ${error}`);
    }
  }

  /**
   * Determines if an iframe src should be skipped during processing.
   *
   * @param src The iframe src attribute value
   * @returns true if the iframe should be skipped
   */
  private shouldSkipIframeSrc(src: string | null): boolean {
    // Allowlist by parsed protocol (the shared helper), not a startsWith
    // denylist: case and whitespace variants of javascript: and every other
    // non-loadable scheme (data:, vbscript:, about:) are skipped alike.
    return !src || !isLoadableUrl(src);
  }

  /**
   * Extracts the body innerHTML from an iframe.
   *
   * @param frame The iframe's content frame
   * @returns The extracted HTML content or null if extraction fails
   */
  private async extractIframeContent(frame: Frame): Promise<string | null> {
    try {
      return await frame.$eval("body", (el: HTMLElement) => el.innerHTML);
    } catch (error) {
      logger.debug(`Error extracting iframe content: ${error}`);
      return null;
    }
  }

  /**
   * Replaces an iframe element with its extracted content in the main page.
   *
   * Acts on the iframe's own handle: iframes are processed in parallel, and
   * each replacement shifts the position of the iframes after it.
   *
   * @param iframe The iframe element handle
   * @param content The extracted content to replace the iframe with
   */
  private async replaceIframeWithContent(
    iframe: ElementHandle<HTMLIFrameElement>,
    content: string,
  ): Promise<void> {
    await iframe.evaluate((element, bodyContent) => {
      const replacement = document.createElement("div");
      replacement.innerHTML = bodyContent;
      element.replaceWith(replacement);
    }, content);
  }

  /**
   * Waits for and processes framesets on the page by extracting content from each frame
   * and replacing the frameset with merged content.
   *
   * @param page The Playwright page instance to operate on.
   */
  private async waitForFramesetsToLoad(page: Page): Promise<void> {
    try {
      // Check if the page contains framesets
      const framesets = await page.$$("frameset");
      if (framesets.length === 0) {
        return;
      }

      logger.debug(`Found ${framesets.length} frameset(s) on ${page.url()}`);

      // Extract all frame URLs from the frameset structure
      const frameUrls = await this.extractFrameUrls(page);
      if (frameUrls.length === 0) {
        logger.debug("No frame URLs found in framesets");
        return;
      }

      logger.debug(`Found ${frameUrls.length} frame(s) to process`);

      // Fetch content from each frame
      const frameContents: Array<{ url: string; content: string; name?: string }> = [];
      for (const frameInfo of frameUrls) {
        try {
          const content = await this.fetchFrameContent(page, frameInfo.src);
          if (content && content.trim().length > 0) {
            frameContents.push({
              url: frameInfo.src,
              content,
              name: frameInfo.name,
            });
            logger.debug(`Successfully fetched content from frame: ${frameInfo.src}`);
          } else {
            logger.debug(`Frame content is empty: ${frameInfo.src}`);
          }
        } catch (error) {
          logger.debug(`Error fetching frame content from ${frameInfo.src}: ${error}`);
        }
      }

      // Merge frame contents and replace frameset
      if (frameContents.length > 0) {
        await this.mergeFrameContents(page, frameContents);
        logger.debug(
          `Successfully merged ${frameContents.length} frame(s) into main page`,
        );
      }

      logger.debug(`Finished processing framesets`);
    } catch (error) {
      logger.debug(`Error during frameset processing for ${page.url()}: ${error}`);
    }
  }

  /**
   * Extracts frame URLs from all framesets on the page in document order.
   *
   * @param page The Playwright page instance to operate on.
   * @returns Array of frame information objects with src and optional name.
   */
  private async extractFrameUrls(
    page: Page,
  ): Promise<Array<{ src: string; name?: string }>> {
    try {
      // Collect every frame source in the page; the scheme allowlist is
      // applied afterwards in Node, because page-side code cannot call the
      // shared helper.
      const frames = await page.evaluate(() => {
        const collected: Array<{ src: string; name?: string }> = [];
        const frameElements = document.querySelectorAll("frame");

        for (const frame of frameElements) {
          const src = frame.getAttribute("src");
          if (src?.trim()) {
            const name = frame.getAttribute("name") || undefined;
            collected.push({ src: src.trim(), name });
          }
        }

        return collected;
      });
      return frames.filter((frame) => isLoadableUrl(frame.src));
    } catch (error) {
      logger.debug(`Error extracting frame URLs: ${error}`);
      return [];
    }
  }

  /**
   * Sets up caching route interception for a Playwright page.
   * This handles:
   * - Aborting non-essential resources (images, fonts, media)
   * - Caching GET requests to speed up subsequent loads
   * - Forwarding custom headers and credentials for same-origin requests
   *
   * @param page The Playwright page to set up routing for
   * @param customHeaders Custom headers to forward with requests
   * @param credentials Optional credentials for same-origin requests
   * @param origin The origin for same-origin credential checking
   */
  /**
   * Checks if an error is a Playwright "Route is already handled" error.
   * This specific error occurs when multiple handlers attempt to handle the same route.
   */
  private isRouteAlreadyHandledError(error: unknown): boolean {
    if (error instanceof Error) {
      return error.message.includes("Route is already handled");
    }
    return false;
  }

  private isTargetClosedError(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }
    return error.message.includes("Target page, context or browser has been closed");
  }

  private isSpeculativePrefetch(route: Route): boolean {
    const headers = route.request().headers();
    return (
      headers["next-router-prefetch"] === "1" ||
      headers.purpose?.toLowerCase() === "prefetch" ||
      headers["sec-purpose"]?.toLowerCase().includes("prefetch") === true
    );
  }

  private isCacheableResponseContent(contentType: string): boolean {
    const { mimeType } = MimeTypeUtils.parseContentType(contentType);
    return (
      MimeTypeUtils.isHtml(mimeType) ||
      MimeTypeUtils.isMarkdown(mimeType) ||
      MimeTypeUtils.isSafeForTextProcessing(mimeType)
    );
  }

  private getRequestOrigin(url: string): string | null {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  }

  private ignoreRouteLifecycleError(
    error: unknown,
    action: string,
    reqUrl: string,
  ): boolean {
    if (this.isRouteAlreadyHandledError(error)) {
      logger.debug(`Route already handled (${action}): ${reqUrl}`);
      return true;
    }
    if (this.isTargetClosedError(error)) {
      logger.debug(`Route target closed (${action}): ${reqUrl}`);
      return true;
    }
    return false;
  }

  private async abortRoute(
    route: Route,
    reqUrl: string,
    action: string,
    reason?: Parameters<Route["abort"]>[0],
  ): Promise<void> {
    try {
      await route.abort(reason);
    } catch (error) {
      if (this.ignoreRouteLifecycleError(error, action, reqUrl)) {
        return;
      }
      throw error;
    }
  }

  private async fulfillRoute(
    route: Route,
    reqUrl: string,
    options: Parameters<Route["fulfill"]>[0],
    action: string,
  ): Promise<void> {
    try {
      await route.fulfill(options);
    } catch (error) {
      if (this.ignoreRouteLifecycleError(error, action, reqUrl)) {
        return;
      }
      throw error;
    }
  }

  private async continueRoute(
    route: Route,
    reqUrl: string,
    resourceType: string,
    options: Parameters<Route["continue"]>[0],
  ): Promise<void> {
    try {
      await route.continue(options);
    } catch (error) {
      if (this.ignoreRouteLifecycleError(error, "continue", reqUrl)) {
        return;
      }

      const errorMessage = firstErrorLine(error);
      logger.debug(`Error continuing ${resourceType} ${reqUrl}: ${errorMessage}`);
      await this.abortRoute(route, reqUrl, "abort after continue error", "failed");
    }
  }

  private async cacheResponseIfEligible(
    reqUrl: string,
    resourceType: string,
    response: Awaited<ReturnType<Route["fetch"]>>,
  ): Promise<void> {
    const contentType = response.headers()["content-type"] || "application/octet-stream";

    if (response.status() < 200 || response.status() >= 300) {
      return;
    }

    if (!this.isCacheableResponseContent(contentType)) {
      logger.debug(
        `Skipping cache for unsupported content type "${contentType}" (${resourceType}): ${reqUrl}`,
      );
      return;
    }

    const body = await response.text();
    if (body.length === 0) {
      return;
    }

    const contentSizeBytes = Buffer.byteLength(body, "utf8");
    const maxCacheItemSizeBytes =
      this.config?.fetcher?.maxCacheItemSizeBytes ??
      defaults.scraper.fetcher.maxCacheItemSizeBytes;

    if (contentSizeBytes > maxCacheItemSizeBytes) {
      logger.debug(
        `Resource too large to cache: ${reqUrl} (${contentSizeBytes} bytes > ${maxCacheItemSizeBytes} bytes limit)`,
      );
      return;
    }

    HtmlPlaywrightMiddleware.resourceCache.set(reqUrl, { body, contentType });
    logger.debug(
      `Cached ${resourceType}: ${reqUrl} (${contentSizeBytes} bytes, cache size: ${HtmlPlaywrightMiddleware.resourceCache.size})`,
    );
  }

  private async handleSubresourceRoute(
    route: Route,
    customHeaders: Record<string, string>,
    credentials?: { username: string; password: string },
    origin?: string,
  ): Promise<void> {
    const reqUrl = route.request().url();
    const reqOrigin = this.getRequestOrigin(reqUrl);
    const resourceType = route.request().resourceType();

    if (!(await this.isRequestAllowed(reqUrl))) {
      await this.abortRoute(route, reqUrl, "policy abort", "blockedbyclient");
      return;
    }

    if (await this.tryBlocklistAbort(route, reqUrl)) {
      return;
    }

    if (this.isSpeculativePrefetch(route)) {
      logger.debug(`Aborting speculative prefetch ${resourceType}: ${reqUrl}`);
      await this.abortRoute(route, reqUrl, "prefetch abort", "aborted");
      return;
    }

    if (["image", "font", "media"].includes(resourceType)) {
      await this.abortRoute(route, reqUrl, "abort");
      return;
    }

    // The caller's headers are meant for the page's own site, not for the
    // third-party scripts and styles it loads.
    const headers = mergePlaywrightHeaders(
      route.request().headers(),
      origin && isCustomHeaderTarget(origin, reqUrl) ? customHeaders : {},
      credentials,
      origin,
      reqOrigin ?? undefined,
    );

    if (route.request().method() !== "GET") {
      await this.continueRoute(route, reqUrl, resourceType, { headers });
      return;
    }

    const cached = HtmlPlaywrightMiddleware.resourceCache.get(reqUrl);
    if (cached !== undefined) {
      logger.debug(`✓ Cache hit for ${resourceType}: ${reqUrl}`);
      await this.fulfillRoute(
        route,
        reqUrl,
        { status: 200, contentType: cached.contentType, body: cached.body },
        "fulfill cached",
      );
      return;
    }

    try {
      const response = await this.fetchFollowingAllowedRedirects(
        route,
        headers,
        customHeaders,
      );
      if (response === null) {
        await this.abortRoute(route, reqUrl, "redirect policy abort", "blockedbyclient");
        return;
      }
      // Cached under the URL the page asked for, which is what the next page
      // looks up; every hop to this response passed the access policy.
      await this.cacheResponseIfEligible(reqUrl, resourceType, response);
      await this.fulfillRoute(route, reqUrl, { response }, "fulfill");
    } catch (error) {
      if (this.ignoreRouteLifecycleError(error, `fetch ${resourceType}`, reqUrl)) {
        return;
      }

      const errorMessage = firstErrorLine(error);
      logger.debug(`Network error fetching ${resourceType} ${reqUrl}: ${errorMessage}`);
      await this.abortRoute(route, reqUrl, "abort after error", "failed");
    }
  }

  /**
   * Fetches a routed request in Node, following its redirects one hop at a time
   * so that the access policy checks each target before it is requested.
   *
   * `route.fetch` would follow the redirects unchecked, and Chromium follows a
   * redirect it is handed without Playwright routing the next request, so no
   * 3xx response may leave this method.
   *
   * @param route - The intercepted request.
   * @param headers - The headers to send with the first hop.
   * @param customHeaders - The caller's headers, which with any credential
   * header stay off the hops after a redirect leaves the site.
   * @returns The final response, or null when the policy denies a redirect target.
   */
  private async fetchFollowingAllowedRedirects(
    route: Route,
    headers: Record<string, string>,
    customHeaders: Record<string, string>,
  ): Promise<APIResponse | null> {
    let url = route.request().url();
    let hopHeaders = headers;

    for (let redirectCount = 0; ; redirectCount++) {
      const response = await route.fetch({ url, headers: hopHeaders, maxRedirects: 0 });
      const status = response.status();
      const location = response.headers().location;
      if (status < 300 || status >= 400 || !location) {
        return response;
      }
      await response.dispose();

      if (redirectCount >= MAX_SUBRESOURCE_REDIRECTS) {
        throw new Error(`Too many redirects while fetching ${route.request().url()}`);
      }

      const redirectUrl = new URL(location, url).href;
      if (!(await this.isRequestAllowed(redirectUrl))) {
        logger.debug(`Blocked redirect from ${url} to ${redirectUrl}`);
        return null;
      }
      // Credentials and the caller's headers do not follow a redirect to
      // another site.
      if (!isCustomHeaderTarget(url, redirectUrl)) {
        hopHeaders = withoutCustomHeaders(hopHeaders, customHeaders);
      }
      url = redirectUrl;
    }
  }

  private async setupCachingRouteInterception(
    page: Page,
    customHeaders: Record<string, string> = {},
    credentials?: { username: string; password: string },
    origin?: string,
  ): Promise<void> {
    await page.route("**/*", async (route) => {
      await this.handleSubresourceRoute(route, customHeaders, credentials, origin);
    });
  }

  /**
   * Fetches content from a frame URL by navigating to it in a new page.
   * Uses LRU cache to avoid re-fetching identical frames across multiple pages.
   *
   * @param parentPage The parent page (used to resolve relative URLs and share context)
   * @param frameUrl The URL of the frame to fetch content from
   * @returns The HTML content of the frame
   */
  private async fetchFrameContent(parentPage: Page, frameUrl: string): Promise<string> {
    // Resolve relative URLs against the parent page URL
    const resolvedUrl = new URL(frameUrl, parentPage.url()).href;
    // The route handler caches the frame's raw document under its URL; this
    // entry holds the body the frame rendered.
    const cacheKey = `frame:${resolvedUrl}`;

    // The cache is shared by every instance, so the policy is checked first.
    if (!(await this.isRequestAllowed(resolvedUrl))) {
      return "";
    }

    const cached = HtmlPlaywrightMiddleware.resourceCache.get(cacheKey);
    if (cached !== undefined) {
      logger.debug(`✓ Cache hit for frame: ${resolvedUrl}`);
      return cached.body;
    }

    logger.debug(`Cache miss for frame: ${resolvedUrl}`);

    let framePage: Page | null = null;
    try {
      // Create a new page in the same browser context for consistency
      framePage = await parentPage.context().newPage();

      // Set up the same caching route interception as the parent page
      await this.setupCachingRouteInterception(framePage);

      logger.debug(`Fetching frame content from: ${resolvedUrl}`);

      // Navigate to the frame URL
      await framePage.goto(resolvedUrl, {
        waitUntil: "load",
        timeout: this.config.pageTimeoutMs,
      });
      await framePage.waitForSelector("body", {
        timeout: this.config.pageTimeoutMs,
      });

      // Wait for loading indicators to complete
      await this.waitForLoadingToComplete(framePage);

      // Extract the body content (not full HTML to avoid conflicts)
      const bodyContent = await framePage.$eval(
        "body",
        (el: HTMLElement) => el.innerHTML,
      );

      const content = bodyContent || "";

      // Only cache if content is small enough (avoid caching large content pages)
      const contentSizeBytes = Buffer.byteLength(content, "utf8");
      if (contentSizeBytes <= this.config.fetcher.maxCacheItemSizeBytes) {
        // Frame content is always HTML
        HtmlPlaywrightMiddleware.resourceCache.set(cacheKey, {
          body: content,
          contentType: "text/html",
        });
        logger.debug(
          `Cached frame content: ${resolvedUrl} (${contentSizeBytes} bytes, cache size: ${HtmlPlaywrightMiddleware.resourceCache.size})`,
        );
      } else {
        logger.debug(
          `Frame content too large to cache: ${resolvedUrl} (${contentSizeBytes} bytes > ${this.config.fetcher.maxCacheItemSizeBytes} bytes limit)`,
        );
      }

      logger.debug(`Successfully fetched frame content from: ${resolvedUrl}`);
      return content;
    } catch (error) {
      logger.debug(`Error fetching frame content from ${frameUrl}: ${error}`);
      return "";
    } finally {
      if (framePage) {
        await framePage.unroute("**/*");
        await framePage.close();
      }
    }
  }

  /**
   * Merges frame contents and replaces the frameset structure with the merged content.
   *
   * @param page The main page containing the frameset
   * @param frameContents Array of frame content objects with URL, content, and optional name
   */
  private async mergeFrameContents(
    page: Page,
    frameContents: Array<{ url: string; content: string; name?: string }>,
  ): Promise<void> {
    try {
      // Build merged content sequentially, preserving frameset definition order
      const mergedContent = frameContents
        .map((frame, index) => {
          const frameName = frame.name ? ` (${frame.name})` : "";
          const frameHeader = `<!-- Frame ${index + 1}${frameName}: ${frame.url} -->`;
          return `${frameHeader}\n<div data-frame-url="${frame.url}" data-frame-name="${frame.name || ""}">\n${frame.content}\n</div>`;
        })
        .join("\n\n");

      // Replace the entire frameset structure with merged content
      await page.evaluate((mergedHtml: string) => {
        // Find all framesets and replace them with the merged content
        const framesets = document.querySelectorAll("frameset");
        if (framesets.length > 0) {
          // Create a body element with the merged content
          const body = document.createElement("body");
          body.innerHTML = mergedHtml;

          // Replace the first frameset with our body element
          // (typically there's only one root frameset)
          const firstFrameset = framesets[0];
          if (firstFrameset.parentNode) {
            firstFrameset.parentNode.replaceChild(body, firstFrameset);
          }

          // Remove any remaining framesets
          for (let i = 1; i < framesets.length; i++) {
            const frameset = framesets[i];
            if (frameset.parentNode) {
              frameset.parentNode.removeChild(frameset);
            }
          }
        }
      }, mergedContent);

      logger.debug("Successfully replaced frameset with merged content");
    } catch (error) {
      logger.debug(`Error merging frame contents: ${error}`);
    }
  }

  /**
   * Processes the context using Playwright, rendering dynamic content and propagating credentials for all same-origin requests.
   *
   * - Parses credentials from the URL (if present).
   * - Uses browser.newContext({ httpCredentials }) for HTTP Basic Auth on the main page and subresources.
   * - Injects Authorization header for all same-origin requests if credentials are present and not already set.
   * - Forwards the custom headers from context.options.headers to the page's requests on the
   *   site the scrape asked for.
   * - Waits for common loading indicators to disappear before extracting HTML.
   * - When rendering fails, `auto` mode records the error and keeps the fetched HTML.
   *
   * @param context The middleware context containing the HTML and source URL.
   * @param next The next middleware function in the pipeline.
   * @throws {RenderError} When rendering fails in `playwright` mode.
   */
  async process(context: MiddlewareContext, next: () => Promise<void>): Promise<void> {
    // Check if we have a MIME type from the raw content and if it's suitable for HTML processing
    const contentType = context.options?.headers?.["content-type"] || context.contentType;

    // Safety check: If we detect this is definitely not HTML content, skip Playwright
    if (
      contentType &&
      typeof contentType === "string" &&
      !MimeTypeUtils.isHtml(contentType)
    ) {
      logger.debug(
        `Skipping Playwright rendering for ${context.source} - content type '${contentType}' is not HTML`,
      );
      await next();
      return;
    }

    // Determine if Playwright should run based on scrapeMode
    const scrapeMode = context.options?.scrapeMode ?? ScrapeMode.Auto;
    const shouldRunPlaywright =
      scrapeMode === ScrapeMode.Playwright || scrapeMode === ScrapeMode.Auto;

    if (!shouldRunPlaywright) {
      // Handle gracefully although the middleware shouldn't even be in the pipeline
      logger.debug(
        `Skipping Playwright rendering for ${context.source} as scrapeMode is '${scrapeMode}'.`,
      );
      await next();
      return;
    }

    logger.debug(
      `Running Playwright rendering for ${context.source} (scrapeMode: '${scrapeMode}')`,
    );

    const handles: RenderHandles = { page: null, browserContext: null };
    let renderedHtml: string | null = null;
    let browser: Browser | null = null;
    // A request Chromium sends itself (see continueRoute) keeps the caller's
    // headers, and the Basic header of credentials in the URL, on its redirects
    // unless the browser takes them off.
    const { credentials } = extractCredentialsAndOrigin(context.source);
    const endHeaderScope = this.managedBrowser.scopeHeaders(
      context.source,
      HtmlPlaywrightMiddleware.pageHeaders(context),
    );
    const endCredentialScope = this.managedBrowser.scopeHeaders(
      context.source,
      credentials ? { authorization: basicAuthorization(credentials) } : {},
    );

    try {
      // Outside the deadline: launching has its own timeout, and a browser that
      // finished launching after the deadline would have no owner to close it.
      browser = await this.managedBrowser.get();
      renderedHtml = await withTimeout(
        this.renderPage(browser, context, handles),
        this.getRenderTimeoutMs(),
        `Playwright render for ${context.source}`,
      );
    } catch (error) {
      logger.error(`❌ Playwright failed to render ${context.source}: ${error}`);
      const renderError =
        error instanceof Error
          ? error
          : new Error(`Playwright rendering failed: ${String(error)}`);
      // Only `auto` falls back to the page as fetched. `playwright` mode asked
      // for the rendered page, and indexing the fetched HTML in its place would
      // report success for content the browser never produced. The cleanup
      // below still runs first.
      if (scrapeMode === ScrapeMode.Playwright) {
        throw new RenderError(context.source, renderError);
      }
      context.errors.push(renderError);
    } finally {
      const closed = await this.cleanupPageAndContext(
        handles.page,
        handles.browserContext,
        context.source,
      );
      endHeaderScope();
      endCredentialScope();
      // A page or context that will not close may have left Chromium stuck, and
      // so may a render that failed before it had a context of its own: that
      // call was waiting on the browser itself. Either way, replace it. A failed
      // render alone does not: its context closed cleanly, and other pages may be
      // using the same browser.
      const failedBeforeContext =
        renderedHtml === null && handles.browserContext === null;
      if (browser && (!closed || failedBeforeContext)) {
        await this.managedBrowser.retire(
          browser,
          closed
            ? `reset after Playwright could not open a context for ${context.source}`
            : `reset after Playwright cleanup failure for ${context.source}`,
        );
      }
    }

    if (renderedHtml !== null) {
      context.content = renderedHtml;
      logger.debug(
        `Playwright middleware updated content for ${context.source}. Proceeding.`,
      );
    }

    await next();
  }

  /**
   * Returns the caller's headers for rendering the page in `context`.
   *
   * The headers belong to the site the scrape asked for (`options.url`, see
   * isCustomHeaderTarget). A page that a redirect led to another site renders
   * without them, so its own scripts and requests do not get them either.
   *
   * @param context - The page being rendered.
   * @returns The caller's headers, or none when the page is on another site.
   */
  private static pageHeaders(context: MiddlewareContext): Record<string, string> {
    const headers = context.options?.headers ?? {};
    return isCustomHeaderTarget(context.options?.url ?? "", context.source)
      ? headers
      : {};
  }

  /**
   * Renders `context.content` in a new browser context and returns the result.
   *
   * Records the context and page in `handles` as soon as they exist, so the caller
   * can close them even when it abandons the render midway.
   */
  private async renderPage(
    browser: Browser,
    context: MiddlewareContext,
    handles: RenderHandles,
  ): Promise<string> {
    const { credentials, origin } = extractCredentialsAndOrigin(context.source);
    const customHeaders = HtmlPlaywrightMiddleware.pageHeaders(context);

    // Always create a browser context (with or without credentials)
    const browserContext = await browser.newContext({
      // The user agent is no credential, so it applies on any site.
      userAgent:
        getHeader(context.options?.headers, "user-agent") || DEFAULT_BROWSER_USER_AGENT,
      viewport: { width: 1920, height: 1080 },
      ignoreHTTPSErrors: this.accessPolicy.shouldAllowInvalidTls(
        "https://browser-context.local",
      ),
      // Bound to the page's origin, so a third-party resource that asks for
      // Basic authentication does not get them.
      ...(credentials && origin ? { httpCredentials: { ...credentials, origin } } : {}),
    });
    handles.browserContext = browserContext;
    // A route cannot set Cookie, so the caller's cookies go into the context's
    // cookie jar for the page's host, where same-site POSTs get them too.
    const cookies = getHeader(customHeaders, "cookie");
    if (cookies) {
      await browserContext.addCookies(browserCookies(cookies, context.source));
    }
    const page = await browserContext.newPage();
    handles.page = page;

    logger.debug(`Playwright: Processing ${context.source}`);

    // Inject shadow DOM extractor script early
    await this.injectShadowDOMExtractor(page);

    const initialRequestUrl = (() => {
      try {
        const initialUrl = new URL(context.source);
        initialUrl.hash = "";
        return initialUrl.toString();
      } catch {
        return context.source;
      }
    })();

    // Set up route interception with special handling for the initial page load
    await page.route("**/*", async (route) => {
      const reqUrl = route.request().url();

      // Serve the initial HTML for the main page (bypass cache and fetch)
      if (reqUrl === initialRequestUrl) {
        try {
          return await route.fulfill({
            status: 200,
            contentType: "text/html; charset=utf-8",
            body: context.content,
          });
        } catch (error) {
          if (this.isRouteAlreadyHandledError(error)) {
            logger.debug(`Route already handled (initial page): ${reqUrl}`);
            return;
          }
          // Re-throw other errors
          throw error;
        }
      }

      // For all other requests, use the standard caching logic
      await this.handleSubresourceRoute(
        route,
        customHeaders,
        credentials ?? undefined,
        origin ?? undefined,
      );
    });

    // Wait for either body (normal HTML) or frameset (frameset documents) to appear
    const pageTimeoutMs = this.getPageTimeoutMs();

    // Load initial HTML content
    await page.goto(context.source, {
      waitUntil: "load",
      timeout: this.getBrowserTimeoutMs(),
    });

    // Only a missing body fails the render. A page may keep its body hidden
    // while a script renders the content, as docsify does, so a body that is
    // still hidden after the wait goes on to the network idle wait below.
    await page.waitForSelector("body, frameset", {
      state: "attached",
      timeout: pageTimeoutMs,
    });
    try {
      await page.waitForSelector("body, frameset", { timeout: pageTimeoutMs });
    } catch {
      logger.debug("Body still hidden, proceeding anyway");
    }

    // Wait for network idle to let dynamic content initialize
    try {
      await page.waitForLoadState("networkidle", {
        timeout: pageTimeoutMs,
      });
    } catch {
      logger.debug("Network idle timeout, proceeding anyway");
    }

    await this.waitForLoadingToComplete(page);
    await this.waitForIframesToLoad(page);
    await this.waitForFramesetsToLoad(page);

    // Extract content using shadow DOM-aware method
    const { content, method } = await this.extractContentWithShadowDOMSupport(page);
    logger.debug(
      `Playwright: Successfully rendered content for ${context.source} using ${method}`,
    );
    return content;
  }

  /**
   * Safely combines original page content with shadow DOM content outside the browser context.
   * This avoids triggering any anti-scraping detection mechanisms.
   */
  private combineContentSafely(
    originalContent: string,
    shadowMappings: ShadowMapping[],
  ): string {
    let combinedContent = originalContent;

    // Add shadow content at the end of the body to avoid breaking the document structure
    const bodyCloseIndex = combinedContent.lastIndexOf("</body>");
    if (bodyCloseIndex !== -1) {
      let shadowContentHTML = "\n<!-- SHADOW DOM CONTENT EXTRACTED SAFELY -->\n";

      // Sort by content length (largest first) to prioritize important content
      const sortedMappings = shadowMappings.sort(
        (a, b) => b.shadowContent.length - a.shadowContent.length,
      );

      sortedMappings.forEach((mapping) => {
        shadowContentHTML += `\n<!-- SHADOW CONTENT: ${mapping.hostTagName} (${mapping.shadowContent.length} chars) -->\n`;
        shadowContentHTML += mapping.shadowContent;
        shadowContentHTML += `\n<!-- END SHADOW CONTENT: ${mapping.hostTagName} -->\n`;
      });

      shadowContentHTML += "\n<!-- END ALL SHADOW DOM CONTENT -->\n";

      // Insert before closing body tag
      combinedContent =
        combinedContent.slice(0, bodyCloseIndex) +
        shadowContentHTML +
        combinedContent.slice(bodyCloseIndex);
    }

    return combinedContent;
  }
}

/**
 * Extracts credentials and origin from a URL string.
 * Returns { credentials, origin } where credentials is null if not present.
 */
export function extractCredentialsAndOrigin(urlString: string): {
  credentials: { username: string; password: string } | null;
  origin: string | null;
} {
  try {
    const url = new URL(urlString);
    const origin = url.origin;
    if (url.username && url.password) {
      return {
        credentials: { username: url.username, password: url.password },
        origin,
      };
    }
    return { credentials: null, origin };
  } catch {
    return { credentials: null, origin: null };
  }
}

/**
 * Merges Playwright request headers, custom headers, and credentials.
 * - Custom headers are merged in unless already present (except Authorization, see below).
 * - If credentials are present and the request is same-origin, injects Authorization if not already set.
 */
export function mergePlaywrightHeaders(
  requestHeaders: Record<string, string>,
  customHeaders: Record<string, string>,
  credentials?: { username: string; password: string },
  origin?: string,
  reqOrigin?: string,
): Record<string, string> {
  let headers = { ...requestHeaders };
  for (const [key, value] of Object.entries(customHeaders)) {
    if (key.toLowerCase() === "authorization" && headers.authorization) continue;
    headers[key] = value;
  }
  if (credentials && origin && reqOrigin === origin && !headers.authorization) {
    headers = {
      ...headers,
      Authorization: basicAuthorization(credentials),
    };
  }
  return headers;
}

/**
 * Builds the `Authorization` header value for HTTP Basic authentication.
 *
 * @param credentials - The user name and password, as given in a URL.
 * @returns The header value, `Basic` and the encoded credentials.
 */
export function basicAuthorization(credentials: {
  username: string;
  password: string;
}): string {
  return `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`;
}
