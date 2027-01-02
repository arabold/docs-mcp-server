import { describe, expect, test } from "vitest";
import {
  isRateLimitError,
  rethrowRateLimitErrors,
  retryAfterMs,
} from "./rateLimitErrors";

/**
 * Creates an Error with extra fields for testing rate limit error detection.
 */
function createErrorWithFields(message: string, fields: Record<string, unknown>): Error {
  return Object.assign(new Error(message), fields);
}

describe("isRateLimitError", () => {
  test("HTTP 429 on status property", () => {
    const error = createErrorWithFields("Error", { status: 429 });
    expect(isRateLimitError(error)).toBe(true);
  });

  test("HTTP 429 on statusCode property", () => {
    const error = createErrorWithFields("Error", { statusCode: 429 });
    expect(isRateLimitError(error)).toBe(true);
  });

  test("HTTP 429 on response.status property", () => {
    const error = createErrorWithFields("Error", { response: { status: 429 } });
    expect(isRateLimitError(error)).toBe(true);
  });

  test("HTTP 429 on $metadata.httpStatusCode property", () => {
    const error = createErrorWithFields("Error", { $metadata: { httpStatusCode: 429 } });
    expect(isRateLimitError(error)).toBe(true);
  });

  test("RateLimitError name", () => {
    const error = new Error("Error");
    error.name = "RateLimitError";
    expect(isRateLimitError(error)).toBe(true);
  });

  test("ThrottlingException code", () => {
    const error = createErrorWithFields("Error", { code: "ThrottlingException" });
    expect(isRateLimitError(error)).toBe(true);
  });

  test("ThrottledException code", () => {
    const error = createErrorWithFields("Error", { code: "ThrottledException" });
    expect(isRateLimitError(error)).toBe(true);
  });

  test("TooManyRequestsException code", () => {
    const error = createErrorWithFields("Error", { code: "TooManyRequestsException" });
    expect(isRateLimitError(error)).toBe(true);
  });

  test("RESOURCE_EXHAUSTED string status", () => {
    const error = createErrorWithFields("Error", { status: "RESOURCE_EXHAUSTED" });
    expect(isRateLimitError(error)).toBe(true);
  });

  test("RESOURCE_EXHAUSTED code", () => {
    const error = createErrorWithFields("Error", { code: "RESOURCE_EXHAUSTED" });
    expect(isRateLimitError(error)).toBe(true);
  });

  test("a rate limit message that also names 429 returns true", () => {
    const error = new Error("HTTP 429 rate limit exceeded");
    expect(isRateLimitError(error)).toBe(true);
  });

  test("rate limit in message", () => {
    const error = new Error("Rate limit exceeded");
    expect(isRateLimitError(error)).toBe(true);
  });

  test("too many requests in message", () => {
    const error = new Error("Too many requests");
    expect(isRateLimitError(error)).toBe(true);
  });

  test("too many tokens in message", () => {
    const error = new Error("Too many tokens");
    expect(isRateLimitError(error)).toBe(true);
  });

  test("resource exhausted in message", () => {
    const error = new Error("RESOURCE_EXHAUSTED: Quota exceeded");
    expect(isRateLimitError(error)).toBe(true);
  });

  test("throttl in message", () => {
    const error = new Error("Throttled by provider");
    expect(isRateLimitError(error)).toBe(true);
  });

  test("error.cause one level down is checked", () => {
    const cause = new Error("429 Too many requests");
    const error = createErrorWithFields("Wrapper", { cause });
    expect(isRateLimitError(error)).toBe(true);
  });

  test.each([400, 413, 422, 500, 503])(
    "status %i with a rate limit message returns false",
    (status) => {
      const error = createErrorWithFields(
        "Too many tokens overall, split into more batches. Rate limit of 8192 tokens.",
        { status },
      );
      expect(isRateLimitError(error)).toBe(false);
    },
  );

  test.each([
    ["statusCode", { statusCode: 400 }],
    ["response.status", { response: { status: 413 } }],
    ["$metadata.httpStatusCode", { $metadata: { httpStatusCode: 400 } }],
  ])("a non-429 %s with a rate limit message returns false", (_field, fields) => {
    const error = createErrorWithFields("Too many tokens, rate limit", fields);
    expect(isRateLimitError(error)).toBe(false);
  });

  test("a non-429 status with a rate limit name returns false", () => {
    const error = createErrorWithFields("Error", {
      status: 400,
      name: "ThrottlingException",
    });
    expect(isRateLimitError(error)).toBe(false);
  });

  test("a non-429 status wrapping a rate limit cause returns false", () => {
    const cause = createErrorWithFields("Too many requests", { status: 429 });
    const error = createErrorWithFields("Wrapper", { status: 500, cause });
    expect(isRateLimitError(error)).toBe(false);
  });

  test("insufficient_quota code returns false", () => {
    const error = createErrorWithFields("Error", { code: "insufficient_quota" });
    expect(isRateLimitError(error)).toBe(false);
  });

  test("insufficient_quota in message returns false", () => {
    const error = new Error("insufficient_quota: billing error");
    expect(isRateLimitError(error)).toBe(false);
  });

  test("size error returns false", () => {
    const error = new Error("maximum context length exceeded");
    expect(isRateLimitError(error)).toBe(false);
  });

  test("malformed input returns false", () => {
    const error = new Error("Malformed input request: expected maxLength");
    expect(isRateLimitError(error)).toBe(false);
  });

  test("4290 chars in message returns false", () => {
    const error = new Error("Text is 4290 chars long");
    expect(isRateLimitError(error)).toBe(false);
  });

  test("a bare 429 in a message without a status returns false", () => {
    const error = new Error("Unexpected token at position 429");
    expect(isRateLimitError(error)).toBe(false);
  });

  test("the word limits inside another word returns false", () => {
    const error = new Error("cannot generate limits for this input");
    expect(isRateLimitError(error)).toBe(false);
  });

  test.each(["rate limit", "rate_limit", "rate-limit", "ratelimit", "Rate limits"])(
    "%s in message",
    (phrase) => {
      expect(isRateLimitError(new Error(`Request hit the ${phrase} exceeded`))).toBe(
        true,
      );
    },
  );

  test("429 with a quota message returns false", () => {
    const error = createErrorWithFields(
      "You exceeded your current quota, please check your plan and billing details.",
      { status: 429 },
    );
    expect(isRateLimitError(error)).toBe(false);
  });

  test("429 that LangChain marks as quota exhausted returns false", () => {
    const error = createErrorWithFields("Too many requests", {
      status: 429,
      rateLimitType: "stop",
    });
    expect(isRateLimitError(error)).toBe(false);
  });

  test("Bedrock error that lost its status is still a rate limit", () => {
    const error = new Error(
      "An error occurred while embedding documents with Bedrock: Too many tokens, please wait before trying again.",
    );
    expect(isRateLimitError(error)).toBe(true);
  });

  test("a cyclic cause does not recurse forever", () => {
    const error = new Error("boom");
    Object.assign(error, { cause: error });
    expect(isRateLimitError(error)).toBe(false);
  });

  test("a rate limit two causes down returns false", () => {
    const deepest = new Error("429 Too many requests");
    const middle = createErrorWithFields("Middle", { cause: deepest });
    const top = createErrorWithFields("Top", { cause: middle });
    expect(isRateLimitError(top)).toBe(false);
  });

  test("non-Error returns false", () => {
    expect(isRateLimitError("string")).toBe(false);
    expect(isRateLimitError(null)).toBe(false);
    expect(isRateLimitError(undefined)).toBe(false);
    expect(isRateLimitError(42)).toBe(false);
  });
});

describe("retryAfterMs", () => {
  test("retry-after-ms header as number", () => {
    const error = createErrorWithFields("Error", {
      headers: { "retry-after-ms": "5000" },
    });
    expect(retryAfterMs(error)).toBe(5000);
  });

  test("retry-after header as seconds", () => {
    const error = createErrorWithFields("Error", { headers: { "retry-after": "10" } });
    expect(retryAfterMs(error)).toBe(10_000);
  });

  test("retry-after header as HTTP date", () => {
    const futureTime = Date.now() + 15_000;
    const futureDate = new Date(futureTime).toUTCString();
    const error = createErrorWithFields("Error", {
      headers: { "retry-after": futureDate },
    });
    const result = retryAfterMs(error);
    expect(result).toBeGreaterThan(14_000);
    expect(result).toBeLessThan(16_000);
  });

  test("headers-like object with its own get method (case-insensitive)", () => {
    const headers = new Map([["Retry-After", "8"]]);
    const headersWithGet = Object.assign(headers, {
      get: (key: string) => {
        for (const [k, v] of headers.entries()) {
          if (k.toLowerCase() === key.toLowerCase()) {
            return v;
          }
        }
        return null;
      },
    });
    const error = createErrorWithFields("Error", { headers: headersWithGet });
    expect(retryAfterMs(error)).toBe(8000);
  });

  test("plain object headers case-insensitive", () => {
    const error = createErrorWithFields("Error", { headers: { "Retry-After": "12" } });
    expect(retryAfterMs(error)).toBe(12_000);
  });

  test("reads a WHATWG Headers object", () => {
    const error = createErrorWithFields("Error", {
      headers: new Headers({ "retry-after": "5" }),
    });
    expect(retryAfterMs(error)).toBe(5000);
  });

  test("reads retry-after-ms from a WHATWG Headers object", () => {
    const error = createErrorWithFields("Error", {
      headers: new Headers({ "retry-after-ms": "1500" }),
    });
    expect(retryAfterMs(error)).toBe(1500);
  });

  test("reads headers from error.response", () => {
    const error = createErrorWithFields("Error", {
      response: { headers: new Headers({ "retry-after": "7" }) },
    });
    expect(retryAfterMs(error)).toBe(7000);
  });

  test("reads a numeric retryAfterMs property", () => {
    const error = createErrorWithFields("Error", { retryAfterMs: 2500 });
    expect(retryAfterMs(error)).toBe(2500);
  });

  test("reads headers from the cause of a wrapper error", () => {
    const cause = createErrorWithFields("Error", {
      headers: { "retry-after": "4" },
    });
    const error = createErrorWithFields("Wrapper", { cause });
    expect(retryAfterMs(error)).toBe(4000);
  });

  test("returns 0 for Retry-After 0", () => {
    const error = createErrorWithFields("Error", { headers: { "retry-after": "0" } });
    expect(retryAfterMs(error)).toBe(0);
  });

  test("caps at 10 minutes", () => {
    const error = createErrorWithFields("Error", { headers: { "retry-after": "900" } });
    expect(retryAfterMs(error)).toBe(10 * 60 * 1000);
  });

  test("caps retry-after-ms at 10 minutes", () => {
    const error = createErrorWithFields("Error", {
      headers: { "retry-after-ms": String(20 * 60 * 1000) },
    });
    expect(retryAfterMs(error)).toBe(10 * 60 * 1000);
  });

  test("ignores negative values", () => {
    const error = createErrorWithFields("Error", { headers: { "retry-after": "-5" } });
    expect(retryAfterMs(error)).toBeUndefined();
  });

  test("ignores past HTTP date", () => {
    const pastTime = Date.now() - 10_000;
    const pastDate = new Date(pastTime).toUTCString();
    const error = createErrorWithFields("Error", {
      headers: { "retry-after": pastDate },
    });
    expect(retryAfterMs(error)).toBeUndefined();
  });

  test("no headers returns undefined", () => {
    const error = new Error("Error");
    expect(retryAfterMs(error)).toBeUndefined();
  });

  test("non-Error returns undefined", () => {
    expect(retryAfterMs("string")).toBeUndefined();
    expect(retryAfterMs(null)).toBeUndefined();
  });
});

describe("rethrowRateLimitErrors", () => {
  function thrownBy(error: unknown): unknown {
    try {
      rethrowRateLimitErrors(error);
    } catch (thrown) {
      return thrown;
    }
    return undefined;
  }

  test("rethrows a rate limit error as it is", () => {
    const error = createErrorWithFields("Too many requests", { status: 429 });
    expect(thrownBy(error)).toBe(error);
  });

  test("rethrows a Bedrock throttling error", () => {
    const error = createErrorWithFields("Too many tokens, please wait", {
      name: "ThrottlingException",
    });
    expect(thrownBy(error)).toBe(error);
  });

  test("leaves a server error to the client's retries", () => {
    const error = createErrorWithFields("Internal Server Error", { status: 500 });
    expect(thrownBy(error)).toBeUndefined();
  });

  test("ends the client's retries for a client error through LangChain's handler", () => {
    const error = createErrorWithFields("Unauthorized", { status: 401 });
    expect(thrownBy(error)).toBe(error);
  });
});
