import type { LinkRejection } from "../types";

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
    case "gitignore":
      return "ignored by .gitignore";
  }
}
