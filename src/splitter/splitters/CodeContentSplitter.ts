import { MinimumChunkSizeError } from "../errors";
import { splitLongLine } from "./TextContentSplitter";
import type { ContentSplitter, ContentSplitterOptions } from "./types";

/**
 * Splits code content while preserving language information and formatting.
 * Uses line boundaries for splitting and ensures each chunk is properly
 * wrapped with language-specific code block markers.
 */
export class CodeContentSplitter implements ContentSplitter {
  constructor(private options: ContentSplitterOptions) {}

  async split(content: string): Promise<string[]> {
    // Capture the full CommonMark info string verbatim (everything between the
    // opening ``` and the following newline) and re-emit it on each chunk's
    // rewritten opener. The previous `\w+` regex only matched word characters
    // and failed for VitePress/Shiki tokens like `js{15-18} twoslash
    // [server.js]`, leaving the opener in place and producing a double-fenced
    // chunk. We deliberately preserve the entire info string — line-highlight
    // ranges, Twoslash hints, filename tabs and other renderer-specific
    // metadata — rather than reducing it to a single language word, so the
    // chunk remains a faithful copy of the source.
    // The fence length is kept too: it is longer than three backticks when the
    // code holds fences of its own.
    const openerMatch = content.match(/^(`{3,})([^\n]*)\n/);
    const fence = openerMatch?.[1] ?? "```";
    const infoString = (openerMatch?.[2] ?? "").trimEnd();
    const strippedContent = content
      .slice(openerMatch?.[0].length ?? 0)
      .replace(new RegExp(`${fence}\\s*$`), "");

    // Room for code in a chunk once the fences are added. A line longer than
    // that is cut into pieces that each get their own chunk: every piece but
    // the last was cut where the next one no longer fit, so two pieces of one
    // line never end up joined by a newline.
    const room = this.options.chunkSize - this.wrap("", infoString, fence).length;
    if (room <= 0) {
      throw new MinimumChunkSizeError(
        this.wrap("", infoString, fence).length,
        this.options.chunkSize,
      );
    }
    const lines = strippedContent
      .split("\n")
      .flatMap((line) => (line.length <= room ? [line] : splitLongLine(line, room)));
    const chunks: string[] = [];
    let currentChunkLines: string[] = [];

    for (const line of lines) {
      currentChunkLines.push(line);
      const newChunkContent = this.wrap(currentChunkLines.join("\n"), infoString, fence);
      const newChunkSize = newChunkContent.length;

      if (newChunkSize > this.options.chunkSize && currentChunkLines.length > 1) {
        // remove last item
        const lastLine = currentChunkLines.pop();
        // wrap content and create chunk
        chunks.push(this.wrap(currentChunkLines.join("\n"), infoString, fence));
        currentChunkLines = [lastLine as string];
      }
    }

    if (currentChunkLines.length > 0) {
      chunks.push(this.wrap(currentChunkLines.join("\n"), infoString, fence));
    }

    return chunks;
  }

  protected wrap(content: string, infoString: string, fence: string): string {
    return `${fence}${infoString}\n${content.replace(/\n+$/, "")}\n${fence}`;
  }
}
