/**
 * End-to-end tests for the size of the chunks a JSON page produces.
 *
 * Every chunk is embedded in one piece, so a chunk longer than the embedding
 * model accepts fails the page. These tests index JSON pages through a real
 * scrape while the OpenAI embeddings endpoint answers like Amazon Bedrock
 * Titan Text v2: it rejects an input longer than 50,000 characters with a
 * `400 Malformed input request: expected maxLength` error.
 */

import { HttpResponse, http } from "msw";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PipelineJobStatus } from "../src/pipeline/types";
import { server } from "./mock-server";
import { mockSite } from "./mock-site";
import { usePipelineHarness } from "./pipeline-harness";

const EMBEDDINGS_URL = "https://api.openai.com/v1/embeddings";
const BEDROCK_MAX_LENGTH = 50_000;

/** Records the length of every embedding input and rejects an oversized one the way Bedrock does. */
function bedrockEmbeddings(): number[] {
  const inputLengths: number[] = [];
  server.use(
    http.post(EMBEDDINGS_URL, async ({ request }) => {
      const body = (await request.clone().json()) as { input: string | string[] };
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      inputLengths.push(...inputs.map((input) => input.length));
      const tooLong = inputs.find((input) => input.length > BEDROCK_MAX_LENGTH);
      if (tooLong === undefined) return undefined; // the default handler answers
      return HttpResponse.json(
        {
          error: {
            type: "invalid_request_error",
            message: `Malformed input request: expected maxLength: ${BEDROCK_MAX_LENGTH}, actual: ${tooLong.length}, please reformat your input and try again.`,
          },
        },
        { status: 400 },
      );
    }),
  );
  return inputLengths;
}

/** A JSON document of about 100,000 characters, cut off at 60,000. */
function truncatedJson(): string {
  const document = JSON.stringify({
    items: Array.from({ length: 3000 }, (_, i) => ({ id: i, name: `item ${i}` })),
  });
  return document.slice(0, 60_000);
}

describe("JSON chunk size E2E", () => {
  const site = mockSite("http://json-docs.example.com");
  const h = usePipelineHarness({
    library: "json-lib",
    version: "1.0.0",
    defaults: { url: site.url("/data.json"), maxDepth: 0 },
    embeddingModel: "openai:text-embedding-3-small",
  });

  beforeAll(() => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubEnv("OPENAI_API_BASE", undefined);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("indexes a 60,000-character invalid JSON page in chunks the embedding model accepts", async () => {
    const lengths = bedrockEmbeddings();
    site.page("/data.json", truncatedJson(), { type: "application/json" });

    const job = await h.scrape();

    expect(job.status).toBe(PipelineJobStatus.COMPLETED);
    expect(await h.storedUrls()).toEqual([site.url("/data.json")]);
    expect(lengths.length).toBeGreaterThan(1);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(
      h.config.splitter.maxChunkSize + 1000, // the page's title and path are added to each chunk
    );
  });

  it("indexes a page whose chunk is still too long for the model by embedding its beginning", async () => {
    // Sizes above the model's limit let one chunk of the page reach the provider
    h.config.splitter.preferredChunkSize = 80_000;
    h.config.splitter.maxChunkSize = 80_000;
    const lengths = bedrockEmbeddings();
    site.page("/data.json", truncatedJson(), { type: "application/json" });

    const job = await h.scrape();

    expect(job.status).toBe(PipelineJobStatus.COMPLETED);
    expect(await h.storedUrls()).toEqual([site.url("/data.json")]);
    // The provider rejected the whole chunk first, and the text that it accepted is shorter
    expect(Math.max(...lengths)).toBeGreaterThan(BEDROCK_MAX_LENGTH);
    expect(lengths.at(-1)).toBeLessThanOrEqual(BEDROCK_MAX_LENGTH);
    // The chunk is stored whole, with the page's beginning in it
    expect(await h.contentOf(site.url("/data.json"))).toContain('{"items":[{"id":0');
  });
});
