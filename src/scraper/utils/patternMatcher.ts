import { Minimatch } from "minimatch";
import type { LinkRejection } from "../types";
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
 * A path or URL, normalized once so each pattern can test it directly.
 */
interface MatchTarget {
  /** Full URLs as given; paths with a leading `/`. What regexes test. */
  forRegex: string;
  /** The same without a leading `/`. What globs test. */
  forGlob: string;
}

function toMatchTarget(path: string): MatchTarget {
  // Paths always match from a leading slash, but full URLs (with scheme) stay
  // untouched so anchored regex patterns like `^https://` still match.
  const forRegex =
    URL_WITH_PROTOCOL_RE.test(path) || path.startsWith("/") ? path : `/${path}`;
  return { forRegex, forGlob: forRegex.replace(/^\//, "") };
}

/**
 * Checks if a normalized path or URL matches one pattern: a regex wrapped in
 * `/.../`, or a glob, whose leading `/` is ignored like the path's.
 */
function matchesTarget(target: MatchTarget, pattern: string): boolean {
  if (isRegexPattern(pattern)) {
    return patternToRegExp(pattern).test(target.forRegex);
  }
  const glob = pattern.startsWith("/") ? pattern.slice(1) : pattern;
  return getGlobMatcher(glob).match(target.forGlob);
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
  const target = toMatchTarget(path);
  return patterns.some((pattern) => matchesTarget(target, pattern));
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

/** The normalized strings one link is matched against. */
interface LinkTargets {
  /** The full URL and the absolute path with query: what anchored patterns test. */
  anchored: MatchTarget[];
  /** The path with query below the root folder; the whole path outside it. */
  relative: MatchTarget;
  /** The file name, for `file://` links only. Globs also test it. */
  basename?: MatchTarget;
}

function getLinkTargets(url: string, rootDirectory?: string): LinkTargets {
  let pathname: string;
  let search = "";
  let basename: string | undefined;
  try {
    const u = new URL(url);
    pathname = u.pathname;
    search = u.search;
    if (u.protocol === "file:") {
      basename = pathname.split("/").pop() || undefined;
    }
  } catch {
    // Not a URL: a path relative to its repository or wiki.
    pathname = url.startsWith("/") ? url : `/${url}`;
  }
  const absolutePath = toMatchTarget(pathname + search);
  const relative =
    rootDirectory && pathname.startsWith(rootDirectory)
      ? toMatchTarget(pathname.slice(rootDirectory.length) + search)
      : absolutePath;
  return {
    anchored: [toMatchTarget(url), absolutePath],
    relative,
    basename: basename ? toMatchTarget(basename) : undefined,
  };
}

/**
 * Whether a pattern matches a link. A glob starting with `**\/` means
 * "anywhere below the scrape root": as an exclude pattern it is matched only
 * against the path below the root, so a folder name at or above the root
 * (`/docs-inbox/test`) cannot reject every link. Every other pattern matches
 * the full URL or the absolute path. Globs also match a `file://` file name.
 */
function matchesLink(targets: LinkTargets, pattern: string, isExclude: boolean): boolean {
  if (isRegexPattern(pattern)) {
    return targets.anchored.some((target) => matchesTarget(target, pattern));
  }
  const candidates =
    isExclude && pattern.startsWith("**/") ? [targets.relative] : targets.anchored;
  return (
    candidates.some((target) => matchesTarget(target, pattern)) ||
    (targets.basename !== undefined && matchesTarget(targets.basename, pattern))
  );
}

/**
 * Decides whether a link passes the include and exclude patterns, and why not.
 *
 * Exclude patterns take precedence; with no include patterns, every link not
 * excluded is included. When `excludePatterns` is undefined the default
 * exclusions apply; any list, even an empty one, replaces them.
 *
 * Regexes and globs match the full URL or the absolute path with query; globs
 * also match a `file://` link's file name. Exclude globs starting with `**\/`
 * match the path below `rootDirectory` instead, so the root's own folder names
 * never exclude anything.
 *
 * @param url The link: a full URL, or a path relative to a repository root.
 * @param patterns The include and exclude patterns, and the scrape root folder
 *   (a pathname ending in `/`). Without a root, the whole path is relative.
 * @returns Why the link is rejected, naming the exclude pattern that matched,
 *   or null when the patterns admit it.
 */
export function evaluateUrlPatterns(
  url: string,
  patterns: {
    includePatterns?: string[];
    excludePatterns?: string[];
    rootDirectory?: string;
  },
): LinkRejection | null {
  const targets = getLinkTargets(url, patterns.rootDirectory);
  const excludePatterns = getEffectiveExclusionPatterns(patterns.excludePatterns);

  const excludedBy = excludePatterns.find((pattern) =>
    matchesLink(targets, pattern, true),
  );
  if (excludedBy !== undefined) {
    return { check: "exclude", pattern: excludedBy };
  }

  const { includePatterns } = patterns;
  if (!includePatterns || includePatterns.length === 0) return null;
  return includePatterns.some((pattern) => matchesLink(targets, pattern, false))
    ? null
    : { check: "include" };
}
