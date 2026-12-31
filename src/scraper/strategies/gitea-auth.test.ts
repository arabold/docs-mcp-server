import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../utils/logger";
import { resolveGiteaAuth } from "./gitea-auth";

const HTTPS_URL = "https://git.example.org/owner/repo";
const HTTP_URL = "http://git.example.org/owner/repo";
const TOKENS = { "git.example.org": "EXAMPLE_GITEA_TOKEN" };

/** Everything the strategy logged so far, joined into one string. */
const logged = () =>
  [logger.debug, logger.info, logger.warn, logger.error]
    .flatMap((log) => vi.mocked(log).mock.calls)
    .flat()
    .map(String)
    .join("\n");

describe("resolveGiteaAuth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("EXAMPLE_GITEA_TOKEN", "");
    vi.stubEnv("OTHER_GITEA_TOKEN", "");
    vi.stubEnv("GITEA_TOKEN", "");
    vi.stubEnv("FORGEJO_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends no Authorization header when no host has a token", () => {
    expect(resolveGiteaAuth(undefined, HTTPS_URL, {})).toEqual({});
    expect(resolveGiteaAuth({ "X-Custom": "1" }, HTTPS_URL, {})).toEqual({
      "X-Custom": "1",
    });
  });

  it("uses the token of the variable that names the host, with the token scheme", () => {
    vi.stubEnv("EXAMPLE_GITEA_TOKEN", "gitea-secret");

    expect(resolveGiteaAuth({ "X-Custom": "1" }, HTTPS_URL, TOKENS)).toEqual({
      "X-Custom": "1",
      Authorization: "token gitea-secret",
    });
  });

  it("reads GITEA_TOKEN and FORGEJO_TOKEN only when a host names them", () => {
    vi.stubEnv("GITEA_TOKEN", "gitea-secret");
    vi.stubEnv("FORGEJO_TOKEN", "forgejo-secret");

    expect(resolveGiteaAuth(undefined, HTTPS_URL, {})).toEqual({});
    expect(resolveGiteaAuth(undefined, HTTPS_URL, TOKENS)).toEqual({});
    expect(
      resolveGiteaAuth(undefined, HTTPS_URL, { "git.example.org": "FORGEJO_TOKEN" }),
    ).toEqual({ Authorization: "token forgejo-secret" });
  });

  it("gives each host its own token and no token to a host without one", () => {
    vi.stubEnv("EXAMPLE_GITEA_TOKEN", "example-secret");
    vi.stubEnv("OTHER_GITEA_TOKEN", "other-secret");
    const tokens = {
      "git.example.org": "EXAMPLE_GITEA_TOKEN",
      "other.example.org": "OTHER_GITEA_TOKEN",
    };

    expect(resolveGiteaAuth(undefined, "https://git.example.org/o/r", tokens)).toEqual({
      Authorization: "token example-secret",
    });
    expect(resolveGiteaAuth(undefined, "https://other.example.org/o/r", tokens)).toEqual({
      Authorization: "token other-secret",
    });
    // A listed host with no entry is read anonymously, however many tokens exist.
    expect(resolveGiteaAuth(undefined, "https://codeberg.org/o/r", tokens)).toEqual({});
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("matches the host exactly: letter case and the default port do not matter, another port or subdomain does", () => {
    vi.stubEnv("EXAMPLE_GITEA_TOKEN", "gitea-secret");
    const sent = { Authorization: "token gitea-secret" };
    const cases: Array<{
      url: string;
      tokens: Record<string, string>;
      expected: object;
    }> = [
      { url: "https://GIT.Example.org/o/r", tokens: TOKENS, expected: sent },
      { url: "https://git.example.org:443/o/r", tokens: TOKENS, expected: sent },
      {
        url: HTTPS_URL,
        tokens: { "git.example.org:443": "EXAMPLE_GITEA_TOKEN" },
        expected: sent,
      },
      {
        url: "https://git.example.org:3000/o/r",
        tokens: { "git.example.org:3000": "EXAMPLE_GITEA_TOKEN" },
        expected: sent,
      },
      { url: "https://git.example.org:3000/o/r", tokens: TOKENS, expected: {} },
      {
        url: HTTPS_URL,
        tokens: { "git.example.org:3000": "EXAMPLE_GITEA_TOKEN" },
        expected: {},
      },
      { url: "https://sub.git.example.org/o/r", tokens: TOKENS, expected: {} },
    ];

    for (const { url, tokens, expected } of cases) {
      expect
        .soft(
          resolveGiteaAuth(undefined, url, tokens),
          `${url} with ${Object.keys(tokens)}`,
        )
        .toEqual(expected);
    }
  });

  it("prefers an explicit Authorization header to the host's token, whatever its letter case", () => {
    vi.stubEnv("EXAMPLE_GITEA_TOKEN", "gitea-secret");

    for (const name of ["Authorization", "authorization", "AUTHORIZATION"]) {
      const headers = { [name]: "Bearer explicit" };
      expect.soft(resolveGiteaAuth(headers, HTTPS_URL, TOKENS), name).toEqual(headers);
    }
  });

  it("reads the host anonymously and warns, without a value, when its variable is unset or empty", () => {
    vi.stubEnv("OTHER_GITEA_TOKEN", "other-secret");

    for (const value of [undefined, ""]) {
      vi.clearAllMocks();
      vi.stubEnv("EXAMPLE_GITEA_TOKEN", value);

      expect(resolveGiteaAuth({ "X-Custom": "1" }, HTTPS_URL, TOKENS)).toEqual({
        "X-Custom": "1",
      });
      expect.soft(logger.warn, String(value)).toHaveBeenCalledTimes(1);
      expect
        .soft(logger.warn, String(value))
        .toHaveBeenCalledWith(
          expect.stringContaining(
            "The token that scraper.gitea.tokens names for git.example.org is not set",
          ),
        );
      expect.soft(logged(), String(value)).not.toContain("EXAMPLE_GITEA_TOKEN");
    }
    expect(logged()).not.toContain("other-secret");
  });

  it("does not log a token", () => {
    vi.stubEnv("EXAMPLE_GITEA_TOKEN", "gitea-secret");

    resolveGiteaAuth(undefined, HTTPS_URL, TOKENS);

    expect(logged()).not.toContain("gitea-secret");
  });

  describe("over plain http:", () => {
    it("never attaches the token, and says so without naming its value", () => {
      vi.stubEnv("EXAMPLE_GITEA_TOKEN", "gitea-secret");

      expect(resolveGiteaAuth({ "X-Custom": "1" }, HTTP_URL, TOKENS)).toEqual({
        "X-Custom": "1",
      });
      expect(resolveGiteaAuth(undefined, HTTP_URL, TOKENS)).toEqual({});

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          "Not sending EXAMPLE_GITEA_TOKEN to http://git.example.org",
        ),
      );
      expect(logged()).not.toContain("gitea-secret");
    });

    it("warns only when a host has a token to withhold", () => {
      vi.stubEnv("EXAMPLE_GITEA_TOKEN", "gitea-secret");

      expect(resolveGiteaAuth(undefined, HTTP_URL, {})).toEqual({});
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("keeps an explicit Authorization header, which is the caller's own choice", () => {
      vi.stubEnv("EXAMPLE_GITEA_TOKEN", "gitea-secret");
      const headers = { Authorization: "token explicit" };

      expect(resolveGiteaAuth(headers, HTTP_URL, TOKENS)).toEqual(headers);
    });
  });
});
