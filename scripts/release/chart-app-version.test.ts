import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHART_FILE, prepare } from "./chart-app-version.mjs";

const CHART = `apiVersion: v2
name: docs-mcp-server
version: 0.2.0
appVersion: "3.6.0"
kubeVersion: ">=1.25.0-0"
`;

describe("chart-app-version", () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(path.join(tmpdir(), "chart-app-version-test-"));
    mkdirSync(path.dirname(path.join(cwd, CHART_FILE)), { recursive: true });
    writeFileSync(path.join(cwd, CHART_FILE), CHART);
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("writes the release version into the chart's appVersion and keeps the rest", async () => {
    await prepare(
      {},
      { cwd, nextRelease: { version: "3.7.0" }, logger: { success: vi.fn() } },
    );

    expect(readFileSync(path.join(cwd, CHART_FILE), "utf8")).toBe(
      CHART.replace('appVersion: "3.6.0"', 'appVersion: "3.7.0"'),
    );
  });
});
