import { Embeddings } from "@langchain/core/embeddings";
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
   * Maximum number of texts in flight (queries and documents) across all callers in this process.
   * A batch larger than its share runs when nothing else is in flight, so it never deadlocks;
   * queries still use their reserve beside it.
   */
  maxConcurrentTexts: number;

  /**
   * Optional token budget per minute. Tokens are estimated from the text length.
   * When unset, no token budget is enforced. Only document calls wait for the budget.
   */
  maxTokensPerMinute?: number;

  /**
   * Query texts that are admitted regardless of running document calls, so
   * search is not queued behind indexing. Document calls share the remaining
   * `maxConcurrentTexts - queryReservedTexts` texts.
   */
  queryReservedTexts: number;

  /**
   * Maximum time in milliseconds to spend retrying a rate-limited call
   * before rejecting it with the original error. The application default is 5 minutes.
   */
  rateLimitRetryBudgetMs: number;
}

interface QueuedCall {
  texts: string[];
  kind: "query" | "document";
  resolve: (result: number[][]) => void;
  reject: (reason: unknown) => void;
  rateLimitStart?: number;
  rateLimitAttempt: number;
  firstError?: unknown;
}

interface TokenWindowEntry {
  time: number;
  tokens: number;
}

type Blocker = "concurrency" | "tokens";

/**
 * Wraps any LangChain Embeddings implementation with:
 * - Bounded concurrency (texts in flight)
 * - Optional token-per-minute budget with a sliding window
 * - Query capacity reservation
 * - Retry with exponential backoff on rate limits, one probe call after each pause
 *
 * Applied by EmbeddingFactory to all providers.
 */
export class RateLimitedEmbeddings extends Embeddings {
  private queryTextsInFlight = 0;
  private documentTextsInFlight = 0;
  private queryQueue: QueuedCall[] = [];
  private documentQueue: QueuedCall[] = [];
  private pausedUntil = 0;
  private tokenWindow: TokenWindowEntry[] = [];
  private drainTimer: NodeJS.Timeout | null = null;
  /** Set by a rate limit: the next admission is a single probe call. */
  private probePending = false;
  private probeCall: QueuedCall | null = null;

  constructor(
    private readonly embeddings: Embeddings,
    private readonly config: RateLimitConfig,
  ) {
    super({});
  }

  /**
   * Returns the wrapped embedding client. Exposed so tests can assert on the
   * actual provider type after the factory wraps it.
   */
  get wrappedClient(): Embeddings {
    return this.embeddings;
  }

  private get textsInFlight(): number {
    return this.queryTextsInFlight + this.documentTextsInFlight;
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

  private purgeTokenWindow(now: number): void {
    const windowStart = now - TOKEN_WINDOW_MS;
    while (this.tokenWindow.length > 0 && this.tokenWindow[0].time <= windowStart) {
      this.tokenWindow.shift();
    }
  }

  /**
   * Returns what blocks a call from being admitted, or null when it can run.
   *
   * Queries use their reserved texts or the shared capacity, and ignore the
   * token budget. Documents wait until all texts in flight, queries included, plus the
   * unused query reserve leave room for them, and for the token budget.
   * A document batch that never fits runs when nothing is in flight.
   */
  private blockedBy(call: QueuedCall): Blocker | null {
    const n = call.texts.length;
    const { maxConcurrentTexts, queryReservedTexts, maxTokensPerMinute } = this.config;

    if (call.kind === "query") {
      const reserved = this.queryTextsInFlight < queryReservedTexts;
      const shared = this.textsInFlight + n <= maxConcurrentTexts;
      return reserved || shared ? null : "concurrency";
    }

    // Every text in flight counts, queries included, and the unused part of the query
    // reserve stays free so that a reserved query never pushes the total over the bound.
    const reserveLeft = Math.max(0, queryReservedTexts - this.queryTextsInFlight);
    if (
      this.textsInFlight > 0 &&
      this.textsInFlight + n + reserveLeft > maxConcurrentTexts
    ) {
      return "concurrency";
    }

    if (maxTokensPerMinute !== undefined) {
      this.purgeTokenWindow(Date.now());
      let used = 0;
      for (const entry of this.tokenWindow) {
        used += entry.tokens;
      }
      // An oversized estimate runs when the window is empty.
      if (
        this.tokenWindow.length > 0 &&
        used + this.estimateTokens(call.texts) > maxTokensPerMinute
      ) {
        return "tokens";
      }
    }

    return null;
  }

  /**
   * Admits a call: reserves capacity and records its tokens in the window.
   */
  private admit(call: QueuedCall): void {
    if (call.kind === "query") {
      this.queryTextsInFlight += call.texts.length;
    } else {
      this.documentTextsInFlight += call.texts.length;
    }

    if (this.config.maxTokensPerMinute !== undefined) {
      this.tokenWindow.push({
        time: Date.now(),
        tokens: this.estimateTokens(call.texts),
      });
    }

    logger.debug(
      `Admitted ${call.kind} batch: ${call.texts.length} texts, ${this.textsInFlight} in flight`,
    );
  }

  /**
   * Releases a call's concurrency capacity (the spent token budget stays in the window).
   */
  private release(call: QueuedCall): void {
    if (call.kind === "query") {
      this.queryTextsInFlight -= call.texts.length;
    } else {
      this.documentTextsInFlight -= call.texts.length;
    }
  }

  /**
   * Admits calls from the head of a queue until one is blocked.
   * After a rate limit it admits a single call and waits for its outcome.
   *
   * @returns What blocks the head of the queue, or null
   */
  private admitFrom(queue: QueuedCall[]): Blocker | null {
    while (queue.length > 0 && this.probeCall === null) {
      const call = queue[0];
      const blocker = this.blockedBy(call);
      if (blocker !== null) {
        return blocker;
      }
      queue.shift();
      if (this.probePending) {
        this.probePending = false;
        this.probeCall = call;
      }
      this.admit(call);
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
   * Admits queued calls (queries first, then documents, FIFO within each kind) and
   * arms one timer for the next moment that can unblock the queues: the end of a
   * pause, or the expiry of the oldest token window entry when the head document
   * waits for tokens. No timer runs while the queues are empty or wait for a running call.
   */
  private drain(): void {
    this.clearDrainTimer();
    const now = Date.now();

    if (this.pausedUntil > 0 && this.pausedUntil <= now) {
      this.pausedUntil = 0;
    }

    const hasQueue = this.queryQueue.length > 0 || this.documentQueue.length > 0;
    if (this.pausedUntil > now) {
      if (hasQueue) {
        this.armDrainTimer(this.pausedUntil);
      }
      return;
    }

    this.admitFrom(this.queryQueue);
    const documentBlocker = this.admitFrom(this.documentQueue);

    if (documentBlocker === "tokens" && this.tokenWindow.length > 0) {
      this.armDrainTimer(this.tokenWindow[0].time + TOKEN_WINDOW_MS);
    }
  }

  /**
   * Runs an admitted call and settles it. A rate limit re-queues the call.
   */
  private async execute(call: QueuedCall): Promise<void> {
    try {
      let result: number[][];
      if (call.kind === "query") {
        result = [await this.embeddings.embedQuery(call.texts[0])];
      } else {
        result = await this.embeddings.embedDocuments(call.texts);
      }
      call.resolve(result);
    } catch (error) {
      try {
        this.handleError(call, error);
      } catch {
        // The call must settle even if the classification itself fails.
        call.reject(error);
      }
    } finally {
      this.release(call);
      if (this.probeCall === call) {
        this.probeCall = null;
      }
      this.drain();
    }
  }

  /**
   * Rejects a call with its error, or re-queues it after a rate limit.
   * The pause is set before the caller's `finally` drains the queues.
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
          `⚠️  Rate-limited by the embedding provider, pausing embedding requests for ${(delay / 1000).toFixed(1)} s`,
        );
      }
    }

    call.rateLimitAttempt++;
    if (call.kind === "query") {
      this.queryQueue.unshift(call);
    } else {
      this.documentQueue.unshift(call);
    }
  }

  private enqueue(call: QueuedCall): void {
    if (call.kind === "query") {
      this.queryQueue.push(call);
    } else {
      this.documentQueue.push(call);
    }
    this.drain();
  }

  /**
   * Embeds one query text. Waits while the provider is paused after a rate limit,
   * but not for running document calls or the token budget.
   *
   * @param text - The text to embed
   * @returns The embedding vector
   */
  async embedQuery(text: string): Promise<number[]> {
    return new Promise<number[]>((resolve, reject) => {
      this.enqueue({
        texts: [text],
        kind: "query",
        resolve: (results) => resolve(results[0]),
        reject,
        rateLimitAttempt: 0,
      });
    });
  }

  /**
   * Embeds a batch of document texts within the concurrency and token limits.
   * A rate-limited batch is retried until the retry budget is spent, then
   * rejected with its first error.
   *
   * @param documents - The texts to embed
   * @returns One embedding vector per text
   */
  async embedDocuments(documents: string[]): Promise<number[][]> {
    return new Promise<number[][]>((resolve, reject) => {
      this.enqueue({
        texts: documents,
        kind: "document",
        resolve,
        reject,
        rateLimitAttempt: 0,
      });
    });
  }
}
