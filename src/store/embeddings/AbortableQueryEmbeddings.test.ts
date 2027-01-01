import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Embeddings } from "@langchain/core/embeddings";
import { describe, expect, test, vi } from "vitest";
import {
  AbortableGoogleGenerativeAIEmbeddings,
  AbortableVertexAIEmbeddings,
} from "./AbortableQueryEmbeddings";
import { FixedDimensionEmbeddings } from "./FixedDimensionEmbeddings";
import { EmbeddingQueryTimeoutError } from "./queryFailure";
import { RateLimitedEmbeddings } from "./RateLimitedEmbeddings";

class UnusedDocumentEmbeddings extends Embeddings {
  constructor() {
    super({});
  }

  async embedQuery(): Promise<number[]> {
    throw new Error("document client query should not be used");
  }

  async embedDocuments(): Promise<number[][]> {
    return [];
  }
}

describe("AbortableQueryEmbeddings", () => {
  test("aborts a Gemini query request and closes its connection on timeout", async () => {
    let requests = 0;
    let closedConnections = 0;
    const server = createServer((req) => {
      requests++;
      req.resume();
      req.socket.on("close", () => {
        closedConnections++;
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    try {
      const base = new AbortableGoogleGenerativeAIEmbeddings({
        apiKey: "test-key",
        model: "gemini-embedding-001",
        baseUrl: `http://127.0.0.1:${port}`,
      });
      const queryClient = new FixedDimensionEmbeddings(
        base,
        1536,
        "gemini:gemini-embedding-001",
        true,
      );
      const limiter = new RateLimitedEmbeddings(
        new UnusedDocumentEmbeddings(),
        { rateLimitRetryBudgetMs: 1000, queryTimeoutMs: 150 },
        queryClient,
      );

      const started = Date.now();
      const pending = limiter.embedQuery("hello").catch((error: unknown) => error);
      await vi.waitFor(() => expect(requests).toBe(1), { timeout: 2000 });
      const error = await pending;

      expect(error).toBeInstanceOf(EmbeddingQueryTimeoutError);
      expect(Date.now() - started).toBeLessThan(2000);
      await vi.waitFor(() => expect(closedConnections).toBeGreaterThanOrEqual(1), {
        timeout: 2000,
        interval: 20,
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("passes the abort signal and query parameters to a Vertex connection", async () => {
    const vertex = new AbortableVertexAIEmbeddings({
      model: "text-embedding-004",
      apiKey: "test-key",
    });
    const request = vi.fn(async () => ({
      data: {
        predictions: [
          {
            embeddings: {
              statistics: { token_count: 1, truncated: false },
              values: [0.25, 0.5],
            },
          },
        ],
      },
      status: 200,
      statusText: "OK",
      headers: {},
      config: {},
      request: { responseURL: "http://example.test" },
    }));
    Reflect.set(vertex, "connection", { platform: "gcp", request });
    const controller = new AbortController();

    const vector = await vertex.embedQueryWithSignal("hello", controller.signal);

    expect(vector).toEqual([0.25, 0.5]);
    expect(request).toHaveBeenCalledWith([{ content: "hello" }], expect.any(Object), {
      signal: controller.signal,
    });
  });
});
