/**
 * End-to-end tests for `respectGitignore` on a local directory crawl.
 *
 * The files are real, in a temporary directory, and every scrape and refresh
 * runs through the pipeline into the store, so the tests check what ends up
 * indexed. The pattern syntax itself is checked against `git` in
 * `src/scraper/utils/gitignore.test.ts`.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../src/utils/logger";
import { usePipelineHarness } from "./pipeline-harness";

const FIXTURE_ARCHIVE = path.join(import.meta.dirname, "fixtures", "archive.zip");

describe("Local .gitignore filtering E2E", () => {
  const h = usePipelineHarness({ library: "gitignore-lib", version: "1.0.0" });
  let root: string;

  beforeEach(async () => {
    // Resolved, because on macOS the temp directory sits behind a symlink and
    // the file access policy compares resolved paths.
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gitignore-e2e-")));
    h.config.scraper.security.fileAccess.allowedRoots = [root];
    h.config.scraper.security.fileAccess.followSymlinks = true;
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function write(relativePath: string, content = "# Doc\n"): Promise<void> {
    const filePath = path.join(root, relativePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content);
  }

  async function symlinkDirectory(target: string, link: string): Promise<string> {
    const linkPath = path.join(root, link);
    await fs.symlink(
      path.join(root, target),
      linkPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    return linkPath;
  }

  function fileUrl(...segments: string[]): string {
    return pathToFileURL(path.join(root, ...segments)).href;
  }

  function scrape(request: { respectGitignore?: boolean; url?: string } = {}) {
    return h.scrape({ url: fileUrl(), ...request });
  }

  it("indexes ignored files when the option is off", async () => {
    await write(".gitignore", "ignored.md\n");
    await write("ignored.md");

    await scrape();

    expect(await h.storedUrls()).toEqual([fileUrl("ignored.md")]);
  });

  it("applies root and nested rules when the option is on", async () => {
    await write(".gitignore", "ignored.md\nbuild/\n*.generated.md\nnested/reincluded/\n");
    await write(path.join("nested", ".gitignore"), "!keep.generated.md\n!reincluded/\n");
    for (const file of [
      "keep.md",
      "ignored.md",
      "build/secret.md",
      "nested/drop.generated.md",
      "nested/keep.generated.md",
      "nested/reincluded/keep.md",
    ]) {
      await write(file);
    }

    await scrape({ respectGitignore: true });

    expect(await h.storedUrls()).toEqual(
      [
        fileUrl("keep.md"),
        fileUrl("nested", "keep.generated.md"),
        fileUrl("nested", "reincluded", "keep.md"),
      ].sort(),
    );
  });

  it("never indexes repository metadata, even with hidden files on", async () => {
    h.config.scraper.security.fileAccess.includeHidden = true;
    await write(".gitignore", "!.git\n");
    await write("keep.md");
    await write(path.join(".git", "config.md"));
    await write(path.join(".git", "objects", "info", "packs.md"));

    await scrape({ respectGitignore: true });

    expect(await h.storedUrls()).toEqual([fileUrl("keep.md")]);
  });

  it("warns that rules above the indexed folder are not applied", async () => {
    await fs.mkdir(path.join(root, ".git"));
    await write(path.join("docs", "keep.md"));
    vi.mocked(logger.warn).mockClear();

    await scrape({ url: fileUrl("docs"), respectGitignore: true });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(`is inside the Git repository at ${root}.`),
    );
  });

  // Git records a symlink as a blob, so a directory-only rule never matches one.
  it("keeps a symlink that only a directory-only rule names", async () => {
    await write(".gitignore", "notes.md/\n");
    await write("target.md");
    await fs.symlink(path.join(root, "target.md"), path.join(root, "notes.md"), "file");

    await scrape({ respectGitignore: true });

    expect(await h.storedUrls()).toContain(fileUrl("notes.md"));
  });

  it("prunes the contents of a symlinked directory a directory-only rule names", async () => {
    await write(".gitignore", "linkdir/\n");
    await write(path.join(".target", "inner.md"));
    const linkPath = await symlinkDirectory(".target", "linkdir");
    const readdirSpy = vi.spyOn(fs, "readdir");

    try {
      await scrape({ respectGitignore: true });

      // Git lists the link and never descends; the crawler descends and
      // indexes nothing, so only the read tells the two apart.
      expect(readdirSpy).toHaveBeenCalledWith(linkPath);
      expect(await h.storedUrls()).toEqual([]);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it("judges archive members by the archive file alone", async () => {
    // Git never looks inside the archive, and a directory-only rule never
    // matches a file.
    await write(".gitignore", "*.html\narchive.zip/\n");
    await fs.copyFile(FIXTURE_ARCHIVE, path.join(root, "archive.zip"));

    await scrape({ respectGitignore: true });

    expect(await h.storedUrls()).toContain(fileUrl("archive.zip", "html.html"));
  });

  describe("on refresh", () => {
    it("keeps ignored files for a library stored without the option", async () => {
      // Libraries indexed before the option existed have no stored value.
      await write(".gitignore", "ignored.md\n");
      await write("ignored.md");
      await scrape();

      await h.refresh();

      expect(await h.storedUrls()).toEqual([fileUrl("ignored.md")]);
    });

    it("removes a file that has since become ignored", async () => {
      await write("keep.md");
      await write("secret.md");
      await scrape({ respectGitignore: true });
      expect(await h.storedUrls()).toEqual([fileUrl("keep.md"), fileUrl("secret.md")]);

      await write(".gitignore", "secret.md\n");
      await h.refresh();

      expect(await h.storedUrls()).toEqual([fileUrl("keep.md")]);
    });

    it("removes pages under a symlink a path rule now names, without resolving it", async () => {
      await write(path.join(".target", "secret.md"));
      const linkPath = await symlinkDirectory(".target", "linked");
      await scrape({ respectGitignore: true });
      expect(await h.storedUrls()).toEqual([fileUrl("linked", "secret.md")]);

      await write(".gitignore", "linked\n");
      const statSpy = vi.spyOn(fs, "stat");
      try {
        await h.refresh();

        expect(statSpy).not.toHaveBeenCalledWith(linkPath);
        expect(await h.storedUrls()).toEqual([]);
      } finally {
        statSpy.mockRestore();
      }
    });

    it("keeps a page whose entry cannot be looked at", async () => {
      await write(".gitignore", "ignored.md\n");
      await write("keep.md");
      await scrape({ respectGitignore: true });

      const keepPath = path.join(root, "keep.md");
      const realLstat = fs.lstat.bind(fs);
      const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (
        target: Parameters<typeof fs.lstat>[0],
      ) => {
        if (String(target) === keepPath) {
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        }
        return realLstat(target);
      }) as typeof fs.lstat);
      try {
        await h.refresh();
      } finally {
        lstatSpy.mockRestore();
      }

      expect(await h.storedUrls()).toEqual([fileUrl("keep.md")]);
    });

    it("removes the members of an archive that has since become ignored", async () => {
      await write("keep.md");
      await fs.copyFile(FIXTURE_ARCHIVE, path.join(root, "archive.zip"));
      await scrape({ respectGitignore: true });
      expect(await h.storedUrls()).toContain(fileUrl("archive.zip", "html.html"));

      await write(".gitignore", "archive.zip\n");
      await h.refresh();

      expect(await h.storedUrls()).toEqual([fileUrl("keep.md")]);
    });
  });
});
