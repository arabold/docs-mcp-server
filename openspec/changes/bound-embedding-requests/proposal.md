# Proposal

## Why

When several indexing jobs run at once and an embedding provider throttles the server (HTTP 429, rate limit errors), a failed `embedDocuments` call fails its job. The server does not pause, back off or retry on rate limits. The client library retries only in some cases: a 429 without a usable `Retry-After` header fails on the first attempt with OpenAI-style clients, and AWS Bedrock clients retry each text several times in a row without seeing the header. A run with many pages in parallel can exceed a tokens-per-minute quota even when every single request stays within the other limits.

## What Changes

- Every embedding provider is wrapped in a limiter. It retries rate-limited document calls with exponential backoff and jitter, honouring `Retry-After` as a lower bound on the wait (`embeddings.rateLimitRetryBudgetMs`), and optionally enforces a token budget per minute (`embeddings.maxTokensPerMinute`).
- Query embeddings skip the limiter's pause and retry loop. A query never waits while indexing is paused, and a query that is rate-limited fails at once with the provider's error, so search can fall back to full-text search.
- The limiter owns rate-limit retries for documents: the provider clients rethrow rate limit errors at once instead of retrying them. Billing and quota errors fail without a retry.
- After a pause, the limiter admits one document call and resumes the others when it completes, so a provider that still throttles sees one request.
- Defaults leave a run that is never throttled with the same call pattern and no added delay: `maxTokensPerMinute` is unset and document calls are not bounded in number.
- Each server process applies its own limits.

## Capabilities

### Modified Capabilities
- `embedding-generation`: rate-limit retry for document calls with a retry budget that ends in the original error, an optional token budget per minute, and queries that fail fast.

## Impact

- `src/store/embeddings/EmbeddingFactory.ts`: wraps every provider in the limiter and sets the client's failed-attempt handling.
- `src/store/embeddings/RateLimitedEmbeddings.ts` (new): the limiter.
- `src/store/embeddings/rateLimitErrors.ts` (new): rate limit classification, `Retry-After` extraction and the client's failed-attempt handler.
- `src/store/VectorIndex.ts`: passes the embeddings settings to the factory and looks through the limiter to see whether the client truncates vectors.
- `src/utils/config.ts`: two new keys, and a fix that keeps the legacy-defaults check on its five original keys.
- `docs/setup/configuration.md`, `docs/guides/embedding-models.md`: the settings and the rate limit behaviour.
- No schema migration and no new dependency. A run that is never throttled is unchanged; a throttled run pauses and retries instead of failing.
