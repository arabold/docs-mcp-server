import { Embeddings } from "@langchain/core/embeddings";
import { OpenAIEmbeddings } from "@langchain/openai";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  TestMeterProvider,
  ThrowingMeterProvider,
} from "../../observability/testMeterProvider";
import { logger } from "../../utils/logger";
import { type RateLimitConfig, RateLimitedEmbeddings } from "./RateLimitedEmbeddings";
import { rethrowRateLimitErrors } from "./rateLimitErrors";

interface Call {
  kind: "query" | "document";
  texts: string[];
  /** Fake-clock time at which the call reached the provider. */
  at: number;
}

interface Hold {
  promise: Promise<void>;
  release: () => void;
}

function createHold(): Hold {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/**
 * Provider fake. Every call is recorded; `behave` decides its outcome and
 * may throw, return at once, or wait on a hold.
 */
class FakeEmbeddings extends Embeddings {
  readonly calls: Call[] = [];
  private readonly holds: Hold[] = [];
  behave: (call: Call, callNumber: number) => Promise<void> | void = async () => {
    const hold = this.holds.shift();
    if (hold) {
      await hold.promise;
    }
  };

  constructor() {
    super({});
  }

  /** The next call that reaches the provider waits until the hold is released. */
  hold(): Hold {
    const hold = createHold();
    this.holds.push(hold);
    return hold;
  }

  private async run(kind: Call["kind"], texts: string[]): Promise<void> {
    const call: Call = { kind, texts, at: Date.now() };
    this.calls.push(call);
    await this.behave(call, this.calls.length);
  }

  async embedQuery(text: string): Promise<number[]> {
    await this.run("query", [text]);
    return [1];
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    await this.run("document", texts);
    return texts.map(() => [1]);
  }
}

function rateLimited(headers?: Record<string, string> | Headers): Error {
  return Object.assign(new Error("429 Too Many Requests"), { status: 429, headers });
}

function createLimiter(
  fake: Embeddings,
  overrides: Partial<RateLimitConfig> = {},
): RateLimitedEmbeddings {
  return new RateLimitedEmbeddings(fake, {
    rateLimitRetryBudgetMs: 600_000,
    ...overrides,
  });
}

/** Lets pending promise callbacks run without moving the clock. */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

function texts(count: number, text = "text"): string[] {
  return Array(count).fill(text);
}

/** Observes the rejection of a call without failing the test on an unhandled rejection. */
function settle<T>(promise: Promise<T>): {
  rejection: () => unknown;
  done: () => boolean;
} {
  let rejection: unknown;
  let done = false;
  promise.then(
    () => {
      done = true;
    },
    (error: unknown) => {
      rejection = error;
      done = true;
    },
  );
  return { rejection: () => rejection, done: () => done };
}

beforeEach(() => {
  vi.useFakeTimers();
  // Jitter factor 1: backoff is exactly 1 s, 2 s, 4 s, ...
  vi.spyOn(Math, "random").mockReturnValue(1);
  vi.mocked(logger.warn).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("RateLimitedEmbeddings routing", () => {
  test("embedQuery passes the text to the wrapped embedQuery", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake);

    const vector = await limiter.embedQuery("hello");

    expect(vector).toEqual([1]);
    expect(fake.calls.map((c) => [c.kind, c.texts])).toEqual([["query", ["hello"]]]);
  });

  test("embedDocuments passes the texts to the wrapped embedDocuments", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake);

    const vectors = await limiter.embedDocuments(["a", "b"]);

    expect(vectors).toEqual([[1], [1]]);
    expect(fake.calls.map((c) => [c.kind, c.texts])).toEqual([["document", ["a", "b"]]]);
  });
});

describe("RateLimitedEmbeddings document calls", () => {
  test("passes parallel calls straight through, without a timer", async () => {
    const fake = new FakeEmbeddings();
    const holds = Array.from({ length: 9 }, () => fake.hold());
    const limiter = createLimiter(fake, { rateLimitRetryBudgetMs: 5 * 60 * 1000 });

    const results = Array.from({ length: 9 }, () => limiter.embedDocuments(texts(100)));
    await flush();

    expect(fake.calls).toHaveLength(9);
    expect(vi.getTimerCount()).toBe(0);
    for (const hold of holds) {
      hold.release();
    }
    await Promise.all(results);
  });

  test("does not let a small batch overtake a blocked head (FIFO)", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxTokensPerMinute: 10 });

    await limiter.embedDocuments(texts(10, "a")); // 10 tokens: the budget
    // The 5-token head must wait for the window, the 1-token batch would fit.
    const results = [
      limiter.embedDocuments(texts(5, "head")),
      limiter.embedDocuments(texts(1, "small")),
    ];
    await flush();
    expect(fake.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all(results);
    expect(fake.calls.map((c) => c.texts[0])).toEqual(["a", "head", "small"]);
  });

  test("arms no timer while idle", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxTokensPerMinute: 1000 });

    await limiter.embedDocuments(["a"]);
    await limiter.embedQuery("b");

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("RateLimitedEmbeddings queries", () => {
  test("runs a query at once while a pause holds document calls", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited({ "retry-after": "30" });
      }
    };
    const limiter = createLimiter(fake);

    const documents = limiter.embedDocuments(["a"]);
    await flush();
    await limiter.embedQuery("q");

    expect(fake.calls.map((c) => c.kind)).toEqual(["document", "query"]);
    await vi.advanceTimersByTimeAsync(30_000);
    await documents;
  });

  test("runs a query at once while the probe call after a pause is in flight", async () => {
    const fake = new FakeEmbeddings();
    const probe = fake.hold();
    fake.behave = async (_call, n) => {
      if (n === 1) {
        throw rateLimited();
      }
      if (n === 2) {
        await probe.promise;
      }
    };
    const limiter = createLimiter(fake);

    const documents = limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(1000);
    await limiter.embedQuery("q");

    expect(fake.calls.map((c) => c.kind)).toEqual(["document", "document", "query"]);
    probe.release();
    await documents;
  });

  test("rejects a rate-limited query at once with the original error and does not retry", async () => {
    const fake = new FakeEmbeddings();
    const error = rateLimited({ "retry-after": "5" });
    fake.behave = () => {
      throw error;
    };
    const limiter = createLimiter(fake);

    const result = settle(limiter.embedQuery("q"));
    await flush();

    expect(result.rejection()).toBe(error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("does not pause document calls when a query is rate-limited", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (call) => {
      if (call.kind === "query") {
        throw rateLimited();
      }
    };
    const limiter = createLimiter(fake);

    await limiter.embedQuery("q").catch(() => undefined);
    await limiter.embedDocuments(["a"]);

    expect(fake.calls.map((c) => c.kind)).toEqual(["query", "document"]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test("rejects a failing query with its error", async () => {
    const fake = new FakeEmbeddings();
    const error = new Error("bad input");
    fake.behave = () => {
      throw error;
    };
    const limiter = createLimiter(fake);

    const result = settle(limiter.embedQuery("q"));
    await flush();

    expect(result.rejection()).toBe(error);
  });

  test("admits a query when the token budget is spent", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxTokensPerMinute: 10 });

    await limiter.embedDocuments(["a".repeat(40)]); // 10 tokens: the budget
    await limiter.embedQuery("abcd");

    expect(fake.calls.map((c) => c.kind)).toEqual(["document", "query"]);
  });

  test("counts query tokens against the document budget", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxTokensPerMinute: 10 });
    await limiter.embedQuery("a".repeat(40)); // 10 tokens

    const documents = limiter.embedDocuments(["abcd"]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fake.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await documents;
    expect(fake.calls).toHaveLength(2);
  });
});

describe("RateLimitedEmbeddings token budget", () => {
  test("holds a batch until the budget frees", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxTokensPerMinute: 100 });
    const start = Date.now();

    await limiter.embedDocuments(texts(50)); // 50 tokens
    await limiter.embedDocuments(texts(50)); // 100 tokens used
    const third = limiter.embedDocuments(texts(50));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fake.calls).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1);
    await third;
    expect(fake.calls[2].at - start).toBe(60_000);
  });

  test("wakes at the expiry of the oldest entry, not after a whole window", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxTokensPerMinute: 100 });
    const start = Date.now();

    await limiter.embedDocuments(["a".repeat(160)]); // 40 tokens at t=0
    await vi.advanceTimersByTimeAsync(30_000);
    await limiter.embedDocuments(["a".repeat(160)]); // 40 tokens at t=30 s
    const third = limiter.embedDocuments(["a".repeat(160)]); // would make 120

    await vi.advanceTimersByTimeAsync(30_000);
    await third;
    expect(fake.calls[2].at - start).toBe(60_000);
  });

  test("runs an estimate larger than the budget when the window is empty", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxTokensPerMinute: 50 });

    await limiter.embedDocuments(texts(100)); // 100 tokens > 50

    expect(fake.calls).toHaveLength(1);
  });

  test("holds an estimate larger than the budget while a document call is in the window", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxTokensPerMinute: 1000 });
    const start = Date.now();

    await limiter.embedDocuments(["a".repeat(400)]); // 100 tokens
    const oversized = limiter.embedDocuments(["a".repeat(8000)]); // 2000 tokens
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fake.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await oversized;
    expect(fake.calls[1].at - start).toBe(60_000);
  });

  test("runs an estimate larger than the budget once the last document call leaves the window, whatever the queries do", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxTokensPerMinute: 1000 });
    const start = Date.now();

    await limiter.embedDocuments(["a".repeat(400)]); // 100 tokens at t=0
    const oversized = limiter.embedDocuments(["a".repeat(8000)]); // 2000 tokens
    for (let i = 0; i < 4; i++) {
      await limiter.embedQuery("abcd"); // a search every 30 s keeps the window non-empty
      await vi.advanceTimersByTimeAsync(30_000);
    }
    await oversized;

    const documents = fake.calls.filter((c) => c.kind === "document");
    expect(documents[1].at).toBe(start + 60_000);
  });

  test("runs a document call queued behind the oversized batch once the batch leaves the window", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxTokensPerMinute: 1000 });
    const start = Date.now();

    await limiter.embedDocuments(["a".repeat(400)]);
    const oversized = limiter.embedDocuments(["a".repeat(8000)]);
    const behind = limiter.embedDocuments(["abcd"]);
    for (let i = 0; i < 5; i++) {
      await limiter.embedQuery("abcd");
      await vi.advanceTimersByTimeAsync(30_000);
    }
    await Promise.all([oversized, behind]);

    const documents = fake.calls.filter((c) => c.kind === "document");
    expect(documents.map((c) => c.texts[0].length)).toEqual([400, 8000, 4]);
    expect(documents[2].at).toBe(start + 120_000);
  });

  test("arms a bounded number of timers for an oversized batch while queries keep arriving", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxTokensPerMinute: 1000 });
    await limiter.embedDocuments(["a".repeat(400)]);
    const timeouts = vi.spyOn(globalThis, "setTimeout");

    const oversized = limiter.embedDocuments(["a".repeat(8000)]);
    for (let i = 0; i < 4; i++) {
      await limiter.embedQuery("abcd");
      await vi.advanceTimersByTimeAsync(30_000);
    }
    await oversized;

    expect(timeouts.mock.calls.length).toBeLessThan(5);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("RateLimitedEmbeddings rate-limit retry", () => {
  test("retries a 429 after the backoff and resolves", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited();
      }
    };
    const limiter = createLimiter(fake);

    const result = limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(999);
    expect(fake.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual([[1]]);
    expect(fake.calls).toHaveLength(2);
  });

  test("doubles the backoff on every attempt of the same call", async () => {
    const fake = new FakeEmbeddings();
    const start = Date.now();
    fake.behave = (_call, n) => {
      if (n <= 3) {
        throw rateLimited();
      }
    };
    const limiter = createLimiter(fake);

    const result = limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(10_000);
    await result;

    expect(fake.calls.map((c) => c.at - start)).toEqual([0, 1000, 3000, 7000]);
  });

  test("applies jitter to the backoff", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fake = new FakeEmbeddings();
    const start = Date.now();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited();
      }
    };
    const limiter = createLimiter(fake);

    const result = limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(1000);
    await result;

    expect(fake.calls[1].at - start).toBe(500);
  });

  test("waits for Retry-After in seconds", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited({ "retry-after": "5" });
      }
    };
    const limiter = createLimiter(fake);

    const result = limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(fake.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(fake.calls).toHaveLength(2);
  });

  test("waits for Retry-After in milliseconds", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited({ "retry-after-ms": "3000" });
      }
    };
    const limiter = createLimiter(fake);

    const result = limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(2999);
    expect(fake.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(fake.calls).toHaveLength(2);
  });

  test("waits for a Retry-After HTTP date", async () => {
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited({
          "retry-after": new Date(Date.now() + 6000).toUTCString(),
        });
      }
    };
    const limiter = createLimiter(fake);

    const result = limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(5999);
    expect(fake.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(fake.calls).toHaveLength(2);
  });

  test("reads Retry-After from a WHATWG Headers object", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited(new Headers({ "retry-after": "5" }));
      }
    };
    const limiter = createLimiter(fake);

    const result = limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(fake.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(fake.calls).toHaveLength(2);
  });

  test("does not shorten the backoff with a smaller Retry-After", async () => {
    const fake = new FakeEmbeddings();
    const start = Date.now();
    fake.behave = (_call, n) => {
      if (n <= 2) {
        throw rateLimited({ "retry-after": "1" });
      }
    };
    const limiter = createLimiter(fake);

    const result = limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(5000);
    await result;

    // Attempt 1 backs off 1 s (Retry-After 1 s), attempt 2 backs off 2 s.
    expect(fake.calls.map((c) => c.at - start)).toEqual([0, 1000, 3000]);
  });

  test("backs off instead of retrying at once on Retry-After 0", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n <= 500) {
        throw rateLimited({ "retry-after": "0" });
      }
    };
    const limiter = createLimiter(fake);

    const result = settle(limiter.embedDocuments(["a"]));
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(result.done()).toBe(true);
    expect(fake.calls.length).toBeLessThan(20);
  });

  test("rejects with the first error once the retry budget is spent", async () => {
    const fake = new FakeEmbeddings();
    const errors: Error[] = [];
    fake.behave = () => {
      const error = rateLimited();
      errors.push(error);
      throw error;
    };
    const limiter = createLimiter(fake, { rateLimitRetryBudgetMs: 5000 });

    const result = settle(limiter.embedDocuments(["a"]));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(errors.length).toBeGreaterThan(1);
    expect(result.rejection()).toBe(errors[0]);
    const attempts = fake.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.calls).toHaveLength(attempts);
  });

  test("keeps a call that arrives during a pause until the pause ends", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited();
      }
    };
    const limiter = createLimiter(fake);

    const first = limiter.embedDocuments(["a"]);
    await flush();
    const second = limiter.embedDocuments(["b"]);
    await vi.advanceTimersByTimeAsync(999);
    expect(fake.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([first, second]);
    expect(fake.calls.map((c) => c.texts[0])).toEqual(["a", "a", "b"]);
  });

  test("logs one warning when several calls extend the same pause", async () => {
    const fake = new FakeEmbeddings();
    const retryAfter = ["2", "3", "5"];
    fake.behave = (_call, n) => {
      if (n <= 3) {
        throw rateLimited({ "retry-after": retryAfter[n - 1] });
      }
    };
    const limiter = createLimiter(fake);

    const results = [
      limiter.embedDocuments(["a"]),
      limiter.embedDocuments(["b"]),
      limiter.embedDocuments(["c"]),
    ];
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all(results);

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  test("does not shorten a running pause", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n <= 2) {
        throw rateLimited({ "retry-after": n === 1 ? "5" : "1" });
      }
    };
    const limiter = createLimiter(fake);

    const results = [limiter.embedDocuments(["a"]), limiter.embedDocuments(["b"])];
    await vi.advanceTimersByTimeAsync(4999);
    expect(fake.calls).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all(results);
  });

  test("logs a warning for each new pause", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n <= 2) {
        throw rateLimited();
      }
    };
    const limiter = createLimiter(fake);

    const result = limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(10_000);
    await result;

    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  test("retries a 429 from the OpenAI SDK without a second client retry", async () => {
    let requests = 0;
    const fetchStub = async (): Promise<Response> => {
      requests++;
      if (requests === 1) {
        return new Response(
          JSON.stringify({ error: { message: "Rate limit reached", type: "requests" } }),
          {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "5" },
          },
        );
      }
      return new Response(
        JSON.stringify({
          object: "list",
          model: "text-embedding-3-small",
          data: [{ object: "embedding", index: 0, embedding: [0.5] }],
          usage: { prompt_tokens: 1, total_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const client = new OpenAIEmbeddings({
      apiKey: "test-key",
      model: "text-embedding-3-small",
      encodingFormat: "float",
      onFailedAttempt: rethrowRateLimitErrors,
      configuration: { fetch: fetchStub },
    });
    const limiter = createLimiter(client);

    const result = limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(requests).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual([[0.5]]);
    expect(requests).toBe(2);
  });
});

describe("RateLimitedEmbeddings with the OpenAI client", () => {
  test("rejects a 429 on a query at once, after one request", async () => {
    let requests = 0;
    const fetchStub = async (): Promise<Response> => {
      requests++;
      return new Response(
        JSON.stringify({ error: { message: "Rate limit reached", type: "requests" } }),
        {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "5" },
        },
      );
    };
    const client = new OpenAIEmbeddings({
      apiKey: "test-key",
      model: "text-embedding-3-small",
      encodingFormat: "float",
      onFailedAttempt: rethrowRateLimitErrors,
      configuration: { fetch: fetchStub },
    });
    const limiter = createLimiter(client);

    const result = settle(limiter.embedQuery("q"));
    await flush();

    expect(result.done()).toBe(true);
    expect(result.rejection()).toMatchObject({ status: 429 });
    expect(requests).toBe(1);
  });
});

describe("RateLimitedEmbeddings probe after a pause", () => {
  test("admits one call when the pause ends and the rest after it succeeds", async () => {
    const fake = new FakeEmbeddings();
    const probe = createHold();
    fake.behave = async (_call, n) => {
      if (n === 1) {
        throw rateLimited();
      }
      if (n === 2) {
        await probe.promise;
      }
    };
    const limiter = createLimiter(fake);

    const first = limiter.embedDocuments(["first"]);
    await flush();
    const results = [
      first,
      limiter.embedDocuments(["b"]),
      limiter.embedDocuments(["c"]),
      limiter.embedDocuments(["d"]),
    ];
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls.map((c) => c.texts[0])).toEqual(["first", "first"]);

    probe.release();
    await Promise.all(results);
    expect(fake.calls.map((c) => c.texts[0])).toEqual(["first", "first", "b", "c", "d"]);
  });

  test("pauses again with a longer backoff when the probe is rate-limited", async () => {
    const fake = new FakeEmbeddings();
    const start = Date.now();
    fake.behave = (_call, n) => {
      if (n <= 2) {
        throw rateLimited();
      }
    };
    const limiter = createLimiter(fake);

    const first = limiter.embedDocuments(["first"]);
    await flush();
    const results = [first, limiter.embedDocuments(["b"])];
    await vi.advanceTimersByTimeAsync(2999);
    expect(fake.calls.map((c) => [c.texts[0], c.at - start])).toEqual([
      ["first", 0],
      ["first", 1000],
    ]);

    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(results);
    expect(fake.calls.map((c) => [c.texts[0], c.at - start])).toEqual([
      ["first", 0],
      ["first", 1000],
      ["first", 3000],
      ["b", 3000],
    ]);
  });

  test("sends few requests to a throttling provider while many calls wait", async () => {
    const fake = new FakeEmbeddings();
    const start = Date.now();
    let throttled = 0;
    fake.behave = () => {
      if (Date.now() - start < 20_000) {
        throttled++;
        throw rateLimited();
      }
    };
    const limiter = createLimiter(fake);

    const results = Array.from({ length: 30 }, (_, i) =>
      limiter.embedDocuments([`t${i}`]),
    );
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await Promise.all(results);

    // The 30 first requests are throttled together; each later pause costs one probe.
    expect(throttled).toBeLessThanOrEqual(36);
  });
});

describe("RateLimitedEmbeddings errors", () => {
  test("rejects a size error with the same error and does not retry", async () => {
    const fake = new FakeEmbeddings();
    const error = new Error("maximum context length exceeded");
    fake.behave = () => {
      throw error;
    };
    const limiter = createLimiter(fake);

    const result = settle(limiter.embedDocuments(["test"]));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(result.rejection()).toBe(error);
    expect(fake.calls).toHaveLength(1);
  });

  test("rejects an error with a 400 status worded as a rate limit at once, without a pause", async () => {
    const fake = new FakeEmbeddings();
    const error = Object.assign(
      new Error("Too many tokens overall, split into more batches."),
      { status: 400 },
    );
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw error;
      }
    };
    const limiter = createLimiter(fake);

    const first = settle(limiter.embedDocuments(["a", "b"]));
    await flush();
    const second = limiter.embedDocuments(["c"]);
    await flush();

    expect(first.rejection()).toBe(error);
    expect(fake.calls.map((c) => c.texts)).toEqual([["a", "b"], ["c"]]);
    await second;
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test("rejects a 413 error at once", async () => {
    const fake = new FakeEmbeddings();
    const error = Object.assign(
      new Error("Request too large: rate limit of 8192 tokens"),
      {
        status: 413,
      },
    );
    fake.behave = () => {
      throw error;
    };
    const limiter = createLimiter(fake);

    const result = settle(limiter.embedDocuments(["test"]));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(result.rejection()).toBe(error);
    expect(fake.calls).toHaveLength(1);
  });

  test("does not retry insufficient_quota", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = () => {
      throw Object.assign(new Error("billing error"), {
        status: 429,
        code: "insufficient_quota",
      });
    };
    const limiter = createLimiter(fake);

    const result = settle(limiter.embedDocuments(["test"]));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(result.done()).toBe(true);
    expect(fake.calls).toHaveLength(1);
  });

  test("does not retry a 429 that reports an exhausted quota", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = () => {
      throw Object.assign(
        new Error(
          "You exceeded your current quota, please check your plan and billing details.",
        ),
        { status: 429 },
      );
    };
    const limiter = createLimiter(fake);

    const result = settle(limiter.embedDocuments(["test"]));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(result.done()).toBe(true);
    expect(fake.calls).toHaveLength(1);
  });

  test("rejects with a thrown non-Error value as it is", async () => {
    const fake = new FakeEmbeddings();
    const thrown = { status: 500, message: "plain object" };
    fake.behave = () => {
      throw thrown;
    };
    const limiter = createLimiter(fake);

    const result = settle(limiter.embedDocuments(["test"]));
    await flush();

    expect(result.rejection()).toBe(thrown);
  });

  test("settles a call with its error when classifying the error throws", async () => {
    const fake = new FakeEmbeddings();
    const error = new Error("opaque");
    Object.defineProperty(error, "message", {
      get() {
        throw new Error("message getter failed");
      },
    });
    fake.behave = () => {
      throw error;
    };
    const limiter = createLimiter(fake);

    const result = settle(limiter.embedDocuments(["test"]));
    await flush();

    expect(result.rejection()).toBe(error);
  });

  test("keeps serving calls after a failed call", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw new Error("bad input");
      }
    };
    const limiter = createLimiter(fake);

    const failed = settle(limiter.embedDocuments(["a"]));
    const next = limiter.embedDocuments(["b"]);
    await flush();

    expect(failed.done()).toBe(true);
    expect(await next).toEqual([[1]]);
  });
});

describe("RateLimitedEmbeddings timers", () => {
  test("arms one timer for a pause and does not spin while the token window holds an expired entry", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 2) {
        throw rateLimited({ "retry-after": "30" });
      }
    };
    const limiter = createLimiter(fake, { maxTokensPerMinute: 1_000_000 });
    await limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(50_000);

    const timeouts = vi.spyOn(globalThis, "setTimeout");
    const second = limiter.embedDocuments(["b"]);
    await flush();
    const third = limiter.embedDocuments(["c"]);
    await vi.advanceTimersByTimeAsync(31_000);
    await Promise.all([second, third]);

    expect(timeouts.mock.calls.length).toBeLessThan(10);
  });

  test("arms no timer while calls wait for the probe, even with an expired token window entry", async () => {
    const fake = new FakeEmbeddings();
    const probe = createHold();
    fake.behave = async (_call, n) => {
      if (n === 1) {
        throw rateLimited();
      }
      if (n === 2) {
        await probe.promise;
      }
    };
    const limiter = createLimiter(fake, { maxTokensPerMinute: 1_000_000 });
    const first = limiter.embedDocuments(["a"]);
    await flush();
    const second = limiter.embedDocuments(["b"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.calls).toHaveLength(2);

    const timeouts = vi.spyOn(globalThis, "setTimeout");
    await vi.advanceTimersByTimeAsync(119_000);
    expect(timeouts).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    probe.release();
    await Promise.all([first, second]);
  });

  test("keeps the process alive while a call waits out a pause", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited({ "retry-after": "30" });
      }
    };
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    const limiter = createLimiter(fake);

    const result = limiter.embedDocuments(["a"]);
    await flush();

    const timer = timeouts.mock.results.at(-1)?.value as NodeJS.Timeout | undefined;
    expect(timer?.hasRef()).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
  });

  test("leaves no timer behind once a paused call has completed", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited({ "retry-after": "30" });
      }
    };
    const limiter = createLimiter(fake, { maxTokensPerMinute: 1000 });

    const result = limiter.embedDocuments(["a"]);
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    await result;

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("RateLimitedEmbeddings metrics", () => {
  let provider: TestMeterProvider;

  beforeEach(() => {
    provider = new TestMeterProvider();
    provider.register();
  });

  afterEach(() => {
    provider.unregister();
  });

  /** The limiter's metric attributes, labelled with a provider name. */
  function limiterFor(fake: Embeddings, providerName: string): RateLimitedEmbeddings {
    return new RateLimitedEmbeddings(
      fake,
      { rateLimitRetryBudgetMs: 600_000 },
      providerName,
    );
  }

  /** The requests counted so far, as `mode/outcome[/error type]=count`, sorted. */
  function requests(): string[] {
    return provider
      .of("docs_mcp.embedding.requests")
      .map((m) => {
        const a = m.attributes;
        const errorType = a["error.type"] ? `/${a["error.type"]}` : "";
        return `${a["docs_mcp.embedding.mode"]}/${a["docs_mcp.outcome"]}${errorType}=${m.value}`;
      })
      .sort();
  }

  test("counts a rate-limited document call, its retry and the final call", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited();
      }
    };
    const limiter = limiterFor(fake, "openai");

    const result = limiter.embedDocuments(["a", "b", "c"]);
    await vi.advanceTimersByTimeAsync(1000);
    await result;

    expect(requests()).toEqual(["document/error/rate_limit=1", "document/ok=1"]);
    expect(
      provider.sum("docs_mcp.embedding.retries", {
        "docs_mcp.embedding.provider": "openai",
      }),
    ).toBe(1);
    // Both attempts sent the three texts
    expect(
      provider.sum("docs_mcp.embedding.texts", { "docs_mcp.embedding.mode": "document" }),
    ).toBe(6);
    for (const m of provider.of("docs_mcp.embedding.requests")) {
      expect(m.attributes["docs_mcp.embedding.provider"]).toBe("openai");
    }
    expect(provider.of("docs_mcp.embedding.duration")).toHaveLength(2);
  });

  test("counts a query by mode and a failed call by its error type", async () => {
    const fake = new FakeEmbeddings();
    const limiter = limiterFor(fake, "gemini");

    await limiter.embedQuery("how do hooks work");
    fake.behave = () => {
      throw new Error("provider down");
    };
    await expect(limiter.embedQuery("again")).rejects.toThrow("provider down");
    fake.behave = () => {
      throw rateLimited();
    };
    await expect(limiter.embedQuery("again")).rejects.toThrow("429");

    expect(requests()).toEqual([
      "query/error/_OTHER=1",
      "query/error/rate_limit=1",
      "query/ok=1",
    ]);
    // A query is never retried
    expect(provider.of("docs_mcp.embedding.retries")).toEqual([]);
  });

  test("counts a document call that failed for another reason as `_OTHER`, without a retry", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = () => {
      throw Object.assign(new Error("400 input too large"), { status: 400 });
    };
    const limiter = limiterFor(fake, "openai");
    const outcome = settle(limiter.embedDocuments(["a"]));

    await flush();

    expect(outcome.done()).toBe(true);
    expect(requests()).toEqual(["document/error/_OTHER=1"]);
    expect(provider.of("docs_mcp.embedding.retries")).toEqual([]);
  });

  test("records nothing for a call that waits in the queue", async () => {
    const fake = new FakeEmbeddings();
    const hold = fake.hold();
    const limiter = limiterFor(fake, "openai");

    const result = limiter.embedDocuments(["a"]);
    await flush();

    expect(requests()).toEqual([]);
    hold.release();
    await result;
    expect(requests()).toEqual(["document/ok=1"]);
  });

  test("labels calls with the unknown provider when none is given", async () => {
    const limiter = createLimiter(new FakeEmbeddings());

    await limiter.embedQuery("q");

    expect(provider.of("docs_mcp.embedding.requests")[0].attributes).toMatchObject({
      "docs_mcp.embedding.provider": "unknown",
    });
  });

  test("never records the text it embeds", async () => {
    const limiter = limiterFor(new FakeEmbeddings(), "openai");

    await limiter.embedQuery("a secret query string");
    await limiter.embedDocuments(["a secret document"]);

    expect(JSON.stringify(provider.measurements)).not.toContain("secret");
  });

  test("returns the vectors of a document call although the meter throws", async () => {
    new ThrowingMeterProvider().register();
    const fake = new FakeEmbeddings();
    const limiter = limiterFor(fake, "openai");

    await expect(limiter.embedDocuments(["a", "b"])).resolves.toEqual([[1], [1]]);

    expect(fake.calls).toHaveLength(1);
  });

  test("returns the vector of a query although the meter throws", async () => {
    new ThrowingMeterProvider().register();
    const fake = new FakeEmbeddings();
    const limiter = limiterFor(fake, "openai");

    await expect(limiter.embedQuery("q")).resolves.toEqual([1]);

    expect(fake.calls).toHaveLength(1);
  });

  test("still retries a rate-limited call although the meter throws", async () => {
    new ThrowingMeterProvider().register();
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited();
      }
    };
    const limiter = limiterFor(fake, "openai");

    const result = limiter.embedDocuments(["a"]);
    await vi.advanceTimersByTimeAsync(1000);

    await expect(result).resolves.toEqual([[1]]);
    expect(fake.calls).toHaveLength(2);
  });

  test("passes a failure of the provider on unchanged although the meter throws", async () => {
    new ThrowingMeterProvider().register();
    const fake = new FakeEmbeddings();
    fake.behave = () => {
      throw new Error("provider down");
    };
    const limiter = limiterFor(fake, "openai");

    await expect(limiter.embedQuery("q")).rejects.toThrow("provider down");
  });
});
