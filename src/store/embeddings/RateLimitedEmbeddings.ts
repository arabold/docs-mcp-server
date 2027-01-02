import { Embeddings } from "@langchain/core/embeddings";
import {
  type EmbeddingErrorType,
  type EmbeddingMode,
  recordEmbeddingCall,
  recordEmbeddingRetry,
} from "../../observability/metrics";
import { logger } from "../../utils/logger";
import { isRateLimitError, retryAfterMs } from "./rateLimitErrors";

/** Length of the sliding token window, in milliseconds. */
const TOKEN_WINDOW_MS = 60_000;

/** Longest backoff between retries of a rate-limited call, in milliseconds. */
const MAX_BACKOFF_MS = 60_000;

/**
 * Settings of the rate limiter. Mirrors the `embeddings` section of the app configuration.
 */
export interface RateLimitConfig {
  /**
   * Optional token budget per minute. Tokens are estimated from the text length.
   * When unset, no token budget is enforced. Only document calls wait for the budget.
   * A batch larger than the budget runs once no document call is left in the window.
   */
  maxTokensPerMinute?: number;

  /**
   * Maximum time in milliseconds to spend retrying a rate-limited document call
   * before rejecting it with the original error. The application default is 5 minutes.
   */
  rateLimitRetryBudgetMs: number;
}

interface QueuedCall {
  texts: string[];
  resolve: (result: number[][]) => void;
  reject: (reason: unknown) => void;
  rateLimitStart?: number;
  rateLimitAttempt: number;
  firstError?: unknown;
}

interface TokenWindowEntry {
  time: number;
  tokens: number;
  /** Whether the tokens come from a document call or a query. */
  kind: "document" | "query";
}

/**
 * Wraps any LangChain Embeddings implementation with:
 * - Retry with exponential backoff on rate limits, one probe call after each pause
 * - Optional token-per-minute budget with a sliding window
 *
 * Both apply to document calls. A query goes straight to the client: it never waits
 * for a pause or the budget, and a rate limit rejects it at once with the original error.
 *
 * Applied by EmbeddingFactory to all providers.
 */
export class RateLimitedEmbeddings extends Embeddings {
  private documentQueue: QueuedCall[] = [];
  private pausedUntil = 0;
  private tokenWindow: TokenWindowEntry[] = [];
  private drainTimer: NodeJS.Timeout | null = null;
  /** Set by a rate limit: the next admission is a single probe call. */
  private probePending = false;
  private probeCall: QueuedCall | null = null;

  /**
   * @param embeddings - The client of the provider
   * @param config - The limits to enforce
   * @param provider - The provider of the configured model spec; it labels the metrics
   */
  constructor(
    private readonly embeddings: Embeddings,
    private readonly config: RateLimitConfig,
    private readonly provider: string = "unknown",
  ) {
    super({});
  }

  /**
   * Returns the wrapped embedding client. Callers use it to see the actual
   * provider type behind the limiter.
   */
  get wrappedClient(): Embeddings {
    return this.embeddings;
  }

  /**
   * Estimates the token count from the text length (about 4 characters per token).
   */
  private estimateTokens(texts: string[]): number {
    let total = 0;
    for (const text of texts) {
      total += Math.ceil(text.length / 4);
    }
    return total;
  }

  /**
   * Records one call to the provider in the metrics. A retried call counts again.
   * A failure that is not a rate limit, or that cannot be classified, counts as
   * `_OTHER`. The classification is guarded, not the meter: the caller of this
   * method must still settle the call with the original error.
   *
   * @param mode - Whether documents or a query were embedded
   * @param textCount - The number of texts sent
   * @param startedAt - The `performance.now()` reading when the call started
   * @param failure - What the provider call threw; omit it when the call succeeded
   */
  private recordCall(
    mode: EmbeddingMode,
    textCount: number,
    startedAt: number,
    failure?: { error: unknown },
  ): void {
    let errorType: EmbeddingErrorType | undefined;
    if (failure) {
      errorType = "_OTHER";
      try {
        if (isRateLimitError(failure.error)) {
          errorType = "rate_limit";
        }
      } catch {
        // Counted as `_OTHER`
      }
    }
    recordEmbeddingCall(
      this.provider,
      mode,
      (performance.now() - startedAt) / 1000,
      textCount,
      errorType,
    );
  }

  private purgeTokenWindow(now: number): void {
    const windowStart = now - TOKEN_WINDOW_MS;
    while (this.tokenWindow.length > 0 && this.tokenWindow[0].time <= windowStart) {
      this.tokenWindow.shift();
    }
  }

  /**
   * Returns the time at which the token budget may have room for the call, or null when
   * it has room now. Every entry in the window, queries included, counts towards the
   * budget. An estimate that exceeds the budget runs once no document call is left in
   * the window: query entries do not hold it back, so searches cannot starve it.
   */
  private tokenWaitUntil(call: QueuedCall): number | null {
    const { maxTokensPerMinute } = this.config;
    if (maxTokensPerMinute === undefined) {
      return null;
    }

    this.purgeTokenWindow(Date.now());
    const estimate = this.estimateTokens(call.texts);
    if (estimate > maxTokensPerMinute) {
      // Entries are in time order, so the last document entry is the last to expire.
      for (let i = this.tokenWindow.length - 1; i >= 0; i--) {
        if (this.tokenWindow[i].kind === "document") {
          return this.tokenWindow[i].time + TOKEN_WINDOW_MS;
        }
      }
      return null;
    }

    let used = 0;
    for (const entry of this.tokenWindow) {
      used += entry.tokens;
    }
    if (this.tokenWindow.length === 0 || used + estimate <= maxTokensPerMinute) {
      return null;
    }
    return this.tokenWindow[0].time + TOKEN_WINDOW_MS;
  }

  /**
   * Records the tokens of a call in the window. They stay until the window moves past them.
   */
  private recordTokens(texts: string[], kind: TokenWindowEntry["kind"]): void {
    if (this.config.maxTokensPerMinute !== undefined) {
      const now = Date.now();
      // Purge here too, so a server that only answers queries keeps the window small
      this.purgeTokenWindow(now);
      this.tokenWindow.push({
        time: now,
        tokens: this.estimateTokens(texts),
        kind,
      });
    }
  }

  /**
   * Admits calls from the head of the queue until one is blocked by the token budget.
   * After a rate limit it admits a single call and waits for its outcome.
   *
   * @returns The time at which the head of the queue may fit the token budget, or null
   * when no call waits for it
   */
  private admitDocuments(): number | null {
    while (this.documentQueue.length > 0 && this.probeCall === null) {
      const call = this.documentQueue[0];
      const waitUntil = this.tokenWaitUntil(call);
      if (waitUntil !== null) {
        return waitUntil;
      }
      this.documentQueue.shift();
      if (this.probePending) {
        this.probePending = false;
        this.probeCall = call;
      }
      this.recordTokens(call.texts, "document");
      logger.debug(`Admitted document batch: ${call.texts.length} texts`);
      void this.execute(call);
    }
    return null;
  }

  private clearDrainTimer(): void {
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }

  private armDrainTimer(at: number): void {
    this.clearDrainTimer();
    const timer = setTimeout(
      () => {
        this.drainTimer = null;
        this.drain();
      },
      Math.max(1, at - Date.now()),
    );
    // The timer stays ref'd: it exists only while calls wait, and an unref'd timer
    // would let a CLI process exit in the middle of a pause with work unfinished.
    this.drainTimer = timer;
  }

  /**
   * Admits queued document calls in FIFO order and arms one timer for the next moment
   * that can unblock the queue: the end of a pause, or the expiry of the oldest token
   * window entry when the head waits for tokens. A head larger than the budget waits for
   * the last document entry to expire instead. No timer runs while the queue is empty
   * or waits for the probe call.
   */
  private drain(): void {
    this.clearDrainTimer();
    const now = Date.now();

    if (this.pausedUntil > 0 && this.pausedUntil <= now) {
      this.pausedUntil = 0;
    }

    if (this.pausedUntil > now) {
      if (this.documentQueue.length > 0) {
        this.armDrainTimer(this.pausedUntil);
      }
      return;
    }

    const waitUntil = this.admitDocuments();
    if (waitUntil !== null) {
      this.armDrainTimer(waitUntil);
    }
  }

  /**
   * Runs an admitted call and settles it. A rate limit re-queues the call.
   */
  private async execute(call: QueuedCall): Promise<void> {
    const startedAt = performance.now();
    try {
      const vectors = await this.embeddings.embedDocuments(call.texts);
      this.recordCall("document", call.texts.length, startedAt);
      call.resolve(vectors);
    } catch (error) {
      this.recordCall("document", call.texts.length, startedAt, { error });
      try {
        this.handleError(call, error);
      } catch {
        // The call must settle even if the classification itself fails.
        call.reject(error);
      }
    } finally {
      if (this.probeCall === call) {
        this.probeCall = null;
      }
      this.drain();
    }
  }

  /**
   * Rejects a call with its error, or re-queues it after a rate limit.
   * The pause is set before the caller's `finally` drains the queue.
   */
  private handleError(call: QueuedCall, error: unknown): void {
    if (!isRateLimitError(error)) {
      call.reject(error);
      return;
    }

    const now = Date.now();
    this.probePending = true;
    if (call.rateLimitStart === undefined) {
      call.rateLimitStart = now;
      call.firstError = error;
    }

    // Retry-After is a lower bound: a missing or zero value leaves the backoff.
    const backoff = Math.floor(
      Math.min(1000 * 2 ** call.rateLimitAttempt, MAX_BACKOFF_MS) *
        (0.5 + Math.random() * 0.5),
    );
    const delay = Math.max(retryAfterMs(error) ?? 0, backoff);

    const nextWakeUp = now + delay;
    if (nextWakeUp > call.rateLimitStart + this.config.rateLimitRetryBudgetMs) {
      call.reject(call.firstError);
      return;
    }

    if (this.pausedUntil < nextWakeUp) {
      const wasPaused = this.pausedUntil > now;
      this.pausedUntil = nextWakeUp;
      if (!wasPaused) {
        logger.warn(
          `⚠  Rate-limited by the embedding provider, pausing document embedding requests for ${(delay / 1000).toFixed(1)} s`,
        );
      }
    }

    call.rateLimitAttempt++;
    recordEmbeddingRetry(this.provider);
    this.documentQueue.unshift(call);
  }

  /**
   * Embeds one query text. The call goes straight to the client: it does not wait for a
   * pause or the token budget, and a rate limit error reaches the caller unchanged.
   * The query counts in the token window.
   *
   * @param text - The text to embed
   * @returns The embedding vector
   */
  async embedQuery(text: string): Promise<number[]> {
    this.recordTokens([text], "query");
    const startedAt = performance.now();
    try {
      const vector = await this.embeddings.embedQuery(text);
      this.recordCall("query", 1, startedAt);
      return vector;
    } catch (error) {
      this.recordCall("query", 1, startedAt, { error });
      throw error;
    }
  }

  /**
   * Embeds a batch of document texts. The batch waits while the provider is paused after
   * a rate limit or while the token budget is spent. A rate-limited batch is retried until
   * the retry budget is spent, then rejected with its first error.
   *
   * @param documents - The texts to embed
   * @returns One embedding vector per text
   */
  async embedDocuments(documents: string[]): Promise<number[][]> {
    return new Promise<number[][]>((resolve, reject) => {
      this.documentQueue.push({
        texts: documents,
        resolve,
        reject,
        rateLimitAttempt: 0,
      });
      this.drain();
    });
  }
}
