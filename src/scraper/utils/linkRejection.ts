import type { LinkRejection, ScrapeSummary } from "../types";

/**
 * Describes why a link was rejected, for logs and job warnings.
 *
 * @param rejection The rejection to describe.
 * @returns A short phrase such as ``excluded by pattern `**\/test/**` ``.
 */
export function describeLinkRejection(rejection: LinkRejection): string {
  switch (rejection.check) {
    case "scope":
      return `outside the "${rejection.scope}" scope`;
    case "exclude":
      return `excluded by pattern \`${rejection.pattern}\``;
    case "include":
      return "matching no include pattern";
    case "llms-companion":
      return "an llms.txt file, read only for its links";
    case "hidden":
      return "hidden";
    case "symlink":
      return "a symbolic link";
  }
}

/**
 * Counts link rejections by reason during one crawl.
 */
export class LinkRejectionTally {
  private readonly counts = new Map<
    string,
    { rejection: LinkRejection; count: number }
  >();

  /**
   * Counts one rejection.
   *
   * @param rejection Why a link was rejected.
   */
  add(rejection: LinkRejection): void {
    const key = describeLinkRejection(rejection);
    const entry = this.counts.get(key);
    if (entry) {
      entry.count++;
    } else {
      this.counts.set(key, { rejection, count: 1 });
    }
  }

  /** Forgets every count, for the next crawl. */
  clear(): void {
    this.counts.clear();
  }

  /**
   * Returns the counts as a scrape summary.
   *
   * @returns Rejections, most frequent first.
   */
  toSummary(): ScrapeSummary {
    return {
      rejections: [...this.counts.values()]
        .map((entry) => ({ ...entry }))
        .sort((a, b) => b.count - a.count),
    };
  }
}
