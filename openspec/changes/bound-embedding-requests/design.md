# Design

## Context

`createEmbeddingModel` builds one `Embeddings` client per provider (OpenAI, Vertex AI, Gemini, AWS Bedrock, Azure OpenAI). On the OpenAI client, one `embedDocuments` call with `embeddings.batchSize` texts is one request with an array input. On Bedrock, one text is one request.

`VectorIndex.embedDocumentsWithRetry` already splits and retries a batch on a size error. A size error has to pass through the limiter with its identity, so that split still runs.

What the clients do today on a rate limit, measured with `@langchain/core` 1.3:

- A 429 without `Retry-After`, or with `Retry-After` above 60 s: one attempt, then the error. This is the `RateLimitCapacityError` in the issue.
- A 429 with `Retry-After` up to 60 s: up to 7 attempts, each waiting for the header.
- Bedrock: the client rewraps the SDK error as a plain `Error` without status or headers, so there are 7 attempts per text, one request per text, and `Retry-After` is never visible.

## Goals / Non-Goals

**Goals:**
- Pause and retry document calls on rate limits, with backoff, jitter and `Retry-After`, until a retry budget is used.
- Optionally enforce a token budget per minute.
- Never make a query wait for a pause, and fail a rate-limited query at once.
- Leave a run that is never throttled unchanged.
- Pass size errors and every other error through unchanged.

**Non-Goals:**
- Bounding the texts in flight. A provider quota is a token or request rate, which the token budget and the retry loop address.
- Coordinating several server processes that share a quota.
- A retry budget shared between calls; each call has its own.
- Cancelling queued calls when a job is cancelled; a cancelled job's calls finish their wait.

## Decisions

### Queries bypass the pause and the retry loop

A user waits for a search, and since #674 `searchVersionContent` falls back to full-text search when the query embedding fails. A query therefore goes straight to the client. It does not wait while indexing is paused, and a query that is rate-limited fails at once with the provider's error, which reaches the caller unchanged. A query does not start a pause, because the next document call finds out for itself. The startup dimension check (`embedQuery("test")` against `initTimeoutMs`) surfaces the real 429 instead of a connection timeout.

The factory's `onFailedAttempt` handler makes the client rethrow a 429 at once, which is what a query needs. Other errors still go through LangChain's default handler and its retries, as before.

A query counts in the token window, since it uses the provider's quota, but it never waits for the budget.

### Document calls have no concurrency bound

The limiter does not bound the texts in flight. A document call goes straight to the client unless a pause, the probe call or the token budget holds it. Calls that wait run first in, first out, so a small batch does not overtake a larger one at the head.

`maxTokensPerMinute` is unset: the right value depends on the provider's quota, and a wrong default would throttle users who never hit a limit.

`rateLimitRetryBudgetMs` is 5 minutes. The backoff doubles from 1 s up to a cap of 60 s, so the budget covers a throttle that lasts several minutes, and a longer outage fails the job with the provider's error.

The token budget treats an estimate larger than the budget as runnable once no document call is left in the window. Queries do not hold it back, so a server that answers a search at least once a minute cannot keep a large batch waiting forever. Window entries record whether they come from a document call or a query.

### One probe call after each pause

When a pause ends, every waiting call would hit the provider at once and be throttled again. The limiter admits one document call, resumes the others when it completes, and pauses again, with a longer backoff, when the probe is rate limited.

### `Retry-After` is a lower bound

The wait is the larger of `Retry-After` and the jittered backoff. A header of `0` or an unreadable header leaves the backoff, so the limiter never retries in a tight loop. The header is read from `error.headers` and `error.response.headers`, as a `Headers` object or a plain record, and capped at 10 minutes.

### The limiter owns rate-limit retries

The client's own retries sit inside the limiter's call, so a 429 would be retried up to 7 times before the limiter sees it, and on Bedrock without the header. The factory gives each client an `onFailedAttempt` handler that rethrows a rate limit error at once and passes every other error to LangChain's default handler, which keeps its rules for non-retryable errors.

### Classification reuses LangChain

The limiter calls LangChain's `classifyRateLimitError` and its `stop` action to exclude quota and billing errors, which waiting does not fix. It adds the status and name patterns of the providers it supports, and message patterns for errors without a status. An error with an HTTP status other than 429 is never a rate limit, whatever its message, and a bare "429" in a message does not count.

### Scope is one process

Each process tracks its own calls. Processes that share a quota each set `maxTokensPerMinute` to a part of it. Coordinating them needs shared state, which this change does not add.

## Program Design

```
src/store/
~ VectorIndex.ts                       # passes the embeddings settings; looks through the limiter for truncation
  embeddings/
+   RateLimitedEmbeddings.ts           # token window, pause, retry, probe; queries bypass them
+   RateLimitedEmbeddings.test.ts
+   rateLimitErrors.ts                 # classification, Retry-After, client failed-attempt handler
+   rateLimitErrors.test.ts
~   EmbeddingFactory.ts                # wraps every provider; clients rethrow rate limit errors
~   EmbeddingFactory.test.ts
~ VectorIndex.test.ts                  # the factory receives the settings; truncation behind the limiter; startup probe
src/utils/
~ config.ts                            # two keys, legacy-defaults check on five keys
~ config.test.ts
docs/
~ setup/configuration.md
~ guides/embedding-models.md
```

Retry scope of one embedding call:

```
VectorIndex.embedDocumentsWithRetry()      # splits the batch on a size error
  RateLimitedEmbeddings.embedDocuments()   # queues, admits, pauses, retries rate limits
    LangChain AsyncCaller                  # onFailedAttempt rethrows a rate limit error: no client retry
      provider SDK request
```

A size error leaves the limiter with its identity and reaches `embedDocumentsWithRetry`. A rate limit error never does until the retry budget is used. A query skips the limiter's queue and goes to the client directly.

```ts
interface RateLimitConfig {
  maxTokensPerMinute?: number;
  rateLimitRetryBudgetMs: number;
}

class RateLimitedEmbeddings extends Embeddings {
  constructor(embeddings: Embeddings, config: RateLimitConfig);
  get wrappedClient(): Embeddings;
}

function isRateLimitError(error: unknown): boolean;
function retryAfterMs(error: unknown): number | undefined;
function rethrowRateLimitErrors(error: unknown): void;
```

Error contract:

- `RateLimitedEmbeddings` rejects a document call with the first rate limit error it saw once the retry budget is used, with any other error as it is, and with a thrown non-`Error` value as it is. It rejects a query with whatever the client throws. A failure inside the classification rejects the call with the original error; a call always settles.
- `isRateLimitError` returns false for quota and billing errors, for `rateLimitType: "stop"`, and for anything that is not an `Error`. It follows `error.cause` one level.
- `retryAfterMs` returns undefined for a missing, negative, past or unreadable header.

Constraints:

- The factory wraps every provider, with the default settings when none are given.
- Waiting document calls are admitted first in, first out. A call whose token estimate exceeds the budget runs once no document call is left in the window.
- The pause holds document calls only, and is process-wide. The first rate limit of a pause logs one warning with the wait in seconds.
- The drain timer exists only while document calls wait for a pause or for the token window, and it keeps the process alive: an unreferenced timer would let a CLI scrape exit with work unfinished.
- The retry budget is per call, measured from its first rate limit error.
