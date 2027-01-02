// @ts-expect-error
import { strikethrough, taskListItems } from "@joplin/turndown-plugin-gfm";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import matter from "gray-matter";
import remarkGfm from "remark-gfm";
import remarkHtml from "remark-html";
import remarkParse from "remark-parse";
import TurndownService from "turndown";
import { unified } from "unified";
import { createJSDOM } from "../utils/dom";
import { parseFrontmatter } from "../utils/frontmatter";
import { logger } from "../utils/logger";
import { fullTrim } from "../utils/string";
import { looseTaskListItems } from "../utils/turndown";
import { ContentSplitterError, MinimumChunkSizeError } from "./errors";
import { CodeContentSplitter } from "./splitters/CodeContentSplitter";
import { fenceFor } from "./splitters/fenceState";
import { ListContentSplitter } from "./splitters/ListContentSplitter";
import { TableContentSplitter } from "./splitters/TableContentSplitter";
import { TextContentSplitter } from "./splitters/TextContentSplitter";
import type { Chunk, DocumentSplitter, SectionContentType } from "./types";

/**
 * Removes an explicit anchor annotation from the end of a heading.
 *
 * Markdown dialects let authors pin a heading's id rather than let it be
 * derived. MDX writes it as a comment and several Markdown extensions use
 * `{#adding-styles}`. Neither is prose — both are instructions to the renderer
 * — yet they survive into the text we index, landing in the embedded content
 * and in the section path shown to readers.
 *
 * The MDX form reaches here already chewed: this runs after markdown has been
 * converted to HTML, and the conversion consumes the comment's asterisks as
 * emphasis markers, so `{/*adding-styles*\/}` arrives as `{/adding-styles/}`.
 * Both spellings are matched, since which one appears depends on the converter.
 *
 * Anchored to the end of the string, so a heading that legitimately contains
 * braces earlier on — `Use {count} in JSX` — keeps them.
 *
 * @param heading The heading text as rendered.
 * @returns The heading without a trailing anchor annotation.
 */
function stripHeadingAnchors(heading: string): string {
  return heading
    .replace(/\s*\{\/\*?[\s\S]*?\*?\/\}\s*$/, "")
    .replace(/\s*\{#[^}\s]*\}\s*$/, "")
    .trimEnd();
}

/** Elements of a table cell whose text does not run on into the text after them. */
const CELL_LINE_ELEMENTS = new Set(["BR", "DD", "DIV", "DT", "LI", "P", "PRE"]);

/** Reads the text of a node, with a space where a line ends inside it. */
function lineSpacedText(node: Node): string {
  if (node.childNodes.length === 0 && node.nodeName !== "BR")
    return node.textContent ?? "";
  const text = Array.from(node.childNodes, lineSpacedText).join("");
  return CELL_LINE_ELEMENTS.has(node.nodeName) ? `${text} ` : text;
}

/**
 * Reads the text of a table cell on one line, escaping its pipes so that they do
 * not start a new column. Backslashes right before a pipe are doubled, because
 * they would otherwise cancel the escape; all others, as in `C:\temp`, stay as
 * they are.
 *
 * @param cell The `th` or `td` element.
 * @returns The trimmed text, safe to place between the pipes of a table row.
 */
function tableCellText(cell: Element): string {
  // Plain text would drop the strikethrough markers that other blocks keep.
  for (const del of Array.from(cell.querySelectorAll("del"))) {
    del.textContent = `~~${del.textContent}~~`;
  }
  const text = lineSpacedText(cell)
    .trim()
    .replace(/\s*\n\s*/g, " ");
  return text.replace(/(?<!\\)(\\*)\|/g, "$1$1\\|");
}

/** The parts of a Markdown syntax tree node that `convertHtmlBlocks` works on. */
interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
}

/** Parses Markdown into its syntax tree. */
const markdownParser = unified().use(remarkParse).use(remarkGfm);

/**
 * Represents a section of content within a document,
 * typically defined by a heading
 */
interface DocumentSection {
  level: number;
  path: string[]; // Full path including parent headings
  content: {
    type: SectionContentType;
    text: string;
  }[];
}

/**
 * Splits markdown documents into semantic chunks while preserving
 * structure and distinguishing between different content types.
 *
 * The splitting process happens in two steps:
 * 1. Split document into sections based on headings (H1-H3 only)
 * 2. Split section content into smaller chunks based on preferredChunkSize
 */
export class SemanticMarkdownSplitter implements DocumentSplitter {
  private turndownService: TurndownService;
  public textSplitter: TextContentSplitter;
  public codeSplitter: CodeContentSplitter;
  public tableSplitter: TableContentSplitter;
  public listSplitter: ListContentSplitter;

  constructor(
    private preferredChunkSize: number,
    private maxChunkSize: number,
  ) {
    this.turndownService = new TurndownService({
      headingStyle: "atx",
      hr: "---",
      bulletListMarker: "-",
      codeBlockStyle: "fenced",
      emDelimiter: "_",
      strongDelimiter: "**",
      linkStyle: "inlined",
    });
    this.turndownService.use([taskListItems, looseTaskListItems]);

    // Turndown overlooks indented fences when it picks the fence for a code block,
    // so a code block in a list item could be closed by a line of its own code.
    this.turndownService.addRule("fencedCodeBlock", {
      filter: (node) => node.nodeName === "PRE" && node.firstChild?.nodeName === "CODE",
      replacement: (_content, node) => {
        const codeElement = node.firstChild as HTMLElement;
        const language = codeElement.className.match(/language-(\S+)/)?.[1] ?? "";
        const code = (codeElement.textContent ?? "").replace(/\n$/, "");
        const fence = fenceFor(code);
        return `\n\n${fence}${language}\n${code}\n${fence}\n\n`;
      },
    });

    // Add table rule to preserve markdown table format
    this.turndownService.addRule("table", {
      filter: ["table"],
      replacement: (_content, node) => {
        const table = node as HTMLTableElement;
        const rows = Array.from(table.querySelectorAll("tr")).map((tr) =>
          Array.from(tr.querySelectorAll("th, td")),
        );
        if (rows.every((cells) => cells.length === 0)) return "";

        // A table written in HTML can have no header row, header cells at the
        // start of each row, or rows wider than the header. GFM needs a header
        // and ignores the cells of a row that go past it.
        const hasHeader = rows[0].every((cell) => cell.nodeName === "TH");
        const headers = hasHeader ? rows[0].map(tableCellText) : [];
        const columns = rows.reduce((max, cells) => Math.max(max, cells.length), 0);
        while (headers.length < columns) headers.push("");

        const lines = [
          `| ${headers.join(" | ")} |`,
          `|${headers.map(() => "---").join("|")}|`,
          ...rows
            .slice(hasHeader ? 1 : 0)
            .map((cells) => `| ${cells.map(tableCellText).join(" | ")} |`),
        ];
        return `\n\n${lines.join("\n")}\n\n`;
      },
    });
    this.turndownService.use(strikethrough);

    // Reaches the service through HTML blocks; none of it is text of the page.
    this.turndownService.remove(["script", "style", "noscript"]);

    // Text splitter uses preferred chunk size (keeps paragraphs together if
    // possible), and the hard size for a nested code block it keeps whole. A
    // larger nested block is re-wrapped, as the code splitter does, so every
    // Markdown chunk keeps balanced fences.
    this.textSplitter = new TextContentSplitter({
      chunkSize: this.preferredChunkSize,
      maxChunkSize: this.maxChunkSize,
      rewrapFences: true,
    });
    // Code/table splitters use the hard chunk size (avoid splitting unless necessary)
    this.codeSplitter = new CodeContentSplitter({
      chunkSize: this.maxChunkSize,
    });
    this.tableSplitter = new TableContentSplitter({
      chunkSize: this.maxChunkSize,
    });
    this.listSplitter = new ListContentSplitter({
      chunkSize: this.preferredChunkSize, // Lists prefer to stay together, so use preferred size
      maxChunkSize: this.maxChunkSize,
    });
  }

  /**
   * Main entry point for splitting markdown content
   */
  async splitText(markdown: string, _contentType?: string): Promise<Chunk[]> {
    // Note: JSON content is now handled by dedicated JsonDocumentSplitter in JsonPipeline
    // This splitter focuses on markdown, HTML, and plain text content

    let contentToProcess = markdown;
    let frontmatterBlock: string | null = null;

    try {
      // Check for frontmatter
      const file = parseFrontmatter(markdown);
      if (file.ignoredJavaScript) {
        // Not indexed: it is code, which the splitter does not run.
        contentToProcess = file.content;
      } else if (
        SemanticMarkdownSplitter.hasClosedFrontmatterBlock(markdown) &&
        SemanticMarkdownSplitter.hasFrontmatterData(file.data)
      ) {
        frontmatterBlock = SemanticMarkdownSplitter.extractRawFrontmatter(markdown, file);
        contentToProcess = file.content;
      }
    } catch (err) {
      // Log warning but continue with original content if parsing fails
      logger.warn(
        `Failed to parse frontmatter in splitter: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // For markdown, HTML, or plain text, process normally
    const html = await this.markdownToHtml(contentToProcess);
    const dom = await this.parseHtml(html);
    const sections = await this.splitIntoSections(dom);
    const chunks = await this.splitSectionContent(sections);

    if (frontmatterBlock) {
      // Size-bounded like every other chunk. It is prepended after splitting,
      // so nothing else would bound it, and a page carrying a long `summary:`
      // or a generated field list produced a single chunk many times the limit.
      // The text splitter cuts even one unbroken token, such as an embedded key
      // or data URI, so the catch below only guards against an unexpected
      // error, keeping the block rather than failing the page.
      let parts: string[];
      try {
        parts = await this.textSplitter.split(frontmatterBlock);
      } catch (err) {
        logger.warn(
          `Keeping an oversized frontmatter chunk; it could not be split: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        parts = [frontmatterBlock];
      }
      chunks.unshift(
        ...parts.map(
          (content): Chunk => ({
            types: ["frontmatter"],
            content,
            section: { level: 0, path: [] },
          }),
        ),
      );
    }

    return chunks;
  }

  /**
   * Reports whether the document actually opens with a closed frontmatter block.
   *
   * gray-matter has no delimiter to stop at when a document opens with a
   * thematic break and never closes it, so it parses the entire body as YAML.
   * When that body happens to be a valid mapping — a page whose first line is
   * `---` followed by `Replacement: use the createClient helper`, or any
   * `Key: value` prose — the parse looks exactly like real frontmatter, and the
   * whole document is filed as one frontmatter chunk with no headings and no
   * sections. Turndown renders `<hr>` as `---`, so HTML pages reach this too.
   *
   * Checked against the source rather than the parse, because only the source
   * says whether a closing delimiter was ever there.
   *
   * @param markdown The original markdown passed to gray-matter.
   * @returns True when a `---` delimited block opens the document and closes.
   */
  private static hasClosedFrontmatterBlock(markdown: string): boolean {
    return /^\uFEFF?---[^\S\n]*\r?\n[\s\S]*?\r?\n---[^\S\n]*(\r?\n|$)/.test(markdown);
  }

  /**
   * Reports whether a gray-matter parse produced real frontmatter.
   *
   * gray-matter hands back whatever YAML parsed to, which is not necessarily a mapping.
   * A document opening with a thematic break (`---`) has its entire body parsed as YAML
   * and can yield a bare string or array, and `Object.keys` on those returns character or
   * element indices — so a naive emptiness check treats the whole document as frontmatter
   * and discards its heading structure. Only a plain object with at least one key counts.
   *
   * @param data The `data` property of a gray-matter result.
   * @returns True when the parse yielded a non-empty mapping.
   */
  private static hasFrontmatterData(data: unknown): data is Record<string, unknown> {
    return (
      typeof data === "object" &&
      data !== null &&
      !Array.isArray(data) &&
      Object.keys(data).length > 0
    );
  }

  /**
   * Recovers the raw frontmatter block, including its delimiters, from the original markdown.
   *
   * gray-matter exposes the raw block as `file.matter`, but that property is non-enumerable
   * and a cached parse returns a shallow copy without it (#503). `file.content` is the input
   * with the frontmatter block stripped from the front, so the block is recovered by slicing
   * that suffix off instead, which does not depend on how gray-matter returned the result
   * and preserves the author's original formatting and YAML comments.
   *
   * @param markdown The original markdown passed to gray-matter.
   * @param file The parsed gray-matter result for that markdown.
   * @returns The frontmatter block with delimiters, e.g. `---\ntitle: Quick Start\n---`.
   */
  private static extractRawFrontmatter(
    markdown: string,
    file: matter.GrayMatterFile<string>,
  ): string {
    if (markdown.endsWith(file.content)) {
      const block = markdown.slice(0, markdown.length - file.content.length).trimEnd();
      if (block.length > 0) {
        return block;
      }
    }
    // Defensive fallback: re-serialize the parsed data if the content is not a suffix.
    return matter.stringify("", file.data).trimEnd();
  }

  /**
   * Step 1: Split document into sections based on H1-H6 headings,
   * as well as code blocks, tables, lists, blockquotes, and media.
   */
  private async splitIntoSections(dom: Document): Promise<DocumentSection[]> {
    const body = dom.querySelector("body");
    if (!body) {
      throw new Error("Invalid HTML structure: no body element found");
    }

    let currentSection = this.createRootSection();
    const sections: DocumentSection[] = [];
    const stack: DocumentSection[] = [currentSection];

    // Process each child of the body. Walked through siblings rather than
    // `body.children`: jsdom resolves every `length` read on an HTMLCollection
    // as a named-property lookup over all its elements, so iterating the
    // collection is quadratic, and a large document took minutes.
    for (
      let element = body.firstElementChild;
      element !== null;
      element = element.nextElementSibling
    ) {
      const headingMatch = element.tagName.match(/H([1-6])/);

      if (headingMatch) {
        // Create new section for H1-H6 heading
        const level = Number.parseInt(headingMatch[1], 10);
        const title = stripHeadingAnchors(fullTrim(element.textContent || ""));

        // Pop sections from stack until we find the parent level
        while (stack.length > 1 && stack[stack.length - 1].level >= level) {
          stack.pop();
        }

        // Start new section with the header
        currentSection = {
          level,
          path: [
            ...stack.slice(1).reduce((acc: string[], s) => {
              const lastPath = s.path[s.path.length - 1];
              if (lastPath) acc.push(lastPath);
              return acc;
            }, []),
            title,
          ],
          content: [
            {
              type: "heading",
              text: `${"#".repeat(level)} ${title}`,
            },
          ],
        };

        sections.push(currentSection);
        stack.push(currentSection);
      } else if (element.tagName === "PRE") {
        // Code blocks are kept as separate chunks
        const code = element.querySelector("code");
        const language = code?.className.replace("language-", "") || "";
        const content = code?.textContent || element.textContent || "";
        const fence = fenceFor(content);
        const markdown = `${fence}${language}\n${content}\n${fence}`;

        currentSection = {
          level: currentSection.level,
          path: currentSection.path,
          content: [
            {
              type: "code",
              text: markdown,
            },
          ],
        } satisfies DocumentSection;
        sections.push(currentSection);
      } else if (element.tagName === "TABLE") {
        this.addSectionFromElement(element, "table", currentSection, sections);
      } else if (element.tagName === "UL" || element.tagName === "OL") {
        this.addSectionFromElement(element, "list", currentSection, sections);
      } else if (element.tagName === "BLOCKQUOTE") {
        this.addSectionFromElement(element, "blockquote", currentSection, sections);
      } else if (element.tagName === "IMG") {
        this.addSectionFromElement(element, "media", currentSection, sections);
      } else if (
        element.tagName === "P" &&
        element.children.length === 1 &&
        element.children[0].tagName === "IMG" &&
        (!element.textContent || element.textContent.trim() === "")
      ) {
        // Handle images wrapped in paragraphs
        this.addSectionFromElement(
          element.children[0],
          "media",
          currentSection,
          sections,
        );
      } else if (element.tagName === "HR") {
      } else {
        const markdown = fullTrim(this.turndownService.turndown(element.innerHTML));
        if (markdown) {
          // Create a new section for the text content
          currentSection = {
            level: currentSection.level,
            path: currentSection.path,
            content: [
              {
                type: "text",
                text: markdown,
              },
            ],
          } satisfies DocumentSection;
          sections.push(currentSection);
        }
      }
    }

    return sections;
  }

  /**
   * Helper to create a new section from a specific DOM element type
   */
  private addSectionFromElement(
    element: Element,
    type: SectionContentType,
    currentSection: DocumentSection,
    sections: DocumentSection[],
  ): void {
    const markdown = fullTrim(this.turndownService.turndown(element.outerHTML));
    const newSection = {
      level: currentSection.level,
      path: currentSection.path,
      content: [
        {
          type,
          text: markdown,
        },
      ],
    } satisfies DocumentSection;
    sections.push(newSection);
  }

  /**
   * Step 2: Split section content into smaller chunks
   */
  private async splitSectionContent(sections: DocumentSection[]): Promise<Chunk[]> {
    const chunks: Chunk[] = [];

    for (const section of sections) {
      for (const content of section.content) {
        let splitContent: string[] = [];

        try {
          switch (content.type) {
            case "heading":
            case "text":
            case "blockquote":
            case "media": {
              // Trim markdown content before splitting
              splitContent = await this.textSplitter.split(fullTrim(content.text));
              break;
            }
            case "code": {
              splitContent = await this.codeSplitter.split(content.text);
              break;
            }
            case "table": {
              splitContent = await this.tableSplitter.split(content.text);
              break;
            }
            case "list": {
              splitContent = await this.listSplitter.split(content.text);
              break;
            }
            default: {
              // Fallback for any unknown type
              splitContent = await this.textSplitter.split(fullTrim(content.text));
            }
          }
        } catch (err) {
          // If it's a MinimumChunkSizeError, use RecursiveCharacterTextSplitter directly
          if (err instanceof MinimumChunkSizeError) {
            logger.warn(
              `⚠ Cannot split ${content.type} chunk normally, using RecursiveCharacterTextSplitter: ${err.message}`,
            );

            // Create a RecursiveCharacterTextSplitter with aggressive settings to ensure splitting
            const splitter = new RecursiveCharacterTextSplitter({
              chunkSize: this.maxChunkSize,
              chunkOverlap: Math.min(20, Math.floor(this.maxChunkSize * 0.1)),
              // Use more aggressive separators including empty string as last resort
              separators: [
                "\n\n",
                "\n",
                " ",
                "\t",
                ".",
                ",",
                ";",
                ":",
                "-",
                "(",
                ")",
                "[",
                "]",
                "{",
                "}",
                "",
              ],
            });

            const chunks = await splitter.splitText(content.text);
            if (chunks.length === 0) {
              // If still no chunks, use the most extreme approach: just truncate
              splitContent = [content.text.substring(0, this.maxChunkSize)];
            } else {
              splitContent = chunks;
            }
          } else {
            // Convert other error message to string, handling non-Error objects
            const errMessage = err instanceof Error ? err.message : String(err);
            throw new ContentSplitterError(
              `Failed to split ${content.type} content: ${errMessage}`,
            );
          }
        }

        // Create chunks from split content
        chunks.push(
          ...splitContent.map(
            (text): Chunk => ({
              types: [content.type],
              content: text,
              section: {
                level: section.level,
                path: section.path,
              },
            }),
          ),
        );
      }
    }

    return chunks;
  }

  /**
   * Helper to create the root section
   */
  private createRootSection(): DocumentSection {
    return {
      level: 0,
      path: [],
      content: [],
    };
  }

  /**
   * Replaces the HTML blocks of a Markdown tree, such as a `<details>` or a
   * `<table>`, with the Markdown they stand for. remark-html leaves raw HTML
   * out, and with it all the text inside such a block. Inline tags stay as they
   * are, because the text between them is a node of its own.
   *
   * @param parent The node whose descendants are replaced in place.
   */
  private convertHtmlBlocks(parent: MarkdownNode): void {
    if (!parent.children || ["paragraph", "heading", "table"].includes(parent.type)) {
      return;
    }
    parent.children = parent.children.flatMap((node) => {
      if (node.type !== "html") {
        this.convertHtmlBlocks(node);
        return [node];
      }
      const markdown = this.turndownService.turndown(node.value ?? "");
      return (markdownParser.parse(markdown) as MarkdownNode).children ?? [];
    });
  }

  /**
   * Convert markdown to HTML using remark
   */
  private async markdownToHtml(markdown: string): Promise<string> {
    const html = await unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(() => (tree) => this.convertHtmlBlocks(tree as MarkdownNode))
      .use(remarkHtml)
      .process(markdown);

    return `<!DOCTYPE html>
      <html>
        <body>
          ${String(html)}
        </body>
      </html>`;
  }

  /**
   * Parse HTML
   */
  private async parseHtml(html: string): Promise<Document> {
    // Use createJSDOM which includes default options like virtualConsole
    const { window } = createJSDOM(html);
    return window.document;
  }
}
