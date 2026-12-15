import { Embeddings } from "@langchain/core/embeddings";
import { OpenAIEmbeddings } from "@langchain/openai";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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
  /** Texts currently inside a provider call, and the highest value seen. */
  textsInFlight = 0;
  maxTextsInFlight = 0;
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
    this.textsInFlight += texts.length;
    this.maxTextsInFlight = Math.max(this.maxTextsInFlight, this.textsInFlight);
    try {
      await this.behave(call, this.calls.length);
    } finally {
      this.textsInFlight -= texts.length;
    }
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
    maxConcurrentTexts: 10,
    queryReservedTexts: 1,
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

describe("RateLimitedEmbeddings concurrency", () => {
  test("holds back a batch that would exceed the bound", async () => {
    const fake = new FakeEmbeddings();
    const first = fake.hold();
    const second = fake.hold();
    // Document share: 5 - 1 reserved = 4 texts.
    const limiter = createLimiter(fake, { maxConcurrentTexts: 5 });

    const results = [
      limiter.embedDocuments(["a", "b"]),
      limiter.embedDocuments(["c", "d"]),
      limiter.embedDocuments(["e", "f"]),
    ];
    await flush();
    expect(fake.calls).toHaveLength(2);

    first.release();
    await flush();
    expect(fake.calls).toHaveLength(3);

    second.release();
    await Promise.all(results);
  });

  test("admits a batch larger than the bound when nothing else runs, and holds back the next", async () => {
    const fake = new FakeEmbeddings();
    const big = fake.hold();
    const limiter = createLimiter(fake, { maxConcurrentTexts: 3 });

    const results = [limiter.embedDocuments(texts(10)), limiter.embedDocuments(["x"])];
    await flush();
    expect(fake.calls.map((c) => c.texts.length)).toEqual([10]);

    big.release();
    await flush();
    expect(fake.calls.map((c) => c.texts.length)).toEqual([10, 1]);
    await Promise.all(results);
  });

  test("a batch of exactly maxConcurrentTexts completes", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxConcurrentTexts: 5 });

    const vectors = await limiter.embedDocuments(texts(5));

    expect(vectors).toHaveLength(5);
  });

  test("does not let a small batch overtake a blocked head (FIFO)", async () => {
    const fake = new FakeEmbeddings();
    const running = fake.hold();
    // Document share is 4 texts: the 3-text head is blocked, the 1-text batch would fit.
    const limiter = createLimiter(fake, { maxConcurrentTexts: 5 });

    const results = [
      limiter.embedDocuments(texts(3, "running")),
      limiter.embedDocuments(texts(3, "head")),
      limiter.embedDocuments(texts(1, "small")),
    ];
    await flush();
    expect(fake.calls.map((c) => c.texts[0])).toEqual(["running"]);

    running.release();
    await Promise.all(results);
    expect(fake.calls.map((c) => c.texts[0])).toEqual(["running", "head", "small"]);
  });

  test("passes parallel calls through under the default bound, without a timer", async () => {
    const fake = new FakeEmbeddings();
    const holds = Array.from({ length: 9 }, () => fake.hold());
    const limiter = createLimiter(fake, {
      maxConcurrentTexts: 10_000,
      rateLimitRetryBudgetMs: 5 * 60 * 1000,
    });

    const results = Array.from({ length: 9 }, () => limiter.embedDocuments(texts(100)));
    await flush();

    expect(fake.calls).toHaveLength(9);
    expect(vi.getTimerCount()).toBe(0);
    for (const hold of holds) {
      hold.release();
    }
    await Promise.all(results);
  });

  test("bounds the texts in flight, queries and documents together", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = () => new Promise((resolve) => setTimeout(resolve, 100));
    const limiter = createLimiter(fake, {
      maxConcurrentTexts: 10,
      queryReservedTexts: 1,
    });

    const results: Promise<unknown>[] = [];
    for (let i = 0; i < 10; i++) {
      results.push(limiter.embedQuery(`q${i}`));
    }
    results.push(limiter.embedDocuments(texts(9)));
    results.push(limiter.embedDocuments(texts(4)));
    for (let i = 0; i < 6; i++) {
      results.push(limiter.embedQuery(`late${i}`));
    }
    results.push(limiter.embedDocuments(texts(9)));
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all(results);

    expect(fake.maxTextsInFlight).toBeLessThanOrEqual(10);
    expect(fake.calls).toHaveLength(19);
  });

  test("holds a document batch while shared query texts fill the bound", async () => {
    const fake = new FakeEmbeddings();
    const queries = Array.from({ length: 10 }, () => fake.hold());
    const limiter = createLimiter(fake, {
      maxConcurrentTexts: 10,
      queryReservedTexts: 1,
    });

    const results: Promise<unknown>[] = Array.from({ length: 10 }, (_, i) =>
      limiter.embedQuery(`q${i}`),
    );
    results.push(limiter.embedDocuments(texts(2)));
    await flush();
    expect(fake.calls.filter((c) => c.kind === "document")).toHaveLength(0);

    for (const hold of queries) {
      hold.release();
    }
    await Promise.all(results);
    expect(fake.calls.filter((c) => c.kind === "document")).toHaveLength(1);
    expect(fake.maxTextsInFlight).toBeLessThanOrEqual(10);
  });

  test("keeps room for the query reserve beside a document batch", async () => {
    const fake = new FakeEmbeddings();
    const batch = fake.hold();
    const limiter = createLimiter(fake, {
      maxConcurrentTexts: 10,
      queryReservedTexts: 1,
    });

    // 9 document texts fit; a batch of 10 would leave no room for the reserved query.
    const documents = limiter.embedDocuments(texts(9));
    await flush();
    const query = limiter.embedQuery("q");
    await flush();

    expect(fake.calls.map((c) => c.kind)).toEqual(["document", "query"]);
    expect(fake.maxTextsInFlight).toBe(10);
    await query;
    batch.release();
    await documents;
  });

  test("arms no timer while idle", async () => {
    const fake = new FakeEmbeddings();
    const limiter = createLimiter(fake, { maxTokensPerMinute: 1000 });

    await limiter.embedDocuments(["a"]);
    await limiter.embedQuery("b");

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("RateLimitedEmbeddings query reserve", () => {
  test("admits a query while an oversized document batch runs", async () => {
    const fake = new FakeEmbeddings();
    const batch = fake.hold();
    const limiter = createLimiter(fake, { maxConcurrentTexts: 10 });

    const documents = limiter.embedDocuments(texts(20));
    await flush();
    const query = limiter.embedQuery("q");
    await flush();

    expect(fake.calls.map((c) => c.kind)).toEqual(["document", "query"]);
    await query;
    batch.release();
    await documents;
  });

  test("admits a query while documents use their whole share", async () => {
    const fake = new FakeEmbeddings();
    const batch = fake.hold();
    const limiter = createLimiter(fake, { maxConcurrentTexts: 4, queryReservedTexts: 1 });

    const documents = limiter.embedDocuments(texts(3));
    await flush();
    await limiter.embedQuery("q");

    expect(fake.calls.map((c) => c.kind)).toEqual(["document", "query"]);
    batch.release();
    await documents;
  });

  test("holds queries beyond the reserved texts until capacity frees", async () => {
    const fake = new FakeEmbeddings();
    const batch = fake.hold();
    const firstQuery = fake.hold();
    // The oversized batch fills the bound; one query text is reserved.
    const limiter = createLimiter(fake, { maxConcurrentTexts: 3, queryReservedTexts: 1 });

    const documents = limiter.embedDocuments(texts(5));
    await flush();
    const first = limiter.embedQuery("q1");
    const second = limiter.embedQuery("q2");
    await flush();
    expect(fake.calls.map((c) => c.texts[0])).toEqual(["text", "q1"]);

    firstQuery.release();
    await flush();
    expect(fake.calls.map((c) => c.texts[0])).toEqual(["text", "q1", "q2"]);

    batch.release();
    await Promise.all([documents, first, second]);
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

  test("keeps a query behind a pause as well", async () => {
    const fake = new FakeEmbeddings();
    fake.behave = (_call, n) => {
      if (n === 1) {
        throw rateLimited();
      }
    };
    const limiter = createLimiter(fake);

    const first = limiter.embedDocuments(["a"]);
    await flush();
    const query = limiter.embedQuery("q");
    await vi.advanceTimersByTimeAsync(999);
    expect(fake.calls.filter((c) => c.kind === "query")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([first, query]);
    expect(fake.calls.filter((c) => c.kind === "query")).toHaveLength(1);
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
    const limiter = createLimiter(fake, { maxConcurrentTexts: 10_000 });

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
    const limiter = createLimiter(fake, { maxConcurrentTexts: 1, queryReservedTexts: 0 });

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

  test("arms no timer while blocked by concurrency, even with an expired token window entry", async () => {
    const fake = new FakeEmbeddings();
    const running = fake.hold();
    const limiter = createLimiter(fake, {
      maxConcurrentTexts: 2,
      queryReservedTexts: 0,
      maxTokensPerMinute: 1_000_000,
    });
    const first = limiter.embedDocuments(["a", "b"]);
    const second = limiter.embedDocuments(["c"]);
    await flush();

    const timeouts = vi.spyOn(globalThis, "setTimeout");
    await vi.advanceTimersByTimeAsync(119_000);
    expect(timeouts).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    running.release();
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
