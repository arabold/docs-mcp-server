/**
 * End-to-end tests for indexing a local archive.
 *
 * A scrape of a `file://` URL that names a ZIP or TAR archive, plain or
 * gzipped, stores every member under a URL inside the archive, such as
 * `file:///docs/archive.zip/guide.md`, and search finds the members' text.
 */

import { readFileSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { PipelineJobStatus } from "../src/pipeline/types";
import { mockSite } from "./mock-site";
import { type ScrapeRequest, usePipelineHarness } from "./pipeline-harness";

// Resolved, because the file access policy does not follow symlinks by default.
const FIXTURES_DIR = realpathSync(path.join(import.meta.dirname, "fixtures"));

/** The files in `archive.zip`. */
const ZIP_MEMBERS = [
  "html.html",
  "json.json",
  "robots.txt",
  "sample.docx",
  "sample.ipynb",
  "sample.pdf",
  "sample.pptx",
  "sample.xlsx",
  "xml.xml",
];

/** The `file://` URL of `archive`, percent-encoded the way stored URLs are. */
const archiveUrl = (archive: string) => pathToFileURL(path.join(FIXTURES_DIR, archive)).href;

/** The URL a member of `archive` is stored under. */
const memberUrl = (archive: string, member: string) => `${archiveUrl(archive)}/${member}`;

describe("Local archive E2E", () => {
  const site = mockSite("http://archives.example.com");
  const h = usePipelineHarness({
    library: "archive-lib",
    version: "1.0.0",
    // The fixtures sit under test/, a folder the default exclusions skip
    defaults: { excludePatterns: [] },
  });

  beforeEach(() => {
    h.config.scraper.security.fileAccess.allowedRoots = [FIXTURES_DIR];
  });

  it("indexes the members of a ZIP archive", async () => {
    const job = await h.scrape({ url: archiveUrl("archive.zip") });

    expect(job.status, job.errorMessage ?? undefined).toBe(PipelineJobStatus.COMPLETED);
    expect(await h.storedUrls()).toEqual(
      ZIP_MEMBERS.map((member) => memberUrl("archive.zip", member)).sort(),
    );
    const hits = await h.search("old blacksmith");
    expect(hits.map((hit) => hit.url)).toContain(memberUrl("archive.zip", "html.html"));
  });

  it("completes a crawl that starts at an archive served over HTTP", async () => {
    // The web crawl unpacks a root archive to a temporary file. Its members are
    // `file://` URLs the web strategy cannot read, so they must stay out of the
    // queue however deep the crawl may go.
    site.page("/docs.zip", readFileSync(path.join(FIXTURES_DIR, "archive.zip")), {
      type: "application/zip",
    });

    const job = await h.scrape({ url: site.url("/docs.zip"), maxDepth: 2 });

    expect(job.status, job.errorMessage ?? undefined).toBe(PipelineJobStatus.COMPLETED);
  });

  it("ignores a file access bypass that a caller puts in the options", async () => {
    // A copy outside this checkout, whose path may have hidden folders in it.
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bypass-e2e-")));
    try {
      const archive = path.join(dir, "archive.zip");
      await fs.copyFile(path.join(FIXTURES_DIR, "archive.zip"), archive);
      h.config.scraper.security.fileAccess.mode = "disabled";
      // API callers can send any key. The bypass is meant only for the
      // scraper's own temporary copy of a downloaded archive.
      const url = pathToFileURL(archive).href;
      const member = `${url}/html.html`;
      const roots = ["/"];
      // Both places a caller can put it: the options and a starting queue item.
      const requests = [
        { url, internalAllowedFileRoots: roots },
        { url: member, initialQueue: [{ url: member, depth: 0, internalAllowedFileRoots: roots }] },
      ] as ScrapeRequest[];

      // Checked after each scrape, because a replace deletes what the last one stored.
      for (const request of requests) {
        await h.scrape(request, { onExisting: "replace" });
        expect(await h.storedUrls()).toEqual([]);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["archive.tar", "archive.tgz"])("indexes the members of %s", async (archive) => {
    const job = await h.scrape({ url: archiveUrl(archive) });

    expect(job.status, job.errorMessage ?? undefined).toBe(PipelineJobStatus.COMPLETED);
    expect(await h.storedUrls()).toEqual([
      memberUrl(archive, "guide.md"),
      memberUrl(archive, "nested/notes.txt"),
    ]);
    const hits = await h.search("lighthouse keeper");
    expect(hits.map((hit) => hit.url)).toContain(memberUrl(archive, "guide.md"));
  });
});
