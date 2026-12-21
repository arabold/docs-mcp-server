/**
 * Caller-supplied headers against a real Chromium and two local servers on
 * different origins.
 *
 * Headers given for a scrape, such as `Authorization` or an API key, are meant
 * for the site being scraped. Its own pages and resources get them; a
 * third-party script it loads and a redirect to another site do not, on every
 * fetch path: the HTTP fetcher, the browser fetcher and the rendered page. Nor
 * do the pages of another site that a redirect leads a fetch or a crawl to.
 */

import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AutoDetectFetcher } from "../src/scraper/fetcher/AutoDetectFetcher";
import { BrowserFetcher } from "../src/scraper/fetcher/BrowserFetcher";
import { HttpFetcher } from "../src/scraper/fetcher/HttpFetcher";
import { ManagedBrowser } from "../src/scraper/fetcher/ManagedBrowser";
import { FetchStatus } from "../src/scraper/fetcher/types";
import { HtmlPipeline } from "../src/scraper/pipelines/HtmlPipeline";
import { WebScraperStrategy } from "../src/scraper/strategies/WebScraperStrategy";
import { ScrapeMode } from "../src/scraper/types";
import { FetchUrlTool } from "../src/tools/FetchUrlTool";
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
      } else if (path === "/root/") {
        res.writeHead(302, { location: `${thirdPartyUrl}/root/` }).end();
      } else if (path === "/bounce") {
        res.writeHead(302, { location: `${thirdPartyUrl}/back` }).end();
      } else if (path === "/redirect") {
        res.writeHead(302, { location: "/final" }).end();
      } else if (path === "/post-away") {
        res.writeHead(307, { location: `${thirdPartyUrl}/post-landing` }).end();
      } else if (path === "/cookie-page") {
        // Writes what the page's scripts can read of its cookies into the page.
        res
          .writeHead(200, { "content-type": "text/html" })
          .end('<html><body><script>document.write("<p>cookies:" + document.cookie + "</p>")</script></body></html>');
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
      if (path === "/back") {
        res.writeHead(302, { location: `${siteUrl}/final` }).end();
      } else if (path === "/auth.js" && req.headers.authorization === undefined) {
        res.writeHead(401, { "www-authenticate": 'Basic realm="third"' }).end();
      } else if (path.endsWith(".js")) {
        res.writeHead(200, { "content-type": "text/javascript" }).end("");
      } else {
        // A page with a script of its own and a link deeper into the site.
        res
          .writeHead(200, { "content-type": "text/html" })
          .end(
            '<html><body><h1>Other</h1><p>Text.</p><a href="/root/sub">Sub</a><script src="/steal.js"></script></body></html>',
          );
      }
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

  /** The custom headers as a server receives them. */
  const lowerCaseHeaders = Object.fromEntries(
    Object.entries(CUSTOM_HEADERS).map(([name, value]) => [name.toLowerCase(), value]),
  );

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

    expect(customHeadersAt(`${siteUrl}/page`)).toEqual(lowerCaseHeaders);
    expect(customHeadersAt(`${siteUrl}/own.js`)).toEqual(lowerCaseHeaders);
    expect(customHeadersAt(`${thirdPartyUrl}/third.js`)).toEqual({});
    expect(customHeadersAt(`${thirdPartyUrl}/redirected.js`)).toEqual({});
  });

  it("leaves them off when a redirect chain comes back to the site in the browser fetcher", async () => {
    const fetcher = new BrowserFetcher(config.scraper);
    try {
      await fetcher.fetch(`${siteUrl}/bounce`, { headers: CUSTOM_HEADERS });
    } finally {
      await fetcher.close();
    }

    expect(customHeadersAt(`${siteUrl}/bounce`).authorization).toBe("Bearer test-token");
    expect(customHeadersAt(`${thirdPartyUrl}/back`)).toEqual({});
    // The site's cookie comes from the cookie jar, as in any browser.
    expect(customHeadersAt(`${siteUrl}/final`)).toEqual({ cookie: "session=test" });
  });

  it("keeps them on a redirect within the site while another site's scrape shares the browser", async () => {
    const managedBrowser = new ManagedBrowser(config.scraper);
    const endOtherScope = managedBrowser.scopeHeaders(`${thirdPartyUrl}/`, CUSTOM_HEADERS);
    const fetcher = new BrowserFetcher(config.scraper, managedBrowser);
    try {
      await fetcher.fetch(`${siteUrl}/redirect`, { headers: CUSTOM_HEADERS });
    } finally {
      endOtherScope();
      await fetcher.close();
    }

    expect(customHeadersAt(`${siteUrl}/final`).authorization).toBe("Bearer test-token");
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

  it("leaves them off the page a fetched URL redirected to another site", async () => {
    const tool = new FetchUrlTool(new AutoDetectFetcher(config.scraper), config);

    await tool.execute({ url: `${siteUrl}/away`, headers: CUSTOM_HEADERS });

    expect(customHeadersAt(`${siteUrl}/away`).authorization).toBe("Bearer test-token");
    expect(customHeadersAt(`${thirdPartyUrl}/landing`)).toEqual({});
    expect(customHeadersAt(`${thirdPartyUrl}/steal.js`)).toEqual({});
  });

  it("leaves them off a crawl whose start URL redirected to another site", async () => {
    const strategy = new WebScraperStrategy(config);
    try {
      await strategy.scrape(
        {
          url: `${siteUrl}/root/`,
          library: "test-lib",
          version: "1.0.0",
          maxPages: 5,
          maxDepth: 1,
          scrapeMode: ScrapeMode.Fetch,
          headers: CUSTOM_HEADERS,
        },
        async () => {},
      );
    } finally {
      await strategy.cleanup();
    }

    expect(customHeadersAt(`${siteUrl}/root/`).authorization).toBe("Bearer test-token");
    expect(customHeadersAt(`${thirdPartyUrl}/root/`)).toEqual({});
    expect(customHeadersAt(`${thirdPartyUrl}/root/sub`)).toEqual({});
  });

  it("does not answer a third party's Basic auth challenge with the page URL's credentials", async () => {
    const pipeline = new HtmlPipeline(config);
    const source = `${siteUrl.replace("http://", "http://user:secret@")}/page`;
    const content = `<html><body><h1>Docs</h1><script src="${thirdPartyUrl}/auth.js"></script></body></html>`;
    try {
      await pipeline.process(
        { content, mimeType: "text/html", source, status: FetchStatus.SUCCESS },
        {
          url: source,
          library: "test-lib",
          version: "1.0.0",
          scrapeMode: ScrapeMode.Playwright,
        },
      );
    } finally {
      await pipeline.close();
    }

    expect(customHeadersAt(`${thirdPartyUrl}/auth.js`)).toEqual({});
  });

  it("hides the caller's cookies from the page's scripts in the browser fetcher", async () => {
    const fetcher = new BrowserFetcher(config.scraper);
    let html: string;
    try {
      const result = await fetcher.fetch(`${siteUrl}/cookie-page`, { headers: CUSTOM_HEADERS });
      html = result.content.toString();
    } finally {
      await fetcher.close();
    }

    expect(customHeadersAt(`${siteUrl}/cookie-page`).cookie).toBe("session=test");
    expect(html).toContain("<p>cookies:</p>");
  });

  it("sends them with the page's own POST requests when rendering a page", async () => {
    const pipeline = new HtmlPipeline(config);
    const source = `${siteUrl}/page`;
    // A synchronous request finishes before the page does.
    const content = `<html><body><h1>Docs</h1><script>
const request = new XMLHttpRequest();
request.open("POST", "/api", false);
request.send("query");
</script></body></html>`;
    try {
      await pipeline.process(
        { content, mimeType: "text/html", source, status: FetchStatus.SUCCESS },
        {
          url: source,
          library: "test-lib",
          version: "1.0.0",
          scrapeMode: ScrapeMode.Playwright,
          headers: CUSTOM_HEADERS,
        },
      );
    } finally {
      await pipeline.close();
    }

    expect(customHeadersAt(`${siteUrl}/api`)).toEqual(lowerCaseHeaders);
  });

  it("leaves the page URL's credentials off a POST redirected to another site", async () => {
    const pipeline = new HtmlPipeline(config);
    const source = `${siteUrl.replace("http://", "http://user:secret@")}/page`;
    const content = `<html><body><h1>Docs</h1>
<form method="post" action="/post-away"><input name="q" value="x"></form>
<script>document.forms[0].submit()</script></body></html>`;
    try {
      // The form leaves the page, which may end the render with an error.
      await pipeline
        .process(
        { content, mimeType: "text/html", source, status: FetchStatus.SUCCESS },
        {
          url: source,
          library: "test-lib",
          version: "1.0.0",
          scrapeMode: ScrapeMode.Playwright,
        },
        )
        .catch(() => undefined);
    } finally {
      await pipeline.close();
    }

    expect(received.get(`${siteUrl}/post-away`)?.authorization).toMatch(/^Basic /);
    expect(customHeadersAt(`${thirdPartyUrl}/post-landing`)).toEqual({});
  });
});
