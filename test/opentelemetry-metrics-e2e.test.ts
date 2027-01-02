/**
 * E2E test for the metrics recorded through the OpenTelemetry API.
 *
 * With a meter provider registered, a server indexes a small local directory
 * and answers a search over MCP. The provider then holds what the job, its
 * pages, the search and the store did. The search answers the same without a provider.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventType } from "../src/events";
import { TestMeterProvider } from "../src/observability/testMeterProvider";
import { PipelineJobStatus } from "../src/pipeline/types";
import { startInProcessServer } from "./in-process-server";
import { getFreePort } from "./test-helpers";

const LIBRARY = "otel-e2e-lib";
/** The name a client types: other letter case and a trailing space. */
const TYPED_LIBRARY = "Otel-E2E-Lib ";
const PHRASE = "The flux capacitor needs exactly 1.21 gigawatts.";

/** The text of a tool result, its parts joined. */
function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ text: string }>).map((part) => part.text).join("\n");
}

describe("OpenTelemetry metrics E2E", () => {
  let server: Awaited<ReturnType<typeof startInProcessServer>>;
  let client: Client;
  let docsDir = "";
  const provider = new TestMeterProvider();

  beforeAll(async () => {
    // Resolved, because the file access policy does not follow symlinks
    docsDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "docs-mcp-otel-e2e-")),
    );
    await fs.writeFile(path.join(docsDir, "flux.md"), `# Flux\n\n${PHRASE}\n`);
    vi.stubEnv("DOCS_MCP_SCRAPER_SECURITY_FILE_ACCESS_ALLOWED_ROOTS", docsDir);
    provider.register();
    const port = await getFreePort();
    server = await startInProcessServer({ port });
    client = new Client(
      { name: "otel-e2e-client", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", `http://127.0.0.1:${port}`)),
    );
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    await server?.stop();
    provider.unregister();
    vi.unstubAllEnvs();
    await fs.rm(docsDir, { recursive: true, force: true });
  });

  it("records the indexing job, its pages, the search and the store search", async () => {
    const completed = new Promise<void>((resolve, reject) => {
      server.eventBus.on(EventType.JOB_STATUS_CHANGE, (job) => {
        if (job.status === PipelineJobStatus.COMPLETED) resolve();
        if (job.status === PipelineJobStatus.FAILED) reject(new Error(job.error?.message));
      });
    });
    await client.callTool({
      name: "scrape_docs",
      arguments: { url: `file://${docsDir}`, library: LIBRARY },
    });
    await completed;

    const withProvider = await client.callTool({
      name: "search_docs",
      arguments: { library: TYPED_LIBRARY, query: "flux capacitor" },
    });
    expect(textOf(withProvider)).toContain(PHRASE);

    expect(
      provider.sum("docs_mcp.jobs.finished", {
        "docs_mcp.job.kind": "scrape",
        "docs_mcp.job.status": "completed",
      }),
    ).toBe(1);
    expect(provider.sum("docs_mcp.pages.processed", { "docs_mcp.outcome": "stored" })).toBeGreaterThan(
      0,
    );
    // The label is the name the store knows, not the one the client typed
    expect(provider.of("docs_mcp.search.requests").map((m) => m.attributes)).toEqual([
      { "docs_mcp.library": LIBRARY, "docs_mcp.version": "", "docs_mcp.outcome": "ok" },
    ]);
    expect(provider.of("docs_mcp.store.search.duration").map((m) => m.attributes)).toEqual(
      [{ "docs_mcp.search.mode": "fts", "docs_mcp.outcome": "ok" }],
    );
    // The job finished, so nothing is queued or running
    expect(await provider.collect("docs_mcp.jobs.active")).toEqual([
      { value: 0, attributes: { "docs_mcp.job.status": "queued" } },
      { value: 0, attributes: { "docs_mcp.job.status": "running" } },
      { value: 0, attributes: { "docs_mcp.job.status": "cancelling" } },
    ]);
    expect(JSON.stringify(provider.measurements)).not.toContain("flux capacitor");

    // The same search without a provider answers the same
    provider.unregister();
    const without = await client.callTool({
      name: "search_docs",
      arguments: { library: TYPED_LIBRARY, query: "flux capacitor" },
    });
    expect(textOf(without)).toBe(textOf(withProvider));
  }, 60_000);
});
