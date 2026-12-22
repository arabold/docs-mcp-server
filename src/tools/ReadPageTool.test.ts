import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IDocumentManagement } from "../store/trpc/interfaces";
import type { PageContentResult } from "../store/types";
import { ValidationError } from "./errors";
import { ReadPageTool, type ReadPageToolOptions } from "./ReadPageTool";

describe("ReadPageTool", () => {
  let mockDocService: Partial<IDocumentManagement>;
  let tool: ReadPageTool;

  const pageResult: PageContentResult = {
    url: "https://react.dev/reference/react",
    title: "React Reference",
    contentType: "text/markdown",
    content: "# React\n\nBuilt-in React Hooks and Components.",
    startChunk: 0,
    totalChunks: 2,
    nextChunk: null,
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mockDocService = {
      getPageContent: vi.fn().mockResolvedValue(pageResult),
    };
    tool = new ReadPageTool(mockDocService as IDocumentManagement);
  });

  it("rejects a missing library or path and invalid chunk options", async () => {
    const cases: Array<{ label: string; input: ReadPageToolOptions }> = [
      { label: "empty library", input: { library: "", pathOrUrl: "/docs/quickstart" } },
      {
        label: "blank library",
        input: { library: "   ", pathOrUrl: "/docs/quickstart" },
      },
      { label: "empty path", input: { library: "react", pathOrUrl: "" } },
      { label: "path of only brackets", input: { library: "react", pathOrUrl: "<>" } },
      {
        label: "negative maxChars",
        input: { library: "react", pathOrUrl: "/docs", maxChars: -1 },
      },
      {
        label: "zero maxChars",
        input: { library: "react", pathOrUrl: "/docs", maxChars: 0 },
      },
      {
        label: "negative startChunk",
        input: { library: "react", pathOrUrl: "/docs", startChunk: -1 },
      },
      {
        label: "fractional startChunk",
        input: { library: "react", pathOrUrl: "/docs", startChunk: 1.5 },
      },
    ];

    for (const { label, input } of cases) {
      await expect.soft(tool.execute(input), label).rejects.toThrow(ValidationError);
    }
    expect(mockDocService.getPageContent).not.toHaveBeenCalled();
  });

  it("rejects an invalid regular expression and names the pattern", async () => {
    const read = tool.execute({
      library: "react",
      pathOrUrl: "/docs",
      pattern: "(unclosed",
    });

    await expect(read).rejects.toThrow(ValidationError);
    await expect(read).rejects.toThrow("(unclosed");
    expect(mockDocService.getPageContent).not.toHaveBeenCalled();
  });

  it("rejects a startChunk above 0 together with a line option and names both", async () => {
    const cases: Array<{ label: string; input: Partial<ReadPageToolOptions> }> = [
      { label: "lineStart", input: { lineStart: 1 } },
      { label: "lineEnd", input: { lineEnd: 5 } },
      { label: "pattern", input: { pattern: "hook" } },
    ];

    for (const { label, input } of cases) {
      await expect
        .soft(
          tool.execute({ library: "react", pathOrUrl: "/docs", startChunk: 2, ...input }),
          label,
        )
        .rejects.toThrow(/startChunk.*(lineStart|pattern)/);
    }
    expect(mockDocService.getPageContent).not.toHaveBeenCalled();
  });

  it("accepts startChunk 0 with a line option", async () => {
    await tool.execute({
      library: "react",
      pathOrUrl: "/docs",
      startChunk: 0,
      lineStart: 3,
    });

    expect(mockDocService.getPageContent).toHaveBeenCalledOnce();
  });

  it("rejects contextLines without a pattern and out-of-range line options", async () => {
    const cases: Array<{ label: string; input: Partial<ReadPageToolOptions> }> = [
      { label: "contextLines without pattern", input: { contextLines: 2 } },
      { label: "contextLines 21", input: { pattern: "a", contextLines: 21 } },
      { label: "negative contextLines", input: { pattern: "a", contextLines: -1 } },
      { label: "lineStart 0", input: { lineStart: 0 } },
      { label: "fractional lineEnd", input: { lineEnd: 2.5 } },
      { label: "lineEnd below lineStart", input: { lineStart: 5, lineEnd: 4 } },
      { label: "empty pattern", input: { pattern: "" } },
      { label: "201-character pattern", input: { pattern: "a".repeat(201) } },
    ];

    for (const { label, input } of cases) {
      await expect
        .soft(tool.execute({ library: "react", pathOrUrl: "/docs", ...input }), label)
        .rejects.toThrow(ValidationError);
    }
    await expect(
      tool.execute({ library: "react", pathOrUrl: "/docs", contextLines: 2 }),
    ).rejects.toThrow(/contextLines.*pattern/);
    expect(mockDocService.getPageContent).not.toHaveBeenCalled();
  });

  it("hands the store the line options", async () => {
    await tool.execute({
      library: "react",
      pathOrUrl: "/docs",
      lineStart: 10,
      lineEnd: 20,
      pattern: "use[A-Z]",
      contextLines: 1,
      maxChars: 500,
    });

    expect(mockDocService.getPageContent).toHaveBeenLastCalledWith(
      "react",
      undefined,
      "/docs",
      {
        startChunk: undefined,
        maxChars: 500,
        lineStart: 10,
        lineEnd: 20,
        pattern: "use[A-Z]",
        contextLines: 1,
      },
    );
  });

  it("hands the store the cleaned path and the reading options", async () => {
    const noOptions = { startChunk: undefined, maxChars: undefined };
    const cases: Array<{
      label: string;
      input: Omit<ReadPageToolOptions, "library">;
      expected: Parameters<IDocumentManagement["getPageContent"]>;
    }> = [
      {
        label: "version and chunk window",
        input: {
          pathOrUrl: "https://react.dev/reference/react",
          version: " 19.0.0 ",
          startChunk: 3,
          maxChars: 1000,
        },
        expected: [
          "react",
          "19.0.0",
          "https://react.dev/reference/react",
          { startChunk: 3, maxChars: 1000 },
        ],
      },
      {
        label: "HTML-escaped link wrapper, ampersands decoded",
        input: { pathOrUrl: "&lt;https://x.dev/a?b=1&amp;c=2&gt;" },
        expected: ["react", undefined, "https://x.dev/a?b=1&c=2", noOptions],
      },
      {
        label: "literal HTML entities in a URL without a wrapper",
        input: { pathOrUrl: "https://x.dev/a?q=&amp;" },
        expected: ["react", undefined, "https://x.dev/a?q=&amp;", noOptions],
      },
      {
        label: "angle brackets copied along with a link",
        input: { pathOrUrl: "<https://x.dev/docs>" },
        expected: ["react", undefined, "https://x.dev/docs", noOptions],
      },
      {
        label: "relative path prefix",
        input: { pathOrUrl: "../docs/guide" },
        expected: ["react", undefined, "docs/guide", noOptions],
      },
      {
        label: "Windows backslashes",
        input: { pathOrUrl: "docs\\guide.md" },
        expected: ["react", undefined, "docs/guide.md", noOptions],
      },
      {
        label: "percent-encoding kept as given",
        input: { pathOrUrl: "/docs/My%20Page" },
        expected: ["react", undefined, "/docs/My%20Page", noOptions],
      },
    ];

    for (const { label, input, expected } of cases) {
      await tool.execute({ library: "react", ...input });
      expect
        .soft(mockDocService.getPageContent, label)
        .toHaveBeenLastCalledWith(...expected);
    }
  });
});
