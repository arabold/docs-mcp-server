import { metrics } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ActiveJobStatus,
  observeActiveJobs,
  recordEmbeddingCall,
  recordEmbeddingRetry,
  recordJobFinished,
  recordPage,
  recordSearch,
  recordStoreSearch,
  safely,
} from "./metrics";
import { TestMeterProvider, ThrowingMeterProvider } from "./testMeterProvider";

afterEach(() => {
  metrics.disable();
});

/** Registers a fresh test provider as the global one. */
function registerProvider(): TestMeterProvider {
  const provider = new TestMeterProvider();
  provider.register();
  return provider;
}

describe("observability metrics", () => {
  describe("without a meter provider", () => {
    it("records nothing and throws nothing", () => {
      expect(() => {
        recordSearch("react", "18.0.0", "ok", 0.1, 3);
        recordStoreSearch("fts", "ok", 0.1);
        recordJobFinished("scrape", "completed", 2);
        recordPage("stored");
        recordEmbeddingCall("openai", "document", 0.1, 2);
        recordEmbeddingRetry("openai");
        observeActiveJobs(() => 1)();
      }).not.toThrow();
    });

    it("does not count jobs: the callback runs only when a reader collects", () => {
      const countJobs = vi.fn(() => 0);

      observeActiveJobs(countJobs);

      expect(countJobs).not.toHaveBeenCalled();
    });
  });

  describe("with a meter provider", () => {
    it("takes the meter name and the package version from the server", () => {
      const provider = registerProvider();

      recordPage("stored");

      expect(provider.meters).toEqual([["docs-mcp-server", expect.any(String)]]);
    });

    it("records measurements made after the provider registered, not before", () => {
      recordPage("stored");
      const provider = registerProvider();

      recordPage("skipped");

      expect(provider.of("docs_mcp.pages.processed").map((m) => m.attributes)).toEqual([
        { "docs_mcp.outcome": "skipped" },
      ]);
    });

    it("follows a provider that replaces the first one", () => {
      const first = registerProvider();
      recordPage("stored");
      const second = registerProvider();

      recordPage("stored");

      expect(first.sum("docs_mcp.pages.processed")).toBe(1);
      expect(second.sum("docs_mcp.pages.processed")).toBe(1);
    });

    it("creates the instruments once per provider", () => {
      const provider = registerProvider();

      recordPage("stored");
      recordPage("stored");
      recordSearch("react", "", "ok", 0.1, 1);

      expect(provider.meters).toHaveLength(1);
    });

    it("records a search with library and version on the counter only", () => {
      const provider = registerProvider();

      recordSearch("react", "18.2.0", "ok", 0.25, 4);

      const [requests, ...otherRequests] = provider.of("docs_mcp.search.requests");
      expect(otherRequests).toEqual([]);
      expect(requests).toMatchObject({ kind: "counter", unit: "{search}", value: 1 });
      expect(requests.attributes).toEqual({
        "docs_mcp.library": "react",
        "docs_mcp.version": "18.2.0",
        "docs_mcp.outcome": "ok",
      });
      const [duration, ...otherDurations] = provider.of("docs_mcp.search.duration");
      expect(otherDurations).toEqual([]);
      expect(duration).toMatchObject({ kind: "histogram", unit: "s", value: 0.25 });
      expect(duration.attributes).toEqual({ "docs_mcp.outcome": "ok" });
      const [results, ...otherResults] = provider.of("docs_mcp.search.results");
      expect(otherResults).toEqual([]);
      expect(results).toMatchObject({ kind: "histogram", unit: "{result}", value: 4 });
      expect(results.attributes).toEqual({});
    });

    it("does not record a result count for a failed search", () => {
      const provider = registerProvider();

      recordSearch("", "", "error", 0.01, 0);

      expect(provider.of("docs_mcp.search.results")).toEqual([]);
      expect(provider.of("docs_mcp.search.requests")[0].attributes).toEqual({
        "docs_mcp.library": "",
        "docs_mcp.version": "",
        "docs_mcp.outcome": "error",
      });
    });

    it("suggests second-based bucket bounds for every duration histogram", () => {
      const provider = registerProvider();

      recordSearch("react", "", "ok", 1, 1);
      recordStoreSearch("hybrid", "ok", 1);
      recordJobFinished("scrape", "completed", 1);
      recordEmbeddingCall("openai", "query", 1, 1);

      const durations = provider.measurements.filter((m) => m.name.endsWith(".duration"));
      expect(durations.map((m) => m.name).sort()).toEqual([
        "docs_mcp.embedding.duration",
        "docs_mcp.jobs.duration",
        "docs_mcp.search.duration",
        "docs_mcp.store.search.duration",
      ]);
      for (const duration of durations) {
        expect(duration.unit).toBe("s");
        expect(duration.buckets?.length).toBeGreaterThan(3);
      }
    });

    it("records a store search by mode and outcome", () => {
      const provider = registerProvider();

      recordStoreSearch("hybrid", "error", 0.5);

      const [measurement, ...others] = provider.of("docs_mcp.store.search.duration");
      expect(others).toEqual([]);
      expect(measurement.value).toBe(0.5);
      expect(measurement.attributes).toEqual({
        "docs_mcp.search.mode": "hybrid",
        "docs_mcp.outcome": "error",
      });
    });

    it("records a job by kind and status, and times it only when it started", () => {
      const provider = registerProvider();

      recordJobFinished("refresh", "failed", 12);
      recordJobFinished("scrape", "cancelled", undefined);

      expect(provider.of("docs_mcp.jobs.finished").map((m) => m.attributes)).toEqual([
        { "docs_mcp.job.kind": "refresh", "docs_mcp.job.status": "failed" },
        { "docs_mcp.job.kind": "scrape", "docs_mcp.job.status": "cancelled" },
      ]);
      const [duration, ...others] = provider.of("docs_mcp.jobs.duration");
      expect(others).toEqual([]);
      expect(duration.value).toBe(12);
      expect(duration.attributes).toEqual({
        "docs_mcp.job.kind": "refresh",
        "docs_mcp.job.status": "failed",
      });
    });

    it("records a page by outcome", () => {
      const provider = registerProvider();

      recordPage("unchanged");

      const [page, ...others] = provider.of("docs_mcp.pages.processed");
      expect(others).toEqual([]);
      expect(page).toMatchObject({ unit: "{page}", value: 1 });
      expect(page.attributes).toEqual({ "docs_mcp.outcome": "unchanged" });
    });

    it("records an embedding call, counting texts without an outcome", () => {
      const provider = registerProvider();

      recordEmbeddingCall("openai", "document", 0.4, 7);
      recordEmbeddingCall("openai", "query", 0.1, 1, "rate_limit");
      recordEmbeddingCall("openai", "query", 0.1, 1, "_OTHER");

      expect(provider.of("docs_mcp.embedding.requests").map((m) => m.attributes)).toEqual(
        [
          {
            "docs_mcp.embedding.provider": "openai",
            "docs_mcp.embedding.mode": "document",
            "docs_mcp.outcome": "ok",
          },
          {
            "docs_mcp.embedding.provider": "openai",
            "docs_mcp.embedding.mode": "query",
            "docs_mcp.outcome": "error",
            "error.type": "rate_limit",
          },
          {
            "docs_mcp.embedding.provider": "openai",
            "docs_mcp.embedding.mode": "query",
            "docs_mcp.outcome": "error",
            "error.type": "_OTHER",
          },
        ],
      );
      const texts = provider.of("docs_mcp.embedding.texts");
      expect(texts.map((m) => m.value)).toEqual([7, 1, 1]);
      expect(texts.map((m) => m.attributes)).toEqual([
        {
          "docs_mcp.embedding.provider": "openai",
          "docs_mcp.embedding.mode": "document",
        },
        { "docs_mcp.embedding.provider": "openai", "docs_mcp.embedding.mode": "query" },
        { "docs_mcp.embedding.provider": "openai", "docs_mcp.embedding.mode": "query" },
      ]);
      expect(provider.of("docs_mcp.embedding.duration")).toHaveLength(3);
    });

    it("records an embedding retry by provider", () => {
      const provider = registerProvider();

      recordEmbeddingRetry("gemini");

      const [retry, ...others] = provider.of("docs_mcp.embedding.retries");
      expect(others).toEqual([]);
      expect(retry.value).toBe(1);
      expect(retry.attributes).toEqual({ "docs_mcp.embedding.provider": "gemini" });
    });
  });

  describe("a failing meter", () => {
    it("is swallowed by safely when an instrument records", () => {
      new ThrowingMeterProvider().register();

      expect(() => {
        safely(() => recordPage("stored"));
        safely(() => recordSearch("react", "", "ok", 0.1, 1));
      }).not.toThrow();
    });

    it("is swallowed when the instruments cannot be created", () => {
      new ThrowingMeterProvider("create").register();

      expect(() => safely(() => recordPage("stored"))).not.toThrow();
    });

    it("lets the recording functions throw, so callers must go through safely", () => {
      new ThrowingMeterProvider().register();

      expect(() => recordPage("stored")).toThrow("The meter failed");
    });

    it("leaves a gauge that does nothing when the gauge cannot be set up", () => {
      new ThrowingMeterProvider("create").register();

      const stop = observeActiveJobs(() => 1);

      expect(() => stop()).not.toThrow();
    });

    it("runs a recording that succeeds", () => {
      const provider = registerProvider();

      safely(() => recordPage("stored"));

      expect(provider.sum("docs_mcp.pages.processed")).toBe(1);
    });
  });

  describe("active jobs gauge", () => {
    it("counts jobs only when a reader collects", async () => {
      const provider = registerProvider();
      const counts = { queued: 3, running: 1, cancelling: 2 };
      const countJobs = vi.fn((status: ActiveJobStatus) => counts[status]);

      observeActiveJobs(countJobs);
      expect(countJobs).not.toHaveBeenCalled();

      expect(await provider.collect("docs_mcp.jobs.active")).toEqual([
        { value: 3, attributes: { "docs_mcp.job.status": "queued" } },
        { value: 1, attributes: { "docs_mcp.job.status": "running" } },
        { value: 2, attributes: { "docs_mcp.job.status": "cancelling" } },
      ]);
      expect(countJobs).toHaveBeenCalledTimes(3);
    });

    it("keeps the callbacks when the gauge is created again", async () => {
      const provider = registerProvider();

      observeActiveJobs(() => 1);
      observeActiveJobs(() => 2);

      expect(await provider.collect("docs_mcp.jobs.active")).toHaveLength(6);
    });

    it("stays on the provider that was registered when it was created", async () => {
      const first = registerProvider();
      observeActiveJobs(() => 1);
      const second = registerProvider();
      recordPage("stored");

      expect(await first.collect("docs_mcp.jobs.active")).toHaveLength(3);
      expect(await second.collect("docs_mcp.jobs.active")).toEqual([]);
      expect(second.sum("docs_mcp.pages.processed")).toBe(1);
    });

    it("stays silent when the provider was registered after it was created", async () => {
      observeActiveJobs(() => 1);
      const provider = registerProvider();

      expect(await provider.collect("docs_mcp.jobs.active")).toEqual([]);
    });

    it("stops reporting once stopped", async () => {
      const provider = registerProvider();
      const countJobs = vi.fn(() => 0);

      const stop = observeActiveJobs(countJobs);
      stop();

      expect(await provider.collect("docs_mcp.jobs.active")).toEqual([]);
      expect(countJobs).not.toHaveBeenCalled();
    });
  });
});
