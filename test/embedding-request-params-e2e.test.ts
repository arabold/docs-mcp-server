/**
 * End-to-end tests for the request settings of the openai embedding provider:
 * `embeddings.documentRequestParams` and `embeddings.queryRequestParams`.
 *
 * Runs real scrapes and searches against a mock site and a mock OpenAI
 * embeddings endpoint (`test/mock-server.ts`), and asserts on the bodies of the
 * requests the endpoint receives. A request whose `input` is an array embeds
 * documents; one whose `input` is a string embeds a search query.
 */

import { http } from "msw";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PipelineJobStatus } from "../src/pipeline/types";
import { server } from "./mock-server";
import { hubPage, leafPage, mockSite } from "./mock-site";
import { usePipelineHarness } from "./pipeline-harness";

const EMBEDDINGS_URL = "https://api.openai.com/v1/embeddings";

/** The body of an embedding request, as the mock endpoint received it. */
type EmbeddingRequest = Record<string, unknown> & { input: string | string[] };

const isDocumentRequest = (body: EmbeddingRequest) => Array.isArray(body.input);

/**
 * Records the body of every request to the embeddings endpoint and passes the
 * request on to the default handler.
 *
 * @param onRequest Called with each body before the default handler answers;
 *   the request waits for the promise it returns.
 * @returns The bodies, in arrival order.
 */
function captureEmbeddingRequests(
  onRequest?: (body: EmbeddingRequest) => Promise<void> | void,
): EmbeddingRequest[] {
  const captured: EmbeddingRequest[] = [];
  server.use(
    http.post(EMBEDDINGS_URL, async ({ request }) => {
      const body = (await request.clone().json()) as EmbeddingRequest;
      captured.push(body);
      await onRequest?.(body);
      return undefined;
    }),
  );
  return captured;
}

/** A promise with the functions that settle it. */
function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeAll(() => {
  vi.stubEnv("OPENAI_API_KEY", "test-key");
  vi.stubEnv("OPENAI_API_BASE", undefined);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

describe("Embedding request params E2E", () => {
  describe("with document and query params configured", () => {
    const DOCUMENT_PARAMS = { input_type: "search_document" };
    const QUERY_PARAMS = { input_type: "search_query", truncate: "END" };
    const site = mockSite("http://embed-params.example.com");
    const h = usePipelineHarness({
      library: "params-lib",
      version: "1.0.0",
      defaults: { url: site.url("/"), maxDepth: 1 },
      embeddingModel: "openai:cohere-embed-v4",
      configure: (config) => {
        config.embeddings.documentRequestParams = DOCUMENT_PARAMS;
        config.embeddings.queryRequestParams = QUERY_PARAMS;
      },
    });

    it("sends the document params with indexed chunks and the query params with a search", async () => {
      site.page("/", leafPage("Alpha", "Tokens are created on the account page."));
      const captured = captureEmbeddingRequests();

      expect((await h.scrape({ maxDepth: 0 })).status).toBe(PipelineJobStatus.COMPLETED);
      const indexing = captured.splice(0);
      await h.search("account tokens");
      const searching = captured.splice(0);

      expect(indexing.length).toBeGreaterThan(0);
      for (const body of indexing) {
        expect(isDocumentRequest(body)).toBe(true);
        expect(body).toMatchObject({ model: "cohere-embed-v4", ...DOCUMENT_PARAMS });
        expect(body).not.toHaveProperty("truncate");
      }
      expect(searching).toHaveLength(1);
      expect(isDocumentRequest(searching[0])).toBe(false);
      expect(searching[0]).toMatchObject({ model: "cohere-embed-v4", ...QUERY_PARAMS });
    });

    it("gives each request the params of its own kind while indexing and a search overlap", async () => {
      const queryArrived = deferred();
      const betaDocArrived = deferred();
      const alphaDocArrived = deferred();
      site
        .page("/", hubPage(["/alpha", "/beta"]))
        .page("/alpha", leafPage("Alpha", "Tokens are created on the account page."))
        .respond("/beta", async () => {
          // Beta is fetched, and so embedded, only once the query is in flight
          await queryArrived.promise;
          return new Response(leafPage("Beta", "Responses are cached for five minutes."), {
            headers: { "content-type": "text/html" },
          });
        });
      const captured = captureEmbeddingRequests(async (body) => {
        const text = JSON.stringify(body.input);
        if (isDocumentRequest(body)) {
          if (text.includes("Alpha")) alphaDocArrived.resolve();
          if (text.includes("Beta")) betaDocArrived.resolve();
        } else {
          // The query request: hold it until Beta's document request has arrived
          queryArrived.resolve();
          await betaDocArrived.promise;
        }
      });

      const jobId = await h.enqueueScrape();
      // Wait for Alpha to be embedded, then run the search
      await alphaDocArrived.promise;
      const results = await h.search("account tokens");
      const job = await h.finish(jobId);

      expect(job.status).toBe(PipelineJobStatus.COMPLETED);
      expect(results.length).toBeGreaterThan(0);
      const queries = captured.filter((body) => !isDocumentRequest(body));
      const documents = captured.filter(isDocumentRequest);
      expect(queries).toHaveLength(1);
      expect(queries[0]).toMatchObject(QUERY_PARAMS);
      expect(documents.length).toBeGreaterThanOrEqual(3);
      for (const body of documents) {
        expect(body).toMatchObject(DOCUMENT_PARAMS);
        expect(body).not.toHaveProperty("truncate");
      }
    });
  });

  describe("without request params", () => {
    const site = mockSite("http://embed-plain.example.com");
    const h = usePipelineHarness({
      library: "plain-lib",
      version: "1.0.0",
      defaults: { url: site.url("/"), maxDepth: 0 },
      embeddingModel: "openai:text-embedding-3-small",
    });

    it("sends only the model, the input and the encoding format", async () => {
      site.page("/", leafPage("Alpha", "Tokens are created on the account page."));
      const captured = captureEmbeddingRequests();

      await h.scrape();
      await h.search("account tokens");

      expect(captured.some(isDocumentRequest)).toBe(true);
      expect(captured.some((body) => !isDocumentRequest(body))).toBe(true);
      for (const body of captured) {
        expect(Object.keys(body).sort()).toEqual(["encoding_format", "input", "model"]);
      }
    });
  });
});
