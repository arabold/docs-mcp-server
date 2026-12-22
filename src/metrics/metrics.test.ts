import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibrarySummary } from "../store/types";
import type { MetricsEndpoint, MetricsSources } from "./index";

// Counts how often the real library is loaded, so a test can show that a server
// with metrics off never loads it.
const metricsClientLoaded = vi.hoisted(() => vi.fn());
const implementationLoaded = vi.hoisted(() => vi.fn());
vi.mock("@prometheus-io/client", async (importOriginal) => {
  metricsClientLoaded();
  return importOriginal<typeof import("@prometheus-io/client")>();
});

type MetricsModule = typeof import("./index");

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "docs-mcp-metrics-test-"));
  metricsClientLoaded.mockClear();
  implementationLoaded.mockClear();
  vi.resetModules();
  // The module that imports the client library, which only `enableMetrics` may load.
  // Watching it as well keeps the check from depending on which test runs first.
  vi.doMock("./PrometheusMetrics", async (importOriginal) => {
    implementationLoaded();
    return importOriginal();
  });
});

afterEach(() => {
  vi.doUnmock("./PrometheusMetrics");
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** A fresh copy of the module, so each test starts with metrics off. */
async function loadModule(): Promise<MetricsModule> {
  return import("./index");
}

function library(
  name: string,
  versions: Array<[string, number, number]>,
): LibrarySummary {
  return {
    library: name,
    versions: versions.map(([version, uniqueUrls, documents]) => ({
      ref: { library: name, version },
      counts: { documents, uniqueUrls },
    })),
  } as unknown as LibrarySummary;
}

function sources(overrides: Partial<MetricsSources> = {}): MetricsSources {
  return { listLibraries: async () => [], ...overrides };
}

/** The lines of a scrape that belong to one metric name, comments excluded. */
function linesOf(scrape: string, name: string): string[] {
  return scrape
    .split("\n")
    .filter((line) => !line.startsWith("#") && new RegExp(`^${name}(\\{| )`).test(line));
}

/** Finds the value of the series of `name` that carries all of `labels`. */
function sampleOf(
  scrape: string,
  name: string,
  labels: Record<string, string> = {},
): number | undefined {
  for (const line of linesOf(scrape, name)) {
    const match = line.match(/^[^{ ]+(?:\{(.*)\})? (\S+)$/);
    if (!match) continue;
    const found = new Map<string, string>(
      [...(match[1] ?? "").matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map((m) => [
        m[1],
        m[2],
      ]),
    );
    if (Object.entries(labels).every(([key, value]) => found.get(key) === value)) {
      return Number(match[2]);
    }
  }
  return undefined;
}

async function enable(
  module: MetricsModule,
  options: { role?: string; sources?: MetricsSources } = {},
): Promise<MetricsEndpoint> {
  return module.enableMetrics({
    role: options.role ?? "test",
    sources: options.sources ?? sources(),
  });
}

describe("metrics", () => {
  it("does nothing and never loads @prometheus-io/client until it is enabled", async () => {
    const { metrics } = await loadModule();

    metrics.searchCompleted("react", "18", "ok", 0.1, 3);
    metrics.toolCalled("search_docs", "ok", 0.1);
    metrics.jobFinished("scrape", "completed", 1);
    metrics.pageProcessed("stored");
    metrics.embeddingCalled("m", "document", "ok", 0.1, 10);
    metrics.storeQueried("search", 0.01);

    expect(metrics.enabled).toBe(false);
    expect(implementationLoaded).not.toHaveBeenCalled();
    expect(metricsClientLoaded).not.toHaveBeenCalled();
  });

  it("shows a recorded search with its labels once enabled", async () => {
    const module = await loadModule();
    const endpoint = await enable(module);

    module.metrics.searchCompleted("react", "18.0.0", "ok", 0.2, 4);
    module.metrics.searchCompleted("react", "18.0.0", "error", 0.2, 0);
    const scrape = await endpoint.scrape();

    expect(implementationLoaded).toHaveBeenCalled();
    expect(metricsClientLoaded).toHaveBeenCalled();
    expect(
      sampleOf(scrape, "docs_mcp_search_requests_total", {
        library: "react",
        version: "18.0.0",
        outcome: "ok",
      }),
    ).toBe(1);
    expect(
      sampleOf(scrape, "docs_mcp_search_requests_total", {
        library: "react",
        version: "18.0.0",
        outcome: "error",
      }),
    ).toBe(1);
    // Results are counted for the search that succeeded only
    expect(sampleOf(scrape, "docs_mcp_search_results_count")).toBe(1);
    expect(sampleOf(scrape, "docs_mcp_search_results_sum")).toBe(4);
    expect(endpoint.contentType).toContain("text/plain");
  });

  it("labels every series, the process defaults included, with the role", async () => {
    const module = await loadModule();
    const endpoint = await enable(module, { role: "indexer" });

    module.metrics.toolCalled("search_docs", "ok", 0.05);
    const scrape = await endpoint.scrape();

    expect(
      sampleOf(scrape, "docs_mcp_tool_calls_total", {
        tool: "search_docs",
        outcome: "ok",
        role: "indexer",
      }),
    ).toBe(1);
    const cpu = linesOf(scrape, "process_cpu_seconds_total");
    expect(cpu).toHaveLength(1);
    expect(cpu[0]).toContain('role="indexer"');
  });

  it("keeps library and version off every histogram", async () => {
    const module = await loadModule();
    const endpoint = await enable(module);

    module.metrics.searchCompleted("react", "18", "ok", 0.1, 2);
    module.metrics.toolCalled("search_docs", "ok", 0.1);
    module.metrics.jobFinished("scrape", "completed", 12);
    module.metrics.embeddingCalled("model", "document", "ok", 0.3, 100);
    module.metrics.storeQueried("write", 0.002);
    const scrape = await endpoint.scrape();

    const histograms = [
      "docs_mcp_search_duration_seconds",
      "docs_mcp_search_results",
      "docs_mcp_tool_duration_seconds",
      "docs_mcp_job_duration_seconds",
      "docs_mcp_embedding_duration_seconds",
      "docs_mcp_store_query_duration_seconds",
    ];
    for (const name of histograms) {
      const lines = scrape.split("\n").filter((line) => line.startsWith(`${name}_`));
      expect.soft(lines.length, name).toBeGreaterThan(0);
      for (const line of lines) {
        expect.soft(line).not.toMatch(/library=|version=/);
      }
    }
  });

  it("counts a job and a page, and leaves the duration of a job that never ran out", async () => {
    const module = await loadModule();
    const endpoint = await enable(module);

    module.metrics.jobFinished("refresh", "cancelled", undefined);
    module.metrics.pageProcessed("stored");
    const scrape = await endpoint.scrape();

    expect(
      sampleOf(scrape, "docs_mcp_jobs_total", { kind: "refresh", status: "cancelled" }),
    ).toBe(1);
    expect(sampleOf(scrape, "docs_mcp_pages_total", { outcome: "stored" })).toBe(1);
    expect(linesOf(scrape, "docs_mcp_job_duration_seconds_count")).toHaveLength(0);
  });

  describe("gauges", () => {
    it("serves the store figures from a 60 s cache and refreshes them after it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const listLibraries = vi.fn(async () => [
        library("react", [
          ["18", 10, 100],
          ["19", 5, 50],
        ]),
        library("vue", [["3", 2, 20]]),
      ]);
      const module = await loadModule();
      const endpoint = await enable(module, { sources: sources({ listLibraries }) });

      const first = await endpoint.scrape();
      vi.setSystemTime(new Date("2026-01-01T00:00:30Z"));
      await endpoint.scrape();

      expect(listLibraries).toHaveBeenCalledTimes(1);
      expect(sampleOf(first, "docs_mcp_libraries")).toBe(2);
      expect(sampleOf(first, "docs_mcp_versions")).toBe(3);
      expect(sampleOf(first, "docs_mcp_store_pages")).toBe(17);
      expect(sampleOf(first, "docs_mcp_store_chunks")).toBe(170);

      listLibraries.mockResolvedValue([library("react", [["18", 1, 1]])]);
      vi.setSystemTime(new Date("2026-01-01T00:01:01Z"));
      const refreshed = await endpoint.scrape();

      expect(listLibraries).toHaveBeenCalledTimes(2);
      expect(sampleOf(refreshed, "docs_mcp_libraries")).toBe(1);
      expect(sampleOf(refreshed, "docs_mcp_store_chunks")).toBe(1);
    });

    it("keeps the last figures when a refresh fails", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const listLibraries = vi
        .fn<MetricsSources["listLibraries"]>()
        .mockResolvedValueOnce([library("react", [["18", 3, 30]])])
        .mockRejectedValueOnce(new Error("store busy"));
      const module = await loadModule();
      const endpoint = await enable(module, { sources: sources({ listLibraries }) });

      await endpoint.scrape();
      vi.setSystemTime(new Date("2026-01-01T00:02:00Z"));
      const scrape = await endpoint.scrape();

      expect(listLibraries).toHaveBeenCalledTimes(2);
      expect(sampleOf(scrape, "docs_mcp_store_pages")).toBe(3);
    });

    it("fills every store gauge from one read, however slowly it answers", async () => {
      const listLibraries = vi.fn(
        () =>
          new Promise<LibrarySummary[]>((resolve) =>
            setTimeout(() => resolve([library("react", [["18", 4, 40]])]), 20),
          ),
      );
      const module = await loadModule();
      const endpoint = await enable(module, { sources: sources({ listLibraries }) });

      const scrape = await endpoint.scrape();

      expect(listLibraries).toHaveBeenCalledTimes(1);
      expect(sampleOf(scrape, "docs_mcp_libraries")).toBe(1);
      expect(sampleOf(scrape, "docs_mcp_versions")).toBe(1);
      expect(sampleOf(scrape, "docs_mcp_store_pages")).toBe(4);
      expect(sampleOf(scrape, "docs_mcp_store_chunks")).toBe(40);
    });

    it("reports the size of the store file and its write-ahead log, only when there is a file", async () => {
      const storeFile = path.join(tmpDir, "documents.db");
      fs.writeFileSync(storeFile, "x".repeat(1234));
      fs.writeFileSync(`${storeFile}-wal`, "x".repeat(100));
      const module = await loadModule();
      const withFile = await enable(module, { sources: sources({ storeFile }) });

      expect(sampleOf(await withFile.scrape(), "docs_mcp_store_size_bytes")).toBe(1334);

      module.disableMetrics();
      const withoutFile = await enable(module);

      expect(linesOf(await withoutFile.scrape(), "docs_mcp_store_size_bytes")).toEqual(
        [],
      );
    });

    it("counts queued and running jobs live, and only where jobs run", async () => {
      const countJobs = vi.fn(async (status: "queued" | "running") =>
        status === "queued" ? 3 : 1,
      );
      const module = await loadModule();
      const endpoint = await enable(module, { sources: sources({ countJobs }) });

      const scrape = await endpoint.scrape();
      await endpoint.scrape();

      expect(sampleOf(scrape, "docs_mcp_jobs", { status: "queued" })).toBe(3);
      expect(sampleOf(scrape, "docs_mcp_jobs", { status: "running" })).toBe(1);
      // Not cached: every scrape asks again
      expect(countJobs).toHaveBeenCalledTimes(4);

      module.disableMetrics();
      const remote = await enable(module);

      expect(linesOf(await remote.scrape(), "docs_mcp_jobs")).toEqual([]);
    });
  });

  it("stops recording and starts from zero after it is disabled", async () => {
    const module = await loadModule();
    const endpoint = await enable(module);
    module.metrics.pageProcessed("stored");

    module.disableMetrics();
    module.metrics.pageProcessed("stored");

    expect(module.metrics.enabled).toBe(false);
    const again = await enable(module);
    expect(sampleOf(await again.scrape(), "docs_mcp_pages_total")).toBeUndefined();
    // The first endpoint's registry was cleared with it
    expect(sampleOf(await endpoint.scrape(), "docs_mcp_pages_total")).toBeUndefined();
  });
});
