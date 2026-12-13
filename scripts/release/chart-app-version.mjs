#!/usr/bin/env node

/**
 * Keeps the Helm chart's `appVersion` in step with the release.
 *
 * The chart deploys the image tagged with its `appVersion`, so a checkout of a
 * release must name that release there. As a semantic-release plugin, its
 * `prepare` step writes the new version into `Chart.yaml`, which
 * `@semantic-release/git` then commits with `package.json` and `CHANGELOG.md`.
 * The manual release in the release workflow runs it as a script:
 *
 *   node scripts/release/chart-app-version.mjs <version>
 */

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The chart file, relative to the repository root. */
export const CHART_FILE = "deployment/helm/docs-mcp-server/Chart.yaml";

const APP_VERSION_LINE = /^appVersion:.*$/m;

/**
 * Writes a version into the `appVersion` of a chart file and leaves the rest
 * of the file as it is.
 *
 * @param {string} chartFile Path of the `Chart.yaml` to change.
 * @param {string} version The release version, such as `3.6.2`.
 * @returns {Promise<void>}
 */
export async function setChartAppVersion(chartFile, version) {
  const chart = await readFile(chartFile, "utf8");
  if (!APP_VERSION_LINE.test(chart)) {
    throw new Error(`${chartFile} has no appVersion line.`);
  }
  await writeFile(chartFile, chart.replace(APP_VERSION_LINE, `appVersion: "${version}"`));
}

/**
 * semantic-release `prepare` step: writes the version of the release into the
 * chart's `appVersion`.
 *
 * @param {Record<string, unknown>} _pluginConfig This plugin takes no options.
 * @param {any} context The semantic-release context.
 * @returns {Promise<void>}
 */
export async function prepare(_pluginConfig, context) {
  const { cwd, nextRelease, logger } = context;
  await setChartAppVersion(path.join(cwd, CHART_FILE), nextRelease.version);
  logger.success(`Set the Helm chart's appVersion to ${nextRelease.version}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = process.argv[2]?.replace(/^v/, "");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  if (!version) {
    console.error("❌ Usage: node scripts/release/chart-app-version.mjs <version>");
    process.exitCode = 1;
  } else {
    setChartAppVersion(path.join(root, CHART_FILE), version).catch((error) => {
      console.error(`❌ ${error instanceof Error ? error.message : error}`);
      process.exitCode = 1;
    });
  }
}
