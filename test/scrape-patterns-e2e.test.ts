/**
 * End-to-end tests for include and exclude patterns, and for the warning a job
 * carries when they leave its version empty (issue #624).
 *
 * Match-anywhere exclude globs such as the default `**\/test/**` are measured
 * from the scrape root, so a root that sits in a folder named like a default
 * exclusion is still indexed, while the same folder names below it are not.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PipelineJobStatus } from "../src/pipeline/types";
import { GetJobInfoTool } from "../src/tools/GetJobInfoTool";
import { mockSite } from "./mock-site";
import { usePipelineHarness } from "./pipeline-harness";

describe("Scrape patterns E2E", () => {
  describe("a local folder", () => {
    const h = usePipelineHarness({ library: "inbox-test", version: "1.0.0" });
    let inbox: string;

    beforeEach(async () => {
      // Resolved, because on macOS the temp directory sits behind a symlink and
      // the file access policy does not follow symlinks by default.
      inbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "docs-inbox-")));
      h.config.scraper.security.fileAccess.allowedRoots = [inbox];
    });

    afterEach(async () => {
      await fs.rm(inbox, { recursive: true, force: true });
    });

    async function writeDoc(relativePath: string): Promise<void> {
      const file = path.join(inbox, relativePath);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, `# ${relativePath}\n\nThe text of ${relativePath}.`);
    }

    it("indexes a root folder named like a default exclusion", async () => {
      await writeDoc("test/page.md");
      await writeDoc("test/archive/old.md");

      const job = await h.scrape({ url: `file://${inbox}/test` });

      expect(job.status).toBe(PipelineJobStatus.COMPLETED);
      expect(job.warning).toBeNull();
      expect(await h.storedUrls()).toEqual([`file://${inbox}/test/page.md`]);
    });

    it("completes with a warning naming the pattern when every file is excluded", async () => {
      await writeDoc("test/page.md");

      const job = await h.scrape({ url: `file://${inbox}` });
      const { job: info } = await new GetJobInfoTool(h.pipelineManager).execute({
        jobId: job.id,
      });

      expect(job.status).toBe(PipelineJobStatus.COMPLETED);
      expect(await h.storedUrls()).toEqual([]);
      expect(info.warning).toContain("No documents were stored for inbox-test@1.0.0");
      expect(info.warning).toContain("`**/test/**`");
      expect(info.warning).toContain("default exclude patterns apply");
    });

    it("carries no warning on a refresh that finds every file unchanged", async () => {
      await writeDoc("guide.md");
      await h.scrape({ url: `file://${inbox}` });

      const refresh = await h.refresh();

      expect(refresh.status).toBe(PipelineJobStatus.COMPLETED);
      expect(refresh.warning).toBeNull();
    });
  });

  describe("a website", () => {
    const site = mockSite("http://patterns.example.com");
    const h = usePipelineHarness({ library: "web-lib", version: "1.0.0" });

    const page = (title: string, links: string[] = []) =>
      `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>About ${title}.</p>${links
        .map((link) => `<a href="${link}">${link}</a>`)
        .join("")}</body></html>`;

    it("indexes a root below a default-excluded folder but not excluded folders under it", async () => {
      site
        .page("/legacy/docs/", page("Docs", ["/legacy/docs/intro", "/legacy/docs/old/v1"]))
        .page("/legacy/docs/intro", page("Intro"))
        .page("/legacy/docs/old/v1", page("Old"));

      const job = await h.scrape({ url: site.url("/legacy/docs/") });

      expect(job.status).toBe(PipelineJobStatus.COMPLETED);
      expect(await h.storedUrls()).toEqual(
        [site.url("/legacy/docs"), site.url("/legacy/docs/intro")].sort(),
      );
    });

    it("measures exclusions from where the start URL redirects", async () => {
      site
        .redirect("/docs/", "/docs/test/")
        .page("/docs/test/", page("Test docs", ["/docs/test/page"]))
        .page("/docs/test/page", page("Page"));

      await h.scrape({ url: site.url("/docs/") });

      expect(await h.storedUrls()).toEqual(
        [site.url("/docs/test"), site.url("/docs/test/page")].sort(),
      );
    });

    it("measures exclusions from the folder of a page the start URL redirects to", async () => {
      site
        .redirect("/test/", "/test/intro")
        .page("/test/intro", page("Intro", ["/test/setup"]))
        .page("/test/setup", page("Setup"));

      await h.scrape({ url: site.url("/test/") });

      expect(await h.storedUrls()).toEqual(
        [site.url("/test/intro"), site.url("/test/setup")].sort(),
      );
    });

    it("keeps pages below a redirected root on a concurrent refresh", async () => {
      h.config.scraper.maxConcurrency = 4;
      // The root answers slowly, so the stored child is judged while the
      // redirect is still unknown.
      site
        .redirect("/docs/", "/docs/test/")
        .respond("/docs/test/", async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          return new Response(page("Test docs", ["/docs/test/page"]), {
            headers: { "content-type": "text/html" },
          });
        })
        .page("/docs/test/page", page("Page"));
      await h.scrape({ url: site.url("/docs/") });
      const stored = [site.url("/docs/test"), site.url("/docs/test/page")].sort();
      expect(await h.storedUrls()).toEqual(stored);

      await h.refresh();

      expect(await h.storedUrls()).toEqual(stored);
    });

    it("measures exclusions from the folder of a Markdown start page", async () => {
      site
        .page("/old/guide.md", "# Guide\n\nSee [setup](/old/setup.md).", {
          type: "text/markdown",
        })
        .page("/old/setup.md", "# Setup\n\nInstall it.", { type: "text/markdown" });

      await h.scrape({ url: site.url("/old/guide.md"), scope: "hostname" });

      expect(await h.storedUrls()).toEqual([site.url("/old/guide"), site.url("/old/setup")]);
    });

    it("judges links outside the root by their whole path", async () => {
      site
        .page("/docs/", page("Docs", ["/docs/guide", "/archive/2019"]))
        .page("/docs/guide", page("Guide"))
        .page("/archive/2019", page("Archive"));

      await h.scrape({ url: site.url("/docs/"), scope: "hostname" });

      expect(await h.storedUrls()).toEqual(
        [site.url("/docs"), site.url("/docs/guide")].sort(),
      );
    });
  });
});
