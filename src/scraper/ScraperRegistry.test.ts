import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../utils/config";
import { ScraperError } from "../utils/errors";
import { ScraperRegistry } from "./ScraperRegistry";
import { GiteaScraperStrategy } from "./strategies/GiteaScraperStrategy";
import { GitHubScraperStrategy } from "./strategies/GitHubScraperStrategy";
import { LocalFileStrategy } from "./strategies/LocalFileStrategy";
import { NpmScraperStrategy } from "./strategies/NpmScraperStrategy";
import { PyPiScraperStrategy } from "./strategies/PyPiScraperStrategy";
import { WebScraperStrategy } from "./strategies/WebScraperStrategy";
import type { ScraperStrategy } from "./types";

describe("ScraperRegistry", () => {
  const appConfig = loadConfig();

  it("should throw error for unknown URLs", () => {
    const registry = new ScraperRegistry(appConfig);
    expect(() => registry.getStrategy("invalid://example.com")).toThrow(ScraperError);
    expect(() => registry.getStrategy("invalid://example.com")).toThrow(
      "No strategy found for URL",
    );
  });

  it("routes each URL to the strategy for its source", () => {
    const registry = new ScraperRegistry(appConfig);
    const cases: Array<{
      url: string;
      strategy: new (...args: never[]) => ScraperStrategy;
    }> = [
      { url: "file:///path/to/file.txt", strategy: LocalFileStrategy },
      { url: "https://npmjs.com/package/test", strategy: NpmScraperStrategy },
      { url: "https://pypi.org/project/test", strategy: PyPiScraperStrategy },
      { url: "https://github.com/user/repo", strategy: GitHubScraperStrategy },
      { url: "https://www.github.com/owner/repo", strategy: GitHubScraperStrategy },
      { url: "https://github.com/owner/repo/", strategy: GitHubScraperStrategy },
      { url: "https://github.com/owner/repo/tree/main", strategy: GitHubScraperStrategy },
      {
        url: "https://github.com/owner/repo/tree/develop/src",
        strategy: GitHubScraperStrategy,
      },
      {
        url: "https://github.com/owner/repo/blob/main/README.md",
        strategy: GitHubScraperStrategy,
      },
      {
        url: "https://github.com/owner/repo/blob/main/src/index.js",
        strategy: GitHubScraperStrategy,
      },
      // Legacy github-file:// URLs still route to GitHub, which reports them as
      // not found so a refresh removes the pages stored under them.
      { url: "github-file://src/cli/types.ts", strategy: GitHubScraperStrategy },
      { url: "github-file://README.md", strategy: GitHubScraperStrategy },
      // Wiki, issue and pull request pages are ordinary web pages.
      { url: "https://github.com/owner/repo/wiki", strategy: WebScraperStrategy },
      { url: "https://github.com/owner/repo/wiki/Page", strategy: WebScraperStrategy },
      { url: "https://github.com/owner/repo/issues", strategy: WebScraperStrategy },
      { url: "https://github.com/owner/repo/pulls", strategy: WebScraperStrategy },
      { url: "https://gitlab.com/owner/repo", strategy: WebScraperStrategy },
      { url: "https://bitbucket.org/owner/repo", strategy: WebScraperStrategy },
      { url: "https://docs.example.com/", strategy: WebScraperStrategy },
      { url: "http://example.com", strategy: WebScraperStrategy },
    ];

    for (const { url, strategy } of cases) {
      expect.soft(registry.getStrategy(url), url).toBeInstanceOf(strategy);
    }
  });

  describe("Gitea and Forgejo hosts", () => {
    /** The default configuration, with these hosts listed. */
    const withGiteaHosts = (...hosts: string[]) => ({
      ...appConfig,
      scraper: { ...appConfig.scraper, gitea: { hosts, tokens: {} } },
    });

    it("selects the Gitea strategy for a repository URL on a listed host", () => {
      const registry = new ScraperRegistry(
        withGiteaHosts("git.example.org", "forge.example.org:3000"),
      );
      const urls = [
        "https://git.example.org/owner/repo",
        "https://git.example.org/owner/repo/",
        "https://git.example.org/owner/repo.git",
        "https://GIT.Example.ORG/owner/repo",
        "http://git.example.org/owner/repo",
        "https://git.example.org/owner/repo/src/branch/main",
        "https://git.example.org/owner/repo/src/tag/v1.0.0/docs",
        "https://git.example.org/owner/repo/src/commit/abc1234/README.md",
        "https://forge.example.org:3000/owner/repo",
      ];

      for (const url of urls) {
        expect.soft(registry.getStrategy(url), url).toBeInstanceOf(GiteaScraperStrategy);
      }
    });

    it("leaves the other pages of a listed host to the web strategy", () => {
      const registry = new ScraperRegistry(withGiteaHosts("git.example.org"));
      const urls = [
        "https://git.example.org/owner/repo/wiki",
        "https://git.example.org/owner/repo/wiki/Home",
        "https://git.example.org/owner/repo/issues",
        "https://git.example.org/owner/repo/issues/3",
        "https://git.example.org/owner/repo/pulls",
        "https://git.example.org/owner/repo/releases",
        "https://git.example.org/owner/repo/src/branch",
        "https://git.example.org/owner/repo/src/other/main",
        "https://git.example.org/owner",
        "https://git.example.org/explore",
        "https://git.example.org/",
      ];

      for (const url of urls) {
        expect.soft(registry.getStrategy(url), url).toBeInstanceOf(WebScraperStrategy);
      }
    });

    it("leaves the pages under a name Gitea reserves for its own routes to the web strategy", () => {
      const registry = new ScraperRegistry(withGiteaHosts("git.example.org"));
      const reserved = [
        "explore",
        "user",
        "api",
        "admin",
        "org",
        "repo",
        "-",
        "assets",
        "avatars",
        "login",
        "notifications",
        "issues",
        "pulls",
        "milestones",
      ];

      for (const name of reserved) {
        for (const url of [
          `https://git.example.org/${name}/owner`,
          `https://git.example.org/${name.toUpperCase()}/owner/repo`,
          `https://git.example.org/${name}/owner/repo/src/branch/main`,
        ]) {
          expect.soft(registry.getStrategy(url), url).toBeInstanceOf(WebScraperStrategy);
        }
      }
      expect(
        registry.getStrategy("https://git.example.org/explorer/repo"),
      ).toBeInstanceOf(GiteaScraperStrategy);
    });

    it("refuses a URL with credentials, whatever its path, instead of passing it to the web strategy", async () => {
      const registry = new ScraperRegistry(withGiteaHosts("git.example.org"));
      const urls = [
        "https://user:secret-value@git.example.org/owner/repo",
        "https://secret-value@git.example.org/owner/repo/wiki",
        "https://git.example.org/owner/repo?token=secret-value",
        "https://git.example.org/owner/repo/issues?access_token=secret-value",
        "https://git.example.org/explore?token=secret-value",
      ];

      for (const url of urls) {
        const strategy = registry.getStrategy(url);
        expect.soft(strategy, url).toBeInstanceOf(GiteaScraperStrategy);
        const error = await strategy
          .scrape({ url, library: "lib", version: "" }, vi.fn())
          .catch((caught: unknown) => caught);
        expect.soft(error, url).toBeInstanceOf(ScraperError);
        expect
          .soft((error as Error).message, url)
          .toMatch(/must not contain credentials/);
        expect.soft((error as Error).message, url).not.toContain("secret-value");
      }
    });

    it("lists a host with its default port written out", () => {
      const registry = new ScraperRegistry(withGiteaHosts("git.example.org:443"));

      expect(registry.getStrategy("https://git.example.org/owner/repo")).toBeInstanceOf(
        GiteaScraperStrategy,
      );
    });

    it("keeps every URL on the strategy it selects today when no host is listed", () => {
      const registry = new ScraperRegistry(appConfig);
      const cases: Array<{
        url: string;
        strategy: new (...args: never[]) => ScraperStrategy;
      }> = [
        { url: "https://git.example.org/owner/repo", strategy: WebScraperStrategy },
        { url: "https://git.example.org/owner/repo.git", strategy: WebScraperStrategy },
        {
          url: "https://git.example.org/owner/repo/src/branch/main",
          strategy: WebScraperStrategy,
        },
        { url: "https://codeberg.org/owner/repo", strategy: WebScraperStrategy },
        { url: "https://github.com/owner/repo", strategy: GitHubScraperStrategy },
        { url: "https://npmjs.com/package/test", strategy: NpmScraperStrategy },
        { url: "https://pypi.org/project/test", strategy: PyPiScraperStrategy },
        { url: "file:///path/to/file.txt", strategy: LocalFileStrategy },
      ];

      for (const { url, strategy } of cases) {
        expect.soft(registry.getStrategy(url), url).toBeInstanceOf(strategy);
      }
    });

    it("leaves other hosts, other sources and short paths to the strategies they had", () => {
      const registry = new ScraperRegistry(withGiteaHosts("git.example.org"));
      const cases: Array<{
        url: string;
        strategy: new (...args: never[]) => ScraperStrategy;
      }> = [
        // The path does not name /<owner>/<repo>.
        { url: "https://git.example.org/", strategy: WebScraperStrategy },
        { url: "https://git.example.org/owner", strategy: WebScraperStrategy },
        { url: "https://git.example.org/owner/", strategy: WebScraperStrategy },
        // Not the listed host: no subdomain wildcard, and the port is part of it.
        { url: "https://sub.git.example.org/owner/repo", strategy: WebScraperStrategy },
        { url: "https://example.org/owner/repo", strategy: WebScraperStrategy },
        { url: "https://git.example.org:3000/owner/repo", strategy: WebScraperStrategy },
        // Look-alikes: a longer host that starts or ends with the listed one,
        // a trailing dot and an internationalised name do not match.
        {
          url: "https://git.example.org.evil.example/owner/repo",
          strategy: WebScraperStrategy,
        },
        { url: "https://evilgit.example.org/owner/repo", strategy: WebScraperStrategy },
        { url: "https://git.example.org./owner/repo", strategy: WebScraperStrategy },
        { url: "https://git.exämple.org/owner/repo", strategy: WebScraperStrategy },
        // Sources that have a strategy of their own.
        { url: "https://github.com/owner/repo", strategy: GitHubScraperStrategy },
        { url: "https://npmjs.com/package/test", strategy: NpmScraperStrategy },
        { url: "https://pypi.org/project/test", strategy: PyPiScraperStrategy },
        { url: "file:///path/to/file.txt", strategy: LocalFileStrategy },
      ];

      for (const { url, strategy } of cases) {
        expect.soft(registry.getStrategy(url), url).toBeInstanceOf(strategy);
      }
    });
  });

  it("should return independent instances for each getStrategy call", () => {
    const registry = new ScraperRegistry(appConfig);

    const strategy1 = registry.getStrategy("https://docs.example.com/");
    const strategy2 = registry.getStrategy("https://docs.example.com/");

    expect(strategy1).not.toBe(strategy2);
  });
});
