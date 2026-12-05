import { Minimatch } from "minimatch";
import { getEffectiveExclusionPatterns } from "./defaultPatterns";

/**
 * Utility functions for pattern matching (glob and regex) for URL filtering.
 * Supports auto-detection and conversion of glob patterns to RegExp.
 *
 * Default exclusion patterns are applied when no user-provided exclude patterns are specified.
 * This includes common documentation files (CHANGELOG.md, LICENSE, etc.) and folders
 * (archive directories, non-English locales, etc.).
 *
 * Patterns starting and ending with '/' are treated as regex, otherwise as glob (minimatch syntax).
 * Glob wildcards supported: '*' (any chars except '/'), '**' (any chars, including '/').
 *
 * @module patternMatcher
 */

/**
 * Compiled-pattern caches.
 *
 * Every discovered URL is matched against the full exclusion set — around 70
 * default patterns, tested against both the full URL and the pathname — so
 * recompiling each pattern per URL dominates the cost of link filtering.
 * Compilation depends only on the pattern string (options are fixed), and the
 * key space is the set of distinct patterns in use rather than anything
 * URL-derived, so these stay naturally bounded.
 */
const regExpCache = new Map<string, RegExp>();
const globCache = new Map<string, Minimatch>();

/**
 * Returns a compiled matcher for a glob pattern, reusing a previous one when the
 * same pattern has been seen before.
 *
 * @param pattern The glob pattern to compile.
 * @returns A reusable Minimatch instance.
 */
function getGlobMatcher(pattern: string): Minimatch {
  let matcher = globCache.get(pattern);
  if (!matcher) {
    matcher = new Minimatch(pattern, { dot: true });
    globCache.set(pattern, matcher);
  }
  return matcher;
}

/**
 * Detects if a pattern is a regex (starts and ends with '/')
 */
export function isRegexPattern(pattern: string): boolean {
  return pattern.length > 2 && pattern.startsWith("/") && pattern.endsWith("/");
}

/**
 * Converts a regex pattern string (wrapped in `/.../`) to a RegExp instance.
 *
 * Glob patterns cannot be converted: minimatch v11 removed `makeRe`, and no
 * RegExp equivalent exists. Use {@link matchesAnyPattern} or
 * {@link matchesAnyHostPattern} for glob matching instead; this function is
 * only for the `/.../` regex form (its internal callers branch on
 * {@link isRegexPattern} first, so they never hit the glob branch).
 *
 * @param pattern The pattern to convert; must be a `/.../` regex pattern.
 * @returns A compiled RegExp for the pattern.
 */
export function patternToRegExp(pattern: string): RegExp {
  const cached = regExpCache.get(pattern);
  if (cached) return cached;

  if (!isRegexPattern(pattern)) {
    throw new Error(
      `Invalid regex pattern: ${pattern}. Glob patterns cannot be converted to RegExp (minimatch v11 removed makeRe); use matchesAnyPattern for glob matching.`,
    );
  }
  const re = new RegExp(pattern.slice(1, -1));

  regExpCache.set(pattern, re);
  return re;
}

/**
 * Matches an absolute URL with a scheme (e.g. `https://`, `file://`).
 * Used to avoid prepending a `/` to inputs that are already full URLs.
 */
const URL_WITH_PROTOCOL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Checks if a path or URL matches one pattern.
 * For globs, uses minimatch. For regex, uses RegExp.
 *
 * @param path The path or full URL to test.
 * @param pattern A glob, or a regex wrapped in `/.../`.
 * @returns Whether the pattern matches.
 */
function matchesPattern(path: string, pattern: string): boolean {
  // Always match from a leading slash for path-based globs, but leave full
  // URLs (with scheme) untouched so anchored regex patterns like `^https://`
  // still match.
  const isFullUrl = URL_WITH_PROTOCOL_RE.test(path);
  const normalizedPath = isFullUrl || path.startsWith("/") ? path : `/${path}`;
  if (isRegexPattern(pattern)) {
    return patternToRegExp(pattern).test(normalizedPath);
  }
  // For glob patterns:
  // - If pattern starts with '/', strip leading slash from BOTH pattern and path for minimatch
  // - Otherwise, strip leading slash only from path
  const pathForMatch = normalizedPath.replace(/^\//, "");
  const patternForMatch = pattern.startsWith("/") ? pattern.slice(1) : pattern;
  return getGlobMatcher(patternForMatch).match(pathForMatch);
}

/**
 * Checks if a given path matches any pattern in the list.
 * For globs, uses minimatch. For regex, uses RegExp.
 *
 * @param path The path or full URL to test.
 * @param patterns Globs, or regexes wrapped in `/.../`.
 * @returns Whether any pattern matches.
 */
export function matchesAnyPattern(path: string, patterns?: string[]): boolean {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((pattern) => matchesPattern(path, pattern));
}

/**
 * Matches a flat string (hostname, label, etc.) against patterns without any
 * path normalization. Patterns use the same syntax as URL patterns: a glob
 * processed by minimatch, or a regex wrapped in `/.../`. Matching is
 * case-insensitive, which matches DNS semantics for the hostname use case.
 */
export function matchesAnyHostPattern(value: string, patterns?: string[]): boolean {
  if (!patterns || patterns.length === 0) return false;
  const normalized = value.toLowerCase();
  return patterns.some((pattern) => {
    if (isRegexPattern(pattern)) {
      return patternToRegExp(pattern).test(value);
    }
    return getGlobMatcher(pattern.toLowerCase()).match(normalized);
  });
}

/**
 * Extracts the path and query from a URL string (no domain).
 */
export function extractPathAndQuery(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + (u.search || "");
  } catch {
    return url; // fallback: return as-is
  }
}

/**
 * A glob starting with `**\/` means "anywhere below the scrape root". Exclude
 * globs of this form are matched only against the path below the root, so a
 * folder name at or above the root (`/docs-inbox/test`) cannot reject every
 * link. Every other pattern matches the full URL and the absolute path.
 */
function isMatchAnywhereGlob(pattern: string): boolean {
  return !isRegexPattern(pattern) && pattern.startsWith("**/");
}

/** The strings one link is matched against. */
interface MatchTargets {
  /** The link as given: a full URL, or a bare path from a repository walk. */
  url: string;
  /** Absolute path with query, starting with `/`. */
  absolutePath: string;
  /** Path with query below the root folder; the whole path for links outside it. */
  relativePath: string;
  /** File name, for `file://` links only. */
  basename?: string;
}

function getMatchTargets(url: string, rootDirectory?: string): MatchTargets {
  const path = extractPathAndQuery(url);
  const absolutePath = path.startsWith("/") ? path : `/${path}`;

  let pathname = absolutePath;
  let search = "";
  let basename: string | undefined;
  try {
    const u = new URL(url);
    pathname = u.pathname;
    search = u.search;
    if (u.protocol === "file:") {
      basename = u.pathname.split("/").pop() || undefined;
    }
  } catch {
    // Not a URL: a path relative to its repository or wiki.
  }

  const relativePath =
    rootDirectory && pathname.startsWith(rootDirectory)
      ? pathname.slice(rootDirectory.length) + search
      : absolutePath;
  return { url, absolutePath, relativePath, basename };
}

/** Strips a leading slash, so a pattern can match a bare file name. */
function stripLeadingSlash(pattern: string): string {
  return pattern.startsWith("/") ? pattern.slice(1) : pattern;
}

/** Whether an include pattern, or an anchored exclude pattern, matches the link. */
function matchesAnchored(targets: MatchTargets, pattern: string): boolean {
  return (
    matchesPattern(targets.url, pattern) ||
    matchesPattern(targets.absolutePath, pattern) ||
    (targets.basename !== undefined &&
      matchesPattern(targets.basename, stripLeadingSlash(pattern)))
  );
}

/** Whether an exclude pattern matches the link. */
function matchesExclude(targets: MatchTargets, pattern: string): boolean {
  if (!isMatchAnywhereGlob(pattern)) {
    return matchesAnchored(targets, pattern);
  }
  return (
    matchesPattern(targets.relativePath, pattern) ||
    (targets.basename !== undefined && matchesPattern(targets.basename, pattern))
  );
}

/** Outcome of matching one link against include and exclude patterns. */
export type PatternVerdict =
  | { included: true }
  | { included: false; reason: "excluded"; pattern: string }
  | { included: false; reason: "not-included" };

/**
 * Decides whether a link passes the include and exclude patterns, and why not.
 *
 * Exclude patterns take precedence; with no include patterns, every link not
 * excluded is included. When `excludePatterns` is undefined the default
 * exclusions apply; any list, even an empty one, replaces them.
 *
 * Include patterns, regexes, and globs not starting with `**\/` match the full
 * URL, the absolute path with query, or (for `file://` links) the file name.
 * Exclude globs starting with `**\/` match only the path below `rootDirectory`
 * and the file name, so the root's own folder names never exclude anything.
 *
 * @param url The link: a full URL, or a path relative to a repository root.
 * @param patterns The include and exclude patterns, and the scrape root folder
 *   (a pathname ending in `/`). Without a root, the whole path is relative.
 * @returns The verdict, naming the exclude pattern that matched.
 */
export function evaluateUrlPatterns(
  url: string,
  patterns: {
    includePatterns?: string[];
    excludePatterns?: string[];
    rootDirectory?: string;
  },
): PatternVerdict {
  const targets = getMatchTargets(url, patterns.rootDirectory);
  const excludePatterns = getEffectiveExclusionPatterns(patterns.excludePatterns);

  const excludedBy = excludePatterns.find((pattern) => matchesExclude(targets, pattern));
  if (excludedBy !== undefined) {
    return { included: false, reason: "excluded", pattern: excludedBy };
  }

  const { includePatterns } = patterns;
  if (!includePatterns || includePatterns.length === 0) return { included: true };
  return includePatterns.some((pattern) => matchesAnchored(targets, pattern))
    ? { included: true }
    : { included: false, reason: "not-included" };
}

/**
 * Determines if a URL should be included based on include/exclude patterns.
 * See {@link evaluateUrlPatterns} for the matching rules.
 *
 * @param url The link: a full URL, or a path relative to a repository root.
 * @param includePatterns Patterns a link must match, if any are given.
 * @param excludePatterns Patterns that reject a link; defaults apply when undefined.
 * @param rootDirectory The scrape root folder, a pathname ending in `/`.
 * @returns Whether the link passes the patterns.
 */
export function shouldIncludeUrl(
  url: string,
  includePatterns?: string[],
  excludePatterns?: string[],
  rootDirectory?: string,
): boolean {
  return evaluateUrlPatterns(url, { includePatterns, excludePatterns, rootDirectory })
    .included;
}
