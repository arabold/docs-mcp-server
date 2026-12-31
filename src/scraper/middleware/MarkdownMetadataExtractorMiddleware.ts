import { parseFrontmatter } from "../../utils/frontmatter";
import { logger } from "../../utils/logger";
import type { ContentProcessorMiddleware, MiddlewareContext } from "./types";

/**
 * Finds the first ATX H1 outside fenced code blocks. Lines such as
 * "# Install dependencies" inside a shell or Python example are comments.
 */
function findFirstH1(markdown: string): string | undefined {
  let fence: string | undefined;
  for (const rawLine of markdown.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== undefined) {
      if (
        marker &&
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        marker[2].trim() === ""
      ) {
        fence = undefined;
      }
      continue;
    }
    if (marker && !(marker[1][0] === "`" && marker[2].includes("`"))) {
      fence = marker[1];
      continue;
    }
    const heading = /^#\s+(.*)$/.exec(line);
    if (heading?.[1]) {
      return heading[1].trim();
    }
  }
  return undefined;
}

/**
 * Middleware to extract the title from Markdown content.
 * Prioritizes YAML frontmatter 'title' field, falls back to first H1 heading.
 */
export class MarkdownMetadataExtractorMiddleware implements ContentProcessorMiddleware {
  /**
   * Processes the context to extract the title from Markdown.
   * @param context The current processing context.
   * @param next Function to call the next middleware.
   */
  async process(context: MiddlewareContext, next: () => Promise<void>): Promise<void> {
    try {
      let title = "Untitled";
      let frontmatterTitle: string | undefined;
      // Where to look for the first H1: past the front matter.
      let body = context.content;

      // 1. Try to extract title from YAML frontmatter
      try {
        const file = parseFrontmatter(context.content);
        if (file.ignoredJavaScript) {
          body = file.content;
        } else if (
          // Skip YAML front matter only when it is closed; otherwise search the whole page.
          file.content !== context.content &&
          /^\uFEFF?---[\s\S]*\n(?:---|\.\.\.)\s*$/.test(
            context.content.slice(0, context.content.length - file.content.length),
          )
        ) {
          body = file.content;
        }
        if (file.data && file.data.title !== undefined && file.data.title !== null) {
          // Convert to string to handle numeric titles (e.g. title: 2024)
          frontmatterTitle = String(file.data.title).trim();
        }
      } catch (err) {
        // Log warning but continue - don't crash the pipeline for bad frontmatter
        logger.warn(
          `Failed to parse markdown frontmatter: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (frontmatterTitle && frontmatterTitle.length > 0) {
        title = frontmatterTitle;
      } else {
        // 2. Fallback: Extract first H1 heading
        title = findFirstH1(body) || title;
      }

      context.title = title;
    } catch (error) {
      context.errors.push(
        new Error(
          `Failed to extract metadata from Markdown: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }

    await next();
  }
}
