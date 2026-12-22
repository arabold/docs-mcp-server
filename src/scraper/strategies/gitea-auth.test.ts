import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../utils/logger";
import { resolveGiteaAuth } from "./gitea-auth";

const HTTPS_URL = "https://git.example.org/owner/repo";
const HTTP_URL = "http://git.example.org/owner/repo";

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
    vi.stubEnv("GITEA_TOKEN", "");
    vi.stubEnv("FORGEJO_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends no Authorization header when nothing is configured", () => {
    expect(resolveGiteaAuth(undefined, HTTPS_URL)).toEqual({});
    expect(resolveGiteaAuth({ "X-Custom": "1" }, HTTPS_URL)).toEqual({ "X-Custom": "1" });
  });

  it("uses GITEA_TOKEN with the token scheme", () => {
    vi.stubEnv("GITEA_TOKEN", "gitea-secret");

    expect(resolveGiteaAuth({ "X-Custom": "1" }, HTTPS_URL)).toEqual({
      "X-Custom": "1",
      Authorization: "token gitea-secret",
    });
  });

  it("uses FORGEJO_TOKEN when GITEA_TOKEN is not set", () => {
    vi.stubEnv("FORGEJO_TOKEN", "forgejo-secret");

    expect(resolveGiteaAuth(undefined, HTTPS_URL)).toEqual({
      Authorization: "token forgejo-secret",
    });
  });

  it("prefers GITEA_TOKEN to FORGEJO_TOKEN", () => {
    vi.stubEnv("GITEA_TOKEN", "gitea-secret");
    vi.stubEnv("FORGEJO_TOKEN", "forgejo-secret");

    expect(resolveGiteaAuth(undefined, HTTPS_URL)).toEqual({
      Authorization: "token gitea-secret",
    });
  });

  it("prefers an explicit Authorization header to both variables, whatever its letter case", () => {
    vi.stubEnv("GITEA_TOKEN", "gitea-secret");
    vi.stubEnv("FORGEJO_TOKEN", "forgejo-secret");

    for (const name of ["Authorization", "authorization", "AUTHORIZATION"]) {
      const headers = { [name]: "Bearer explicit" };
      expect.soft(resolveGiteaAuth(headers, HTTPS_URL), name).toEqual(headers);
    }
  });

  it("ignores empty variables", () => {
    vi.stubEnv("GITEA_TOKEN", "");
    vi.stubEnv("FORGEJO_TOKEN", "forgejo-secret");

    expect(resolveGiteaAuth(undefined, HTTPS_URL)).toEqual({
      Authorization: "token forgejo-secret",
    });
  });

  it("does not log a token", () => {
    vi.stubEnv("GITEA_TOKEN", "gitea-secret");

    resolveGiteaAuth(undefined, HTTPS_URL);

    expect(logged()).not.toContain("gitea-secret");
  });

  describe("over plain http:", () => {
    it("never attaches an environment token, and says so without naming its value", () => {
      vi.stubEnv("GITEA_TOKEN", "gitea-secret");
      vi.stubEnv("FORGEJO_TOKEN", "forgejo-secret");

      expect(resolveGiteaAuth({ "X-Custom": "1" }, HTTP_URL)).toEqual({
        "X-Custom": "1",
      });
      expect(resolveGiteaAuth(undefined, HTTP_URL)).toEqual({});

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Not sending GITEA_TOKEN to http://git.example.org"),
      );
      expect(logged()).not.toContain("gitea-secret");
      expect(logged()).not.toContain("forgejo-secret");
    });

    it("names FORGEJO_TOKEN when that is the variable that is set", () => {
      vi.stubEnv("FORGEJO_TOKEN", "forgejo-secret");

      expect(resolveGiteaAuth(undefined, HTTP_URL)).toEqual({});
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Not sending FORGEJO_TOKEN"),
      );
    });

    it("warns only when a token was there to withhold", () => {
      expect(resolveGiteaAuth(undefined, HTTP_URL)).toEqual({});
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("keeps an explicit Authorization header, which is the caller's own choice", () => {
      vi.stubEnv("GITEA_TOKEN", "gitea-secret");
      const headers = { Authorization: "token explicit" };

      expect(resolveGiteaAuth(headers, HTTP_URL)).toEqual(headers);
    });
  });
});
