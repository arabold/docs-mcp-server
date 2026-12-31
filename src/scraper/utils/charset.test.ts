import { describe, expect, it } from "vitest";
import { convertToString } from "./buffer";
import {
  detectCharsetFromBom,
  detectCharsetFromHtml,
  normalizeCharset,
  resolveCharset,
} from "./charset";

describe("detectCharsetFromHtml", () => {
  it("reads an HTML5 or HTML4 meta charset, case-insensitively", () => {
    const cases: Array<[label: string, html: string, expected: string | undefined]> = [
      [
        "HTML5 meta charset",
        '<html><head><meta charset="utf-8"><title>Test</title></head></html>',
        "utf-8",
      ],
      [
        "HTML5 meta charset, another value",
        '<html><head><meta charset="iso-8859-1"><title>Test</title></head></html>',
        "iso-8859-1",
      ],
      [
        "HTML4 http-equiv",
        '<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"><title>Test</title></head></html>',
        "utf-8",
      ],
      ["no charset", "<html><head><title>Test</title></head></html>", undefined],
      [
        "upper case",
        '<HTML><HEAD><META CHARSET="UTF-8"><TITLE>Test</TITLE></HEAD></HTML>',
        "utf-8",
      ],
      [
        "HTML5 meta charset with preceding attribute",
        '<html><head><meta id="encoding" charset="shift_jis"></head></html>',
        "shift_jis",
      ],
      [
        "HTML4 content before http-equiv",
        '<html><head><meta content="text/html; charset=iso-8859-1" http-equiv="Content-Type"></head></html>',
        "iso-8859-1",
      ],
      [
        "HTML4 with extra attribute between http-equiv and content",
        '<html><head><meta http-equiv="Content-Type" id="ct" content="text/html; charset=windows-1252"></head></html>',
        "windows-1252",
      ],
      [
        "ignores charset= inside another meta attribute value before real meta charset",
        '<html><head><meta name="description" content="How to set charset=iso-8859-1 in PHP"><meta charset="utf-8"></head></html>',
        "utf-8",
      ],
      [
        "ignores charset= inside single-quoted attribute value when no real charset exists",
        "<html><head><meta name='description' content='Use charset=iso-8859-1 only for legacy pages'></head></html>",
        undefined,
      ],
    ];

    for (const [label, html, expected] of cases) {
      expect.soft(detectCharsetFromHtml(html), label).toBe(expected);
    }
  });
});

describe("resolveCharset", () => {
  it("prefers an HTML meta charset, then the HTTP charset, then UTF-8", () => {
    const noMeta = "<html><head><title>Test</title></head></html>";
    const cases: Array<
      [
        label: string,
        httpCharset: string | undefined,
        content: string | Buffer,
        mimeType: string,
        expected: string,
      ]
    > = [
      [
        "meta over header",
        "utf-8",
        Buffer.from('<meta charset="iso-8859-1"><title>Test</title>', "utf-8"),
        "text/html",
        "iso-8859-1",
      ],
      [
        "header without meta",
        "iso-8859-1",
        Buffer.from(noMeta, "utf-8"),
        "text/html",
        "iso-8859-1",
      ],
      ["neither", undefined, Buffer.from(noMeta, "utf-8"), "text/html", "utf-8"],
      [
        "header for non-HTML",
        "iso-8859-1",
        Buffer.from("Plain text content", "utf-8"),
        "text/plain",
        "iso-8859-1",
      ],
      [
        "string input",
        "utf-8",
        '<meta charset="windows-1252"><title>Test</title>',
        "text/html",
        "windows-1252",
      ],
      [
        "meta description containing charset= does not override real UTF-8 meta charset",
        undefined,
        Buffer.from(
          '<html><head><meta name="description" content="How to set charset=iso-8859-1 in PHP"><meta charset="utf-8"></head><body>Café</body></html>',
          "utf-8",
        ),
        "text/html",
        "utf-8",
      ],
    ];

    for (const [label, httpCharset, content, mimeType, expected] of cases) {
      expect.soft(resolveCharset(httpCharset, content, mimeType), label).toBe(expected);
    }
  });

  it("sniffs UTF-16LE, UTF-16BE, and UTF-8 BOMs on Buffer inputs", () => {
    const html = "<html><body>Hello Café</body></html>";
    const utf16leBuf = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(html, "utf16le"),
    ]);
    const utf16bePayload = Buffer.from(html, "utf16le");
    utf16bePayload.swap16();
    const utf16beBuf = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16bePayload]);
    const utf8BomBuf = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(html, "utf-8"),
    ]);

    expect(detectCharsetFromBom(utf16leBuf)).toBe("utf-16le");
    expect(detectCharsetFromBom(utf16beBuf)).toBe("utf-16be");
    expect(detectCharsetFromBom(utf8BomBuf)).toBe("utf-8");

    expect(resolveCharset(undefined, utf16leBuf, "text/html")).toBe("utf-16le");
    expect(resolveCharset(undefined, utf16beBuf, "text/html")).toBe("utf-16be");
    expect(resolveCharset(undefined, utf16leBuf, "text/plain")).toBe("utf-16le");
    expect(resolveCharset(undefined, utf8BomBuf, "text/html")).toBe("utf-8");

    expect(
      convertToString(utf16leBuf, resolveCharset(undefined, utf16leBuf, "text/html")),
    ).toBe(html);
    expect(
      convertToString(utf16beBuf, resolveCharset(undefined, utf16beBuf, "text/html")),
    ).toBe(html);
  });
});

describe("normalizeCharset", () => {
  it("maps aliases to decoder names and passes unknown names through", () => {
    const cases: Array<[charset: string, expected: string]> = [
      ["ISO-8859-1", "latin1"],
      ["windows-1252", "cp1252"],
      ["UTF8", "utf-8"],
      ["US-ASCII", "ascii"],
      ["unknown-charset", "unknown-charset"],
      // Case and surrounding whitespace do not matter.
      ["  UTF-8  ", "utf-8"],
      ["WINDOWS-1252", "cp1252"],
    ];

    for (const [charset, expected] of cases) {
      expect.soft(normalizeCharset(charset), JSON.stringify(charset)).toBe(expected);
    }
  });
});
