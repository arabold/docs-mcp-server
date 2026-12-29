/**
 * End-to-end tests for refreshing a version indexed from a local directory.
 *
 * A `file://` refresh decides what changed from each file's modification time,
 * which its stored validator is derived from: a file whose mtime moved is read
 * again, an untouched file is skipped, and a missing file is deleted. The files
 * are real, in a temporary directory, and modification times are set explicitly
 * so no test waits for the clock to move.
 */

import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZipArchive } from "archiver";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PipelineJobStatus } from "../src/pipeline/types";
import { PageOutcome } from "../src/scraper/types";
import { usePipelineHarness } from "./pipeline-harness";

const INDEXED_AT = new Date("2024-01-01T00:00:00Z");
const EDITED_AT = new Date("2024-06-01T00:00:00Z");

describe("Local file refresh E2E", () => {
  const h = usePipelineHarness({ library: "file-lib", version: "1.0.0" });
  let root: string;

  beforeEach(async () => {
    // Resolved, because on macOS the temp directory sits behind a symlink and
    // the file access policy does not follow symlinks by default.
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "docs-mcp-refresh-")),
    );
    h.config.scraper.security.fileAccess.allowedRoots = [root];
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  /** Writes a file into the directory with a fixed modification time. */
  async function writeDoc(name: string, content: string, mtime = INDEXED_AT) {
    const file = path.join(root, name);
    await fs.writeFile(file, content);
    await fs.utimes(file, mtime, mtime);
  }

  const fileUrl = (name: string) => `file://${root}/${name}`;

  /** Writes a ZIP archive into the directory with the given members. */
  async function writeZip(name: string, members: Record<string, string>) {
    const output = createWriteStream(path.join(root, name));
    const archive = new ZipArchive();
    await new Promise<void>((resolve, reject) => {
      output.on("close", resolve);
      archive.on("error", reject);
      archive.pipe(output);
      for (const [member, content] of Object.entries(members)) {
        archive.append(content, { name: member });
      }
      archive.finalize();
    });
  }

  it("picks up new, modified and deleted files", async () => {
    await writeDoc("index.md", "# Home\n\nWelcome to the docs");
    await writeDoc("guide.md", "# Guide\n\nOriginal guide content");
    await writeDoc("api.md", "# API\n\nAPI documentation");
    await h.scrape({ url: `file://${root}` });
    expect(await h.storedUrls()).toEqual(
      [fileUrl("api.md"), fileUrl("guide.md"), fileUrl("index.md")].sort(),
    );

    await fs.rm(path.join(root, "api.md"));
    await writeDoc(
      "guide.md",
      "# Guide\n\nUpdated guide content with new information",
      EDITED_AT,
    );
    await writeDoc("tutorial.md", "# Tutorial\n\nStep-by-step tutorial");
    const refresh = await h.refresh();

    expect(refresh.status).toBe(PipelineJobStatus.COMPLETED);
    expect(await h.storedUrls()).toEqual(
      [fileUrl("guide.md"), fileUrl("index.md"), fileUrl("tutorial.md")].sort(),
    );
    expect(h.outcomeOf(fileUrl("index.md"))).toBe(PageOutcome.Unchanged);
    expect(await h.contentOf(fileUrl("guide.md"))).toContain("Updated guide content");
    expect(await h.contentOf(fileUrl("tutorial.md"))).toContain("Step-by-step tutorial");
    const deleted = await h.search("API documentation");
    expect(deleted.map((r) => r.url)).not.toContain(fileUrl("api.md"));
  });

  it("finds a new file after a completed scrape stored no pages", async () => {
    await writeDoc("skip.md", "# Excluded");
    const scrape = await h.scrape({
      url: `file://${root}`,
      excludePatterns: ["**/skip.md"],
    });
    expect(scrape.status).toBe(PipelineJobStatus.COMPLETED);
    expect(await h.storedUrls()).toEqual([]);

    await writeDoc("guide.md", "# Guide\n\nNew instructions");
    const refresh = await h.refresh();

    expect(refresh.status).toBe(PipelineJobStatus.COMPLETED);
    expect(await h.storedUrls()).toEqual([fileUrl("guide.md")]);
  });

  it("leaves unchanged files alone", async () => {
    await writeDoc("doc1.md", "# Document 1\n\nStable content");
    await writeDoc("doc2.md", "# Document 2\n\nStable content");
    await h.scrape({ url: `file://${root}` });

    const refresh = await h.refresh();

    expect(refresh.status).toBe(PipelineJobStatus.COMPLETED);
    expect(h.outcomeOf(fileUrl("doc1.md"))).toBe(PageOutcome.Unchanged);
    expect(h.outcomeOf(fileUrl("doc2.md"))).toBe(PageOutcome.Unchanged);
    expect(await h.storedUrls()).toEqual([fileUrl("doc1.md"), fileUrl("doc2.md")]);
    expect(await h.contentOf(fileUrl("doc1.md"))).toContain("Stable content");
  });

  it("leaves out hidden files, symlinks and hidden archive entries by default", async () => {
    await fs.mkdir(path.join(root, ".notes"));
    await writeDoc("index.md", "# Home\n\nWelcome to the docs");
    await writeDoc(".draft.md", "# Draft\n\nHidden draft");
    await writeDoc(".notes/todo.md", "# Todo\n\nInside a hidden folder");
    await fs.symlink(path.join(root, "index.md"), path.join(root, "alias.md"));
    await writeZip("bundle.zip", {
      "guide.md": "# Guide\n\nIn the archive",
      ".secret.md": "# Secret\n\nHidden in the archive",
      ".config/notes.md": "# Notes\n\nIn a hidden archive folder",
    });

    const job = await h.scrape({ url: `file://${root}` });

    expect(job.status, job.errorMessage ?? undefined).toBe(PipelineJobStatus.COMPLETED);
    expect(await h.storedUrls()).toEqual([fileUrl("bundle.zip/guide.md"), fileUrl("index.md")]);
  });

  it("enters folders and archives that include patterns do not name", async () => {
    await fs.mkdir(path.join(root, "sub"));
    await writeDoc("top.md", "# Top\n\nAt the root");
    await writeDoc("sub/deep.md", "# Deep\n\nIn a folder");
    await writeZip("bundle.zip", { "packed.md": "# Packed\n\nIn an archive" });

    // Include patterns name files; a folder or archive is entered regardless.
    await h.scrape({ url: `file://${root}`, includePatterns: ["**/*.md"] });
    const stored = [fileUrl("bundle.zip/packed.md"), fileUrl("sub/deep.md"), fileUrl("top.md")];
    expect(await h.storedUrls()).toEqual(stored);

    const refresh = await h.refresh();

    expect(refresh.status).toBe(PipelineJobStatus.COMPLETED);
    expect(await h.storedUrls()).toEqual(stored);
  });

  it("deletes files inside a folder that a new exclude pattern names", async () => {
    await fs.mkdir(path.join(root, "private"));
    await writeDoc("index.md", "# Home\n\nWelcome to the docs");
    await writeDoc("private/guide.md", "# Guide\n\nPrivate notes");
    await h.scrape({ url: `file://${root}` });
    expect(await h.storedUrls()).toEqual([fileUrl("index.md"), fileUrl("private/guide.md")]);

    // The pattern names the folder, not the file: a crawl never enters it.
    await h.updateStoredOptions({ excludePatterns: ["**/private"] });
    const refresh = await h.refresh();

    expect(refresh.status).toBe(PipelineJobStatus.COMPLETED);
    expect(h.outcomeOf(fileUrl("private/guide.md"))).toBe(PageOutcome.Excluded);
    expect(await h.storedUrls()).toEqual([fileUrl("index.md")]);
  });

  it("deletes hidden files once hidden files are no longer included", async () => {
    await fs.mkdir(path.join(root, ".notes"));
    await writeDoc("index.md", "# Home\n\nWelcome to the docs");
    await writeDoc(".draft.md", "# Draft\n\nHidden draft");
    await writeDoc(".notes/todo.md", "# Todo\n\nInside a hidden folder");
    h.config.scraper.security.fileAccess.includeHidden = true;
    await h.scrape({ url: `file://${root}` });
    expect(await h.storedUrls()).toEqual(
      [fileUrl(".draft.md"), fileUrl(".notes/todo.md"), fileUrl("index.md")].sort(),
    );

    h.config.scraper.security.fileAccess.includeHidden = false;
    const refresh = await h.refresh();

    expect(refresh.status).toBe(PipelineJobStatus.COMPLETED);
    expect(h.outcomeOf(fileUrl(".draft.md"))).toBe(PageOutcome.Excluded);
    expect(h.outcomeOf(fileUrl(".notes/todo.md"))).toBe(PageOutcome.Excluded);
    expect(await h.storedUrls()).toEqual([fileUrl("index.md")]);
  });

  it("deletes files reached through a symlink once symlinks are no longer followed", async () => {
    await fs.mkdir(path.join(root, "real"));
    await writeDoc("real/guide.md", "# Guide\n\nThe real file");
    await fs.symlink(path.join(root, "real"), path.join(root, "linked"));
    await fs.symlink(path.join(root, "real", "guide.md"), path.join(root, "alias.md"));
    h.config.scraper.security.fileAccess.followSymlinks = true;
    await h.scrape({ url: `file://${root}` });
    expect(await h.storedUrls()).toEqual(
      [fileUrl("alias.md"), fileUrl("linked/guide.md"), fileUrl("real/guide.md")].sort(),
    );

    h.config.scraper.security.fileAccess.followSymlinks = false;
    const refresh = await h.refresh();

    expect(refresh.status).toBe(PipelineJobStatus.COMPLETED);
    expect(h.outcomeOf(fileUrl("alias.md"))).toBe(PageOutcome.Excluded);
    expect(h.outcomeOf(fileUrl("linked/guide.md"))).toBe(PageOutcome.Excluded);
    expect(await h.storedUrls()).toEqual([fileUrl("real/guide.md")]);
  });
});
