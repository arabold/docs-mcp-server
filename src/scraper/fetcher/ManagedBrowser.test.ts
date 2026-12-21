import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, loadConfig } from "../../utils/config";

vi.mock("playwright", () => ({
  chromium: {
    launch: vi.fn(),
    // Playwright names its full build's path even when it is not installed.
    executablePath: vi.fn(() => "/ms-playwright/chromium-1248/chrome-linux64/chrome"),
  },
}));

import { chromium } from "playwright";
import { ManagedBrowser } from "./ManagedBrowser";

/** A mocked Playwright browser with the parts ManagedBrowser touches. */
function buildBrowser() {
  // The browser target's CDP session, where redirects are checked.
  const cdpSession = {
    on: vi.fn(),
    send: vi.fn().mockResolvedValue({}),
    detach: vi.fn().mockResolvedValue(undefined),
  };
  return {
    cdpSession,
    newBrowserCDPSession: vi.fn().mockResolvedValue(cdpSession),
    close: vi.fn().mockResolvedValue(undefined),
    isConnected: vi.fn().mockReturnValue(true),
  };
}

/** Makes every launch return a new mocked browser, in launch order. */
function mockLaunches() {
  const launched: ReturnType<typeof buildBrowser>[] = [];
  vi.mocked(chromium.launch).mockImplementation(async () => {
    const browser = buildBrowser();
    launched.push(browser);
    return browser as never;
  });
  return launched;
}

describe("ManagedBrowser", () => {
  const scraperConfig = loadConfig().scraper;

  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe("get", () => {
    it("reuses the browser while it is connected", async () => {
      mockLaunches();
      const managed = new ManagedBrowser(scraperConfig);

      const first = await managed.get();
      const second = await managed.get();

      expect(second).toBe(first);
      expect(chromium.launch).toHaveBeenCalledTimes(1);
    });

    it("launches again after it was closed", async () => {
      mockLaunches();
      const managed = new ManagedBrowser(scraperConfig);

      await managed.get();
      await managed.close();
      await managed.get();

      expect(chromium.launch).toHaveBeenCalledTimes(2);
    });
  });

  describe("redirect guard", () => {
    const METADATA_URL = "http://169.254.169.254/latest/meta-data/";

    /** A request Chromium paused, as the browser's CDP session receives it. */
    function pausedRequest(url: string, redirect = true) {
      return {
        requestId: "interception-2",
        ...(redirect ? { redirectedRequestId: "interception-1" } : {}),
        request: { url },
        resourceType: "Script",
      };
    }

    /** Launches a browser and returns its CDP session and paused-request handler. */
    async function launchGuarded() {
      const browser = buildBrowser();
      vi.mocked(chromium.launch).mockResolvedValue(browser as never);
      const managed = new ManagedBrowser(DEFAULT_CONFIG.scraper);
      await managed.get();
      const handler = browser.cdpSession.on.mock.calls.find(
        ([event]) => event === "Fetch.requestPaused",
      )?.[1];
      if (typeof handler !== "function") throw new Error("no redirect guard registered");
      return {
        managed,
        session: browser.cdpSession,
        pause: handler as (event: ReturnType<typeof pausedRequest>) => void,
      };
    }

    it("lets a redirect to a public address through", async () => {
      const { session, pause } = await launchGuarded();

      pause(pausedRequest("http://93.184.215.14/moved"));

      await vi.waitFor(() =>
        expect(session.send).toHaveBeenCalledWith("Fetch.continueRequest", {
          requestId: "interception-2",
        }),
      );
    });

    it("keeps a chain's headers on its site when another scope shares a header with it", async () => {
      // Another scrape sends a header Chromium also sends on its own, such as
      // Accept-Language: that header goes, but the chain stays on its site.
      const { managed, session, pause } = await launchGuarded();
      managed.scopeHeaders("https://93.184.215.14/", { authorization: "Bearer a" });
      managed.scopeHeaders("https://93.184.215.15/", { "accept-language": "en" });
      const headers = { authorization: "Bearer a", "accept-language": "en" };

      pause({
        requestId: "hop-2",
        redirectedRequestId: "hop-1",
        request: { url: "https://93.184.215.14/next", headers },
        resourceType: "Document",
      } as never);
      pause({
        requestId: "hop-3",
        redirectedRequestId: "hop-2",
        request: { url: "https://93.184.215.14/final", headers },
        resourceType: "Document",
      } as never);

      await vi.waitFor(() =>
        expect(session.send).toHaveBeenCalledWith("Fetch.continueRequest", {
          requestId: "hop-3",
          headers: [{ name: "authorization", value: "Bearer a" }],
        }),
      );
    });

    it("keeps a header a chain lost off its way back, whatever other scopes share", async () => {
      const { managed, session, pause } = await launchGuarded();
      managed.scopeHeaders("https://93.184.215.14/", { authorization: "Bearer a" });
      // Another scrape, on the site the chain passes through, shares a header with it.
      managed.scopeHeaders("https://93.184.215.15/", { "accept-language": "en" });
      const headers = { authorization: "Bearer a", "accept-language": "en" };

      pause({
        requestId: "hop-2",
        redirectedRequestId: "hop-1",
        request: { url: "https://93.184.215.15/away", headers },
        resourceType: "Document",
      } as never);
      pause({
        requestId: "hop-3",
        redirectedRequestId: "hop-2",
        request: { url: "https://93.184.215.14/back", headers },
        resourceType: "Document",
      } as never);

      await vi.waitFor(() =>
        expect(session.send).toHaveBeenCalledWith("Fetch.continueRequest", {
          requestId: "hop-3",
          headers: [],
        }),
      );
    });

    it("remembers a chain's lost headers however many other chains lose theirs", async () => {
      const { managed, session, pause } = await launchGuarded();
      managed.scopeHeaders("https://93.184.215.14/", { authorization: "Bearer a" });
      const headers = { authorization: "Bearer a" };
      const hop = (requestId: string, redirectedRequestId: string, url: string) =>
        pause({
          requestId,
          redirectedRequestId,
          request: { url, headers },
          resourceType: "Document",
        } as never);

      hop("hop-2", "hop-1", "https://93.184.215.15/away");
      for (let chain = 0; chain < 1500; chain++) {
        hop(`other-${chain}-2`, `other-${chain}-1`, "https://93.184.215.15/away");
      }
      hop("hop-3", "hop-2", "https://93.184.215.14/back");

      await vi.waitFor(() =>
        expect(session.send).toHaveBeenCalledWith("Fetch.continueRequest", {
          requestId: "hop-3",
          headers: [],
        }),
      );
    });

    it("leaves first requests to the routes of the browser's users", async () => {
      // Their routes check first requests, with their own options.
      const { session, pause } = await launchGuarded();

      pause(pausedRequest(METADATA_URL, false));

      await vi.waitFor(() =>
        expect(session.send).toHaveBeenCalledWith("Fetch.continueRequest", {
          requestId: "interception-2",
        }),
      );
    });

    it("closes a browser whose guard could not be set up instead of handing it out", async () => {
      const browser = buildBrowser();
      browser.cdpSession.send.mockRejectedValue(new Error("Fetch.enable failed"));
      vi.mocked(chromium.launch).mockResolvedValue(browser as never);
      const managed = new ManagedBrowser(scraperConfig);

      await expect(managed.get()).rejects.toThrow("Fetch.enable failed");
      expect(browser.close).toHaveBeenCalled();
    });
  });

  describe("isCurrent", () => {
    it("stops treating a retired browser as current before it disconnects", async () => {
      const launched = mockLaunches();
      const managed = new ManagedBrowser(scraperConfig);
      const browser = await managed.get();
      expect(managed.isCurrent(browser)).toBe(true);

      // Closing takes a while; the browser still reports connected meanwhile.
      launched[0].close.mockImplementation(() => new Promise(() => {}));
      void managed.retire(browser, "replaced");

      expect(launched[0].isConnected()).toBe(true);
      expect(managed.isCurrent(browser)).toBe(false);
    });

    it("does not treat a browser that exited as current", async () => {
      const launched = mockLaunches();
      const managed = new ManagedBrowser(scraperConfig);
      const browser = await managed.get();

      launched[0].isConnected.mockReturnValue(false);

      expect(managed.isCurrent(browser)).toBe(false);
    });
  });

  describe("retire", () => {
    it("gives up on a browser that will not close when its process ID is unknown", async () => {
      // The mocked browser has no CDP session, so no process ID was recorded.
      const browser = { ...buildBrowser(), close: vi.fn(() => new Promise(() => {})) };
      vi.mocked(chromium.launch).mockResolvedValue(browser as never);
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      vi.useFakeTimers();
      try {
        const managed = new ManagedBrowser(scraperConfig);
        await managed.get();

        const retiring = managed.retire(browser as never, "stuck");
        await vi.advanceTimersByTimeAsync(scraperConfig.pageTimeoutMs);
        await retiring;

        expect(kill).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        kill.mockRestore();
      }
    });

    it("leaves the current browser alone when an older one is retired", async () => {
      const launched = mockLaunches();
      const managed = new ManagedBrowser(scraperConfig);

      await managed.get();
      launched[0].isConnected.mockReturnValue(false);
      const current = await managed.get();
      await managed.retire(launched[0] as never, "late reset");

      expect(await managed.get()).toBe(current);
      expect(current.close).not.toHaveBeenCalled();
    });
  });

  describe("close", () => {
    it("closes the browser once when closed twice at the same time", async () => {
      const launched = mockLaunches();
      const managed = new ManagedBrowser(scraperConfig);

      await managed.get();
      await Promise.all([managed.close(), managed.close()]);

      expect(launched[0].close).toHaveBeenCalledTimes(1);
    });

    it("closes a browser whose launch was still in flight", async () => {
      const browser = buildBrowser();
      let finishLaunch: (value: unknown) => void = () => undefined;
      vi.mocked(chromium.launch).mockReturnValue(
        new Promise((resolve) => {
          finishLaunch = resolve;
        }) as never,
      );
      const managed = new ManagedBrowser(scraperConfig);

      const pending = managed.get();
      const closing = managed.close();
      finishLaunch(browser);
      await pending;
      await closing;

      expect(browser.close).toHaveBeenCalled();
    });
  });

  describe("launch", () => {
    beforeEach(() => {
      // Playwright's managed full build is installed, and nothing overrides it.
      vi.stubEnv("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH", "");
      vi.mocked(chromium.executablePath).mockReturnValue(process.execPath);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("launches the full build when the headless shell is not installed", async () => {
      // What `playwright install --no-shell` leaves behind.
      const browser = buildBrowser();
      vi.mocked(chromium.launch)
        .mockRejectedValueOnce(
          new Error(
            "browserType.launch: Executable doesn't exist at /ms-playwright/chromium_headless_shell-1228/chrome-headless-shell",
          ),
        )
        .mockResolvedValueOnce(browser as never);

      await expect(ManagedBrowser.launch()).resolves.toBe(browser);
      expect(chromium.launch).toHaveBeenLastCalledWith(
        expect.objectContaining({ channel: "chromium", headless: true }),
      );
    });

    it("does not retry a launch that failed for another reason", async () => {
      vi.mocked(chromium.launch).mockRejectedValue(
        new Error("browserType.launch: Target page, context or browser has been closed"),
      );

      await expect(ManagedBrowser.launch()).rejects.toThrow(/has been closed/);
      expect(chromium.launch).toHaveBeenCalledTimes(1);
    });

    it("does not swap a configured executable for the full build", async () => {
      vi.stubEnv("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH", "/opt/missing/chromium");
      vi.mocked(chromium.launch).mockRejectedValue(
        new Error(
          "browserType.launch: Executable doesn't exist at /opt/missing/chromium",
        ),
      );

      await expect(ManagedBrowser.launch()).rejects.toThrow(/doesn't exist/);
      expect(chromium.launch).toHaveBeenCalledTimes(1);
    });
  });
});
