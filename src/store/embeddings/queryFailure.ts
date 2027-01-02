import type { SearchFallbackWarning } from "../types";
import { isRateLimitError, retryAfterMs } from "./rateLimitErrors";

/** Default time in milliseconds that one query embedding attempt may take. */
export const DEFAULT_QUERY_TIMEOUT_MS = 10_000;

/**
 * Thrown when a query embedding attempt does not finish within
 * `embeddings.queryTimeoutMs`.
 */
export class EmbeddingQueryTimeoutError extends Error {
  /**
   * @param timeoutMs - Time in milliseconds the attempt was allowed to take.
   */
  constructor(public readonly timeoutMs: number) {
    super(`Query embedding timed out after ${timeoutMs} ms`);
    this.name = "EmbeddingQueryTimeoutError";
  }
}

/** The kind of failure that made a search return keyword-only results. */
export type QueryEmbeddingFailureKind =
  "rate_limited" | "timeout" | "unreachable" | "rejected";

/** A classified query embedding failure, with user-facing warning text. */
export interface QueryEmbeddingFailure extends SearchFallbackWarning {
  kind: QueryEmbeddingFailureKind;
}

const UNREACHABLE_CODES = new Set([
  "econnrefused",
  "enotfound",
  "eai_again",
  "econnreset",
  "ehostunreach",
  "enetunreach",
  "epipe",
  "ehostdown",
  "enetdown",
  "und_err_socket",
]);

const TIMEOUT_CODES = new Set([
  "etimedout",
  "esockettimedout",
  "econnaborted",
  "und_err_connect_timeout",
  "und_err_headers_timeout",
  "und_err_body_timeout",
]);

const TIMEOUT_MESSAGE = /\btimed?\s?out\b|\btimeout\b|did not answer in time/i;
const UNREACHABLE_MESSAGE =
  /\b(?:econnrefused|enotfound|eai_again|econnreset|ehostunreach|enetunreach|epipe|ehostdown|enetdown)\b|fetch failed|connection (?:error|refused|reset)|socket hang up|getaddrinfo|network (?:error|is unreachable)|no such host/i;

/** One error in the cause chain, with string fields read safely. */
interface ErrorDetails {
  error: Error;
  name: string;
  message: string;
  code: string;
}

function readStringProperty(value: unknown, key: string): string {
  if (typeof value !== "object" || value === null) {
    return "";
  }
  try {
    const field = (value as Record<string, unknown>)[key];
    return typeof field === "string" ? field : "";
  } catch {
    return "";
  }
}

function readErrorDetails(error: unknown, seen: Set<unknown>): ErrorDetails[] {
  if (!(error instanceof Error) || seen.has(error)) {
    return [];
  }
  seen.add(error);
  const details: ErrorDetails[] = [
    {
      error,
      name: error.name.toLowerCase(),
      message: error.message.toLowerCase(),
      code: readStringProperty(error, "code").toLowerCase(),
    },
  ];
  let cause: unknown;
  try {
    cause = (error as Error & { cause?: unknown }).cause;
  } catch {
    cause = undefined;
  }
  return details.concat(readErrorDetails(cause, seen));
}

function formatDuration(ms: number): string {
  if (ms >= 1000) {
    const seconds = ms / 1000;
    return `${Number.isInteger(seconds) ? seconds : Number(seconds.toFixed(1))} seconds`;
  }
  return `${ms} ms`;
}

function retryDelayText(delayMs: number): string {
  return delayMs <= 0 ? "try again now" : `try again in ${formatDuration(delayMs)}`;
}

function isTimeoutFailure(details: ErrorDetails[]): boolean {
  return details.some(
    (detail) =>
      detail.error instanceof EmbeddingQueryTimeoutError ||
      TIMEOUT_CODES.has(detail.code) ||
      detail.name.includes("timeout") ||
      TIMEOUT_MESSAGE.test(detail.message),
  );
}

function isUnreachableFailure(details: ErrorDetails[]): boolean {
  return details.some(
    (detail) =>
      UNREACHABLE_CODES.has(detail.code) ||
      detail.name.includes("apiconnectionerror") ||
      detail.name.includes("connectionerror") ||
      UNREACHABLE_MESSAGE.test(detail.message),
  );
}

/**
 * Classifies a failed query embedding into a short, user-facing warning. The
 * provider's own error text is deliberately left out; callers log it on the
 * server.
 *
 * @param error - The error thrown by the query embedding call.
 * @param timeoutMs - The configured query timeout, used in the timeout notice.
 * @returns The failure kind and the keyword-only warning text.
 */
export function describeQueryEmbeddingFailure(
  error: unknown,
  timeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
): QueryEmbeddingFailure {
  try {
    const details = readErrorDetails(error, new Set());
    const timeoutError = details.find(
      (detail) => detail.error instanceof EmbeddingQueryTimeoutError,
    )?.error as EmbeddingQueryTimeoutError | undefined;
    const effectiveTimeoutMs = timeoutError?.timeoutMs ?? timeoutMs;
    let kind: QueryEmbeddingFailureKind;
    let reason: string;

    if (isTimeoutFailure(details)) {
      kind = "timeout";
      reason = `the embedding provider did not answer within ${formatDuration(effectiveTimeoutMs)}`;
    } else if (isRateLimitError(error)) {
      kind = "rate_limited";
      reason = "the embedding provider is rate limiting requests";
      const delay = retryAfterMs(error);
      if (delay !== undefined) {
        reason += ` (${retryDelayText(delay)})`;
      }
    } else if (isUnreachableFailure(details)) {
      kind = "unreachable";
      reason = "the embedding provider could not be reached";
    } else {
      kind = "rejected";
      reason = "the embedding provider rejected the request";
    }

    return {
      kind,
      reason,
      message: `Keyword-only results: ${reason}.`,
    };
  } catch {
    const reason = "the embedding provider rejected the request";
    return {
      kind: "rejected",
      reason,
      message: `Keyword-only results: ${reason}.`,
    };
  }
}
