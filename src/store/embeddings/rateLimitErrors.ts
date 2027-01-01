/**
 * Rate limit error classification and Retry-After extraction for embedding providers.
 */

import {
  AsyncCaller,
  classifyRateLimitError,
  type FailedAttemptHandler,
} from "@langchain/core/utils/async_caller";

/** Longest Retry-After the limiter honors, in milliseconds. */
const MAX_RETRY_AFTER_MS = 10 * 60 * 1000;

/** Messages that name an exhausted quota or a billing problem, which waiting does not fix. */
const QUOTA_MESSAGE_PATTERNS = [
  /insufficient[_ -]?quota/i,
  /exceeded (?:your|the current|the available).+quota/i,
  /usage quota/i,
  /quota (?:has been )?exhausted/i,
  /billing/i,
  /credit balance/i,
  /out of credits/i,
  /will reset at/i,
];

/** Messages that name a rate limit. Applied only to errors without an HTTP status. */
const RATE_LIMIT_MESSAGE_PATTERN =
  /\brate[ _-]?limits?\b|too many (requests|tokens)|resource.?exhausted|throttl/i;

const RATE_LIMIT_NAMES = [
  "ratelimiterror",
  "throttlingexception",
  "throttledexception",
  "toomanyrequestsexception",
  "resource_exhausted",
];

function readProperty(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function isQuotaExhausted(error: Error, code: string): boolean {
  if (code === "insufficient_quota") {
    return true;
  }
  if (readProperty(error, "rateLimitType") === "stop") {
    return true;
  }
  if (classifyRateLimitError(error)?.action === "stop") {
    return true;
  }
  return QUOTA_MESSAGE_PATTERNS.some((pattern) => pattern.test(error.message));
}

function classify(error: unknown, followCause: boolean): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const message = error.message.toLowerCase();
  const name = (error.name || "").toLowerCase();
  const code = String(readProperty(error, "code") || "").toLowerCase();

  // Quota and billing errors are permanent: waiting does not help.
  if (isQuotaExhausted(error, code)) {
    return false;
  }

  // An HTTP status settles the question: 429 is a rate limit, any other status is not,
  // whatever the message says (a 400 "too many tokens" is a size error).
  const statuses = [
    readProperty(error, "status"),
    readProperty(error, "statusCode"),
    readProperty(readProperty(error, "response"), "status"),
    readProperty(readProperty(error, "$metadata"), "httpStatusCode"),
  ].filter((value): value is number => typeof value === "number");
  if (statuses.includes(429)) {
    return true;
  }
  if (statuses.length > 0) {
    return false;
  }

  const status = readProperty(error, "status");
  if (typeof status === "string" && status.toUpperCase() === "RESOURCE_EXHAUSTED") {
    return true;
  }

  if (RATE_LIMIT_NAMES.includes(name) || RATE_LIMIT_NAMES.includes(code)) {
    return true;
  }

  // Errors without a status only: a bare "429" in a message is too ambiguous.
  if (RATE_LIMIT_MESSAGE_PATTERN.test(message)) {
    return true;
  }

  // One level of cause only: a cyclic chain must not recurse.
  if (followCause) {
    return classify(readProperty(error, "cause"), false);
  }

  return false;
}

/**
 * Checks if an error is a rate limit error from any provider.
 *
 * Returns true for:
 * - HTTP 429 status (via status, statusCode, response.status, or $metadata.httpStatusCode)
 * - For errors without a numeric HTTP status only: known rate limit error names/codes
 *   (RateLimitError, ThrottlingException, etc.), RESOURCE_EXHAUSTED, and messages naming a
 *   rate limit, too many requests/tokens, or throttling
 * - An `error.cause` one level down that matches any of the above, when the error has no status
 *
 * Returns false for:
 * - Any error with a numeric HTTP status other than 429, whatever its name or message
 * - Quota and billing errors: `insufficient_quota`, LangChain's `rateLimitType === "stop"`,
 *   and the quota and billing messages LangChain recognizes
 * - Any other error
 *
 * @param error - The error to check
 * @returns True if the error is a rate limit error
 */
export function isRateLimitError(error: unknown): boolean {
  return classify(error, true);
}

function isHeadersLike(value: unknown): value is { get(name: string): unknown } {
  return typeof readProperty(value, "get") === "function";
}

function readHeader(headers: unknown, name: string): string | null {
  if (typeof headers !== "object" || headers === null) {
    return null;
  }
  if (isHeadersLike(headers)) {
    // Called as a method: a WHATWG Headers object throws when `get` is detached.
    const value = headers.get(name);
    return typeof value === "string" ? value : null;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === "string") {
      return value;
    }
  }
  return null;
}

function parseRetryAfterMs(milliseconds: string | null, retryAfter: string | null) {
  if (milliseconds) {
    const ms = Number.parseInt(milliseconds, 10);
    if (!Number.isNaN(ms) && ms >= 0) {
      return Math.min(ms, MAX_RETRY_AFTER_MS);
    }
  }

  if (retryAfter) {
    const seconds = Number.parseInt(retryAfter, 10);
    if (!Number.isNaN(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
    }

    const date = new Date(retryAfter);
    if (!Number.isNaN(date.getTime())) {
      const ms = date.getTime() - Date.now();
      if (ms >= 0) {
        return Math.min(ms, MAX_RETRY_AFTER_MS);
      }
    }
  }

  return undefined;
}

function retryAfterFromError(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const direct = readProperty(error, "retryAfterMs");
  if (typeof direct === "number" && Number.isFinite(direct) && direct >= 0) {
    return Math.min(direct, MAX_RETRY_AFTER_MS);
  }
  for (const headers of [
    readProperty(error, "headers"),
    readProperty(readProperty(error, "response"), "headers"),
  ]) {
    const delay = parseRetryAfterMs(
      readHeader(headers, "retry-after-ms"),
      readHeader(headers, "retry-after"),
    );
    if (delay !== undefined) {
      return delay;
    }
  }
  return undefined;
}

/**
 * Extracts the Retry-After delay from an error.
 *
 * Reads a numeric `error.retryAfterMs` set by a client, then `error.headers`
 * and `error.response.headers`, each either a WHATWG `Headers` object or a
 * plain record (names are case-insensitive). `retry-after-ms` is read as
 * milliseconds; `retry-after` as seconds or an HTTP date. A wrapper error
 * without a delay falls back to its `error.cause`.
 *
 * @param error - The error to extract from
 * @returns Delay in milliseconds (capped at 10 minutes), or undefined if absent or invalid
 */
export function retryAfterMs(error: unknown): number | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }

  const direct = retryAfterFromError(error);
  if (direct !== undefined) {
    return direct;
  }

  const cause = readProperty(error, "cause");
  if (cause instanceof Error && cause !== error) {
    return retryAfterFromError(cause);
  }

  return undefined;
}

/** Exposes the protected default failed-attempt handler of LangChain's `AsyncCaller`. */
class DefaultHandlerReader extends AsyncCaller {
  get handler(): FailedAttemptHandler {
    return this.onFailedAttempt ?? (() => undefined);
  }
}

const defaultFailedAttemptHandler = new DefaultHandlerReader({}).handler;

/**
 * Failed-attempt handler for a LangChain client's `AsyncCaller`.
 *
 * Rethrows a rate limit error at once, so that the client does not retry it
 * and the rate limiter owns the backoff. Every other error goes to LangChain's
 * default handler, which keeps its own retry rules.
 *
 * @param error - The error thrown by the attempt
 * @throws The same error when it is a rate limit error, or the default handler's decision
 */
export function rethrowRateLimitErrors(error: unknown): void {
  if (isRateLimitError(error)) {
    throw error;
  }
  defaultFailedAttemptHandler(error);
}
