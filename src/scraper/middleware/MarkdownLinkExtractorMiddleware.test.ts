import { describe, expect, it, vi } from "vitest";
import type { ScraperOptions } from "../types";
import { MarkdownLinkExtractorMiddleware } from "./MarkdownLinkExtractorMiddleware";
import type { MiddlewareContext } from "./types";

// Helper to create a minimal valid ScraperOptions object
const createMockScraperOptions = (url = "http://example.com"): ScraperOptions => ({
  url,
  library: "test-lib",
  version: "1.0.0",
  maxDepth: 0,
  maxPages: 1,
  maxConcurrency: 1,
  scope: "subpages",
  followRedirects: true,
  excludeSelectors: [],
  ignoreErrors: false,
});

const createMockContext = (
  markdownContent: string,
  source = "http://example.com",
  initialLinks: string[] = [],
  options?: Partial<ScraperOptions>,
): MiddlewareContext => {
  return {
    content: markdownContent,
    contentType: "text/markdown",
    source,
    links: initialLinks,
    errors: [],
    options: { ...createMockScraperOptions(source), ...options },
  };
};

describe("MarkdownLinkExtractorMiddleware", () => {
  it("should extract inline and reference-style links but not images or malformed links", async () => {
    const cases: Array<[label: string, markdown: string, links: string[]]> = [
      [
        "inline relative and absolute",
        "Read the [guide](/docs/guide) and [API](https://example.com/api).",
        ["/docs/guide", "https://example.com/api"],
      ],
      ["adjacent inline links", "[A](/a)[B](/b)", ["/a", "/b"]],
      ["adjacent links with a spaced destination", "[A](</a b>)[B](/b)", ["/a b", "/b"]],
      ["adjacent reference links", "[A][a][B][b]\n\n[a]: /a\n[b]: /b", ["/a", "/b"]],
      ["adjacent definitions", "[A][a] [B][b]\n\n[a]: </a b>\n[b]: /b", ["/a b", "/b"]],
      ["image", "![Logo](/logo.png)\n\nSee [Guide](/docs/guide).", ["/docs/guide"]],
      [
        "malformed inline",
        "Broken [Guide](/docs/guide and valid [API](https://example.com/api).",
        ["https://example.com/api"],
      ],
      [
        "reference-style with optional titles",
        `Read [Guide][guide-ref] and [API][api].

[guide-ref]: /docs/guide "Guide title"
[api]: <https://example.com/api> 'API title'
`,
        ["/docs/guide", "https://example.com/api"],
      ],
    ];

    for (const [label, markdown, links] of cases) {
      const middleware = new MarkdownLinkExtractorMiddleware();
      const context = createMockContext(markdown);
      const next = vi.fn().mockResolvedValue(undefined);

      await middleware.process(context, next);

      expect.soft(context.links, label).toEqual(links);
      expect.soft(next, label).toHaveBeenCalledOnce();
    }
  });

  it("should dedupe links while preserving first-seen order", async () => {
    const middleware = new MarkdownLinkExtractorMiddleware();
    const context = createMockContext(
      `Existing [Guide](/docs/guide).
Again [Guide](/docs/guide).
Reference [API][api].
[api]: https://example.com/api
Again [API][api].
`,
      "http://example.com",
      ["https://example.com/existing", "/docs/guide"],
    );
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware.process(context, next);

    expect(context.links).toEqual([
      "https://example.com/existing",
      "/docs/guide",
      "https://example.com/api",
    ]);
  });

  it("should parse CommonMark angle-bracket destinations and balanced parentheses", async () => {
    const cases: Array<[label: string, markdown: string, links: string[]]> = [
      [
        "inline angle-bracket destination",
        'See [Angle](</docs/angle.md>) and [Titled](</docs/my guide.md> "Guide title").',
        ["/docs/angle.md", "/docs/my guide.md"],
      ],
      [
        "inline angle-bracket with spaces",
        "Read [Spaced](<https://example.com/docs/my guide.md>).",
        ["https://example.com/docs/my guide.md"],
      ],
      [
        "invalid angle-bracket inline destinations",
        "Bad [Empty](<>), [Unclosed](</docs/bad.md), [Nested](<a<b>), valid [OK](/docs/ok).",
        ["/docs/ok"],
      ],
      [
        "inline bare destination with balanced parentheses",
        'See [Function](https://en.wikipedia.org/wiki/Function_(mathematics)) and [API](https://example.com/api/foo(bar).md "API").',
        [
          "https://en.wikipedia.org/wiki/Function_(mathematics)",
          "https://example.com/api/foo(bar).md",
        ],
      ],
      [
        "unbalanced parentheses in inline destination",
        "Broken [Bad](https://example.com/foo_(bar) and valid [OK](/docs/ok).",
        ["/docs/ok"],
      ],
      [
        "reference definition with spaced angle-bracket destination",
        `Read [Guide][guide-ref] and [Bad][bad-ref].

[guide-ref]: </docs/my guide.md> "Guide title"
[bad-ref]: </docs/unclosed
`,
        ["/docs/my guide.md"],
      ],
    ];

    for (const [label, markdown, links] of cases) {
      const middleware = new MarkdownLinkExtractorMiddleware();
      const context = createMockContext(markdown);
      const next = vi.fn().mockResolvedValue(undefined);

      await middleware.process(context, next);

      expect.soft(context.links, label).toEqual(links);
      expect.soft(next, label).toHaveBeenCalledOnce();
    }
  });
  it.each([
    [
      "badge",
      "[![Build](https://img.shields.io/badge/build-passing-green.svg)](https://example.com/docs)",
      ["https://example.com/docs"],
    ],
    [
      "image and text",
      "See [![Logo](/logo.png) the guide](/docs/guide) and ![Other](/other.png).",
      ["/docs/guide"],
    ],
    ["image without alt text", "[![](/logo.png)](/docs/home)", ["/docs/home"]],
    [
      "reference link",
      "[![Logo](/logo.png)][home]\n\n[home]: /docs/home",
      ["/docs/home"],
    ],
    ["standalone image", "![Logo](/logo.png)", []],
  ])("follows the target of a linked image: %s", async (_label, markdown, links) => {
    const context = createMockContext(markdown);
    await new MarkdownLinkExtractorMiddleware().process(context, vi.fn());
    expect(context.links).toEqual(links);
  });
});
