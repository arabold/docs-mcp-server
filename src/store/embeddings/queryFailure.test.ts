import { describe, expect, test } from "vitest";
import {
  describeQueryEmbeddingFailure,
  EmbeddingQueryTimeoutError,
} from "./queryFailure";

function errorWith(message: string, fields: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), fields);
}

describe("describeQueryEmbeddingFailure", () => {
  test("describes a rate limit with the retry time from the headers", () => {
    const failure = describeQueryEmbeddingFailure(
      errorWith("429 Too Many Requests", {
        status: 429,
        headers: { "retry-after": "30" },
      }),
    );

    expect(failure).toMatchObject({
      kind: "rate_limited",
      reason:
        "the embedding provider is rate limiting requests (try again in 30 seconds)",
      message:
        "Keyword-only results: the embedding provider is rate limiting requests (try again in 30 seconds).",
    });
  });

  test("describes a rate limit without retry info when the provider gives none", () => {
    const failure = describeQueryEmbeddingFailure(
      errorWith("429 Too Many Requests", { status: 429 }),
    );

    expect(failure).toMatchObject({
      kind: "rate_limited",
      reason: "the embedding provider is rate limiting requests",
      message: "Keyword-only results: the embedding provider is rate limiting requests.",
    });
  });

  test("describes a timeout with the configured query timeout", () => {
    const failure = describeQueryEmbeddingFailure(
      new EmbeddingQueryTimeoutError(500),
      10_000,
    );

    expect(failure).toMatchObject({
      kind: "timeout",
      reason: "the embedding provider did not answer within 500 ms",
      message:
        "Keyword-only results: the embedding provider did not answer within 500 ms.",
    });
  });

  test("describes a provider timeout that lost its class", () => {
    const timeout = new Error("Request timed out.");
    timeout.name = "TimeoutError";

    const failure = describeQueryEmbeddingFailure(timeout, 10_000);

    expect(failure).toMatchObject({
      kind: "timeout",
      reason: "the embedding provider did not answer within 10 seconds",
      message:
        "Keyword-only results: the embedding provider did not answer within 10 seconds.",
    });
  });

  test("describes an unreachable provider through the error code in its cause", () => {
    const root = errorWith("connect ECONNREFUSED 127.0.0.1:11434", {
      code: "ECONNREFUSED",
    });
    const failure = describeQueryEmbeddingFailure(
      Object.assign(new Error("Connection error."), { cause: root }),
    );

    expect(failure).toMatchObject({
      kind: "unreachable",
      reason: "the embedding provider could not be reached",
      message: "Keyword-only results: the embedding provider could not be reached.",
    });
  });

  test("describes a provider rejection without repeating the provider message", () => {
    const failure = describeQueryEmbeddingFailure(
      errorWith("Unauthorized: invalid key sk-secret at http://10.0.0.5:8080", {
        status: 401,
      }),
    );

    expect(failure).toMatchObject({
      kind: "rejected",
      reason: "the embedding provider rejected the request",
      message: "Keyword-only results: the embedding provider rejected the request.",
    });
    expect(JSON.stringify(failure)).not.toContain("sk-secret");
    expect(JSON.stringify(failure)).not.toContain("10.0.0.5");
  });

  test("treats a non-Error value as a rejected request", () => {
    expect(describeQueryEmbeddingFailure("boom")).toMatchObject({
      kind: "rejected",
      reason: "the embedding provider rejected the request",
    });
  });
});
