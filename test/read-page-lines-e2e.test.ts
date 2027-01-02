/**
 * End-to-end tests for reading a stored page by line with `read_page`.
 *
 * A real source file is indexed through the pipeline into the store, then read
 * back by line range and by a text the lines contain. Source code chunks join back to the
 * original text, so the line numbers returned are the file's own.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { usePipelineHarness } from "./pipeline-harness";

const FIXTURES = path.join(import.meta.dirname, "fixtures");
const FIXTURE_FILE = path.join(FIXTURES, "inventory.ts");
const FIXTURE_URL = pathToFileURL(FIXTURE_FILE).href;

/**
 * Reads the numbered lines out of the formatted content of a line read as
 * `[lineNumber, text]` pairs, leaving out the block headers and separators.
 */
function numberedLines(content: string): Array<[number, string]> {
  return content.split("\n").flatMap((line): Array<[number, string]> => {
    const match = /^(\d+): (.*)$/.exec(line);
    return match ? [[Number(match[1]), match[2]]] : [];
  });
}

describe("read_page by line E2E", () => {
  const h = usePipelineHarness({ library: "lines-lib", version: "1.0.0" });

  async function indexFixture(): Promise<string[]> {
    h.config.scraper.security.fileAccess.allowedRoots = [await fs.realpath(FIXTURES)];
    await h.scrape({ url: FIXTURE_URL });
    expect(await h.storedUrls()).toEqual([FIXTURE_URL]);
    return (await fs.readFile(FIXTURE_FILE, "utf8")).replace(/\n$/, "").split("\n");
  }

  it("returns the lines 40 to 60 of an indexed source file as they are on disk", async () => {
    const fileLines = await indexFixture();

    const result = await h.docService.getPageContent("lines-lib", "1.0.0", FIXTURE_URL, {
      lineStart: 40,
      lineEnd: 60,
    });

    expect(result.contentType).toMatch(/typescript/);
    expect(result.totalChunks).toBeGreaterThan(1);
    expect(result.lines?.totalLines).toBe(fileLines.length);
    expect(result.lines?.blocks).toEqual([{ startLine: 40, endLine: 60 }]);
    expect(result.content.startsWith(`> Lines 40-60 of ${fileLines.length}\n40: `)).toBe(true);
    const returned = numberedLines(result.content);
    expect(returned.map(([number]) => number)).toEqual(
      Array.from({ length: 21 }, (_, i) => 40 + i),
    );
    for (const [number, text] of returned) {
      expect.soft(text, `line ${number}`).toBe(fileLines[number - 1]);
    }
  });

  it("returns the file's own line numbers for the lines that contain a text", async () => {
    const fileLines = await indexFixture();
    const expected = fileLines.flatMap((line, index) =>
      line.includes("TODO(review)") ? [index + 1] : [],
    );
    expect(expected.length).toBeGreaterThan(1);

    const result = await h.docService.getPageContent("lines-lib", "1.0.0", FIXTURE_URL, {
      contains: "todo(review)",
      contextLines: 0,
    });

    const returned = numberedLines(result.content);
    expect(returned.map(([number]) => number)).toEqual(expected);
    for (const [number, text] of returned) {
      expect.soft(text, `line ${number}`).toBe(fileLines[number - 1]);
    }
    expect(result.lines?.matchCount).toBe(expected.length);
  });
});
