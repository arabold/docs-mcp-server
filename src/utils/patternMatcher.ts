import { Minimatch } from "minimatch";

/**
 * Shared glob and regex pattern-matching primitives.
 *
 * Patterns starting and ending with `/` are treated as regular expressions;
 * everything else is treated as a minimatch glob. Compiled matchers are cached
 * by pattern string because options are fixed and the set of configured
 * patterns is naturally bounded.
 */

const regExpCache = new Map<string, RegExp>();
const globCache = new Map<string, Minimatch>();
/** Host regexes compile case-insensitively, so they need a cache of their own. */
const hostRegExpCache = new Map<string, RegExp>();

/**
 * Returns a compiled matcher for a glob pattern, reusing a previous one when the
 * same pattern has been seen before.
 *
 * @param pattern The glob pattern to compile.
 * @returns A reusable Minimatch instance.
 */
export function getGlobMatcher(pattern: string): Minimatch {
  let matcher = globCache.get(pattern);
  if (!matcher) {
    matcher = new Minimatch(pattern, { dot: true });
    globCache.set(pattern, matcher);
  }
  return matcher;
}

/**
 * Detects if a pattern is a regex (starts and ends with `/`).
 *
 * @param pattern The pattern string to inspect.
 * @returns Whether `pattern` uses `/.../` regex syntax.
 */
export function isRegexPattern(pattern: string): boolean {
  return pattern.length > 2 && pattern.startsWith("/") && pattern.endsWith("/");
}

/**
 * Converts a regex pattern string (wrapped in `/.../`) to a RegExp instance.
 *
 * Glob patterns cannot be converted: minimatch v11 removed `makeRe`, and no
 * RegExp equivalent exists. Use {@link matchesAnyHostPattern} (or the URL
 * matchers in `scraper/utils/patternMatcher`) for glob matching instead; this
 * function is only for the `/.../` regex form.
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
 * Compiles a `/.../` host pattern case-insensitively, as hostnames compare.
 *
 * @param pattern The regex pattern, wrapped in `/.../`.
 * @returns A case-insensitive RegExp for the pattern.
 */
function hostPatternToRegExp(pattern: string): RegExp {
  let re = hostRegExpCache.get(pattern);
  if (!re) {
    re = new RegExp(patternToRegExp(pattern).source, "i");
    hostRegExpCache.set(pattern, re);
  }
  return re;
}

/**
 * Matches a flat string (hostname, label, etc.) against patterns without any
 * path normalization. Patterns use the same syntax as URL patterns: a glob
 * processed by minimatch, or a regex wrapped in `/.../`. Matching is
 * case-insensitive, which matches DNS semantics for the hostname use case.
 *
 * @param value The hostname or flat string to test.
 * @param patterns Globs, or regexes wrapped in `/.../`.
 * @returns Whether any pattern matches `value`.
 */
export function matchesAnyHostPattern(value: string, patterns?: string[]): boolean {
  if (!patterns || patterns.length === 0) return false;
  const normalized = value.toLowerCase();
  return patterns.some((pattern) => {
    if (isRegexPattern(pattern)) {
      return hostPatternToRegExp(pattern).test(normalized);
    }
    return getGlobMatcher(pattern.toLowerCase()).match(normalized);
  });
}
