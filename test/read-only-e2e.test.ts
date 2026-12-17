/**
 * E2E test for read-only servers sharing a store with a worker.
 *
 * Starts a worker on a seeded store, then a read-only MCP server over stdio on
 * the same store, and checks that it searches the worker's documents without
 * changing the store. Also checks that a read-only server refuses to start on a store with a
 * pending migration, or on a store that does not exist yet.
 */

import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";
import type { ScrapeResult } from "../src/scraper/types";
import { openDatabase } from "../src/store/openDatabase";
import {
  FTS_ONLY_ENV,
  getCliCommand,
  runCli,
  startWorker,
  stopChildProcess,
  withStore,
  writeTestConfig,
} from "./test-helpers";

const LIBRARY = "replica-lib";
const PHRASE = "Read-only replicas share one store with the worker.";

/** The page every test seeds, one chunk holding {@link PHRASE}. */
const PAGE: ScrapeResult = {
  url: "https://example.com/docs/replicas",
  title: "Replicas",
  sourceContentType: "text/markdown",
  contentType: "text/markdown",
  textContent: PHRASE,
  links: [],
  errors: [],
  chunks: [
    { types: ["text"], content: PHRASE, section: { level: 1, path: ["Replicas"] } },
  ],
};

/** Writes {@link PAGE} into the store at `storePath`. */
async function seedStore(storePath: string, configPath: string): Promise<void> {
  await withStore(
    storePath,
    (store) => store.addScrapeResult(LIBRARY, "1.0.0", 1, PAGE),
    {
      configPath,
    },
  );
}

/**
 * Hashes the database file and its WAL, the files a write would change. A
 * missing WAL counts as an empty one: a read-only connection may create the
 * empty sidecar files when no writer has the database open.
 */
function fingerprint(storePath: string): string {
  const hash = createHash("sha256");
  for (const file of ["documents.db", "documents.db-wal"]) {
    const filePath = path.join(storePath, file);
    hash.update(existsSync(filePath) ? readFileSync(filePath) : "");
  }
  return hash.digest("hex");
}

/** The text of a tool result, its parts joined. */
function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ text: string }>).map((part) => part.text).join("\n");
}

/** The arguments that start `mcp --read-only` over stdio on a store. */
function readOnlyArgs(storePath: string, configPath: string): string[] {
  return [
    "mcp",
    "--protocol",
    "stdio",
    "--read-only",
    "--store-path",
    storePath,
    "--config",
    configPath,
  ];
}

describe("Read-only server E2E", () => {
  let dir = "";
  let worker: ChildProcess | undefined;
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close();
    client = undefined;
    await stopChildProcess(worker);
    worker = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("searches a store a worker is using without writing to it", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "read-only-e2e-"));
    const configPath = writeTestConfig(dir);
    await seedStore(dir, configPath);
    // The worker keeps its connection open while the server starts and searches
    worker = (await startWorker(dir, configPath)).process;
    const before = fingerprint(dir);

    const env = { ...process.env };
    delete env.VITEST_WORKER_ID;
    const { cmd, args } = getCliCommand();
    client = new Client(
      { name: "read-only-e2e", version: "1.0.0" },
      { capabilities: {} },
    );
    await client.connect(
      new StdioClientTransport({
        command: cmd,
        args: [...args, ...readOnlyArgs(dir, configPath)],
        cwd: path.resolve(import.meta.dirname, ".."),
        env: { ...env, DOCS_MCP_TELEMETRY: "false", ...FTS_ONLY_ENV },
      }),
    );

    const found = await client.callTool({
      name: "search_docs",
      arguments: { library: LIBRARY, query: "replicas" },
    });
    expect(found.isError, textOf(found)).toBeFalsy();
    expect(textOf(found)).toContain(PHRASE);

    await client.close();
    client = undefined;
    expect(fingerprint(dir)).toBe(before);
  }, 60_000);

  it("refuses to start while a migration is pending", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "read-only-e2e-"));
    const configPath = writeTestConfig(dir);
    await seedStore(dir, configPath);
    // A newer release added a migration that no writer has applied yet. The
    // check reads only the migration table, so the schema can stay as it is.
    const db = openDatabase(path.join(dir, "documents.db"));
    db.exec(
      "DELETE FROM _schema_migrations WHERE id = (SELECT MAX(id) FROM _schema_migrations)",
    );
    db.close();
    const before = fingerprint(dir);

    const { code, stderr } = await runCli(readOnlyArgs(dir, configPath), 30_000);

    expect(code).not.toBe(0);
    expect(stderr).toContain("pending migration");
    expect(fingerprint(dir)).toBe(before);
  }, 60_000);

  it("refuses to start on a store that does not exist yet", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "read-only-e2e-"));
    const configPath = writeTestConfig(dir);

    const { code, stderr } = await runCli(readOnlyArgs(dir, configPath), 30_000);

    expect(code).not.toBe(0);
    expect(stderr).toContain("No database at");
    expect(existsSync(path.join(dir, "documents.db"))).toBe(false);
  }, 60_000);
});
