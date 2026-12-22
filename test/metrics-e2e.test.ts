/**
 * E2E test for the optional Prometheus endpoint.
 *
 * With metrics enabled, a server indexes a small local directory, answers a
 * search over MCP, and then reports what it did at `GET /metrics`. With the
 * default configuration the same path is not a metrics response.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventType } from "../src/events";
import { PipelineJobStatus } from "../src/pipeline/types";
import { startInProcessServer } from "./in-process-server";
import { getFreePort } from "./test-helpers";

const LIBRARY = "metrics-e2e-lib";
const PHRASE = "The flux capacitor needs exactly 1.21 gigawatts.";

/** The text of a tool result, its parts joined. */
function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ text: string }>).map((part) => part.text).join("\n");
}

describe("Prometheus metrics E2E", () => {
  describe("with metrics enabled", () => {
    let server: Awaited<ReturnType<typeof startInProcessServer>>;
    let client: Client;
    let baseUrl = "";
    let docsDir = "";

    beforeAll(async () => {
      // Resolved, because the file access policy does not follow symlinks
      docsDir = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), "docs-mcp-metrics-e2e-")),
      );
      await fs.writeFile(path.join(docsDir, "flux.md"), `# Flux\n\n${PHRASE}\n`);
      vi.stubEnv("DOCS_MCP_METRICS_ENABLED", "true");
      vi.stubEnv("DOCS_MCP_SCRAPER_SECURITY_FILE_ACCESS_ALLOWED_ROOTS", docsDir);
      const port = await getFreePort();
      baseUrl = `http://127.0.0.1:${port}`;
      server = await startInProcessServer({ port });
      client = new Client(
        { name: "metrics-e2e-client", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", baseUrl)));
    }, 60_000);

    afterAll(async () => {
      await client?.close();
      await server?.stop();
      vi.unstubAllEnvs();
      await fs.rm(docsDir, { recursive: true, force: true });
    });

    it("reports the indexing job, the search and the store after they ran", async () => {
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

      const search = await client.callTool({
        name: "search_docs",
        arguments: { library: LIBRARY, query: "flux capacitor" },
      });
      expect(textOf(search)).toContain(PHRASE);

      const response = await fetch(`${baseUrl}/metrics`);
      const body = await response.text();

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^text\/plain/);
      expect(body).toContain(
        'docs_mcp_jobs_total{kind="scrape",status="completed",role="test"} 1',
      );
      expect(body).toContain(
        `docs_mcp_search_requests_total{library="${LIBRARY}",version="",outcome="ok",role="test"} 1`,
      );
      expect(body).toContain(
        'docs_mcp_tool_calls_total{tool="search_docs",outcome="ok",role="test"} 1',
      );
      expect(body).toMatch(/docs_mcp_pages_total\{outcome="stored",role="test"\} [1-9]/);
      expect(body).toContain('docs_mcp_libraries{role="test"} 1');
      expect(body).toMatch(/process_cpu_seconds_total\{role="test"\} \d/);
      expect(body).toMatch(/docs_mcp_store_size_bytes\{role="test"\} [1-9]/);
    }, 60_000);
  });

  describe("with the default configuration", () => {
    let server: Awaited<ReturnType<typeof startInProcessServer>>;
    let baseUrl = "";

    beforeAll(async () => {
      const port = await getFreePort();
      baseUrl = `http://127.0.0.1:${port}`;
      server = await startInProcessServer({ port });
    }, 60_000);

    afterAll(async () => {
      await server?.stop();
    });

    it("does not answer /metrics with metrics", async () => {
      const response = await fetch(`${baseUrl}/metrics`);
      const body = await response.text();

      // The web interface answers an unrouted path with its shell
      expect(response.headers.get("content-type")).toMatch(/^text\/html/);
      expect(body).not.toContain("# HELP");
      expect(body).not.toContain("process_cpu_seconds_total");
    });
  });
});
