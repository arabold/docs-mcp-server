import fs from "node:fs/promises";
import path from "node:path";
// Pattern syntax (whitespace, BOM, globstars) is left to the `ignore` package,
// pinned to one version because its patch releases change how patterns match.
// The comparison with real `git` in `gitignore.test.ts` checks a version bump.
import ignore from "ignore";
import { logger } from "../../utils/logger";

type IgnoreMatcher = ReturnType<typeof ignore>;

interface GitignoreFilterOptions {
  ignoreCase?: boolean;
}

/** Repository metadata directory, which Git never walks and never lets a pattern re-include. */
const GIT_DIRECTORY = ".git";

/**
 * Matches paths against `.gitignore` files from a local crawl root down to the
 * candidate path. Each directory keeps its own pattern base and overrides
 * ancestor decisions according to Git ignore ordering.
 */
export class GitignoreFilter {
  private readonly rootDirectory: string;
  private readonly ignoreCaseOverride: boolean | undefined;
  /**
   * The combined rules that apply inside each directory, or null for a
   * directory inside an ignored one, whose whole content is ignored.
   */
  private readonly matcherCache = new Map<string, Promise<IgnoreMatcher | null>>();

  constructor(rootDirectory: string, options: GitignoreFilterOptions = {}) {
    this.rootDirectory = path.resolve(rootDirectory);
    this.ignoreCaseOverride = options.ignoreCase;
  }

  /**
   * Returns whether a path is ignored by the applicable `.gitignore` cascade.
   * `.git` and everything under it is always ignored, as in Git.
   * @param targetPath Absolute filesystem path to test.
   * @param isDirectory Whether the target is a directory.
   * @returns True when the path should be skipped.
   */
  async isIgnored(targetPath: string, isDirectory: boolean): Promise<boolean> {
    const resolvedTarget = path.resolve(targetPath);
    const relativePath = path.relative(this.rootDirectory, resolvedTarget);
    if (!relativePath || isOutsideDirectory(relativePath)) {
      return false;
    }

    // Case-insensitive, because Git guards the `.GIT` spelling itself.
    const segments = relativePath.split(path.sep);
    if (segments.some((segment) => segment.toLowerCase() === GIT_DIRECTORY)) {
      return true;
    }

    const matcher = await this.getMatcher(path.dirname(resolvedTarget));
    return matcher === null || matches(matcher, segments, isDirectory);
  }

  private getMatcher(directory: string): Promise<IgnoreMatcher | null> {
    let matcher = this.matcherCache.get(directory);
    if (!matcher) {
      matcher = this.buildMatcher(directory);
      this.matcherCache.set(directory, matcher);
    }
    return matcher;
  }

  private async buildMatcher(directory: string): Promise<IgnoreMatcher | null> {
    const relativeDirectory = path.relative(this.rootDirectory, directory);
    let parent: IgnoreMatcher | null;
    if (relativeDirectory) {
      parent = await this.getMatcher(path.dirname(directory));
      if (parent === null || matches(parent, relativeDirectory.split(path.sep), true)) {
        return null;
      }
    } else {
      parent = ignore({ ignorecase: this.ignoreCaseOverride ?? false });
    }

    const loaded = await this.loadPatterns(directory, relativeDirectory);
    return loaded
      ? ignore({ ignorecase: loaded.ignoreCase }).add(parent).add(loaded.patterns)
      : parent;
  }

  /**
   * Reads a directory's `.gitignore`, with nested rules rewritten relative to
   * the root. A file that cannot be read is skipped with a warning.
   */
  private async loadPatterns(
    directory: string,
    relativeDirectory: string,
  ): Promise<{ patterns: string[]; ignoreCase: boolean } | null> {
    const ignorePath = path.join(directory, ".gitignore");
    try {
      const stats = await fs.lstat(ignorePath);
      if (!stats.isFile()) {
        return null;
      }

      // Git skips a BOM only at the start of the file. The `ignore` package
      // would too, but nested rules get a base prefix first, which hides it.
      const content = (await fs.readFile(ignorePath, "utf8")).replace(/^\uFEFF/, "");
      const lines = content.split(/\r?\n/);
      const base = relativeDirectory.split(path.sep).join("/");
      return {
        patterns: base ? lines.map((line) => scopePatternToRoot(line, base)) : lines,
        ignoreCase: await this.resolveIgnoreCase(ignorePath, stats),
      };
    } catch (error) {
      // Git skips a .gitignore it cannot read with a warning, and so does the crawl.
      if (!isMissingPathError(error)) {
        logger.warn(
          `⚠️  Could not read ${ignorePath}, so its rules are not applied: ${error}`,
        );
      }
      return null;
    }
  }

  /** Probes whether the volume is case-insensitive: `.GITIGNORE` then is the same file. */
  private async resolveIgnoreCase(
    ignorePath: string,
    stats: Awaited<ReturnType<typeof fs.lstat>>,
  ): Promise<boolean> {
    if (this.ignoreCaseOverride !== undefined) {
      return this.ignoreCaseOverride;
    }

    try {
      const alternateStats = await fs.lstat(
        path.join(path.dirname(ignorePath), ".GITIGNORE"),
      );
      return alternateStats.dev === stats.dev && alternateStats.ino === stats.ino;
    } catch (error) {
      if (isMissingPathError(error)) {
        return false;
      }
      throw error;
    }
  }
}

/**
 * Finds the Git repository root above `directory`, to warn that a crawl rooted
 * below it cannot see that repository's ignore rules. Only probes for a `.git`
 * entry in ancestor directories and never reads anything.
 * @param directory Absolute path of the crawl root.
 * @returns The repository root above `directory`, or null when there is none.
 */
export async function findRepositoryRootAbove(directory: string): Promise<string | null> {
  let current = path.dirname(path.resolve(directory));

  while (true) {
    try {
      await fs.lstat(path.join(current, GIT_DIRECTORY));
      return current;
    } catch {
      // Absent or unreadable: keep walking, since a diagnostic must never fail the crawl.
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Whether a filesystem error means the path does not exist.
 * @param error The error thrown by a `fs` call.
 * @returns True for `ENOENT` and `ENOTDIR`.
 */
export function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function matches(
  matcher: IgnoreMatcher,
  segments: string[],
  isDirectory: boolean,
): boolean {
  const candidate = segments.join("/");
  return matcher.test(isDirectory ? `${candidate}/` : candidate).ignored;
}

/**
 * Rewrites a rule from a nested `.gitignore` so it matches from the crawl root.
 * The `ignore` package checks parent directories against the same rules, so
 * nested files cannot get matchers of their own and must join the root's.
 */
function scopePatternToRoot(pattern: string, base: string): string {
  if (!pattern.trim() || pattern.startsWith("#")) {
    return pattern;
  }

  const negative = pattern.startsWith("!");
  const body = negative ? pattern.slice(1) : pattern;
  const significant = body.replace(/ +$/, "");
  if (!significant.trim() || significant === "/") {
    return pattern;
  }

  const marker = negative ? "!" : "";
  const escapedBase = base.replace(/[\\*?[\]!#]/g, "\\$&");
  if (body.startsWith("/")) {
    return `${marker}${escapedBase}/${body.slice(1)}`;
  }

  const pathBody = significant.endsWith("/") ? significant.slice(0, -1) : significant;
  return `${marker}${escapedBase}${pathBody.includes("/") ? "/" : "/**/"}${body}`;
}

function isOutsideDirectory(relativePath: string): boolean {
  return (
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  );
}
