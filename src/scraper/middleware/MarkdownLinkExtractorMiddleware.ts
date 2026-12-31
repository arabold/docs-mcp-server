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

const linkDestinationPattern =
  /(?:<[^<>\n]+>|(?!<)(?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*"|\s+'[^']*'|\s+\([^)]*\))?\)/y;

/**
 * Replaces images used inside the label of a link, as in
 * "[![badge](badge.svg)](https://example.com)", with spaces. The outer link
 * is what the crawler should follow; the image itself is not a page.
 */
function maskImagesInLinkLabels(content: string): string {
  if (!content.includes("![")) {
    return content;
  }

  type OpenBracket = {
    start: number;
    image: boolean;
    images: Array<[number, number]>;
  };
  const stack: OpenBracket[] = [];
  const ranges: Array<[number, number]> = [];

  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    if (char === "\\") {
      i++;
    } else if (char === "\n") {
      stack.length = 0;
    } else if (char === "[") {
      stack.push({ start: i, image: content[i - 1] === "!", images: [] });
    } else if (char === "]") {
      const open = stack.pop();
      if (!open) {
        continue;
      }
      let end = -1;
      if (content[i + 1] === "(") {
        linkDestinationPattern.lastIndex = i + 2;
        if (linkDestinationPattern.test(content)) {
          end = linkDestinationPattern.lastIndex;
        }
      }
      if (open.image) {
        const parent = stack[stack.length - 1];
        if (end !== -1 && parent && !parent.image) {
          parent.images.push([open.start - 1, end]);
        }
      } else if (open.images.length > 0 && (end !== -1 || content[i + 1] === "[")) {
        ranges.push(...open.images);
      }
      if (end !== -1) {
        i = end - 1;
      }
    }
  }

  if (ranges.length === 0) {
    return content;
  }
  let result = "";
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start < cursor) {
      continue;
    }
    result += content.slice(cursor, start) + " ".repeat(end - start);
    cursor = end;
  }
  return result + content.slice(cursor);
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

  content = maskImagesInLinkLabels(content);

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
