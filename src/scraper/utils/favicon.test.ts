import { load } from "cheerio";
import { describe, expect, it } from "vitest";
import { resolveFaviconUrl } from "./favicon";

describe("resolveFaviconUrl", () => {
  it("resolves the best icon link on the entry page against the page URL", () => {
    const html = `
      <html>
        <head>
          <link rel="icon" href="/small.ico" sizes="16x16">
          <link rel="apple-touch-icon" href="/apple.png" sizes="180x180">
          <link rel="shortcut icon" href="https://cdn.example.com/fav.ico">
        </head>
      </html>
    `;

    expect(resolveFaviconUrl(load(html), "https://docs.example.com/guide/")).toBe(
      "https://docs.example.com/apple.png",
    );
  });

  it("returns null when the page names no icon", () => {
    expect(
      resolveFaviconUrl(
        load("<html><head><title>Docs</title></head></html>"),
        "https://docs.example.com/guide",
      ),
    ).toBeNull();
  });

  it("returns null for a non-HTTP source", () => {
    expect(
      resolveFaviconUrl(load("<html></html>"), "file:///tmp/docs/index.html"),
    ).toBeNull();
  });
});
