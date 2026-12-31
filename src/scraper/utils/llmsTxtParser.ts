import * as cheerio from "cheerio";

export interface LlmsTxtLink {
  title: string;
  url: string;
  description?: string;
  optional: boolean;
  section?: string;
}

export interface LlmsTxtSection {
  title: string;
  optional: boolean;
  links: LlmsTxtLink[];
}

export interface LlmsTxtResult {
  projectName?: string;
  summary?: string;
  sections: LlmsTxtSection[];
  links: LlmsTxtLink[];
}

const emptyLlmsTxtResult = (): LlmsTxtResult => ({
  sections: [],
  links: [],
});

const listLinkPrefixPattern = /^\s*[-*+•]\s+\[([^\]\n]+)]\(/;

/**
 * Parses a single llms.txt list-item link line in linear time.
 *
 * Supports bare destinations (`(url)`), CommonMark angle-bracket destinations
 * (`(<url with spaces>)`), and optional quoted link titles (`(url "title")`).
 */
function parseMarkdownLinkLine(
  line: string,
): { title: string; url: string; description?: string } | null {
  const prefixMatch = listLinkPrefixPattern.exec(line);
  if (!prefixMatch) {
    return null;
  }

  let cursor = prefixMatch[0].length;
  const len = line.length;

  // Skip leading spaces/tabs inside `(...)`
  while (cursor < len && (line[cursor] === " " || line[cursor] === "\t")) {
    cursor++;
  }

  let url: string;
  if (cursor < len && line[cursor] === "<") {
    const closeAngle = line.indexOf(">", cursor + 1);
    if (closeAngle === -1) {
      return null;
    }
    const inner = line.slice(cursor + 1, closeAngle);
    if (!inner.trim() || inner.includes("<")) {
      return null;
    }
    url = inner.trim();
    cursor = closeAngle + 1;
  } else {
    const start = cursor;
    let depth = 0;
    while (cursor < len && line[cursor] !== " " && line[cursor] !== "\t") {
      if (line[cursor] === "(") {
        depth++;
      } else if (line[cursor] === ")") {
        // In /api/map().md the first ')' belongs to the URL. Keep accepting a
        // lone '(' when the link already ends here, before a description or EOL.
        if (depth === 0 || /^\s*(?::|$)/.test(line.slice(cursor + 1))) {
          break;
        }
        depth--;
      }
      cursor++;
    }
    if (cursor === start) {
      return null;
    }
    url = line.slice(start, cursor);
  }

  // Skip whitespace between destination and optional title or closing `)`
  const beforeSpace = cursor;
  while (cursor < len && (line[cursor] === " " || line[cursor] === "\t")) {
    cursor++;
  }

  // Optional CommonMark link title ("..." or '...') separated by whitespace
  if (
    cursor > beforeSpace &&
    cursor < len &&
    (line[cursor] === '"' || line[cursor] === "'")
  ) {
    const quote = line[cursor];
    cursor++;
    while (cursor < len && line[cursor] !== quote) {
      if (line[cursor] === "\\" && cursor + 1 < len) {
        cursor += 2;
      } else {
        cursor++;
      }
    }
    if (cursor >= len) {
      return null;
    }
    cursor++; // consume closing quote
    while (cursor < len && (line[cursor] === " " || line[cursor] === "\t")) {
      cursor++;
    }
  }

  if (cursor >= len || line[cursor] !== ")") {
    return null;
  }
  cursor++; // consume `)`

  const rest = line.slice(cursor).trim();
  let description: string | undefined;
  if (rest.length > 0) {
    if (!rest.startsWith(":")) {
      return null;
    }
    const trimmedDesc = rest.slice(1).trim();
    if (trimmedDesc.length > 0) {
      description = trimmedDesc;
    }
  }

  return {
    title: prefixMatch[1].trim(),
    url,
    ...(description ? { description } : {}),
  };
}

const htmlDocumentPattern = /^\s*<(?:!doctype\s+html|html|body|head)(?:\s|>)/i;

/**
 * Unwraps llms.txt content that a browser rendered as HTML.
 *
 * Browsers wrap a `text/plain` response in a single `<pre>` element, so that
 * shape still carries a valid llms.txt. Only that shape is unwrapped: a real
 * HTML page whose body merely contains a `<pre>` code block must keep failing
 * the HTML check, otherwise a soft-404 documentation page would be accepted as
 * an llms.txt index.
 *
 * @param content The raw fetched content.
 * @returns The unwrapped text, or null when the content is not a bare `<pre>` wrapper.
 */
function unwrapPlainTextPre(content: string): string | null {
  const $ = cheerio.load(content);
  const body = $("body");
  if (body.length !== 1) {
    return null;
  }

  // Structure, not leftover text: a page whose visible text all sits inside a
  // <pre> still fails this when anything wraps or accompanies it. An empty SPA
  // shell (<div id="root"></div>) renders no text but is not a plain-text
  // response, and must not be read as an llms.txt index.
  const children = body
    .children()
    .filter((_, el) => el.tagName?.toLowerCase() !== "script");
  if (children.length !== 1) {
    return null;
  }

  const pre = children.first();
  if (pre.prop("tagName")?.toLowerCase() !== "pre") {
    return null;
  }

  // Only whitespace may surround it, and a head carries nothing renderable.
  const bodyClone = body.clone();
  bodyClone.children().remove();
  if (bodyClone.text().trim().length > 0) {
    return null;
  }

  // .text() resolves entities and drops the nested <code> a browser may add.
  return pre.text();
}

/**
 * Returns the lower-cased last segment of a URL's path.
 * @param url The URL to inspect.
 * @returns The basename, or undefined for an unparsable URL or an empty path.
 */
function pathBasename(url: string): string | undefined {
  try {
    return new URL(url).pathname.split("/").filter(Boolean).at(-1)?.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Returns true when a URL points to an llms.txt meta-file.
 * @param url The URL to inspect.
 * @returns Whether the URL path basename is exactly llms.txt.
 */
export function isLlmsTxtUrl(url: string): boolean {
  return pathBasename(url) === "llms.txt";
}

/**
 * Returns true when a URL points to a companion of llms.txt, such as
 * `llms-full.txt`, `llms-small.txt`, `llms-medium.txt` or `llms-ctx.txt`.
 *
 * The llms.txt proposal defines none of these. They are conventions that
 * documentation generators follow: the site's docs, complete, abridged or
 * expanded from the index, joined into one Markdown document whatever content
 * type the server sends.
 *
 * @param url The URL to inspect.
 * @returns Whether the URL path basename is `llms-<anything>.txt`.
 */
export function isLlmsTxtCompanionUrl(url: string): boolean {
  return /^llms-.+\.txt$/.test(pathBasename(url) ?? "");
}

/**
 * Parses llms.txt Markdown into project metadata and curated links.
 * @param content The llms.txt Markdown content.
 * @returns Parsed llms.txt metadata and links, or an empty result for invalid content.
 */
export function parseLlmsTxt(content: string): LlmsTxtResult {
  if (!content.trim() || content.includes("\0")) {
    return emptyLlmsTxtResult();
  }

  // A server may render plain text as HTML; unwrap that, but keep rejecting
  // genuine HTML documents.
  const unwrapped = unwrapPlainTextPre(content);
  if (unwrapped === null && htmlDocumentPattern.test(content)) {
    return emptyLlmsTxtResult();
  }
  const rawText = unwrapped ?? content;

  const lines = rawText.split(/\r?\n/);
  const firstH1Index = lines.findIndex((line) => /^#\s+\S/.test(line));
  // A tag line is never a title: the HTML check above only catches documents
  // that *start* with one, so a bare fragment still reaches here.
  const isPlausibleTitle = (line: string) =>
    line.trim().length > 0 && !line.trim().startsWith("<");

  const startIndex =
    firstH1Index !== -1 ? firstH1Index : lines.findIndex(isPlausibleTitle);
  if (startIndex === -1) {
    return emptyLlmsTxtResult();
  }

  const projectName = lines[startIndex].replace(/^#\s+/, "").trim();
  if (!projectName) {
    return emptyLlmsTxtResult();
  }

  const result: LlmsTxtResult = {
    projectName,
    sections: [],
    links: [],
  };

  let currentSection: LlmsTxtSection | undefined;
  const summaryLines: string[] = [];
  let collectingSummary = true;

  for (const line of lines.slice(startIndex + 1)) {
    if (/^#\s+\S/.test(line)) {
      collectingSummary = false;
      continue;
    }

    const h2Match = /^##\s(.+)$/.exec(line);
    if (h2Match) {
      collectingSummary = false;
      const title = h2Match[1].trim();
      currentSection = {
        title,
        optional: title.toLowerCase() === "optional",
        links: [],
      };
      result.sections.push(currentSection);
      continue;
    }

    if (collectingSummary) {
      if (/^>\s?/.test(line)) {
        summaryLines.push(line.replace(/^>\s?/, "").trim());
        continue;
      }
      if (summaryLines.length > 0 && line.trim() === "") {
        continue;
      }
      if (line.trim() !== "") {
        collectingSummary = false;
      }
    }

    const parsedLink = parseMarkdownLinkLine(line);
    if (!parsedLink) {
      continue;
    }

    const link: LlmsTxtLink = {
      title: parsedLink.title,
      url: parsedLink.url,
      optional: currentSection?.optional ?? false,
      ...(currentSection ? { section: currentSection.title } : {}),
      ...(parsedLink.description ? { description: parsedLink.description } : {}),
    };

    currentSection?.links.push(link);
    result.links.push(link);
  }

  if (summaryLines.length > 0) {
    result.summary = summaryLines.join("\n");
  }

  if (result.links.length === 0) {
    return emptyLlmsTxtResult();
  }

  return result;
}
