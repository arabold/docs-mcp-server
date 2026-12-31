import { HttpResponse } from "msw";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mockSite } from "../../../test/mock-site";
import { loadConfig } from "../../utils/config";
import { logger } from "../../utils/logger";
import { FetchStatus } from "../fetcher/types";
import { PageOutcome, type ScraperOptions, type ScraperProgressEvent } from "../types";
import { GiteaScraperStrategy, parseGiteaUrl } from "./GiteaScraperStrategy";

// Building realistic request headers loads a large browser-fingerprint model on
// every fetcher construction, which only costs time here.
vi.mock("../fetcher/FingerprintGenerator", () => ({
  FingerprintGenerator: class {
    generateHeaders(): Record<string, string> {
      return {};
    }
  },
}));

const HOST = "git.example.org";
const ORIGIN = `https://${HOST}`;

const baseConfig = loadConfig();
const config = {
  ...baseConfig,
  scraper: {
    ...baseConfig.scraper,
    gitea: { hosts: [HOST], tokens: {} },
    // One attempt per request, so a request that fails fails the test at once.
    fetcher: { ...baseConfig.scraper.fetcher, maxRetries: 0 },
    security: {
      ...baseConfig.scraper.security,
      network: {
        ...baseConfig.scraper.security.network,
        // Listed hosts pass the access policy without a DNS lookup, so the
        // mock site below never depends on the machine's resolver.
        allowedHosts: [HOST],
      },
    },
  },
};

const REPO_URL = `${ORIGIN}/owner/repo`;
const API = "/api/v1/repos/owner/repo";
// An explicit token keeps the strategy from reading the environment.
const AUTH = { Authorization: "token test-token" };

const options = (overrides: Partial<ScraperOptions> = {}): ScraperOptions => ({
  url: REPO_URL,
  library: "test-lib",
  version: "",
  headers: AUTH,
  ...overrides,
});

/** The stored URL of a file, as the host's web UI shows it. */
const pageUrl = (path: string, ref = "main", kind = "branch") =>
  `${REPO_URL}/src/${kind}/${ref}/${path}`;

/** The commit the mock gives a branch or tag. Tree and raw requests carry it, never the ref name. */
const commitOf = (ref: string) => `commit-${ref.replaceAll("/", "_")}`;
const MAIN = commitOf("main");

/** The route of the recursive tree listing at a commit, page `page`. */
const treePath = (commit: string, page = 1) =>
  `${API}/git/trees/${encodeURIComponent(commit)}?recursive=1&page=${page}&per_page=1000`;

/** The raw file route of a file at a commit. */
const rawPath = (path: string, commit = MAIN) =>
  `${API}/raw/${path}?ref=${encodeURIComponent(commit)}`;

/** The tree SHA the mock gives the folder at `dir`. */
const shaOf = (dir: string) => `sha-${dir.replaceAll("/", "_")}`;

describe("parseGiteaUrl", () => {
  it("reads every accepted URL form", () => {
    const cases: Array<{ url: string; expected: ReturnType<typeof parseGiteaUrl> }> = [
      { url: REPO_URL, expected: { origin: ORIGIN, owner: "owner", repo: "repo" } },
      { url: `${REPO_URL}/`, expected: { origin: ORIGIN, owner: "owner", repo: "repo" } },
      {
        url: `${REPO_URL}.git`,
        expected: { origin: ORIGIN, owner: "owner", repo: "repo" },
      },
      {
        url: `${REPO_URL}/src/branch/main`,
        expected: {
          origin: ORIGIN,
          owner: "owner",
          repo: "repo",
          refKind: "branch",
          ref: "main",
          path: undefined,
        },
      },
      {
        url: `${REPO_URL}/src/branch/main/docs/guide`,
        expected: {
          origin: ORIGIN,
          owner: "owner",
          repo: "repo",
          refKind: "branch",
          ref: "main",
          path: "docs/guide",
        },
      },
      {
        url: `${REPO_URL}/src/tag/v1.2.0/docs/`,
        expected: {
          origin: ORIGIN,
          owner: "owner",
          repo: "repo",
          refKind: "tag",
          ref: "v1.2.0",
          path: "docs",
        },
      },
      {
        url: `${REPO_URL}/src/commit/abc1234/README.md`,
        expected: {
          origin: ORIGIN,
          owner: "owner",
          repo: "repo",
          refKind: "commit",
          ref: "abc1234",
          path: "README.md",
        },
      },
      {
        url: `https://${HOST}:3000/owner/repo/src/branch/main/a%20b.md`,
        expected: {
          origin: `${ORIGIN}:3000`,
          owner: "owner",
          repo: "repo",
          refKind: "branch",
          ref: "main",
          path: "a b.md",
        },
      },
    ];

    for (const { url, expected } of cases) {
      expect.soft(parseGiteaUrl(url), url).toEqual(expected);
    }
  });

  it("rejects URLs that are not a repository or one of its refs", () => {
    const cases = [
      `${ORIGIN}/owner`,
      `${REPO_URL}/wiki`,
      `${REPO_URL}/issues/3`,
      `${REPO_URL}/src/branch`,
      `${REPO_URL}/src/other/main`,
    ];

    for (const url of cases) {
      expect
        .soft(() => parseGiteaUrl(url), url)
        .toThrow(/Invalid Gitea|Unsupported Gitea/);
    }
  });

  it("rejects a URL that carries credentials without echoing them", () => {
    const url = `https://user:secret-value@${HOST}/owner/repo`;

    expect(() => parseGiteaUrl(url)).toThrow(/must not contain credentials/);
    expect(() => parseGiteaUrl(url)).not.toThrow(/secret-value/);
  });

  it("rejects a URL that carries a token in its query, which Gitea accepts there, without echoing it", () => {
    for (const query of ["token=secret-value", "access_token=secret-value"]) {
      const url = `${REPO_URL}?${query}`;

      expect
        .soft(() => parseGiteaUrl(url), query)
        .toThrow(/must not contain credentials/);
      expect.soft(() => parseGiteaUrl(url), query).not.toThrow(/secret-value/);
    }
  });
});

describe("GiteaScraperStrategy", () => {
  const site = mockSite(ORIGIN);
  const json = { type: "application/json" };

  /** Serves one page of the recursive tree listing at `commit`. */
  function serveTree(
    commit: string,
    entries: Array<{ path: string; type?: string; sha?: string }>,
    truncated = false,
    page = 1,
  ): void {
    site.page(
      treePath(commit, page),
      JSON.stringify({
        sha: commit,
        tree: entries.map((entry) => ({
          type: "blob",
          sha: `blob-${entry.path}`,
          ...entry,
        })),
        truncated,
        page,
      }),
      json,
    );
  }

  /**
   * Serves a repository holding `paths` at `commit`: the recursive listing,
   * folders included, and each file's raw content (its own path).
   */
  function serveRepo(paths: string[], commit = MAIN): void {
    const entries: Array<{ path: string; type?: string; sha?: string }> = [];
    const known = new Set<string>();
    for (const path of paths) {
      const segments = path.split("/");
      for (let depth = 1; depth < segments.length; depth++) {
        const dir = segments.slice(0, depth).join("/");
        if (!known.has(dir)) {
          known.add(dir);
          entries.push({ path: dir, type: "tree", sha: shaOf(dir) });
        }
      }
      entries.push({ path });
      site.page(rawPath(path, commit), `# ${path}\n\nThe text of ${path}.`, {
        type: "text/plain",
      });
    }
    serveTree(commit, entries);
  }

  /** Serves the repository info with `main` as default branch. */
  function serveInfo(body: unknown = { default_branch: "main" }): void {
    site.page(API, JSON.stringify(body), json);
  }

  /** Makes `ref` a branch (`branches/<ref>` answers 200 with its commit). */
  function serveBranch(ref: string): void {
    site.page(
      `${API}/branches/${encodeURIComponent(ref)}`,
      JSON.stringify({ name: ref, commit: { id: commitOf(ref) } }),
      json,
    );
  }

  /** Makes `ref` a tag: no such branch, and `tags/<ref>` answers 200 with its commit. */
  function serveTag(ref: string): void {
    site.notFound(`${API}/branches/${encodeURIComponent(ref)}`);
    site.page(
      `${API}/tags/${encodeURIComponent(ref)}`,
      JSON.stringify({ name: ref, commit: { sha: commitOf(ref) } }),
      json,
    );
  }

  /** Makes `sha` a commit, answering with the full SHA `full`. */
  function serveCommit(sha: string, full: string): void {
    site.page(`${API}/git/commits/${sha}`, JSON.stringify({ sha: full }), json);
  }

  // Every repository below has a branch `main`, the default branch of the info answer.
  beforeEach(() => {
    serveBranch("main");
  });

  /** Runs the discovery step for the scrape's root URL. */
  const discover = (overrides: Partial<ScraperOptions> = {}) => {
    const scrapeOptions = options(overrides);
    return new GiteaScraperStrategy(config).processItem(
      { url: scrapeOptions.url, depth: 0 },
      scrapeOptions,
    );
  };

  /** Runs a whole scrape and returns the progress events. */
  async function scrape(overrides: Partial<ScraperOptions> = {}) {
    const events: ScraperProgressEvent[] = [];
    await new GiteaScraperStrategy(config).scrape(options(overrides), async (event) => {
      events.push(event);
    });
    const stored = events.flatMap((event) => (event.result ? [event.result.url] : []));
    return { events, stored };
  }

  describe("which ref is indexed", () => {
    it("indexes the default branch when neither the URL nor the version names a ref", async () => {
      serveInfo();
      serveRepo(["README.md", "docs/guide.md"]);

      const result = await discover();

      expect(result.status).toBe(FetchStatus.SUCCESS);
      expect(result.isContainer).toBe(true);
      expect(result.links).toEqual([pageUrl("README.md"), pageUrl("docs/guide.md")]);
      // The default branch is read once, and its commit is what the tree is listed at.
      expect(site.requests.map((request) => request.path)).toEqual([
        API,
        `${API}/branches/main`,
        treePath(MAIN),
      ]);
    });

    it("falls back to main, with a warning, when the repository info has no default branch", async () => {
      serveInfo({});
      serveRepo(["README.md"]);

      const result = await discover();

      expect(result.links).toEqual([pageUrl("README.md")]);
      expect(site.wasRequested(treePath(MAIN))).toBe(true);
    });

    it("prefers the ref the URL names to the version", async () => {
      serveBranch("dev");
      serveRepo(["README.md"], commitOf("dev"));

      const result = await discover({
        url: `${REPO_URL}/src/branch/dev`,
        version: "1.0.0",
      });

      expect(result.links).toEqual([pageUrl("README.md", "dev")]);
      // The kind is known from the URL, so only the commit it points at is read.
      expect(site.requests.map((request) => request.path)).toEqual([
        `${API}/branches/dev`,
        treePath(commitOf("dev")),
      ]);
    });

    it("uses the version as the ref and stores a tag under /src/tag/", async () => {
      serveTag("v1.0.0");
      serveRepo(["README.md"], commitOf("v1.0.0"));

      const result = await discover({ version: "v1.0.0" });

      expect(result.links).toEqual([pageUrl("README.md", "v1.0.0", "tag")]);
      expect(site.requests.map((request) => request.path)).toEqual([
        `${API}/branches/v1.0.0`,
        `${API}/tags/v1.0.0`,
        treePath(commitOf("v1.0.0")),
      ]);
    });

    it("reads a commit URL's commit and stores its files under /src/commit/", async () => {
      const full = `abc1234${"0".repeat(33)}`;
      serveCommit("abc1234", full);
      serveRepo(["README.md"], full);

      const result = await discover({ url: `${REPO_URL}/src/commit/abc1234` });

      expect(result.links).toEqual([pageUrl("README.md", "abc1234", "commit")]);
      expect(site.wasRequested(treePath(full))).toBe(true);
    });

    it("treats a version that looks like a commit SHA and is no branch or tag as a commit", async () => {
      const full = `abc1234${"0".repeat(33)}`;
      site.notFound(`${API}/branches/abc1234`).notFound(`${API}/tags/abc1234`);
      serveCommit("abc1234", full);
      serveRepo(["README.md"], full);

      const result = await discover({ version: "abc1234" });

      expect(result.links).toEqual([pageUrl("README.md", "abc1234", "commit")]);
    });

    it("fails for a URL ref that does not exist, naming it", async () => {
      site.notFound(`${API}/branches/nope`);
      serveInfo();

      await expect(discover({ url: `${REPO_URL}/src/branch/nope` })).rejects.toThrow(
        /The branch "nope" named by the URL does not exist in "owner\/repo"/,
      );
    });

    it("reads a branch name with a slash once and keeps it out of the tree and raw paths", async () => {
      serveBranch("release/1.x");
      serveRepo(["docs/guide.md"], commitOf("release/1.x"));

      const { stored } = await scrape({ version: "release/1.x" });

      // The page URL keeps the ref as the host's web UI shows it.
      expect(stored).toEqual([pageUrl("docs/guide.md", "release/1.x")]);
      expect(site.requests.map((request) => request.path)).toEqual([
        `${API}/branches/release%2F1.x`,
        treePath("commit-release_1.x"),
        rawPath("docs/guide.md", "commit-release_1.x"),
      ]);
      for (const request of site.requests.slice(1)) {
        expect.soft(request.path, request.path).not.toContain("%2F");
      }
    });

    it("reads every file of a scrape at the commit the ref pointed at when it started", async () => {
      serveRepo(["README.md", "docs/guide.md"]);

      await scrape({ url: `${REPO_URL}/src/branch/main` });

      const raw = site.requests.filter((request) => request.path.includes("/raw/"));
      expect(raw.map((request) => request.path).sort()).toEqual([
        rawPath("README.md"),
        rawPath("docs/guide.md"),
      ]);
      expect(site.requestsTo(`${API}/branches/main`)).toHaveLength(1);
    });

    it("finds the tag v11.0.0 for the version 11.0.0 and stores the pages under the tag's name", async () => {
      site.notFound(`${API}/branches/11.0.0`).notFound(`${API}/tags/11.0.0`);
      serveTag("v11.0.0");
      serveRepo(["README.md"], commitOf("v11.0.0"));

      const result = await discover({ version: "11.0.0" });

      expect(result.links).toEqual([pageUrl("README.md", "v11.0.0", "tag")]);
      expect(site.requests.map((request) => request.path)).toEqual([
        `${API}/branches/11.0.0`,
        `${API}/tags/11.0.0`,
        `${API}/branches/v11.0.0`,
        `${API}/tags/v11.0.0`,
        treePath(commitOf("v11.0.0")),
      ]);
    });

    it("finds the tag 11.0.0 for the version v11.0.0", async () => {
      site.notFound(`${API}/branches/v11.0.0`).notFound(`${API}/tags/v11.0.0`);
      serveTag("11.0.0");
      serveRepo(["README.md"], commitOf("11.0.0"));

      const result = await discover({ version: "v11.0.0" });

      expect(result.links).toEqual([pageUrl("README.md", "11.0.0", "tag")]);
    });

    it("finds a branch whose name differs from the version by its leading v", async () => {
      site.notFound(`${API}/branches/2.x`).notFound(`${API}/tags/2.x`);
      serveBranch("v2.x");
      serveRepo(["README.md"], commitOf("v2.x"));

      const result = await discover({ version: "2.x" });

      expect(result.links).toEqual([pageUrl("README.md", "v2.x")]);
    });

    it("prefers the exact name, without asking for the other spelling", async () => {
      serveTag("1.0.0");
      serveRepo(["README.md"], commitOf("1.0.0"));

      const result = await discover({ version: "1.0.0" });

      expect(result.links).toEqual([pageUrl("README.md", "1.0.0", "tag")]);
      expect(site.requests.map((request) => request.path)).not.toContain(
        `${API}/tags/v1.0.0`,
      );
    });

    it("changes only the leading v, keeping the letter case of the rest", async () => {
      site.notFound(`${API}/branches/Rel-1.0`).notFound(`${API}/tags/Rel-1.0`);
      site.notFound(`${API}/branches/vRel-1.0`).notFound(`${API}/tags/vRel-1.0`);
      serveInfo();

      await expect(discover({ version: "Rel-1.0" })).rejects.toThrow(
        /Ref "Rel-1\.0" not found/,
      );
      expect(site.wasRequested(`${API}/tags/vRel-1.0`)).toBe(true);
    });

    it("refreshes a stored page of the tag's name under the other spelling of the version", async () => {
      site.notFound(`${API}/branches/11.0.0`).notFound(`${API}/tags/11.0.0`);
      serveTag("v11.0.0");
      serveRepo(["README.md"], commitOf("v11.0.0"));
      const url = pageUrl("README.md", "v11.0.0", "tag");

      const { events } = await scrape({
        version: "11.0.0",
        isRefresh: true,
        initialQueue: [{ url, depth: 1, pageId: 1, etag: '"v1"' }],
      });

      expect(events.map((event) => event.outcome)).not.toContain(PageOutcome.Absent);
      expect(site.requestsTo(rawPath("README.md", commitOf("v11.0.0")))).toHaveLength(1);
    });

    it("fails for a version that matches neither spelling, suggesting a src/tag URL", async () => {
      site.notFound(`${API}/branches/11.0.0`).notFound(`${API}/tags/11.0.0`);
      site.notFound(`${API}/branches/v11.0.0`).notFound(`${API}/tags/v11.0.0`);
      serveInfo();

      const error = await discover({ version: "11.0.0" }).catch(
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(
        /Ref "11\.0\.0" not found in "owner\/repo"/,
      );
      expect((error as Error).message).toContain('neither is "v11.0.0"');
      expect((error as Error).message).toContain(`${REPO_URL}/src/tag/<ref>`);
      expect(site.requests.some((request) => request.path.includes("/git/trees/"))).toBe(
        false,
      );
    });

    it("fails for a version that is not a ref, saying the version is used as the ref", async () => {
      site.notFound(`${API}/branches/nightly`).notFound(`${API}/tags/nightly`);
      site.notFound(`${API}/branches/vnightly`).notFound(`${API}/tags/vnightly`);
      serveInfo();

      const error = await discover({ version: "nightly" }).catch(
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(
        /Ref "nightly" not found in "owner\/repo"/,
      );
      expect((error as Error).message).toMatch(/version is used as the git ref/);
      expect((error as Error).message).toMatch(/src\/branch\/<ref>/);
      // Nothing is crawled for an unknown ref.
      expect(site.requests.some((request) => request.path.includes("/git/trees/"))).toBe(
        false,
      );
    });

    it("reports an unknown ref, not an inaccessible repository, for a version that looks like a commit SHA but is none", async () => {
      site
        .notFound(`${API}/branches/deadbeef`)
        .notFound(`${API}/tags/deadbeef`)
        .notFound(`${API}/git/commits/deadbeef`)
        .notFound(`${API}/branches/vdeadbeef`)
        .notFound(`${API}/tags/vdeadbeef`);
      serveInfo();

      await expect(discover({ version: "deadbeef" })).rejects.toThrow(
        /Ref "deadbeef" not found in "owner\/repo"/,
      );
    });

    it("reports an inaccessible repository, not an unknown ref, when the repository itself answers 404", async () => {
      site
        .notFound(`${API}/branches/nightly`)
        .notFound(`${API}/tags/nightly`)
        .notFound(`${API}/branches/vnightly`)
        .notFound(`${API}/tags/vnightly`)
        .notFound(API);

      await expect(discover({ version: "nightly" })).rejects.toThrow(
        /Repository "owner\/repo" not found or not accessible.*scraper\.gitea\.tokens/,
      );
    });
  });

  describe("tree listing", () => {
    beforeEach(() => {
      vi.mocked(logger.warn).mockClear();
    });

    it("lists the whole repository with one recursive request, prefixing no path", async () => {
      serveInfo();
      serveRepo(["README.md", "docs/guide.md", "docs/api/ref.md", "src/index.ts"]);

      const result = await discover();

      expect(result.links).toEqual([
        pageUrl("README.md"),
        pageUrl("docs/guide.md"),
        pageUrl("docs/api/ref.md"),
        pageUrl("src/index.ts"),
      ]);
      expect(site.requestsTo(treePath(MAIN))).toHaveLength(1);
      expect(
        site.requests.filter((request) => request.path.includes("/git/trees/")),
      ).toHaveLength(1);
    });

    it("takes one request for a repository of 22 folders, where a folder-by-folder walk took 23", async () => {
      const files = Array.from({ length: 22 }, (_, index) => `dir${index}/file.md`);
      serveInfo();
      serveRepo(["README.md", ...files]);

      const result = await discover();

      expect(result.links).toHaveLength(23);
      expect(
        site.requests.filter((request) => request.path.includes("/git/trees/")),
      ).toHaveLength(1);
    });

    it("follows the pages of a listing with more entries than one page, one request per page", async () => {
      serveInfo();
      serveTree(
        MAIN,
        [
          { path: "README.md" },
          { path: "docs", type: "tree", sha: shaOf("docs") },
          { path: "docs/guide.md" },
          { path: "logo.png" },
        ],
        true,
        1,
      );
      serveTree(
        MAIN,
        [
          { path: "docs/api", type: "tree", sha: shaOf("docs/api") },
          { path: "docs/api/ref.md" },
        ],
        true,
        2,
      );
      serveTree(MAIN, [{ path: "src/index.ts" }], false, 3);

      const result = await discover();

      expect(result.links).toEqual([
        pageUrl("README.md"),
        pageUrl("docs/guide.md"),
        pageUrl("docs/api/ref.md"),
        pageUrl("src/index.ts"),
      ]);
      expect(
        site.requests
          .filter((request) => request.path.includes("/git/trees/"))
          .map((request) => request.path),
      ).toEqual([treePath(MAIN, 1), treePath(MAIN, 2), treePath(MAIN, 3)]);
    });

    it("follows a server that caps the page below the size asked for, as long as it reports truncated", async () => {
      serveInfo();
      serveTree(MAIN, [{ path: "a.md" }, { path: "b.md" }], true, 1);
      serveTree(MAIN, [{ path: "c.md" }], false, 2);

      const result = await discover();

      expect(result.links).toEqual([pageUrl("a.md"), pageUrl("b.md"), pageUrl("c.md")]);
    });

    /** The warnings that say the repository tree may be incomplete. */
    const truncationWarnings = () =>
      vi
        .mocked(logger.warn)
        .mock.calls.map(String)
        .filter((message) => message.includes("Repository tree was truncated"));

    it("stops at an empty page, though truncated is still reported", async () => {
      serveInfo();
      serveTree(MAIN, [{ path: "a.md" }], true, 1);
      serveTree(MAIN, [], true, 2);

      const result = await discover();

      expect(result.links).toEqual([pageUrl("a.md")]);
      expect(truncationWarnings()).toHaveLength(1);
    });

    it("stops at a page that adds nothing, as a server that ignores the page answers", async () => {
      serveInfo();
      serveTree(MAIN, [{ path: "a.md" }], true, 1);
      serveTree(MAIN, [{ path: "a.md" }], true, 2);

      const result = await discover();

      expect(result.links).toEqual([pageUrl("a.md")]);
      expect(site.requestsTo(treePath(MAIN, 3))).toHaveLength(0);
      expect(truncationWarnings()).toHaveLength(1);
    });

    it("does not warn about truncation when the listing is complete", async () => {
      serveInfo();
      serveTree(MAIN, [{ path: "a.md" }], true, 1);
      serveTree(MAIN, [{ path: "b.md" }], false, 2);

      const result = await discover();

      expect(result.links).toEqual([pageUrl("a.md"), pageUrl("b.md")]);
      expect(truncationWarnings()).toHaveLength(0);
    });

    it("skips submodules and files the shared file filter does not accept", async () => {
      serveInfo();
      serveTree(MAIN, [
        { path: "README.md" },
        { path: "vendor", type: "commit", sha: "sub" },
        { path: "image.png" },
        { path: "archive.zip" },
        { path: "Dockerfile" },
      ]);

      const result = await discover();

      expect(result.links).toEqual([pageUrl("README.md"), pageUrl("Dockerfile")]);
    });

    it("narrows a folder start URL to the files below it, from the same listing", async () => {
      serveRepo([
        "docs/guide.md",
        "docs/api/ref.md",
        "docs-old/guide.md",
        "src/index.ts",
      ]);

      const result = await discover({ url: `${REPO_URL}/src/branch/main/docs` });

      expect(result.links).toEqual([
        pageUrl("docs/guide.md"),
        pageUrl("docs/api/ref.md"),
      ]);
      expect(
        site.requests.filter((request) => request.path.includes("/git/trees/")),
      ).toHaveLength(1);
    });

    it("narrows a folder start URL across the pages of a paged listing", async () => {
      serveTree(MAIN, [{ path: "docs", type: "tree" }, { path: "docs/a.md" }], true, 1);
      serveTree(MAIN, [{ path: "docs/b.md" }, { path: "src/index.ts" }], false, 2);

      const result = await discover({ url: `${REPO_URL}/src/branch/main/docs/` });

      expect(result.links).toEqual([pageUrl("docs/a.md"), pageUrl("docs/b.md")]);
      expect(site.requestsTo(treePath(MAIN, 2))).toHaveLength(1);
    });

    it("fails for a start path that is not in the tree", async () => {
      serveRepo(["docs/guide.md"]);

      await expect(
        discover({ url: `${REPO_URL}/src/branch/main/missing` }),
      ).rejects.toThrow(/Path "missing" not found in "owner\/repo"/);
      // A folder name that only starts like the path is not the path.
      await expect(discover({ url: `${REPO_URL}/src/branch/main/doc` })).rejects.toThrow(
        /Path "doc" not found in "owner\/repo"/,
      );
    });
  });

  describe("include and exclude patterns", () => {
    it("judge repository paths, so docs/** keeps docs/guide.md", async () => {
      serveRepo(["README.md", "docs/guide.md", "docs/guide.test.md", "src/index.ts"]);

      const { stored } = await scrape({
        url: `${REPO_URL}/src/branch/main`,
        includePatterns: ["docs/**"],
        excludePatterns: ["**/*.test.*"],
      });

      expect(stored).toEqual([pageUrl("docs/guide.md")]);
    });

    it("measure match-anywhere excludes from the folder a start URL names", async () => {
      serveRepo(["test/fixtures.md", "test/archive/old.md", "docs/guide.md"]);

      const { stored } = await scrape({ url: `${REPO_URL}/src/branch/main/test` });

      expect(stored).toEqual([pageUrl("test/fixtures.md")]);
    });
  });

  describe("a file start URL", () => {
    it("indexes that file only", async () => {
      serveRepo(["docs/guide.md", "docs/other.md"]);

      const { stored, events } = await scrape({
        url: pageUrl("docs/guide.md"),
      });

      expect(stored).toEqual([pageUrl("docs/guide.md")]);
      expect(events).toHaveLength(1);
      expect(site.wasRequested(rawPath("docs/other.md"))).toBe(false);
    });

    it("is refreshed with the file's stored ETag", async () => {
      serveRepo(["docs/guide.md"]);
      site.page(rawPath("docs/guide.md"), "# Guide", {
        type: "text/plain",
        etag: '"v1"',
      });
      const url = pageUrl("docs/guide.md");

      const { events } = await scrape({
        url,
        isRefresh: true,
        initialQueue: [{ url, depth: 0, pageId: 1, etag: '"v1"' }],
      });

      expect(site.requestsTo(rawPath("docs/guide.md")).map((r) => r.ifNoneMatch)).toEqual(
        ['"v1"'],
      );
      expect(events.map((event) => event.outcome)).toEqual([PageOutcome.Unchanged]);
    });
  });

  describe("errors", () => {
    it("points at scraper.gitea.tokens when the repository info or its tree is not found", async () => {
      const cases: Array<{ label: string; serve: () => void }> = [
        { label: "repository info", serve: () => site.notFound(API) },
        {
          label: "tree",
          serve: () => {
            serveInfo();
            serveBranch("main");
            site.notFound(treePath(MAIN));
          },
        },
      ];

      for (const { label, serve } of cases) {
        site.reset();
        serve();
        await expect
          .soft(discover(), label)
          .rejects.toThrow(
            /Repository "owner\/repo" not found or not accessible.*scraper\.gitea\.tokens/,
          );
      }
    });

    it("explains an authentication or access failure of the API", async () => {
      const cases: Array<{ label: string; response: () => Response; message: RegExp }> = [
        {
          label: "401",
          response: () => new HttpResponse(null, { status: 401 }),
          message: /Gitea authentication failed.*invalid or expired/,
        },
        {
          // The fetcher raises a challenge error, not a status error, for a 403
          // with challenge markers. It still carries the status.
          label: "403 with a Cloudflare challenge",
          response: () =>
            new HttpResponse("Just a moment...", {
              status: 403,
              headers: { "cf-mitigated": "challenge" },
            }),
          message: /Gitea access denied/,
        },
        {
          label: "403",
          response: () => new HttpResponse(null, { status: 403 }),
          message: /Gitea access denied.*permissions/,
        },
      ];

      for (const { label, response, message } of cases) {
        site.reset();
        site.respond(API, response);
        await expect.soft(discover(), label).rejects.toThrow(message);
      }
    });

    it("explains a 401 on a file's raw content", async () => {
      serveInfo();
      serveTree(MAIN, [{ path: "README.md" }]);
      site.respond(rawPath("README.md"), () => new HttpResponse(null, { status: 401 }));

      await expect(
        new GiteaScraperStrategy(config).scrape(options(), vi.fn()),
      ).rejects.toThrow(/Gitea authentication failed/);
    });

    it("raises a ScraperError, not a SyntaxError, for a response that is not JSON", async () => {
      const cases: Array<{ label: string; serve: () => void }> = [
        {
          label: "repository info",
          serve: () => site.page(API, "<html>sign in</html>", json),
        },
        {
          label: "tree",
          serve: () => {
            serveInfo();
            serveBranch("main");
            site.page(treePath(MAIN), "not valid json {{{", json);
          },
        },
      ];

      for (const { label, serve } of cases) {
        site.reset();
        serve();
        const error = await discover().catch((caught: unknown) => caught);
        expect.soft(error, label).toBeInstanceOf(Error);
        expect.soft((error as Error).name, label).toBe("ScraperError");
        expect
          .soft((error as Error).message, label)
          .toMatch(/Failed to parse Gitea API response for "owner\/repo"/);
      }
    });

    it("rejects an unlisted host before any request, so no token can reach it", async () => {
      const strategy = new GiteaScraperStrategy(config);

      await expect(
        strategy.scrape(
          options({ url: "https://other.example.org/owner/repo" }),
          vi.fn(),
        ),
      ).rejects.toThrow(/not listed in scraper\.gitea\.hosts/);
      expect(site.requests).toEqual([]);
    });

    it("rejects every host when none is listed", async () => {
      const strategy = new GiteaScraperStrategy(loadConfig());

      await expect(strategy.scrape(options(), vi.fn())).rejects.toThrow(
        /not listed in scraper\.gitea\.hosts/,
      );
    });
  });

  it("sends the Authorization header with every API and raw request, and never logs it", async () => {
    serveInfo();
    serveRepo(["README.md"]);

    await scrape();

    expect(site.requests.length).toBeGreaterThan(2);
    for (const request of site.requests) {
      expect
        .soft(request.headers.get("authorization"), request.path)
        .toBe("token test-token");
    }
    const logged = [logger.debug, logger.info, logger.warn, logger.error]
      .flatMap((log) => vi.mocked(log).mock.calls)
      .flat()
      .map(String)
      .join("\n");
    expect(logged).not.toContain("test-token");
  });

  describe("a token for each host", () => {
    const OTHER = "other.example.org";
    const OTHER_ORIGIN = `https://${OTHER}`;
    const otherSite = mockSite(OTHER_ORIGIN);
    const cdn = mockSite("https://cdn.example.org");
    const perHost = (tokens: Record<string, string>, otherHosts: string[] = []) => ({
      ...config,
      scraper: {
        ...config.scraper,
        gitea: { hosts: [HOST, OTHER], tokens },
        security: {
          ...config.scraper.security,
          network: {
            ...config.scraper.security.network,
            allowedHosts: [HOST, OTHER, ...otherHosts],
          },
        },
      },
    });

    /** Serves the info, branch and root tree of a repository with one file on `target`. */
    function serveMinimal(target: ReturnType<typeof mockSite>): void {
      target.page(API, JSON.stringify({ default_branch: "main" }), json);
      target.page(
        `${API}/branches/main`,
        JSON.stringify({ name: "main", commit: { id: MAIN } }),
        json,
      );
      target.page(
        treePath(MAIN),
        JSON.stringify({ tree: [{ path: "README.md", type: "blob", sha: "b" }] }),
        json,
      );
    }

    /** Discovers `url` without an explicit header, so only a configured token applies. */
    const discoverAt = (strategyConfig: typeof config, url: string) =>
      new GiteaScraperStrategy(strategyConfig).processItem(
        { url, depth: 0 },
        options({ url, headers: {} }),
      );

    /** The Authorization header of every request a site saw. */
    const authorizations = (target: ReturnType<typeof mockSite>) =>
      target.requests.map((request) => request.headers.get("authorization"));

    beforeEach(() => {
      vi.stubEnv("GITEA_TEST_TOKEN", "host-secret");
      vi.stubEnv("GITEA_TOKEN", "implicit-secret");
      vi.stubEnv("FORGEJO_TOKEN", "implicit-secret");
      serveMinimal(site);
      serveMinimal(otherSite);
    });

    it("sends a host's token to that host only, and reads the other listed host anonymously", async () => {
      const strategyConfig = perHost({ [HOST]: "GITEA_TEST_TOKEN" });

      const first = await discoverAt(strategyConfig, REPO_URL);
      const second = await discoverAt(strategyConfig, `${OTHER_ORIGIN}/owner/repo`);

      expect(first.links).toEqual([`${REPO_URL}/src/branch/main/README.md`]);
      expect(second.links).toEqual([
        `${OTHER_ORIGIN}/owner/repo/src/branch/main/README.md`,
      ]);
      expect(authorizations(site)).toEqual(Array(3).fill("token host-secret"));
      expect(authorizations(otherSite)).toEqual([null, null, null]);
    });

    it("gives each host the token its own variable holds", async () => {
      vi.stubEnv("GITEA_OTHER_TOKEN", "other-secret");
      const strategyConfig = perHost({
        [HOST]: "GITEA_TEST_TOKEN",
        [OTHER]: "GITEA_OTHER_TOKEN",
      });

      await discoverAt(strategyConfig, REPO_URL);
      await discoverAt(strategyConfig, `${OTHER_ORIGIN}/owner/repo`);

      expect(authorizations(site)).toEqual(Array(3).fill("token host-secret"));
      expect(authorizations(otherSite)).toEqual(Array(3).fill("token other-secret"));
    });

    it("does not read GITEA_TOKEN or FORGEJO_TOKEN unless a host names them", async () => {
      await discoverAt(perHost({}), REPO_URL);

      expect(authorizations(site)).toEqual([null, null, null]);
    });

    it("scrapes anonymously, with one warning for the host, when the named variable is unset", async () => {
      vi.stubEnv("GITEA_TEST_TOKEN", undefined);

      const result = await discoverAt(perHost({ [HOST]: "GITEA_TEST_TOKEN" }), REPO_URL);

      expect(result.links).toEqual([`${REPO_URL}/src/branch/main/README.md`]);
      expect(authorizations(site)).toEqual([null, null, null]);
      const warnings = vi
        .mocked(logger.warn)
        .mock.calls.map(String)
        .filter((message) => message.includes("is not set"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(HOST);
      expect(warnings[0]).not.toContain("GITEA_TEST_TOKEN");
    });

    it("sends no token to another origin a file redirects to", async () => {
      site.redirect(rawPath("README.md"), "https://cdn.example.org/blob/readme");
      cdn.page("/blob/readme", "# Readme", { type: "text/plain" });
      const strategyConfig = perHost({ [HOST]: "GITEA_TEST_TOKEN" }, ["cdn.example.org"]);

      await new GiteaScraperStrategy(strategyConfig).processItem(
        { url: pageUrl("README.md"), depth: 1 },
        options({ headers: {} }),
      );

      expect(site.requestsTo(rawPath("README.md"))[0].headers.get("authorization")).toBe(
        "token host-secret",
      );
      expect(cdn.requests).toHaveLength(1);
      expect(cdn.requests[0].headers.get("authorization")).toBeNull();
    });
  });

  describe("over plain http:", () => {
    const HTTP_ORIGIN = `http://${HOST}`;
    const httpSite = mockSite(HTTP_ORIGIN);

    it("never sends the host's token, and scrapes without it", async () => {
      vi.stubEnv("GITEA_TOKEN", "env-token");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      httpSite.page(API, JSON.stringify({ default_branch: "main" }), json);
      httpSite.page(
        `${API}/branches/main`,
        JSON.stringify({ name: "main", commit: { id: MAIN } }),
        json,
      );
      httpSite.page(
        treePath(MAIN),
        JSON.stringify({ tree: [{ path: "README.md", type: "blob", sha: "b" }] }),
        json,
      );

      const withToken = {
        ...config,
        scraper: {
          ...config.scraper,
          gitea: { hosts: [HOST], tokens: { [HOST]: "GITEA_TOKEN" } },
        },
      };
      const result = await new GiteaScraperStrategy(withToken).processItem(
        { url: `${HTTP_ORIGIN}/owner/repo`, depth: 0 },
        options({ url: `${HTTP_ORIGIN}/owner/repo`, headers: {} }),
      );

      expect(result.links).toEqual([
        `${HTTP_ORIGIN}/owner/repo/src/branch/main/README.md`,
      ]);
      expect(httpSite.requests).toHaveLength(3);
      for (const request of httpSite.requests) {
        expect.soft(request.headers.get("authorization"), request.path).toBeNull();
      }
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Not sending GITEA_TOKEN to http://git.example.org"),
      );
      const logged = [logger.debug, logger.info, logger.warn, logger.error]
        .flatMap((log) => vi.mocked(log).mock.calls)
        .flat()
        .map(String)
        .join("\n");
      expect(logged).not.toContain("env-token");
    });

    it("still sends an explicit Authorization header, the operator's own choice", async () => {
      httpSite.page(API, JSON.stringify({ default_branch: "main" }), json);
      httpSite.page(
        `${API}/branches/main`,
        JSON.stringify({ name: "main", commit: { id: MAIN } }),
        json,
      );
      httpSite.page(treePath(MAIN), JSON.stringify({ tree: [] }), json);

      await new GiteaScraperStrategy(config).processItem(
        { url: `${HTTP_ORIGIN}/owner/repo`, depth: 0 },
        options({ url: `${HTTP_ORIGIN}/owner/repo` }),
      );

      for (const request of httpSite.requests) {
        expect
          .soft(request.headers.get("authorization"), request.path)
          .toBe("token test-token");
      }
    });
  });

  it("reports a stored URL that is not a file of the repository as gone", async () => {
    serveInfo();
    serveRepo(["README.md"]);
    const strategy = new GiteaScraperStrategy(config);

    const result = await strategy.processItem(
      { url: `${REPO_URL}/src/branch/other/README.md`, depth: 1, pageId: 4 },
      options(),
    );

    expect(result).toEqual({
      url: `${REPO_URL}/src/branch/other/README.md`,
      links: [],
      status: FetchStatus.NOT_FOUND,
    });
  });
});
