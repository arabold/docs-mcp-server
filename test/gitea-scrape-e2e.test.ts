/**
 * End-to-end tests for scraping Gitea and Forgejo repositories on mock sites.
 *
 * A Gitea host is one site to the scraper: its REST API lists a repository's
 * folders and serves each file's raw content, and its web URLs are what the
 * database stores. The site has only the routes a test expects, so a request
 * outside them fails the test as unmatched.
 */

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PipelineJobStatus } from "../src/pipeline/types";
import { PageOutcome, ScrapeMode } from "../src/scraper/types";
import { mockSite } from "./mock-site";
import { usePipelineHarness } from "./pipeline-harness";

const LIBRARY = "gitea-lib";
const VERSION = "1.0.0";
const HOST = "git.example.org";
const REPO_URL = `https://${HOST}/owner/repo`;
const API = "/api/v1/repos/owner/repo";

/** Percent-encodes each segment of a repository path. */
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
/** The stored URL of a file at a tag. */
const pageUrl = (path: string, tag = VERSION) =>
  `${REPO_URL}/src/tag/${tag}/${encodePath(path)}`;
/** The commit the mock gives a tag. Tree and raw requests carry it, never the tag name. */
const commitOf = (tag: string) => `commit-${tag}`;
/** The raw file route of a file at a tag's commit. */
const rawPath = (path: string, tag = VERSION) =>
  `${API}/raw/${encodePath(path)}?ref=${commitOf(tag)}`;
/** The tree API route of a folder; `treeRef` is a commit or a tree SHA. */
const treePath = (treeRef: string) =>
  `${API}/git/trees/${encodeURIComponent(treeRef)}?page=1&per_page=1000`;
/** The tree SHA the mock gives the folder `dir` of a tag, which differs between tags. */
const shaOf = (dir: string, tag = VERSION) => `sha-${tag}-${dir.replaceAll("/", "_")}`;
/** The ETag the mock site gives a file with this content. */
const etagOf = (content: string) =>
  `"${createHash("sha1").update(content).digest("hex").slice(0, 12)}"`;

/** The text of a file, made from its path so every file differs. */
const contentOf = (path: string, revision = 1) =>
  `# ${path}\n\nThe text of ${path}, revision ${revision}.`;

describe("Gitea scraping E2E", () => {
  const site = mockSite(`https://${HOST}`);
  const cdn = mockSite("https://cdn.example.org");
  const h = usePipelineHarness({
    library: LIBRARY,
    version: VERSION,
    configure: (config) => {
      config.scraper.gitea.hosts = [HOST];
      config.scraper.gitea.tokens = { [HOST]: "GITEA_TOKEN" };
    },
  });

  beforeEach(() => {
    // Tests that need a token set it; none reads the developer's own.
    vi.stubEnv("GITEA_TOKEN", "");
    vi.stubEnv("FORGEJO_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /**
   * Serves `tag` of `owner/repo` holding `files` (path to content): the tag
   * lookup, every folder of the tree and each file's raw content with its ETag.
   * With `token`, every route answers 404 to a request without that token, as a
   * private repository does.
   */
  function serveTag(
    tag: string,
    files: Record<string, string>,
    token?: string,
  ): void {
    const reply = (path: string, body: string, type: string, etag?: string): void => {
      site.respond(path, (request) => {
        if (token && request.headers.get("authorization") !== `token ${token}`) {
          return new Response(null, { status: 404 });
        }
        if (etag && request.headers.get("if-none-match") === etag) {
          return new Response(null, { status: 304, headers: { ETag: etag } });
        }
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": type, ...(etag ? { ETag: etag } : {}) },
        });
      });
    };

    reply(
      `${API}/tags/${tag}`,
      JSON.stringify({ name: tag, commit: { sha: commitOf(tag) } }),
      "application/json",
    );
    site.notFound(`${API}/branches/${tag}`);
    // What a version in another letter case than the tag is matched against.
    reply(`${API}/branches?page=1&limit=50`, "[]", "application/json");
    reply(
      `${API}/tags?page=1&limit=50`,
      JSON.stringify([{ name: tag, commit: { sha: commitOf(tag) } }]),
      "application/json",
    );
    reply(`${API}/tags?page=2&limit=50`, "[]", "application/json");

    const folders = new Map<string, Array<Record<string, string>>>([["", []]]);
    for (const path of Object.keys(files)) {
      const segments = path.split("/");
      for (let depth = 0; depth < segments.length; depth++) {
        const dir = segments.slice(0, depth).join("/");
        const name = segments[depth];
        const child = dir ? `${dir}/${name}` : name;
        const isFile = depth === segments.length - 1;
        const entries = folders.get(dir) ?? [];
        if (!entries.some((entry) => entry.path === name)) {
          entries.push(
            isFile
              ? { path: name, type: "blob", sha: `blob-${child}` }
              : { path: name, type: "tree", sha: shaOf(child, tag) },
          );
        }
        folders.set(dir, entries);
        if (!isFile && !folders.has(child)) folders.set(child, []);
      }
      reply(rawPath(path, tag), files[path], "text/plain", etagOf(files[path]));
    }
    for (const [dir, entries] of folders) {
      reply(
        treePath(dir ? shaOf(dir, tag) : commitOf(tag)),
        JSON.stringify({ tree: entries, truncated: false }),
        "application/json",
      );
    }
  }

  /** Serves the repository info, for the scrapes that need the default branch. */
  function serveInfo(token?: string): void {
    site.respond(API, (request) =>
      token && request.headers.get("authorization") !== `token ${token}`
        ? new Response(null, { status: 404 })
        : new Response(JSON.stringify({ default_branch: "main" }), {
            headers: { "Content-Type": "application/json" },
          }),
    );
  }

  /** Lists the stored pages the way a client sees them. */
  async function listed(version = VERSION): Promise<Array<[url: string, title: string | null]>> {
    const { pages } = await h.docService.listPages(LIBRARY, version);
    return pages.map((page): [string, string | null] => [page.url, page.title]).sort();
  }

  /** The URLs of the stored pages. */
  async function listedUrls(version = VERSION): Promise<string[]> {
    return (await listed(version)).map(([url]) => url);
  }

  it("stores every readable file under its web URL, with its title and text", async () => {
    serveTag("1.0.0", {
      "README.md": contentOf("README.md"),
      "docs/guide.md": contentOf("docs/guide.md"),
      "src/index.ts": "export const answer = 42;\n",
      "logo.png": "not text",
    });

    const job = await h.scrape({ url: REPO_URL });

    expect(job.status, job.errorMessage ?? undefined).toBe(PipelineJobStatus.COMPLETED);
    expect(await listed()).toEqual([
      [pageUrl("README.md"), "README.md"],
      [pageUrl("docs/guide.md"), "docs/guide.md"],
      [pageUrl("src/index.ts"), "index.ts"],
    ]);
    expect(await h.contentOf(pageUrl("docs/guide.md"))).toContain(
      "The text of docs/guide.md",
    );
    expect(site.wasRequested(rawPath("logo.png"))).toBe(false);
  });

  it("indexes a file whose name holds a percent sign or a space, under its encoded URL", async () => {
    serveTag("1.0.0", {
      "docs/100%.md": "# Percent\n\nHundred.",
      "docs/a b.md": "# Space\n\nSpaced.",
    });

    const job = await h.scrape({ url: REPO_URL });

    expect(job.status, job.errorMessage ?? undefined).toBe(PipelineJobStatus.COMPLETED);
    expect(await listedUrls()).toEqual([
      `${REPO_URL}/src/tag/${VERSION}/docs/100%25.md`,
      `${REPO_URL}/src/tag/${VERSION}/docs/a%20b.md`,
    ]);
  });

  describe("refresh", () => {
    const files = {
      "docs/guide.md": contentOf("docs/guide.md"),
      "docs/api.md": contentOf("docs/api.md"),
      "docs/internal/secret.md": contentOf("docs/internal/secret.md"),
    };

    it("requests every stored file with its ETag and keeps the pages when nothing changed", async () => {
      serveTag("1.0.0", files);
      await h.scrape({ url: REPO_URL });
      const stored = await listedUrls();
      expect(stored).toHaveLength(3);
      const sent = site.requests.length;

      const job = await h.refresh();

      expect(job.status, job.errorMessage ?? undefined).toBe(PipelineJobStatus.COMPLETED);
      const rawRequests = site.requests
        .slice(sent)
        .filter((request) => request.path.includes("/raw/"));
      expect(rawRequests.map((request) => request.path).sort()).toEqual(
        Object.keys(files)
          .map((path) => rawPath(path))
          .sort(),
      );
      for (const request of rawRequests) {
        expect
          .soft(request.ifNoneMatch, request.path)
          .toBe(etagOf(files[request.path.split("/raw/")[1].split("?")[0] as keyof typeof files]));
      }
      for (const url of stored) {
        expect.soft(h.outcomeOf(url), url).toBe(PageOutcome.Unchanged);
      }
      expect(await listedUrls()).toEqual(stored);
    });

    it("re-stores a changed file, stores a new one and deletes a removed one", async () => {
      serveTag("1.0.0", files);
      await h.scrape({ url: REPO_URL });

      // guide.md changes, api.md is removed and new.md appears.
      serveTag("1.0.0", {
        "docs/guide.md": contentOf("docs/guide.md", 2),
        "docs/internal/secret.md": files["docs/internal/secret.md"],
        "docs/new.md": contentOf("docs/new.md"),
      });
      site.notFound(rawPath("docs/api.md"));

      const job = await h.refresh();

      expect(job.status, job.errorMessage ?? undefined).toBe(PipelineJobStatus.COMPLETED);
      expect(h.outcomeOf(pageUrl("docs/guide.md"))).toBe(PageOutcome.Stored);
      expect(h.outcomeOf(pageUrl("docs/new.md"))).toBe(PageOutcome.Stored);
      expect(h.outcomeOf(pageUrl("docs/api.md"))).toBe(PageOutcome.Absent);
      expect(h.outcomeOf(pageUrl("docs/internal/secret.md"))).toBe(PageOutcome.Unchanged);
      expect(await h.contentOf(pageUrl("docs/guide.md"))).toContain("revision 2");
      expect(await listedUrls()).toEqual([
        pageUrl("docs/guide.md"),
        pageUrl("docs/internal/secret.md"),
        pageUrl("docs/new.md"),
      ]);
    });

    it("deletes a stored file that a new exclude pattern names, without fetching it", async () => {
      serveTag("1.0.0", files);
      await h.scrape({ url: REPO_URL });
      const secret = pageUrl("docs/internal/secret.md");
      const secretRequests = site.requestsTo(rawPath("docs/internal/secret.md")).length;
      expect(await listedUrls()).toContain(secret);

      await h.updateStoredOptions({ excludePatterns: ["docs/internal/**"] });
      const job = await h.refresh();

      expect(job.status, job.errorMessage ?? undefined).toBe(PipelineJobStatus.COMPLETED);
      expect(h.outcomeOf(secret)).toBe(PageOutcome.Excluded);
      expect(site.requestsTo(rawPath("docs/internal/secret.md"))).toHaveLength(
        secretRequests,
      );
      expect(await listedUrls()).toEqual([
        pageUrl("docs/api.md"),
        pageUrl("docs/guide.md"),
      ]);
    });
  });

  it("indexes two tags as two versions side by side", async () => {
    serveTag("1.0.0", { "docs/guide.md": contentOf("docs/guide.md", 1) });
    serveTag("2.0.0", {
      "docs/guide.md": contentOf("docs/guide.md", 2),
      "docs/new.md": contentOf("docs/new.md"),
    });

    const first = await h.scrape({ url: REPO_URL });
    const secondId = await h.pipelineManager.enqueueScrapeJob(LIBRARY, "2.0.0", {
      url: REPO_URL,
      library: LIBRARY,
      version: "2.0.0",
      maxPages: 100,
      maxDepth: 3,
      scrapeMode: ScrapeMode.Fetch,
    });
    const second = await h.finish(secondId);

    expect(first.status, first.errorMessage ?? undefined).toBe(PipelineJobStatus.COMPLETED);
    expect(second.status, second.errorMessage ?? undefined).toBe(
      PipelineJobStatus.COMPLETED,
    );
    expect(await listedUrls("1.0.0")).toEqual([pageUrl("docs/guide.md", "1.0.0")]);
    expect(await listedUrls("2.0.0")).toEqual([
      pageUrl("docs/guide.md", "2.0.0"),
      pageUrl("docs/new.md", "2.0.0"),
    ]);
  });

  describe("a tag whose name has capitals", () => {
    // The server stores every version in lower case, so the scraper is asked
    // for `rel-1.0` on the first scrape and on each refresh.
    const lower = usePipelineHarness({
      library: LIBRARY,
      version: "rel-1.0",
      configure: (config) => {
        config.scraper.gitea.hosts = [HOST];
        config.scraper.gitea.tokens = { [HOST]: "GITEA_TOKEN" };
      },
    });

    it("is scraped and refreshed under the lower-case version, keeping the tag's real name in the URLs", async () => {
      serveTag("Rel-1.0", { "docs/guide.md": contentOf("docs/guide.md") });
      site.notFound(`${API}/branches/rel-1.0`).notFound(`${API}/tags/rel-1.0`);
      const url = pageUrl("docs/guide.md", "Rel-1.0");

      const scraped = await lower.scrape({ url: REPO_URL });
      expect(scraped.status, scraped.errorMessage ?? undefined).toBe(
        PipelineJobStatus.COMPLETED,
      );
      expect(await lower.storedUrls()).toEqual([url]);

      const refreshed = await lower.refresh();
      expect(refreshed.status, refreshed.errorMessage ?? undefined).toBe(
        PipelineJobStatus.COMPLETED,
      );
      expect(lower.outcomeOf(url)).toBe(PageOutcome.Unchanged);
      expect(await lower.storedUrls()).toEqual([url]);
    });
  });

  describe("a private repository", () => {
    const files = { "docs/guide.md": contentOf("docs/guide.md") };

    it("sends the token of the variable that scraper.gitea.tokens names with every API and raw request", async () => {
      vi.stubEnv("GITEA_TOKEN", "test-token");
      serveInfo("test-token");
      serveTag("1.0.0", files, "test-token");

      const job = await h.scrape({ url: REPO_URL });

      expect(job.status, job.errorMessage ?? undefined).toBe(PipelineJobStatus.COMPLETED);
      expect(await listedUrls()).toEqual([pageUrl("docs/guide.md")]);
      expect(site.requests.some((request) => request.path.includes("/raw/"))).toBe(true);
      for (const request of site.requests) {
        expect.soft(request.headers.get("authorization"), request.path).toBe(
          "token test-token",
        );
      }
    });

    it("does not read FORGEJO_TOKEN when no host names it", async () => {
      vi.stubEnv("FORGEJO_TOKEN", "forgejo-token");
      serveInfo("forgejo-token");
      serveTag("1.0.0", files, "forgejo-token");

      const job = await h.scrape({ url: REPO_URL });

      expect(job.status).toBe(PipelineJobStatus.FAILED);
      expect(site.requests.length).toBeGreaterThan(0);
      for (const request of site.requests) {
        expect.soft(request.headers.get("authorization"), request.path).toBeNull();
      }
    });

    it("fails without a token, saying the repository is not found or not accessible", async () => {
      serveInfo("test-token");
      serveTag("1.0.0", files, "test-token");

      const job = await h.scrape({ url: REPO_URL });

      expect(job.status).toBe(PipelineJobStatus.FAILED);
      expect(job.errorMessage).toMatch(
        /Repository "owner\/repo" not found or not accessible.*scraper\.gitea\.tokens/,
      );
      expect(await listedUrls()).toEqual([]);
    });
  });

  it("sends no Authorization header to another origin a raw file redirects to", async () => {
    vi.stubEnv("GITEA_TOKEN", "test-token");
    serveTag("1.0.0", { "docs/guide.md": contentOf("docs/guide.md") });
    // The tag and tree routes need no change; only the file moves to another host.
    site.redirect(rawPath("docs/guide.md"), "https://cdn.example.org/blob/guide");
    cdn.page("/blob/guide", "# Guide\n\nServed from the CDN.", { type: "text/plain" });

    const job = await h.scrape({ url: REPO_URL });

    expect(job.status, job.errorMessage ?? undefined).toBe(PipelineJobStatus.COMPLETED);
    expect(await h.contentOf(pageUrl("docs/guide.md"))).toContain("Served from the CDN.");
    expect(cdn.requests).toHaveLength(1);
    expect(cdn.requests[0].headers.get("authorization")).toBeNull();
    expect(site.requestsTo(rawPath("docs/guide.md"))[0].headers.get("authorization")).toBe(
      "token test-token",
    );
  });
});
