import type { ContentProcessorMiddleware, MiddlewareContext } from "./types";

// A destination is `<...>`, which may contain spaces, or bare text in which
// parentheses come in pairs, for example `/wiki/Function_(mathematics)`.
const inlineLinkPattern =
  /(?<![!\\])\[[^\]\n]+\]\((?:<([^<>\n]+)>|(?!<)((?:[^()\s]|\([^()\s]*\))+))(?:\s+"[^"]*"|\s+'[^']*'|\s+\([^)]*\))?\)/g;
const referenceLinkPattern = /(?<![!\\])\[[^\]\n]+\]\[([^\]\n]+)\]/g;
const referenceDefinitionPattern =
  /^\s{0,3}\[([^\]\n]+)\]:\s*(?:<([^<>\n]+)>|(?!<)(\S+))(?:[^\S\r\n]+.*)?$/gm;

/**
 * Extracts crawl links from Markdown content.
 */
export class MarkdownLinkExtractorMiddleware implements ContentProcessorMiddleware {
  /**
   * Processes the context and appends Markdown link targets to context.links.
   * @param context The current processing context.
   * @param next Function to call the next middleware.
   */
  async process(context: MiddlewareContext, next: () => Promise<void>): Promise<void> {
    if (!Array.isArray(context.links)) {
      context.links = [];
    }

    // A Set keeps the check linear: an llms-full.txt can hold tens of
    // thousands of links.
    const seen = new Set(context.links);
    for (const link of extractMarkdownLinks(context.content)) {
      if (!seen.has(link)) {
        seen.add(link);
        context.links.push(link);
      }
    }

    await next();
  }
}

function extractMarkdownLinks(content: string): Set<string> {
  const links = new Set<string>();
  const referenceDefinitions = new Map<string, string>();

  for (const match of content.matchAll(referenceDefinitionPattern)) {
    const label = normalizeReferenceLabel(match[1]);
    const target = (match[2] ?? match[3]).trim();
    if (label && target && !referenceDefinitions.has(label)) {
      referenceDefinitions.set(label, target);
    }
  }

  for (const match of content.matchAll(inlineLinkPattern)) {
    const target = (match[1] ?? match[2]).trim();
    if (target) {
      links.add(target);
    }
  }

  for (const match of content.matchAll(referenceLinkPattern)) {
    const target = referenceDefinitions.get(normalizeReferenceLabel(match[1]));
    if (target) {
      links.add(target);
    }
  }

  return links;
}

function normalizeReferenceLabel(label: string | undefined): string {
  return label?.trim().replace(/\s+/g, " ").toLowerCase() ?? "";
}
