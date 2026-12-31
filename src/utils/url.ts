import psl from "psl";
import { InvalidUrlError } from "./errors";
import { MimeTypeUtils } from "./mimeTypeUtils";

interface UrlNormalizerOptions {
  removeHash?: boolean;
  removeTrailingSlash?: boolean;
  removeQuery?: boolean;
  removeIndex?: boolean;
}

const defaultNormalizerOptions: UrlNormalizerOptions = {
  removeHash: true,
  removeTrailingSlash: true,
  removeQuery: false,
  removeIndex: true,
};

export function normalizeUrl(
  url: string,
  options: UrlNormalizerOptions = defaultNormalizerOptions,
): string {
  try {
    const finalOptions = { ...defaultNormalizerOptions, ...options };
    const normalized = new URL(url);

    // Captured before the reset below, so the URL is parsed once rather than twice.
    const originalHash = normalized.hash;
    const originalSearch = normalized.search;

    // Reset search and hash for the normalized base
    normalized.search = "";
    normalized.hash = "";

    // A preserved fragment names a route, so the path in front of it is part of
    // that route's spelling: on a hash-routed site `/docs/#/guide` and
    // `/docs#/guide` are different pages, and trimming the slash invents a URL
    // the site does not serve. Only URLs that actually carry a fragment are
    // exempt — an ordinary `/docs/` on the same site still folds onto `/docs`,
    // which is why this is decided per URL rather than per crawl.
    const pathIsPartOfRoute = !finalOptions.removeHash && originalHash !== "";

    // Remove index files first, before handling trailing slashes
    if (finalOptions.removeIndex && !pathIsPartOfRoute) {
      normalized.pathname = normalized.pathname.replace(
        /\/index\.(html|htm|asp|php|jsp)$/i,
        "/",
      );
    }

    // Handle trailing slash
    if (
      finalOptions.removeTrailingSlash &&
      !pathIsPartOfRoute &&
      normalized.pathname.length > 1
    ) {
      normalized.pathname = normalized.pathname.replace(/\/+$/, "");
    }

    // Keep original parts we want to preserve
    const preservedHash = !finalOptions.removeHash ? originalHash : "";
    const preservedSearch = !finalOptions.removeQuery ? originalSearch : "";

    // Construct final URL string
    // Use href to get the full string, but we need to re-assemble if we want query/hash specific control
    // Easier: use the modified normalized object
    if (!finalOptions.removeQuery) {
      normalized.search = preservedSearch;
    }
    if (!finalOptions.removeHash) {
      normalized.hash = preservedHash;
    }

    // Case is deliberately left alone. A URL path, query and fragment are
    // case-sensitive, so folding them can merge two different documents into
    // one — and since this value is the crawl's dedup key, the second one is
    // then never fetched. Servers that do serve paths case-insensitively will
    // index a page twice instead, which is the failure that leaves evidence.
    return normalized.href;
  } catch {
    return url; // Return original URL if parsing fails
  }
}

/**
 * Validates if a string is a valid URL
 * @throws {InvalidUrlError} If the URL is invalid
 */
export function validateUrl(url: string): void {
  try {
    new URL(url);
  } catch (error) {
    throw new InvalidUrlError(url, error instanceof Error ? error : undefined);
  }
}

const LOADABLE_PROTOCOLS: readonly string[] = ["http:", "https:", "file:"];

/**
 * Tests whether a parsed URL protocol is one the scraper will load.
 *
 * This is the single home of the loadable-scheme allowlist: link extraction
 * and frame handling both decide by protocol, never by string prefix, so
 * case and whitespace variants of a dangerous scheme cannot slip past.
 *
 * @param protocol A `URL` object's protocol, including the trailing colon.
 * @returns True for `http:`, `https:` and `file:`; false for anything else.
 */
export function isLoadableProtocol(protocol: string): boolean {
  return LOADABLE_PROTOCOLS.includes(protocol);
}

/**
 * Tests whether a URL string names something the scraper will load.
 *
 * The string is parsed and its protocol tested against the allowlist, so
 * `JaVaScRiPt:` and whitespace-padded variants are rejected just like the
 * plain spelling — the failure mode of a `startsWith` denylist. A value that
 * does not parse as an absolute URL carries no scheme of its own (a relative
 * reference inherits the scheme of the page that contains it) and returns
 * true; callers that must reject empty input do so separately.
 *
 * @param url The URL string to test.
 * @returns False when the value parses with a non-loadable protocol.
 */
export function isLoadableUrl(url: string): boolean {
  try {
    return isLoadableProtocol(new URL(url).protocol);
  } catch {
    return true;
  }
}

/**
 * Extracts the primary/registrable domain from a hostname using the public suffix list.
 * This properly handles complex TLDs like .co.uk, .com.au, etc.
 *
 * Examples:
 * - docs.python.org -> python.org
 * - api.github.com -> github.com
 * - example.co.uk -> example.co.uk
 * - user.github.io -> user.github.io (special case for GitHub Pages)
 * - localhost -> localhost
 * - 192.168.1.1 -> 192.168.1.1 (IP addresses returned as-is)
 */
export function extractPrimaryDomain(hostname: string): string {
  // Handle IP addresses - return as-is
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname) || /^[0-9a-fA-F:]+$/.test(hostname)) {
    return hostname;
  }

  // Handle localhost and other single-part hostnames
  if (!hostname.includes(".")) {
    return hostname;
  }

  // Use public suffix list for accurate domain extraction
  const domain = psl.get(hostname.toLowerCase());
  return domain || hostname; // Fallback to original hostname if psl fails
}

export type { UrlNormalizerOptions };

/**
 * Rewrites a published Markdown file's URL to the page it represents.
 *
 * `https://example.com/guide.md` and `https://example.com/guide` name the same
 * document, so they must share one identity — otherwise a site whose `llms.txt`
 * lists `.md` URLs is indexed twice, once per spelling.
 *
 * The extension is only half the test. Callers SHALL also establish that the
 * response really was Markdown, because a server that ignores the extension and
 * answers with HTML or a soft error would otherwise fold a page onto an identity
 * that does not serve it.
 *
 * @param url The absolute URL the content was fetched from.
 * @returns The page URL, or `url` unchanged when the path names no Markdown file.
 */
export function stripMarkdownExtension(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }

  // Gated on the shared detector rather than on "has a dot", so the name stays
  // true and the set of Markdown extensions has one home. The pathname is passed
  // deliberately: given a whole URL the detector would read a host like
  // `example.md` as a Markdown file.
  const detected = MimeTypeUtils.detectMimeTypeFromPath(parsed.pathname);
  if (!detected || !MimeTypeUtils.isMarkdown(detected)) return url;

  // A leading dot is not an extension separator, so `/.md` is left alone — it
  // names no page to fold onto.
  const stripped = parsed.pathname.replace(/([^/])\.[^/.]*$/, "$1");
  if (stripped === parsed.pathname) return url;

  parsed.pathname = stripped;
  return parsed.toString();
}

/**
 * Escapes the characters of a file path that a URL reads as syntax, so a file
 * below `C#/` keeps its whole path. Leaves the other characters to the URL class.
 *
 * @param filePath The path of a file or folder, not yet percent-encoded.
 * @returns The path with `%`, `#` and `?` percent-encoded.
 */
export function escapeFilePath(filePath: string): string {
  return filePath.replace(/[%#?]/g, (char) => encodeURIComponent(char));
}

/**
 * Returns a URL without the user name and password it may carry, for logs and messages.
 *
 * @param url - The URL to show.
 * @returns The URL without credentials, or `url` itself when it has none or does not parse.
 */
export function withoutUrlCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) {
      return url;
    }
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url;
  }
}
