import { ChallengeError, HttpStatusError, ScraperError } from "../../utils/errors";
import { logger } from "../../utils/logger";

/**
 * Resolves Gitea and Forgejo authentication headers using a cascading fallback.
 *
 * Resolution order (first match wins):
 * 1. Explicit `Authorization` header in input - the caller has full control
 * 2. `GITEA_TOKEN` environment variable
 * 3. `FORGEJO_TOKEN` environment variable
 * 4. No authentication - public repositories still work
 *
 * Tokens go out as `Authorization: token <value>`. Empty variables count as
 * unset. An environment token is attached only to an `https:` URL: over
 * `http:` the scrape runs without it and a warning says so. An explicit header
 * is the caller's own choice and is kept for either scheme. Neither the token
 * nor any header value is logged.
 *
 * @param explicitHeaders - Headers provided by the user in scraper options
 * @param targetUrl - The URL of the host the headers are sent to, which decides whether an environment token may be attached
 * @returns Headers object with Authorization if available, or the original headers
 */
export function resolveGiteaAuth(
  explicitHeaders: Record<string, string> | undefined,
  targetUrl: string | URL,
): Record<string, string> {
  if (explicitHeaders) {
    const hasAuthHeader = Object.keys(explicitHeaders).some(
      (key) => key.toLowerCase() === "authorization",
    );
    if (hasAuthHeader) {
      return explicitHeaders;
    }
  }

  const [variable, token] = process.env.GITEA_TOKEN
    ? ["GITEA_TOKEN", process.env.GITEA_TOKEN]
    : ["FORGEJO_TOKEN", process.env.FORGEJO_TOKEN];
  if (!token) {
    return explicitHeaders ?? {};
  }

  const { protocol, origin } = new URL(targetUrl);
  if (protocol !== "https:") {
    logger.warn(
      `⚠️  Not sending ${variable} to ${origin}: the URL is not https:, so the token would travel unencrypted. Scraping without it; use an https: URL, or pass an explicit Authorization header.`,
    );
    return explicitHeaders ?? {};
  }

  logger.debug(`Using Gitea token from ${variable} environment variable`);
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
 * @throws A {@link ScraperError} when the status identifies an auth failure.
 */
export function rethrowAsGiteaAuthError(error: unknown, repository: string): void {
  if (!(error instanceof HttpStatusError || error instanceof ChallengeError)) {
    return;
  }
  const { statusCode } = error;
  if (statusCode === 401) {
    throw new ScraperError(
      `Gitea authentication failed for "${repository}". Your token is invalid or expired. Please check your GITEA_TOKEN or FORGEJO_TOKEN environment variable.`,
      false,
      error,
    );
  }
  if (statusCode === 403) {
    throw new ScraperError(
      `Gitea access denied for "${repository}". Your token may lack the required permissions, or the host may be rate-limiting requests. Please check your GITEA_TOKEN or FORGEJO_TOKEN.`,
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
 * @returns A non-retryable {@link ScraperError}.
 */
export function giteaNotFoundError(repository: string): ScraperError {
  return new ScraperError(
    `Repository "${repository}" not found or not accessible. For private repositories, set the GITEA_TOKEN or FORGEJO_TOKEN environment variable.`,
    false,
  );
}
