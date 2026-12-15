# Design

## Context

`createEmbeddingModel` builds one `Embeddings` client per provider (OpenAI, Vertex AI, Gemini, AWS Bedrock, Azure OpenAI). On the OpenAI client, one `embedDocuments` call with `embeddings.batchSize` texts is one request with an array input. On Bedrock, one text is one request.

The texts in flight follow from three unrelated settings: jobs (`scraper.maxConcurrency`) × pages in parallel per job × texts per batch (`embeddings.batchSize`). With default settings that is 3 × 3 × 100 = 900 texts.

`VectorIndex.embedDocumentsWithRetry` already splits and retries a batch on a size error. A size error has to pass through the limiter with its identity, so that split still runs.

What the clients do today on a rate limit, measured with `@langchain/core` 1.3:

- A 429 without `Retry-After`, or with `Retry-After` above 60 s: one attempt, then the error. This is the `RateLimitCapacityError` in the issue.
- A 429 with `Retry-After` up to 60 s: up to 7 attempts, each waiting for the header.
- Bedrock: the client rewraps the SDK error as a plain `Error` without status or headers, so there are 7 attempts per text, one request per text, and `Retry-After` is never visible.

## Goals / Non-Goals

**Goals:**
- Pause and retry on rate limits, with backoff, jitter and `Retry-After`, until a retry budget is used.
- Bound the texts in flight, with room kept for queries.
- Optionally enforce a token budget per minute.
- Leave a run that is never throttled unchanged.
- Pass size errors and every other error through unchanged.

**Non-Goals:**
- Coordinating several server processes that share a quota.
- A retry budget shared between calls; each call has its own.
- Cancelling queued calls when a job is cancelled; a cancelled job's calls finish their wait.

## Decisions

### Texts are counted, not requests

A request holds 1 to `batchSize` texts, and Bedrock sends one request per text. The texts in flight track the load the provider sees, whatever the client does with them.

### The default bound is effectively off

`maxConcurrentTexts` defaults to 10000. Default settings reach 900 texts in flight, so the bound does not delay a default run. It limits runs that raise `scraper.maxConcurrency` or the batch size. With the defaults, the retry and backoff path is the main fix; the bound and the token budget are for users who know their quota.

`maxTokensPerMinute` is unset: the right value depends on the provider's quota, and a wrong default would throttle users who never hit a limit.

`rateLimitRetryBudgetMs` is 5 minutes. The backoff doubles from 1 s up to a cap of 60 s, so the budget covers a throttle that lasts several minutes, and a longer outage fails the job with the provider's error.

### The query reserve ignores the token budget

A query is one text and is needed for a search that a user waits for. Queries count against the token window but never wait for it, and they are admitted while the query texts in flight are below `queryReservedTexts`, even when an oversized document batch is running alone. A document call is admitted only while the texts in flight (queries included), its own texts and the unused part of the reserve add up to at most `maxConcurrentTexts`, so the bound holds for every text in flight and a reserved query never pushes the total over it. A document batch that never fits runs when nothing else is in flight; queries within the reserve still run beside it, the one case in which the bound is exceeded. Running documents and the token budget do not hold a query back; a pause does.

`queryReservedTexts` must be lower than `maxConcurrentTexts`; otherwise the document limit would drop to one text, and the configuration rejects the value.

### One probe call after each pause

When a pause ends, every waiting call would hit the provider at once and be throttled again. The limiter admits one call, resumes the others when it completes, and pauses again, with a longer backoff, when the probe is rate limited.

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
~ VectorIndex.ts                       # passes the embeddings settings to the factory
  embeddings/
+   RateLimitedEmbeddings.ts           # bounded texts, token window, pause, retry, probe
+   RateLimitedEmbeddings.test.ts
+   rateLimitErrors.ts                 # classification, Retry-After, client failed-attempt handler
+   rateLimitErrors.test.ts
~   EmbeddingFactory.ts                # wraps every provider; clients rethrow rate limit errors
~   EmbeddingFactory.test.ts
~ VectorIndex.test.ts                  # the factory receives the settings; size and rate limit errors
src/utils/
~ config.ts                            # four keys, range check, legacy-defaults check on five keys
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

A size error leaves the limiter with its identity and reaches `embedDocumentsWithRetry`. A rate limit error never does until the retry budget is used.

```ts
interface RateLimitConfig {
  maxConcurrentTexts: number;
  maxTokensPerMinute?: number;
  queryReservedTexts: number;
  rateLimitRetryBudgetMs: number;
}

class RateLimitedEmbeddings extends Embeddings {
  constructor(embeddings: Embeddings, config: RateLimitConfig);
}

function isRateLimitError(error: unknown): boolean;
function retryAfterMs(error: unknown): number | undefined;
function rethrowRateLimitErrors(error: unknown): void;
```

Error contract:

- `RateLimitedEmbeddings` rejects a call with the first rate limit error it saw once the retry budget is used, with any other error as it is, and with a thrown non-`Error` value as it is. A failure inside the classification rejects the call with the original error; a call always settles.
- `isRateLimitError` returns false for quota and billing errors, for `rateLimitType: "stop"`, and for anything that is not an `Error`. It follows `error.cause` one level.
- `retryAfterMs` returns undefined for a missing, negative, past or unreadable header.

Constraints:

- The factory wraps every provider, with the default settings when none are given.
- Admission is first in, first out per kind, queries before documents. A call larger than its limit runs when nothing of its kind is in flight.
- The pause is process-wide. The first rate limit of a pause logs one warning with the wait in seconds.
- The drain timer exists only while calls wait for a pause or for the token window, and it keeps the process alive: an unreferenced timer would let a CLI scrape exit with work unfinished.
- The retry budget is per call, measured from its first rate limit error.
