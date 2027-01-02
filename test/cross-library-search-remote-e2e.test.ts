/**
 * End-to-end test for searching several libraries through a remote worker: the
 * documents live in a real worker process and the search tool reaches them over
 * its API, where a missing library or version arrives as a tRPC error instead
 * of the store's own error class.
 */

import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ScrapeMode } from "../src/scraper/types";
import { createApiClient } from "../src/services/apiClient";
import { DocumentManagementClient } from "../src/store/DocumentManagementClient";
import { SearchTool } from "../src/tools/SearchTool";
import { startWorker, stopChildProcess, writeTestConfig } from "./test-helpers";

describe("Cross-library search through a remote worker E2E", () => {
  let storePath: string;
  let worker: ChildProcess | undefined;
  let client: ReturnType<typeof createApiClient>;
  let searchTool: SearchTool;

  /** Indexes one directory of Markdown files and waits for the job to finish. */
  async function index(
    library: string,
    version: string | undefined,
    files: Record<string, string>,
  ): Promise<void> {
    const dir = path.join(storePath, "docs", library);
    mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(path.join(dir, name), content);
    }
    const { jobId } = await client.api.enqueueScrapeJob.mutate({
      library,
      version,
      options: {
        url: `file://${dir}`,
        library,
        version: version ?? "",
        scrapeMode: ScrapeMode.Fetch,
      },
    });
    await vi.waitFor(
      async () =>
        expect((await client.api.getJob.query({ id: jobId }))?.status).toBe("completed"),
      { timeout: 30_000, interval: 200 },
    );
  }

  beforeAll(async () => {
    // The temporary folder is a symlink on macOS; the worker reports the resolved path.
    storePath = realpathSync(mkdtempSync(path.join(tmpdir(), "cross-library-remote-e2e-")));
    const started = await startWorker(storePath, writeTestConfig(storePath));
    worker = started.process;
    client = createApiClient(started.url, { subscriptions: false });

    await index("alpha", "1.0.0", { "routing.md": "# Routing\n\nAlpha router maps paths." });
    await index("beta", "2.0.0", { "routing.md": "# Routing\n\nBeta router maps paths." });
    await index("gamma", undefined, { "routing.md": "# Routing\n\nGamma router maps paths." });
    // No document: an empty file leaves the unversioned library with nothing to search
    await index("pending", undefined, { "empty.md": "" });

    searchTool = new SearchTool(new DocumentManagementClient(client.api));
  }, 120_000);

  afterAll(async () => {
    client?.close();
    await stopChildProcess(worker);
    rmSync(storePath, { recursive: true, force: true });
  });

  const librariesOf = (results: Array<{ library?: string }>) => [
    ...new Set(results.map((result) => result.library)),
  ];

  it("leaves out a library without the requested version", async () => {
    const { results } = await searchTool.execute({
      library: "alpha,beta",
      version: "2.x",
      query: "router paths",
    });

    expect(librariesOf(results)).toEqual(["beta"]);
  });

  it("searches a library with only unversioned documents", async () => {
    const { results } = await searchTool.execute({
      library: "alpha,beta,gamma",
      version: "2.x",
      query: "router paths",
    });

    expect(librariesOf(results).sort()).toEqual(["beta", "gamma"]);
  });

  it("leaves out a library with nothing indexed yet", async () => {
    const listed = await new DocumentManagementClient(client.api).listLibraries();
    expect(listed.map((entry) => entry.library)).toContain("pending");

    const { results } = await searchTool.execute({ query: "router paths" });

    expect(librariesOf(results).sort()).toEqual(["alpha", "beta", "gamma"]);
  });

  it("fails when no library can be searched", async () => {
    await expect(
      searchTool.execute({ library: "alpha,beta", version: "9.x", query: "router paths" }),
    ).rejects.toThrow("None of the 2 libraries has a version matching '9.x'.");
  });
});
