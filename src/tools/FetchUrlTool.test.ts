import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { type AutoDetectFetcher, FetchStatus, type RawContent } from "../scraper/fetcher";
import { BasePipeline } from "../scraper/pipelines/BasePipeline";
import { PipelineFactory } from "../scraper/pipelines/PipelineFactory";
import { ScrapeMode } from "../scraper/types";
import { loadConfig } from "../utils/config";
import { ChallengeError, ScraperError } from "../utils/errors";
import { ToolError } from "./errors";
import { FetchUrlTool } from "./FetchUrlTool";

// Content conversion, fetch failures and invalid URLs run on the real fetcher
// in test/fetch-url-tool-e2e.test.ts.
describe("FetchUrlTool", () => {
  const appConfig = loadConfig();
  let fetcher: { canFetch: Mock; fetch: Mock; close: Mock };
  let fetchUrlTool: FetchUrlTool;

  beforeEach(() => {
    vi.restoreAllMocks();
    fetcher = {
      canFetch: vi.fn().mockReturnValue(true),
      fetch: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    };
    fetchUrlTool = new FetchUrlTool(fetcher as unknown as AutoDetectFetcher, appConfig);
  });

  /** Makes the fetcher answer with `content` of type `mimeType`. */
  function respondWith(content: RawContent["content"], mimeType: string): void {
    fetcher.fetch.mockResolvedValue({ content, mimeType, source: "https://example.com" });
  }

  it("returns Markdown unchanged and a type no pipeline handles as raw text", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]); // PNG header
    const cases: Array<{
      label: string;
      content: RawContent["content"];
      mimeType: string;
      expected: string;
    }> = [
      {
        label: "Markdown",
        content: "# Already Markdown\n\nNo conversion needed.",
        mimeType: "text/markdown",
        expected: "# Already Markdown\n\nNo conversion needed.",
      },
      {
        label: "PNG",
        content: png,
        mimeType: "image/png",
        expected: png.toString("utf-8"),
      },
    ];

    for (const { label, content, mimeType, expected } of cases) {
      respondWith(content, mimeType);
      const result = await fetchUrlTool.execute({ url: "https://example.com/file" });
      expect.soft(result, label).toBe(expected);
    }
  });

  it("reports a 404 response as not found instead of empty content", async () => {
    const url = "https://example.com/missing";
    fetcher.fetch.mockResolvedValue({
      content: Buffer.from(""),
      mimeType: "text/plain",
      source: url,
      status: FetchStatus.NOT_FOUND,
    });

    await expect(fetchUrlTool.execute({ url })).rejects.toThrow(
      new ToolError(`Resource not found (HTTP 404): ${url}`, "FetchUrlTool"),
    );
  });

  it("reports a missing local file as a file, not an HTTP 404", async () => {
    const url = "file:///missing/notes.txt";
    fetcher.fetch.mockResolvedValue({
      content: Buffer.from(""),
      mimeType: "text/plain",
      source: url,
      status: FetchStatus.NOT_FOUND,
    });

    await expect(fetchUrlTool.execute({ url })).rejects.toThrow(
      new ToolError(`File not found: ${url}`, "FetchUrlTool"),
    );
  });

  it("names the bot challenge that answered in place of the page", async () => {
    const url = "https://pypi.org/project/requests/";
    fetcher.fetch.mockRejectedValue(new ChallengeError(url, 200, "fastly"));

    const error = await fetchUrlTool.execute({ url }).catch((e) => e);

    expect(error).toBeInstanceOf(ToolError);
    expect(error.message).toContain("fastly bot challenge");
    expect(error.message).not.toContain("verify the URL is correct");
  });

  it("passes followRedirects, maxRetries and headers to the fetcher", async () => {
    const url = "https://example.com/docs";
    const headers = { Authorization: "Bearer token123", "User-Agent": "MyAgent" };
    respondWith("<h1>Authenticated Content</h1>", "text/html");

    await fetchUrlTool.execute({
      url,
      scrapeMode: ScrapeMode.Fetch,
      followRedirects: false,
      headers,
    });

    expect(fetcher.fetch).toHaveBeenCalledWith(url, {
      followRedirects: false,
      maxRetries: 3,
      headers,
    });
  });

  it("closes every pipeline and the fetcher after success or failure, even when a close fails", async () => {
    const pipelineClose = vi.spyOn(BasePipeline.prototype, "close");
    const pipelineCount = PipelineFactory.createStandardPipelines(appConfig).length;
    const options = { url: "https://example.com", scrapeMode: ScrapeMode.Fetch };
    /** The distinct pipelines whose close() ran. */
    const closedPipelines = () => new Set(pipelineClose.mock.contexts).size;

    // Success, with one pipeline failing to close
    pipelineClose.mockRejectedValueOnce(new Error("Pipeline cleanup failed"));
    respondWith("<h1>Test</h1>", "text/html");
    await expect(fetchUrlTool.execute(options)).resolves.toContain("# Test");
    expect(closedPipelines()).toBe(pipelineCount);
    expect(fetcher.close).toHaveBeenCalledTimes(1);

    // Failure
    pipelineClose.mockClear();
    fetcher.close.mockClear();
    fetcher.fetch.mockRejectedValue(new ScraperError("Fetch failed", true));
    await expect(fetchUrlTool.execute(options)).rejects.toThrow(ToolError);
    expect(closedPipelines()).toBe(pipelineCount);
    expect(fetcher.close).toHaveBeenCalledTimes(1);
  });

  describe("concurrent calls", () => {
    const html = { url: "https://example.com", scrapeMode: ScrapeMode.Fetch };

    /** A fetch the test settles by hand. */
    function pendingFetch(): { settle: () => void } {
      let settle: () => void = () => undefined;
      fetcher.fetch.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            settle = () =>
              resolve({
                content: "<h1>Test</h1>",
                mimeType: "text/html",
                source: html.url,
              });
          }),
      );
      return { settle: () => settle() };
    }

    it("keeps the fetcher open until the last overlapping call has finished", async () => {
      const first = pendingFetch();
      const firstCall = fetchUrlTool.execute(html);
      const second = pendingFetch();
      const secondCall = fetchUrlTool.execute(html);
      expect(fetcher.fetch).toHaveBeenCalledTimes(2);

      first.settle();
      await firstCall;
      expect(fetcher.close).not.toHaveBeenCalled();

      second.settle();
      await secondCall;
      expect(fetcher.close).toHaveBeenCalledTimes(1);
    });

    it("keeps the fetcher open when a call fails while another one runs", async () => {
      const running = pendingFetch();
      const runningCall = fetchUrlTool.execute(html);
      expect(fetcher.fetch).toHaveBeenCalledTimes(1);

      fetcher.fetch.mockRejectedValueOnce(new ScraperError("Fetch failed", true));
      await expect(fetchUrlTool.execute(html)).rejects.toThrow(ToolError);
      expect(fetcher.close).not.toHaveBeenCalled();

      running.settle();
      await runningCall;
      expect(fetcher.close).toHaveBeenCalledTimes(1);
    });

    it("lets a call that arrives during a close wait for it", async () => {
      let finishClose: () => void = () => undefined;
      let closeStarted: () => void = () => undefined;
      const closeStart = new Promise<void>((resolve) => (closeStarted = resolve));
      fetcher.close.mockImplementationOnce(() => {
        closeStarted();
        return new Promise<void>((resolve) => (finishClose = resolve));
      });
      respondWith("<h1>Test</h1>", "text/html");

      const firstCall = fetchUrlTool.execute(html);
      await closeStart;
      let secondFinished = false;
      const secondCall = fetchUrlTool.execute(html).finally(() => {
        secondFinished = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetcher.fetch).toHaveBeenCalledTimes(1);
      expect(secondFinished).toBe(false);

      finishClose();
      await firstCall;
      await expect(secondCall).resolves.toContain("# Test");
      expect(fetcher.fetch).toHaveBeenCalledTimes(2);
    });
  });
});
