import { ChallengeError, HttpStatusError, ScraperError } from "../../utils/errors";
import { logger } from "../../utils/logger";

/**
 * Finds the environment variable that `scraper.gitea.tokens` names for the
 * host of a URL. Hosts compare case-insensitively and exactly, with an
 * optional port; the default port of the scheme may be written or left out.
 *
 * @param url - The URL the headers are sent to.
 * @param tokens - The configured map from host to environment variable name.
 * @returns The host as the map spells it and its variable name, or undefined when the host has no token.
 */
function findTokenVariable(
  url: URL,
  tokens: Readonly<Record<string, string>>,
): { host: string; variable: string } | undefined {
  const candidates = new Set([url.host.toLowerCase()]);
  if (!url.port) {
    candidates.add(
      `${url.hostname.toLowerCase()}:${url.protocol === "https:" ? 443 : 80}`,
    );
  }
  for (const [host, variable] of Object.entries(tokens)) {
    if (candidates.has(host.toLowerCase())) {
      return { host, variable };
    }
  }
  return undefined;
}

/**
 * Resolves Gitea and Forgejo authentication headers for one host.
 *
 * Resolution order (first match wins):
 * 1. Explicit `Authorization` header in input - the caller has full control
 * 2. The token held by the environment variable that `scraper.gitea.tokens`
 *    names for the URL's host
 * 3. No authentication - public repositories still work
 *
 * `GITEA_TOKEN` and `FORGEJO_TOKEN` are not read unless a host names them.
 * Each token belongs to its own host: a host without an entry is read
 * anonymously, and a token is never attached for another host. Tokens go out
 * as `Authorization: token <value>`. An empty or unset variable means no token
 * and a warning that names the host, never the variable. A token is attached only
 * to an `https:` URL: over `http:` the scrape runs without it and a warning
 * says so. An explicit header is the caller's own choice and is kept for either
 * scheme. Neither the token nor any header value is logged.
 *
 * @param explicitHeaders - Headers provided by the user in scraper options
 * @param targetUrl - The URL of the host the headers are sent to, which decides which token applies and whether it may be attached
 * @param tokens - The `scraper.gitea.tokens` setting: host to environment variable name
 * @returns Headers object with Authorization if available, or the original headers
 */
export function resolveGiteaAuth(
  explicitHeaders: Record<string, string> | undefined,
  targetUrl: string | URL,
  tokens: Readonly<Record<string, string>>,
): Record<string, string> {
  if (explicitHeaders) {
    const hasAuthHeader = Object.keys(explicitHeaders).some(
      (key) => key.toLowerCase() === "authorization",
    );
    if (hasAuthHeader) {
      return explicitHeaders;
    }
  }

  const url = new URL(targetUrl);
  const configured = findTokenVariable(url, tokens);
  if (!configured) {
    return explicitHeaders ?? {};
  }
  const { host, variable } = configured;

  const token = process.env[variable];
  if (!token) {
    logger.warn(
      `⚠️  The token that scraper.gitea.tokens names for ${host} is not set. Scraping ${url.origin} without a token.`,
    );
    return explicitHeaders ?? {};
  }

  if (url.protocol !== "https:") {
    logger.warn(
      `⚠️  Not sending ${variable} to ${url.origin}: the URL is not https:, so the token would travel unencrypted. Scraping without it; use an https: URL, or pass an explicit Authorization header.`,
    );
    return explicitHeaders ?? {};
  }

  logger.debug(`Using the Gitea token from ${variable} for ${url.origin}`);
  return { ...explicitHeaders, Authorization: `token ${token}` };
}

/**
 * Replaces a Gitea API auth failure with a message naming the likely cause.
 *
 * Keyed off the response status rather than the message text, which embeds
 * the API url. `HttpFetcher` raises a `ChallengeError` rather than an
 * `HttpStatusError` for a 403 carrying challenge markers, and it carries a
 * status too.
 *
 * @param error The error the fetch threw.
 * @param repository The repository as `owner/repo`, for the message.
 * @param origin The origin of the host, for the message.
 * @throws A {@link ScraperError} when the status identifies an auth failure.
 */
export function rethrowAsGiteaAuthError(
  error: unknown,
  repository: string,
  origin: string,
): void {
  if (!(error instanceof HttpStatusError || error instanceof ChallengeError)) {
    return;
  }
  const { statusCode } = error;
  if (statusCode === 401) {
    throw new ScraperError(
      `Gitea authentication failed for "${repository}". Your token is invalid or expired. Please check the token that scraper.gitea.tokens names for ${new URL(origin).host}.`,
      false,
      error,
    );
  }
  if (statusCode === 403) {
    throw new ScraperError(
      `Gitea access denied for "${repository}". Your token may lack the required permissions, or the host may be rate-limiting requests. Please check the token that scraper.gitea.tokens names for ${new URL(origin).host}.`,
      false,
      error,
    );
  }
}

/**
 * Builds the error for a repository the API answered 404 for. Gitea answers
 * 404 for a private repository the caller may not see, so the message points
 * at the token.
 *
 * @param repository The repository as `owner/repo`.
 * @param origin The origin of the host, for the message.
 * @returns A non-retryable {@link ScraperError}.
 */
export function giteaNotFoundError(repository: string, origin: string): ScraperError {
  const { host } = new URL(origin);
  return new ScraperError(
    `Repository "${repository}" not found or not accessible. For private repositories, name the environment variable that holds the token for ${host} in scraper.gitea.tokens (DOCS_MCP_SCRAPER_GITEA_TOKENS), such as ${host}=GITEA_TOKEN.`,
    false,
  );
}
