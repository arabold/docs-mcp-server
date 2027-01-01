import * as cheerio from "cheerio";

/** Rel values that name a site icon. */
const ICON_REL =
  /(?:^|\s)(?:shortcut\s+icon|apple-touch-icon(?:-precomposed)?|icon)(?:\s|$)/i;

/**
 * Picks the best favicon URL for a page: an apple-touch-icon when present,
 * otherwise the largest `rel=icon` / `shortcut icon`, otherwise the origin's
 * `/favicon.ico`. Relative hrefs resolve against `pageUrl`.
 *
 * @param html The entry page HTML.
 * @param pageUrl The URL the HTML was fetched from.
 * @returns An absolute HTTP(S) icon URL, or null when none can be resolved.
 */
export function resolveFaviconUrl(html: string, pageUrl: string): string | null {
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return null;
  }
  if (page.protocol !== "http:" && page.protocol !== "https:") {
    return null;
  }

  const $ = cheerio.load(html);
  const candidates: Array<{ href: string; score: number }> = [];

  $("link[rel][href]").each((_, element) => {
    const rel = ($(element).attr("rel") ?? "").trim();
    const href = ($(element).attr("href") ?? "").trim();
    if (!href || !ICON_REL.test(rel)) {
      return;
    }
    const resolved = resolveHttpUrl(href, page);
    if (!resolved) {
      return;
    }
    candidates.push({ href: resolved, score: iconScore(rel, $(element).attr("sizes")) });
  });

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.href ?? `${page.origin}/favicon.ico`;
}

/**
 * Resolves `href` against `page` and keeps only HTTP(S) URLs.
 *
 * @returns The absolute URL, or null when it is not HTTP(S).
 */
function resolveHttpUrl(href: string, page: URL): string | null {
  try {
    const resolved = new URL(href, page);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return null;
    }
    return resolved.href;
  } catch {
    return null;
  }
}

/**
 * Ranks icon candidates. Apple touch icons outrank ordinary icons; within a
 * class, a larger declared size wins. Missing sizes default to 180 for apple
 * icons and 32 otherwise.
 */
function iconScore(rel: string, sizes: string | undefined): number {
  const apple = /apple-touch-icon/i.test(rel);
  const size = parseIconSize(sizes) ?? (apple ? 180 : 32);
  return (apple ? 1_000_000 : 0) + size;
}

/** The largest edge in a `sizes` attribute such as `16x16 32x32`, or null. */
function parseIconSize(sizes: string | undefined): number | null {
  if (!sizes) {
    return null;
  }
  let largest = 0;
  for (const token of sizes.trim().split(/\s+/)) {
    const match = /^(\d+)x(\d+)$/i.exec(token);
    if (!match) {
      continue;
    }
    largest = Math.max(largest, Number(match[1]), Number(match[2]));
  }
  return largest > 0 ? largest : null;
}
