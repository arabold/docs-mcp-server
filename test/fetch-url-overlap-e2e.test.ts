/**
 * E2E test for `fetch_url` calls that overlap on one MCP server.
 *
 * The server shares one browser between its `fetch_url` calls. A call that
 * finishes must not close the browser while another call is still rendering
 * a page with it. The test spawns the HTTP server, serves a page from a local
 * site whose script answers slowly, and calls the tool twice while the first
 * call is still waiting for that script.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getFreePort,
  listenOnFreePort,
  startCliServer,
  stopChildProcess,
  writeTestConfig,
} from "./test-helpers";

/** How long the page's script takes to answer, so a render outlasts the second call's start. */
const SCRIPT_DELAY_MS = 3000;
/** How long after the first call the second one starts. */
const SECOND_CALL_DELAY_MS = 1000;

/** The text of a tool result, its parts joined. */
function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ text: string }>).map((part) => part.text).join("\n");
}

describe("fetch_url calls that overlap E2E", () => {
  let site: Server;
  let siteUrl = "";
  let mcpServer: Awaited<ReturnType<typeof startCliServer>> | undefined;
  let client: Client;
  let storeDir = "";

  beforeAll(async () => {
    // The page is empty until its script has run in a browser. The script answers late.
    site = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const name = url.searchParams.get("name") ?? "";
      if (url.pathname === "/page") {
        response.writeHead(200, { "content-type": "text/html" });
        response.end(
          `<html><body><h1>Slow page</h1><main id="content"></main><script src="/late.js?name=${name}"></script></body></html>`,
        );
        return;
      }
      setTimeout(() => {
        response.writeHead(200, { "content-type": "text/javascript" });
        response.end(
          `document.getElementById("content").textContent = "Rendered for ${name}";`,
        );
      }, SCRIPT_DELAY_MS);
    });
    siteUrl = `http://127.0.0.1:${await listenOnFreePort(site)}`;

    storeDir = mkdtempSync(path.join(tmpdir(), "fetch-url-overlap-e2e-"));
    const configPath = writeTestConfig(storeDir, { allowPrivateNetworks: true });
    mcpServer = await startCliServer(
      ["--protocol", "http", "--port", String(await getFreePort())],
      {
        DOCS_MCP_STORE_PATH: storeDir,
        DOCS_MCP_CONFIG: configPath,
        DOCS_MCP_TELEMETRY: "false",
        LOG_LEVEL: "info",
      },
    );
    client = new Client(
      { name: "e2e-client", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", mcpServer.url)),
    );
  }, 60000);

  afterAll(async () => {
    await client?.close();
    await stopChildProcess(mcpServer?.process);
    await new Promise<void>((resolve) => {
      site?.closeAllConnections();
      site?.close(() => resolve());
    });
    rmSync(storeDir, { recursive: true, force: true });
  });

  it("returns the rendered page for both of two overlapping calls", async () => {
    const fetchPage = (name: string) =>
      client.callTool({
        name: "fetch_url",
        arguments: { url: `${siteUrl}/page?name=${name}` },
      });

    const first = fetchPage("first");
    await new Promise((resolve) => setTimeout(resolve, SECOND_CALL_DELAY_MS));
    const second = fetchPage("second");
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(textOf(firstResult)).toContain("Rendered for first");
    expect(textOf(secondResult)).toContain("Rendered for second");
  }, 60000);
});
