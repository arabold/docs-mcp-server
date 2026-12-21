/**
 * Caller-supplied headers against a real Chromium and two local servers on
 * different origins.
 *
 * Headers given for a scrape, such as `Authorization` or an API key, are meant
 * for the site being scraped. Its own pages and resources get them; a
 * third-party script it loads and a redirect to another site do not, on every
 * fetch path: the HTTP fetcher, the browser fetcher and the rendered page.
 */

import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BrowserFetcher } from "../src/scraper/fetcher/BrowserFetcher";
import { HttpFetcher } from "../src/scraper/fetcher/HttpFetcher";
import { FetchStatus } from "../src/scraper/fetcher/types";
import { HtmlPipeline } from "../src/scraper/pipelines/HtmlPipeline";
import { ScrapeMode } from "../src/scraper/types";
import { type AppConfig, loadConfig } from "../src/utils/config";
import { listenOnFreePort } from "./test-helpers";

const CUSTOM_HEADERS = {
  Authorization: "Bearer test-token",
  "X-Api-Key": "test-key",
  Cookie: "session=test",
};

describe("Custom headers stay on the scraped site", () => {
  /** The headers each server received, by full URL. */
  const received = new Map<string, IncomingHttpHeaders>();
  let site: Server;
  let thirdParty: Server;
  let siteUrl: string;
  let thirdPartyUrl: string;
  let config: AppConfig;

  /** The page on the site: one script of its own and one from the third party. */
  const page = () => `<html><body><h1>Docs</h1>
<script src="/own.js"></script>
<script src="/own-redirect.js"></script>
<script src="${thirdPartyUrl}/third.js"></script>
</body></html>`;

  beforeAll(async () => {
    site = createServer((req, res) => {
      const path = req.url ?? "/";
      received.set(`${siteUrl}${path}`, req.headers);
      if (path === "/away") {
        res.writeHead(302, { location: `${thirdPartyUrl}/landing` }).end();
      } else if (path === "/own-redirect.js") {
        res.writeHead(302, { location: `${thirdPartyUrl}/redirected.js` }).end();
      } else if (path.endsWith(".js")) {
        res.writeHead(200, { "content-type": "text/javascript" }).end("");
      } else {
        res.writeHead(200, { "content-type": "text/html" }).end(page());
      }
    });
    thirdParty = createServer((req, res) => {
      const path = req.url ?? "/";
      received.set(`${thirdPartyUrl}${path}`, req.headers);
      const type = path.endsWith(".js") ? "text/javascript" : "text/html";
      res.writeHead(200, { "content-type": type }).end(type === "text/html" ? "<p>x</p>" : "");
    });
    // Different host names make different origins.
    siteUrl = `http://localhost:${await listenOnFreePort(site)}`;
    thirdPartyUrl = `http://127.0.0.1:${await listenOnFreePort(thirdParty)}`;

    config = loadConfig();
    // Both servers listen on loopback.
    config.scraper.security.network.allowPrivateNetworks = true;
  });

  beforeEach(() => {
    received.clear();
  });

  afterAll(async () => {
    for (const server of [site, thirdParty]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  /** The custom headers a request carried; empty when it carried none. */
  function customHeadersAt(url: string): Record<string, string | undefined> {
    const headers = received.get(url);
    expect(headers, `${url} was requested`).toBeDefined();
    return Object.fromEntries(
      ["authorization", "x-api-key", "cookie"]
        .filter((name) => headers?.[name] !== undefined)
        .map((name) => [name, headers?.[name] as string]),
    );
  }

  it("leaves them off a redirect to another site in the HTTP fetcher", async () => {
    const fetcher = new HttpFetcher(config.scraper);

    await fetcher.fetch(`${siteUrl}/away`, { headers: CUSTOM_HEADERS });

    expect(customHeadersAt(`${siteUrl}/away`).authorization).toBe("Bearer test-token");
    expect(customHeadersAt(`${thirdPartyUrl}/landing`)).toEqual({});
  });

  it("sends them to the site's own resources only in the browser fetcher", async () => {
    const fetcher = new BrowserFetcher(config.scraper);
    try {
      await fetcher.fetch(`${siteUrl}/page`, { headers: CUSTOM_HEADERS });
    } finally {
      await fetcher.close();
    }

    expect(customHeadersAt(`${siteUrl}/page`).authorization).toBe("Bearer test-token");
    expect(customHeadersAt(`${siteUrl}/own.js`).authorization).toBe("Bearer test-token");
    expect(customHeadersAt(`${thirdPartyUrl}/third.js`)).toEqual({});
    expect(customHeadersAt(`${thirdPartyUrl}/redirected.js`)).toEqual({});
  });

  it("leaves them off a redirect to another site in the browser fetcher", async () => {
    const fetcher = new BrowserFetcher(config.scraper);
    try {
      await fetcher.fetch(`${siteUrl}/away`, { headers: CUSTOM_HEADERS });
    } finally {
      await fetcher.close();
    }

    expect(customHeadersAt(`${siteUrl}/away`).authorization).toBe("Bearer test-token");
    expect(customHeadersAt(`${thirdPartyUrl}/landing`)).toEqual({});
  });

  it("sends them to the site's own resources only when rendering a page", async () => {
    const pipeline = new HtmlPipeline(config);
    const source = `${siteUrl}/page`;
    try {
      const result = await pipeline.process(
        { content: page(), mimeType: "text/html", source, status: FetchStatus.SUCCESS },
        {
          url: source,
          library: "test-lib",
          version: "1.0.0",
          scrapeMode: ScrapeMode.Playwright,
          headers: CUSTOM_HEADERS,
        },
      );
      expect(result.errors).toEqual([]);
    } finally {
      await pipeline.close();
    }

    expect(customHeadersAt(`${siteUrl}/own.js`).authorization).toBe("Bearer test-token");
    expect(customHeadersAt(`${thirdPartyUrl}/third.js`)).toEqual({});
    expect(customHeadersAt(`${thirdPartyUrl}/redirected.js`)).toEqual({});
  });
});
