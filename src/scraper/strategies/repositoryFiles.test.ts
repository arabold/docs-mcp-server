import { describe, expect, it } from "vitest";
import { isIndexableRepositoryFile } from "./repositoryFiles";

describe("isIndexableRepositoryFile", () => {
  it("accepts files with a known text extension, whatever the folder or letter case", () => {
    for (const path of [
      "README.md",
      "src/index.ts",
      "docs/deep/guide.MD",
      "a/b/c.json",
    ]) {
      expect.soft(isIndexableRepositoryFile(path), path).toBe(true);
    }
  });

  it("accepts the document extensions the pipelines convert", () => {
    for (const path of ["manual.pdf", "docs/report.docx", "Slides.PDF"]) {
      expect.soft(isIndexableRepositoryFile(path), path).toBe(true);
    }
  });

  it("accepts compound names such as env, config and lock files", () => {
    for (const path of [
      ".env",
      ".env.local",
      "vite.config.ts",
      "webpack.config.cjs",
      "yarn.lock",
      "Cargo.lock",
      "poetry.lock",
    ]) {
      expect.soft(isIndexableRepositoryFile(path), path).toBe(true);
    }
  });

  it("accepts well-known file names, with and without an extension", () => {
    for (const path of [
      "README",
      "LICENSE",
      "LICENSE.txt",
      "docs/Dockerfile",
      "Makefile",
    ]) {
      expect.soft(isIndexableRepositoryFile(path), path).toBe(true);
    }
  });

  it("rejects binaries and files with no known type", () => {
    for (const path of [
      "logo.png",
      "archive.zip",
      "bin/tool.exe",
      "photo.jpg",
      "fonts/font.woff2",
      "data.bin",
      "noextension",
    ]) {
      expect.soft(isIndexableRepositoryFile(path), path).toBe(false);
    }
  });
});
