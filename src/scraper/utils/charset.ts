/**
 * Utility functions for enhanced charset detection and handling.
 */

import { logger } from "../../utils/logger";

/**
 * Parses HTML attribute name/value pairs from a single `<meta ...>` tag.
 * Consumes quoted values in full so text like `charset=...` inside another
 * attribute value (e.g. `content="How to set charset=iso-8859-1 in PHP"`) is
 * never mistaken for an attribute of its own.
 */
function parseMetaAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const body = tag.replace(/^<meta\b/i, "").replace(/\/?>$/, "");
  const attrPattern =
    /([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+)))?/g;

  for (const match of body.matchAll(attrPattern)) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if (!attrs.has(name)) {
      attrs.set(name, value);
    }
  }
  return attrs;
}

/**
 * Detects charset from HTML meta tags regardless of attribute order.
 * Looks for both <meta ... charset="..."> and <meta ... http-equiv="Content-Type" ... content="text/html; charset=...">
 */
export function detectCharsetFromHtml(htmlContent: string): string | undefined {
  const metaTagPattern = /<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  for (const match of htmlContent.matchAll(metaTagPattern)) {
    const attrs = parseMetaAttributes(match[0]);

    // HTML5 style: <meta ... charset="..."> (may have preceding attributes such as id or name)
    const directCharset = attrs.get("charset")?.trim();
    if (directCharset) {
      return directCharset.toLowerCase();
    }

    // HTML4 style: <meta ... http-equiv="Content-Type" ... content="...charset=..."> in any attribute order
    const httpEquiv = attrs.get("http-equiv")?.trim().toLowerCase();
    if (httpEquiv === "content-type") {
      const contentValue = attrs.get("content");
      if (contentValue) {
        const innerCharset = contentValue.match(/\bcharset\s*=\s*["']?([^"'\s;]+)/i);
        if (innerCharset?.[1]) {
          return innerCharset[1].toLowerCase();
        }
      }
    }
  }

  return undefined;
}

/**
 * Sniffs UTF-8, UTF-16LE, or UTF-16BE charset from a leading Byte Order Mark (BOM).
 */
export function detectCharsetFromBom(content: Buffer): string | undefined {
  if (
    content.length >= 3 &&
    content[0] === 0xef &&
    content[1] === 0xbb &&
    content[2] === 0xbf
  ) {
    return "utf-8";
  }
  if (content.length >= 2 && content[0] === 0xff && content[1] === 0xfe) {
    return "utf-16le";
  }
  if (content.length >= 2 && content[0] === 0xfe && content[1] === 0xff) {
    return "utf-16be";
  }
  return undefined;
}

/**
 * Determines the best charset to use for decoding content.
 * Prioritizes BOM sniffing, then HTML meta tags over HTTP headers for HTML content.
 */
export function resolveCharset(
  httpCharset: string | undefined,
  htmlContent: string | Buffer,
  mimeType: string,
): string {
  if (Buffer.isBuffer(htmlContent)) {
    const bomCharset = detectCharsetFromBom(htmlContent);
    if (bomCharset) {
      logger.debug(`Detected charset from BOM: ${bomCharset}`);
      return bomCharset;
    }
  }

  // For non-HTML content, use HTTP charset or default to UTF-8
  if (!mimeType.includes("html")) {
    return httpCharset || "utf-8";
  }

  // For HTML content, try to detect charset from meta tags
  let htmlString: string;
  try {
    // Try to decode as UTF-8 first to look for meta tags
    htmlString =
      typeof htmlContent === "string" ? htmlContent : htmlContent.toString("utf-8");
  } catch {
    // If UTF-8 fails, use the HTTP charset or fall back to latin1 for meta tag detection
    htmlString =
      typeof htmlContent === "string"
        ? htmlContent
        : htmlContent.toString((httpCharset || "latin1") as BufferEncoding);
  }

  // Look for charset in HTML meta tags (usually in first 1024 bytes)
  const headContent = htmlString.substring(0, 1024);
  const metaCharset = detectCharsetFromHtml(headContent);

  if (metaCharset) {
    logger.debug(`Detected charset from HTML meta tag: ${metaCharset}`);
    return metaCharset;
  }

  if (httpCharset) {
    logger.debug(`Using charset from HTTP header: ${httpCharset}`);
    return httpCharset;
  }

  logger.debug("No charset detected, defaulting to UTF-8");
  return "utf-8";
}

/**
 * Common charset aliases and their canonical names.
 * Helps handle cases where servers use non-standard charset names.
 */
export const CHARSET_ALIASES: Record<string, string> = {
  "iso-8859-1": "latin1",
  "iso_8859-1": "latin1",
  "latin-1": "latin1",
  "windows-1252": "cp1252",
  "cp-1252": "cp1252",
  "ms-ansi": "cp1252",
  utf8: "utf-8",
  unicode: "utf-8",
  "us-ascii": "ascii",
  ascii: "ascii",
};

/**
 * Normalizes charset name to handle common aliases.
 */
export function normalizeCharset(charset: string): string {
  const normalized = charset.toLowerCase().trim();
  return CHARSET_ALIASES[normalized] || normalized;
}
