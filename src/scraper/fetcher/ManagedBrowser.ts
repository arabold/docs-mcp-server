import fs from "node:fs";
import path from "node:path";
import { type Browser, chromium, type LaunchOptions } from "playwright";
import { ScraperAccessPolicy } from "../../utils/accessPolicy";
import type { AppConfig } from "../../utils/config";
import { logger } from "../../utils/logger";
import { withTimeout } from "../../utils/timeout";
import { isCustomHeaderTarget } from "./headers";

/**
 * How many redirect hops that lost scoped headers are remembered. Chromium follows at
 * most 20 redirects in a chain, so this only bounds chains that ended long ago.
 */
const MAX_OFF_SITE_HOPS = 1000;

/** Caller-supplied headers given for one site (see `ManagedBrowser.scopeHeaders`). */
interface HeaderScope {
  scopeUrl: string;
  /** Header names in lower case, with their values. */
  headers: Array<[name: string, value: string]>;
}

/**
 * Process IDs of the browsers `ManagedBrowser.launch()` started. Playwright's
 * `Browser` does not expose its process, so the ID is read over CDP at launch,
 * while the browser still answers.
 */
const browserPids = new WeakMap<Browser, number>();

/**
 * One headless Chromium that the browser fetcher and the HTML renderer can
 * share, so a scrape runs a single browser process.
 *
 * The browser is launched on first use and launched again after it exits;
 * callers that ask at the same time share one launch. Closing is safe to
 * repeat and does not stop later use: the next `get()` launches a new one.
 *
 * Every browser it hands out checks the redirects Chromium follows against the
 * scraper's access policy, and keeps scoped headers off redirects that leave
 * their site (see `blockDisallowedRedirects`).
 */
export class ManagedBrowser {
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private readonly closeTimeoutMs: number;
  private readonly accessPolicy: ScraperAccessPolicy;
  private readonly headerScopes = new Set<HeaderScope>();
  /** Redirect hops that lost scoped headers; the hops after them go without too. */
  private readonly offSiteHops = new Set<string>();

  /**
   * @param scraperConfig - Scraper settings (close timeout, network policy).
   */
  constructor(scraperConfig: AppConfig["scraper"]) {
    this.closeTimeoutMs = scraperConfig.pageTimeoutMs;
    this.accessPolicy = new ScraperAccessPolicy(scraperConfig.security);
  }

  /**
   * Keeps caller-supplied headers to the site they were given for, on the
   * redirects Chromium follows.
   *
   * Playwright repeats the headers a route continued a request with on every
   * redirect of that request, so a request to the scraped site that redirects
   * elsewhere would carry them on. Until the returned function is called, a
   * redirect goes without any header that has one of these names and values,
   * unless it stays on the site (see `isCustomHeaderTarget`) of a scope that has
   * that header. So one scrape cannot take another's headers off its own site.
   * Once a redirect chain has lost them, its later hops go without them too,
   * also when the chain comes back to the site.
   *
   * @param scopeUrl - The URL the headers were given for.
   * @param headers - The caller-supplied headers.
   * @returns A function that ends the scope.
   */
  scopeHeaders(scopeUrl: string, headers: Record<string, string>): () => void {
    const scope: HeaderScope = {
      scopeUrl,
      headers: Object.entries(headers).map(([name, value]) => [
        name.toLowerCase(),
        value,
      ]),
    };
    if (scope.headers.length === 0) {
      return () => undefined;
    }
    this.headerScopes.add(scope);
    return () => {
      this.headerScopes.delete(scope);
      if (this.headerScopes.size === 0) {
        this.offSiteHops.clear();
      }
    };
  }

  /**
   * Tells whether `browser` is still the one `get()` hands out: connected, and
   * not retired, closed or replaced. A retired browser stops being current at
   * once, before Chromium reports it disconnected.
   *
   * @param browser - A browser this instance handed out earlier.
   */
  isCurrent(browser: Browser): boolean {
    return this.browser === browser && browser.isConnected();
  }

  /**
   * Returns a connected browser, launching one on first use and again after
   * Chromium has exited. Concurrent callers share a single launch.
   */
  async get(): Promise<Browser> {
    if (this.browser?.isConnected()) {
      return this.browser;
    }

    this.launching ??= this.replaceBrowser().finally(() => {
      this.launching = null;
    });
    return this.launching;
  }

  /**
   * Closes the given browser, killing its process if it does not close in
   * time. Use it for a browser that may be stuck; when it is the current one,
   * the next `get()` launches a new browser.
   *
   * @param browser - The browser to close.
   * @param reason - Why it is closed, for the logs.
   */
  async retire(browser: Browser, reason: string): Promise<void> {
    if (this.browser === browser) {
      this.browser = null;
    }

    logger.debug(`Closing Playwright browser (${reason})`);
    try {
      // A disconnected browser is closed too, which reaps its process.
      await withTimeout(browser.close(), this.closeTimeoutMs, "Playwright browser close");
    } catch (error) {
      logger.warn(`⚠️  Error closing Playwright browser (${reason}): ${error}`);
      ManagedBrowser.killProcess(browser, reason);
    }
  }

  /**
   * Closes the browser, including one whose launch is still in flight.
   */
  async close(): Promise<void> {
    await this.launching?.catch(() => undefined);
    if (this.browser) {
      await this.retire(this.browser, "shutdown");
    }
  }

  private async replaceBrowser(): Promise<Browser> {
    if (this.browser) {
      logger.warn("⚠️  Browser disconnected, launching a new one");
      // Reap the dead process without holding up the launch.
      void this.retire(this.browser, "disconnected");
    } else {
      logger.debug("Launching browser...");
    }

    const browser = await ManagedBrowser.launch();
    try {
      await this.blockDisallowedRedirects(browser);
    } catch (error) {
      // Without the guard, a redirect could reach a blocked address.
      await this.retire(browser, "redirect guard failed");
      throw error;
    }
    this.browser = browser;
    return browser;
  }

  /**
   * Blocks the redirects the access policy denies, in every page, frame and
   * worker of the browser.
   *
   * Playwright's request routing only sees the first request of a redirect
   * chain: Chromium follows redirects itself, so an allowed URL could
   * otherwise send a page, a script or a form post on to a private address.
   * A Fetch session on the browser target pauses every hop, including those of
   * cross-site iframes that run in their own process, so the hops are checked
   * there. A hop that leaves the site of a header scope also loses that scope's
   * headers (see `scopeHeaders`); this session sees the hop after Playwright
   * has repeated them. First requests are left to the routes of the browser's
   * users.
   *
   * @param browser - The browser to guard, before any page opens in it.
   */
  private async blockDisallowedRedirects(browser: Browser): Promise<void> {
    const session = await browser.newBrowserCDPSession();
    session.on("Fetch.requestPaused", (event) => {
      const resolve = async () => {
        const isRedirect = event.redirectedRequestId !== undefined;
        const blocked = isRedirect && !(await this.isRequestAllowed(event.request.url));
        if (!blocked) {
          const headers = isRedirect ? this.withoutOutOfScopeHeaders(event) : undefined;
          await session.send("Fetch.continueRequest", {
            requestId: event.requestId,
            ...(headers ? { headers } : {}),
          });
          return;
        }
        logger.debug(`Blocked redirect to ${event.request.url}`);
        await session.send("Fetch.failRequest", {
          requestId: event.requestId,
          errorReason: "BlockedByClient",
        });
      };
      // The request's page may close while it is paused.
      resolve().catch(() => undefined);
    });
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  }

  /**
   * Returns a redirect hop's headers without the scoped ones it may not carry.
   *
   * @param hop - The paused redirect: its request id, the id of the request
   *   that redirected to it, and the request Chromium is about to send.
   * @returns The headers to send instead, or undefined to send them unchanged.
   */
  private withoutOutOfScopeHeaders(hop: {
    requestId: string;
    redirectedRequestId?: string;
    request: { url: string; headers: Record<string, string> };
  }): Array<{ name: string; value: string }> | undefined {
    if (this.headerScopes.size === 0) {
      return undefined;
    }
    const { url, headers } = hop.request;
    const chainLeftSite =
      hop.redirectedRequestId !== undefined &&
      this.offSiteHops.delete(hop.redirectedRequestId);
    const scoped = Object.entries(headers).map(([name, value]) => {
      const owners = [...this.headerScopes].filter((scope) =>
        scope.headers.some(
          ([scoped, scopedValue]) =>
            scoped === name.toLowerCase() && scopedValue === value,
        ),
      );
      const covered = owners.some((scope) => isCustomHeaderTarget(scope.scopeUrl, url));
      return { name, value, owned: owners.length > 0, covered };
    });
    const kept = scoped.filter(
      ({ owned, covered }) => !owned || (!chainLeftSite && covered),
    );
    // The chain has left when none of the scopes behind its headers covers this
    // hop. A header that only shares its value with another scope's, such as
    // one Chromium generates, is dropped here but does not end the chain's.
    const owned = scoped.filter(({ owned }) => owned);
    if (chainLeftSite || (owned.length > 0 && !owned.some(({ covered }) => covered))) {
      this.rememberOffSiteHop(hop.requestId);
    }
    return kept.length < scoped.length
      ? kept.map(({ name, value }) => ({ name, value }))
      : undefined;
  }

  /**
   * Remembers a redirect hop that lost scoped headers, so the hop after it does too.
   *
   * Chromium reports no end to a redirect chain here, so the last hop of each chain
   * stays until the scopes end. The oldest hops go first once there are many.
   */
  private rememberOffSiteHop(requestId: string): void {
    if (this.offSiteHops.size >= MAX_OFF_SITE_HOPS) {
      const oldest = this.offSiteHops.values().next().value;
      if (oldest !== undefined) {
        this.offSiteHops.delete(oldest);
      }
    }
    this.offSiteHops.add(requestId);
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
   * Launches a headless Chromium for scraping.
   *
   * Without an explicit executable, Playwright launches its headless shell.
   * Installs made with `playwright install --no-shell` leave the shell out and
   * have only the full build, so a missing shell falls back to that.
   *
   * @returns The launched browser; the caller closes it.
   */
  static async launch(): Promise<Browser> {
    const options: LaunchOptions = {
      headless: true,
      executablePath: ManagedBrowser.resolveChromiumExecutablePath(),
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
      ],
    };

    let browser: Browser;
    try {
      browser = await chromium.launch(options);
    } catch (error) {
      const missingExecutable =
        error instanceof Error && error.message.includes("Executable doesn't exist");
      if (options.executablePath || !missingExecutable) {
        throw error;
      }
      logger.debug("Playwright's headless shell is not installed; using the full build");
      browser = await chromium.launch({ ...options, channel: "chromium" });
    }

    await ManagedBrowser.recordProcessId(browser);
    return browser;
  }

  /**
   * Remembers the browser's process ID, so a browser that will not close can
   * still be killed. Best effort: without an ID, the kill is skipped.
   */
  private static async recordProcessId(browser: Browser): Promise<void> {
    try {
      const session = await browser.newBrowserCDPSession();
      const { processInfo } = await session.send("SystemInfo.getProcessInfo");
      await session.detach();
      const pid = processInfo.find((info) => info.type === "browser")?.id;
      if (pid) {
        browserPids.set(browser, pid);
      }
    } catch (error) {
      logger.debug(`Could not read the browser process ID: ${error}`);
    }
  }

  /**
   * Tells whether Playwright's own Chromium is installed: the headless shell a
   * launch uses by default, or the full build it falls back to.
   *
   * Playwright only reports the full build's path. The shell of the same
   * revision sits next to it, in `chromium_headless_shell-<revision>`, and
   * Playwright marks a finished download with an `INSTALLATION_COMPLETE` file.
   *
   * @returns True when a launch without an explicit executable can succeed.
   */
  static isPlaywrightChromiumInstalled(): boolean {
    let fullBuildPath: string;
    try {
      fullBuildPath = chromium.executablePath();
    } catch {
      // executablePath() throws when no managed build is registered at all.
      return false;
    }
    if (fs.existsSync(fullBuildPath)) {
      return true;
    }

    // Walk up from the executable to its `chromium-<revision>` folder.
    for (let dir = fullBuildPath; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
      const revision = /^chromium-(\d+)$/.exec(path.basename(dir))?.[1];
      if (revision) {
        const shellDir = path.join(
          path.dirname(dir),
          `chromium_headless_shell-${revision}`,
        );
        return fs.existsSync(path.join(shellDir, "INSTALLATION_COMPLETE"));
      }
    }
    return false;
  }

  /**
   * Resolves the Chromium binary to launch.
   *
   * Playwright's own managed build is pinned to the installed Playwright
   * version and is always preferred. A distro Chromium is only a fallback for
   * environments that skipped the browser download, since an arbitrary system
   * build can drift from the protocol Playwright expects.
   *
   * @returns An explicit executable path, or undefined to let Playwright choose.
   */
  private static resolveChromiumExecutablePath(): string | undefined {
    const configuredPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    if (configuredPath) {
      return configuredPath;
    }

    if (ManagedBrowser.isPlaywrightChromiumInstalled()) {
      return undefined;
    }

    const systemPath = [
      "/usr/lib/chromium/chromium",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ].find((candidate) => fs.existsSync(candidate));

    if (systemPath) {
      logger.debug(
        `Playwright's managed Chromium is unavailable; using system Chromium at ${systemPath}`,
      );
    }
    return systemPath;
  }

  private static killProcess(browser: Browser, reason: string): void {
    const pid = browserPids.get(browser);
    if (!pid) {
      logger.warn(`⚠️  Cannot kill the Playwright browser, its process ID is unknown`);
      return;
    }

    logger.warn(`⚠️  Force killing Playwright browser process pid=${pid}: ${reason}`);
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      // ESRCH: the process has already exited.
      logger.warn(
        `⚠️  Failed to force kill Playwright browser process pid=${pid}: ${error}`,
      );
    }
  }
}
