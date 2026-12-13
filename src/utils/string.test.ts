import { describe, expect, it } from "vitest";
import { escapeHtml, escapeMarkdownLinkText, formatBytes } from "./string";

describe("formatBytes", () => {
  it("formats a byte count with a unit, and invalid counts as 0 B", () => {
    const cases: Array<[bytes: number, expected: string]> = [
      [0, "0 B"],
      [-1, "0 B"],
      [Number.NaN, "0 B"],
      // Under 1 KB without a decimal
      [512, "512 B"],
      // Larger sizes with one decimal place
      [1536, "1.5 KB"],
      [1024 * 1024, "1.0 MB"],
    ];

    for (const [bytes, expected] of cases) {
      expect.soft(formatBytes(bytes), String(bytes)).toBe(expected);
    }
  });

  it("moves to the next unit when the value rounds up to 1024", () => {
    const cases: Array<[bytes: number, expected: string]> = [
      [1023.6, "1.0 KB"],
      [1024 * 1024 - 1, "1.0 MB"],
      [1024 * 1024 * 1024 - 1, "1.0 GB"],
      [1024 * 1023.9, "1023.9 KB"],
    ];

    for (const [bytes, expected] of cases) {
      expect.soft(formatBytes(bytes), String(bytes)).toBe(expected);
    }
  });
});

describe("escapeHtml", () => {
  it("escapes markup and quotes, ampersands first", () => {
    expect(escapeHtml(`<a href="x">&amp;</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&amp;amp;&lt;/a&gt;",
    );
  });
});

describe("escapeMarkdownLinkText", () => {
  it("leaves plain text unchanged", () => {
    expect(escapeMarkdownLinkText("Getting Started")).toBe("Getting Started");
  });

  it("escapes brackets so the text cannot close the link-text span early", () => {
    expect(escapeMarkdownLinkText("a [b] c")).toBe("a \\[b\\] c");
    expect(escapeMarkdownLinkText("[click](https://evil.example)")).toBe(
      "\\[click\\](https://evil.example)",
    );
  });

  it("escapes backslashes first, so an escaped bracket cannot survive as an escape", () => {
    expect(escapeMarkdownLinkText("a \\ b")).toBe("a \\\\ b");
    expect(escapeMarkdownLinkText("x \\[y")).toBe("x \\\\\\[y");
  });
});
