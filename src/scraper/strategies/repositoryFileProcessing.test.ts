import { describe, expect, it, vi } from "vitest";
import type { HttpFetcher } from "../fetcher";
import { FetchStatus, type RawContent } from "../fetcher/types";
import type { ContentPipeline, PipelineResult } from "../pipelines/types";
import { ScrapeMode, type ScraperOptions } from "../types";
import {
  processRepositoryFile,
  type RepositoryFileInput,
  withDetectedMimeType,
} from "./repositoryFileProcessing";

const raw = (overrides: Partial<RawContent> = {}): RawContent => ({
  content: "# Guide",
  mimeType: "text/markdown",
  source: "https://host.example/raw/docs/guide.md",
  etag: '"v1"',
  lastModified: "2026-01-01T00:00:00.000Z",
  status: FetchStatus.SUCCESS,
  ...overrides,
});

const pipelineFor = (
  mimeType: string,
  result: PipelineResult,
): ContentPipeline & { process: ReturnType<typeof vi.fn> } => ({
  canProcess: (candidate) => candidate === mimeType,
  process: vi.fn(async () => result),
  close: async () => {},
});

const httpFetcher = {} as HttpFetcher;
const options: ScraperOptions = {
  url: "https://host.example/owner/repo",
  library: "lib",
  version: "",
  scrapeMode: ScrapeMode.Playwright,
};

const input = (overrides: Partial<RepositoryFileInput> = {}): RepositoryFileInput => ({
  item: {
    url: "https://host.example/owner/repo/src/branch/main/docs/guide.md",
    depth: 1,
  },
  rawContent: raw(),
  filePath: "docs/guide.md",
  pageUrl: "https://host.example/owner/repo/src/branch/main/docs/guide.md",
  options,
  pipelines: [],
  httpFetcher,
  ...overrides,
});

describe("withDetectedMimeType", () => {
  it("replaces a generic type with the one the extension implies", () => {
    for (const mimeType of ["text/plain", "application/octet-stream"]) {
      expect
        .soft(withDetectedMimeType(raw({ mimeType }), "docs/guide.md").mimeType, mimeType)
        .toBe("text/markdown");
    }
  });

  it("keeps a specific type the host reported", () => {
    const content = raw({ mimeType: "application/json" });

    expect(withDetectedMimeType(content, "docs/guide.md")).toBe(content);
  });
});

describe("processRepositoryFile", () => {
  it("stores the processed file under the given page URL, in fetch mode", async () => {
    const pipeline = pipelineFor("text/markdown", {
      title: " Guide ",
      contentType: "text/markdown",
      textContent: "# Guide",
    });

    const result = await processRepositoryFile(input({ pipelines: [pipeline] }));

    expect(result).toMatchObject({
      url: "https://host.example/owner/repo/src/branch/main/docs/guide.md",
      title: "Guide",
      etag: '"v1"',
      lastModified: "2026-01-01T00:00:00.000Z",
      sourceContentType: "text/markdown",
      contentType: "text/markdown",
      links: [],
      status: FetchStatus.SUCCESS,
    });
    expect(pipeline.process.mock.calls[0][1]).toMatchObject({
      scrapeMode: ScrapeMode.Fetch,
    });
  });

  it("falls back to the file name when the pipeline finds no title", async () => {
    const pipeline = pipelineFor("text/markdown", { title: "  " });

    const result = await processRepositoryFile(input({ pipelines: [pipeline] }));

    expect(result.title).toBe("guide.md");
  });

  it("hands the fetch status back for the crawl, keeping the item's URL", async () => {
    for (const status of [FetchStatus.NOT_MODIFIED, FetchStatus.NOT_FOUND] as const) {
      const result = await processRepositoryFile(
        input({ rawContent: raw({ status }), pipelines: [] }),
      );

      expect.soft(result, status).toEqual({
        url: "https://host.example/owner/repo/src/branch/main/docs/guide.md",
        links: [],
        status,
      });
    }
  });

  it("skips a file no pipeline accepts", async () => {
    const result = await processRepositoryFile(
      input({ pipelines: [pipelineFor("application/pdf", {})] }),
    );

    expect(result.status).toBe(FetchStatus.SKIPPED);
    expect(result.links).toEqual([]);
  });
});
