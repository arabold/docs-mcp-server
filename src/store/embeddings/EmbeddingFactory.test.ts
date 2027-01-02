import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { BedrockEmbeddings } from "@langchain/aws";
import { Embeddings } from "@langchain/core/embeddings";
import { VertexAIEmbeddings } from "@langchain/google-vertexai";
import { AzureOpenAIEmbeddings, OpenAIEmbeddings } from "@langchain/openai";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { loadConfig } from "../../utils/config";
import { MissingCredentialsError } from "../errors";
import { isAbortableQueryEmbeddings } from "./AbortableQueryEmbeddings";
import type { EmbeddingProvider } from "./EmbeddingConfig";
import { createEmbeddingModel } from "./EmbeddingFactory";
import { FixedDimensionEmbeddings } from "./FixedDimensionEmbeddings";
import { PerModeOpenAIEmbeddings } from "./PerModeOpenAIEmbeddings";
import { RateLimitedEmbeddings } from "./RateLimitedEmbeddings";

// Suppress logger output during tests

// Mock process.env for each test
const originalEnv = process.env;
const appConfig = loadConfig();
const runtimeConfig = {
  vectorDimension: appConfig.embeddings.vectorDimension,
  config: appConfig.embeddings,
};

beforeEach(() => {
  vi.stubGlobal("process", {
    env: {
      OPENAI_API_KEY: "test-openai-key",
      GOOGLE_APPLICATION_CREDENTIALS: "credentials.json",
      GOOGLE_API_KEY: "test-gemini-key",
      BEDROCK_AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "test-aws-key",
      AWS_SECRET_ACCESS_KEY: "test-aws-secret",
      AZURE_OPENAI_API_KEY: "test-azure-key",
      AZURE_OPENAI_API_INSTANCE_NAME: "test-instance",
      AZURE_OPENAI_API_DEPLOYMENT_NAME: "test-deployment",
      AZURE_OPENAI_API_VERSION: "2024-02-01",
    },
  });
});

afterEach(() => {
  vi.stubGlobal("process", { env: originalEnv });
  vi.resetModules();
});

/** Returns the provider client inside the rate limiter. */
function unwrap(model: Embeddings): Embeddings {
  expect(model).toBeInstanceOf(RateLimitedEmbeddings);
  if (!(model instanceof RateLimitedEmbeddings)) {
    throw new Error("Expected the client to be wrapped in the rate limiter");
  }
  return model.wrappedClient;
}

/** Returns the separate client the limiter uses for search queries. */
function queryClientOf(model: Embeddings): Embeddings {
  const query: unknown = Reflect.get(model, "queryEmbeddings");
  if (!(query instanceof Embeddings)) {
    throw new Error("Expected the model to hold a separate query client");
  }
  return query;
}

/** Returns the retry caller of a provider client, looking through the dimension wrapper. */
function callerOf(client: Embeddings): Embeddings["caller"] {
  const inner = client instanceof FixedDimensionEmbeddings ? innerOf(client) : client;
  return inner.caller;
}

function innerOf(client: FixedDimensionEmbeddings): Embeddings {
  const inner: unknown = Reflect.get(client, "embeddings");
  if (!(inner instanceof Embeddings)) {
    throw new Error("Expected the dimension wrapper to hold a client");
  }
  return inner;
}

describe("createEmbeddingModel", () => {
  /** A client class `toBeInstanceOf` can check. */
  type EmbeddingsClass = abstract new (...args: never[]) => Embeddings;

  // Typed as a complete record so that adding a provider without adding it here
  // fails typecheck. This is the testable form of "every supported provider has a
  // model-creation branch" — the invariant `sagemaker` violated for a year.
  const PROVIDER_CLIENTS: Record<
    EmbeddingProvider,
    { spec: string; client: EmbeddingsClass; fields: Record<string, unknown> }
  > = {
    openai: {
      spec: "openai:text-embedding-3-small",
      client: OpenAIEmbeddings,
      fields: { modelName: "text-embedding-3-small" },
    },
    vertex: {
      spec: "vertex:text-embedding-004",
      client: VertexAIEmbeddings,
      fields: { model: "text-embedding-004" },
    },
    // Gemini supports MRL, so DocumentStore may truncate its vectors
    gemini: {
      spec: "gemini:gemini-embedding-exp-03-07",
      client: FixedDimensionEmbeddings,
      fields: { allowTruncate: true },
    },
    aws: {
      spec: "aws:amazon.titan-embed-text-v1",
      client: BedrockEmbeddings,
      fields: { model: "amazon.titan-embed-text-v1" },
    },
    microsoft: {
      spec: "microsoft:test-deployment",
      client: AzureOpenAIEmbeddings,
      fields: { azureOpenAIApiDeploymentName: "test-deployment" },
    },
  };

  test("creates the client of the provider a model spec names", () => {
    const cases: [
      label: string,
      spec: string,
      client: EmbeddingsClass,
      fields: Record<string, unknown>,
    ][] = [
      ...Object.entries(PROVIDER_CLIENTS).map(
        ([provider, { spec, client, fields }]): [
          string,
          string,
          EmbeddingsClass,
          Record<string, unknown>,
        ] => [`the ${provider} provider`, spec, client, fields],
      ),
      [
        "an unprefixed model name (default provider)",
        "text-embedding-3-small",
        OpenAIEmbeddings,
        { modelName: "text-embedding-3-small" },
      ],
      // Only the known provider prefixes claim the segment before the first colon;
      // everything else is a model name served by an OpenAI-compatible endpoint.
      [
        "an unrecognized prefix",
        "unknown:model",
        OpenAIEmbeddings,
        { modelName: "unknown:model" },
      ],
      [
        "the withdrawn sagemaker prefix",
        "sagemaker:my-endpoint",
        OpenAIEmbeddings,
        { modelName: "sagemaker:my-endpoint" },
      ],
    ];

    for (const [label, spec, client, fields] of cases) {
      const unwrapped = unwrap(createEmbeddingModel(spec, runtimeConfig));
      expect.soft(unwrapped, label).toBeInstanceOf(client);
      expect.soft(unwrapped, label).toMatchObject(fields);
    }
  });

  test("throws MissingCredentialsError when a provider's credentials are missing", () => {
    const cases: [label: string, spec: string, env: Record<string, string>][] = [
      ["OpenAI, unprefixed, without OPENAI_API_KEY", "text-embedding-3-small", {}],
      ["OpenAI without OPENAI_API_KEY", "openai:text-embedding-3-small", {}],
      [
        "Vertex AI without GOOGLE_APPLICATION_CREDENTIALS",
        "vertex:text-embedding-004",
        {},
      ],
      ["Gemini without GOOGLE_API_KEY", "gemini:gemini-embedding-exp-03-07", {}],
      ["AWS Bedrock without credentials", "aws:amazon.titan-embed-text-v1", {}],
      [
        "Azure OpenAI without only AZURE_OPENAI_API_INSTANCE_NAME",
        "microsoft:text-embedding-ada-002",
        {
          AZURE_OPENAI_API_KEY: "test-azure-key",
          AZURE_OPENAI_API_DEPLOYMENT_NAME: "test-deployment",
          AZURE_OPENAI_API_VERSION: "2024-02-01",
        },
      ],
    ];

    for (const [label, spec, env] of cases) {
      vi.stubGlobal("process", { env });
      expect
        .soft(() => createEmbeddingModel(spec, runtimeConfig), label)
        .toThrow(MissingCredentialsError);
    }
  });

  test("should create AWS Bedrock embeddings with only AWS_PROFILE set", () => {
    vi.stubGlobal("process", {
      env: {
        AWS_PROFILE: "test-profile",
        BEDROCK_AWS_REGION: "us-east-1",
      },
    });
    const model = createEmbeddingModel("aws:amazon.titan-embed-text-v1", runtimeConfig);
    const unwrapped = unwrap(model);
    expect(unwrapped).toBeInstanceOf(BedrockEmbeddings);
    expect(unwrapped).toMatchObject({
      model: "amazon.titan-embed-text-v1",
    });
  });

  describe("rate limiter", () => {
    test("wraps the client when no config is given", () => {
      const model = createEmbeddingModel("openai:text-embedding-3-small", {
        vectorDimension: 1536,
      });

      expect(unwrap(model)).toBeInstanceOf(OpenAIEmbeddings);
    });

    test("applies the limits of the given config", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const model = createEmbeddingModel("openai:text-embedding-3-small", {
          vectorDimension: 1536,
          config: { ...appConfig.embeddings, maxTokensPerMinute: 1 },
        });
        const embedDocuments = vi
          .spyOn(unwrap(model), "embedDocuments")
          .mockImplementation(async (texts) => texts.map(() => [1]));

        await model.embedDocuments(["a"]);
        const second = model.embedDocuments(["b"]);
        await vi.advanceTimersByTimeAsync(59_999);
        expect(embedDocuments).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        await second;
        expect(embedDocuments).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    describe("client retries", () => {
      const rateLimited = () =>
        Object.assign(new Error("429 Too Many Requests"), {
          status: 429,
          headers: { "retry-after": "1" },
        });

      test.each(["openai", "vertex", "gemini", "aws", "microsoft"] as const)(
        "the %s client does not retry a 429, which is left to the limiter",
        async (provider) => {
          const caller = callerOf(
            unwrap(createEmbeddingModel(PROVIDER_CLIENTS[provider].spec, runtimeConfig)),
          );
          const error = rateLimited();
          let attempts = 0;

          const result = await caller
            .call(async () => {
              attempts++;
              throw error;
            })
            .catch((thrown: unknown) => thrown);

          expect(result).toBe(error);
          expect(attempts).toBe(1);
        },
      );

      test("the client still retries a server error", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const caller = callerOf(
            unwrap(createEmbeddingModel("openai:text-embedding-3-small", runtimeConfig)),
          );
          let attempts = 0;

          const result = caller.call(async () => {
            attempts++;
            if (attempts === 1) {
              throw Object.assign(new Error("Internal Server Error"), { status: 500 });
            }
            return "ok";
          });
          await vi.advanceTimersByTimeAsync(10_000);

          expect(await result).toBe("ok");
          expect(attempts).toBe(2);
        } finally {
          vi.useRealTimers();
        }
      });

      test("the client does not retry an authentication error", async () => {
        const caller = callerOf(
          unwrap(createEmbeddingModel("openai:text-embedding-3-small", runtimeConfig)),
        );
        let attempts = 0;

        await caller
          .call(async () => {
            attempts++;
            throw Object.assign(new Error("Unauthorized"), { status: 401 });
          })
          .catch(() => undefined);

        expect(attempts).toBe(1);
      });

      test.each(["openai", "vertex", "gemini", "aws", "microsoft"] as const)(
        "the %s query client makes one attempt for a server error",
        async (provider) => {
          const model = createEmbeddingModel(
            PROVIDER_CLIENTS[provider].spec,
            runtimeConfig,
          );
          const caller = callerOf(queryClientOf(model));
          const error = Object.assign(new Error("Internal Server Error"), {
            status: 500,
          });
          let attempts = 0;

          const result = await caller
            .call(async () => {
              attempts++;
              throw error;
            })
            .catch((thrown: unknown) => thrown);

          expect(result).toBe(error);
          expect(attempts).toBe(1);
        },
      );

      test("the AWS query client caps SDK retries and aborts at the query timeout", async () => {
        const model = createEmbeddingModel(PROVIDER_CLIENTS.aws.spec, {
          vectorDimension: 3,
          config: { ...appConfig.embeddings, queryTimeoutMs: 1234 },
        });
        const clientOptions = Reflect.get(queryClientOf(model), "clientOptions") as {
          maxAttempts?: number;
          requestHandler?: unknown;
        };

        expect(clientOptions.maxAttempts).toBe(1);
        expect(clientOptions.requestHandler).toBeInstanceOf(NodeHttpHandler);
        const handlerConfig = (await Reflect.get(
          clientOptions.requestHandler as object,
          "configProvider",
        )) as {
          connectionTimeout?: number;
          requestTimeout?: number;
          socketTimeout?: number;
          throwOnRequestTimeout?: boolean;
        };
        expect(handlerConfig).toMatchObject({
          connectionTimeout: 1234,
          requestTimeout: 1234,
          socketTimeout: 1234,
          throwOnRequestTimeout: true,
        });
      });

      test.each(["vertex", "gemini"] as const)(
        "the %s query client supports aborting the provider request",
        (provider) => {
          const model = createEmbeddingModel(
            PROVIDER_CLIENTS[provider].spec,
            runtimeConfig,
          );

          expect(isAbortableQueryEmbeddings(queryClientOf(model))).toBe(true);
        },
      );

      test("times out a query that the provider does not answer", async () => {
        const server = createServer((_req, res) => {
          // Never answer: the query client must reject at queryTimeoutMs.
          void res;
        });
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", () => resolve()),
        );
        const { port } = server.address() as AddressInfo;

        try {
          vi.stubGlobal("process", {
            env: {
              OPENAI_API_KEY: "test-openai-key",
              OPENAI_API_BASE: `http://127.0.0.1:${port}/v1`,
            },
          });
          const model = createEmbeddingModel("openai:text-embedding-3-small", {
            vectorDimension: 3,
            config: { ...appConfig.embeddings, queryTimeoutMs: 50 },
          });

          await expect(model.embedQuery("slow")).rejects.toThrow();
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      });
    });
  });

  describe("request params behind the rate limiter", () => {
    const DOCUMENT_PARAMS = { input_type: "search_document" };
    const QUERY_PARAMS = { input_type: "search_query", truncate: "END" };

    /** A provider that records each request body and answers one vector per input. */
    function startRecordingProvider() {
      const bodies: Array<Record<string, unknown>> = [];
      const server = createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const body = JSON.parse(raw || "{}") as Record<string, unknown>;
          bodies.push(body);
          const inputs = Array.isArray(body.input) ? body.input : [body.input];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              object: "list",
              model: "cohere-embed-v4",
              data: inputs.map((_, index) => ({
                object: "embedding",
                index,
                embedding: [0.1, 0.2, 0.3],
              })),
              usage: { prompt_tokens: 1, total_tokens: 1 },
            }),
          );
        });
      });
      return { server, bodies };
    }

    function perModeConfig() {
      return {
        ...appConfig.embeddings,
        documentRequestParams: DOCUMENT_PARAMS,
        queryRequestParams: QUERY_PARAMS,
      };
    }

    test("the limiter wraps the per-mode client", () => {
      const model = createEmbeddingModel("openai:cohere-embed-v4", {
        vectorDimension: 3,
        config: perModeConfig(),
      });

      expect(unwrap(model)).toBeInstanceOf(PerModeOpenAIEmbeddings);
    });

    test("a query carries the query params and a document the document params", async () => {
      const { server, bodies } = startRecordingProvider();
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve()),
      );
      const { port } = server.address() as AddressInfo;

      try {
        vi.stubGlobal("process", {
          env: {
            OPENAI_API_KEY: "test-openai-key",
            OPENAI_API_BASE: `http://127.0.0.1:${port}/v1`,
          },
        });

        const model = createEmbeddingModel("openai:cohere-embed-v4", {
          vectorDimension: 3,
          config: perModeConfig(),
        });
        expect(model).toBeInstanceOf(RateLimitedEmbeddings);

        await model.embedQuery("what is a token");
        await model.embedDocuments(["a document", "another document"]);

        expect(bodies.length).toBeGreaterThanOrEqual(2);
        const [query, ...documents] = bodies;
        expect(typeof query.input).toBe("string");
        expect(query).toMatchObject({ model: "cohere-embed-v4", ...QUERY_PARAMS });
        for (const document of documents) {
          expect(Array.isArray(document.input)).toBe(true);
          expect(document).toMatchObject({
            model: "cohere-embed-v4",
            ...DOCUMENT_PARAMS,
          });
          expect(document).not.toHaveProperty("truncate");
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    test("both clients of the per-mode client leave a 429 to the limiter", async () => {
      const documentClient = unwrap(
        createEmbeddingModel("openai:cohere-embed-v4", {
          vectorDimension: 3,
          config: perModeConfig(),
        }),
      );
      const queryClient: unknown = Reflect.get(documentClient, "queryClient");
      if (!(queryClient instanceof Embeddings)) {
        throw new Error("Expected the per-mode client to hold a query client");
      }
      expect(queryClient).not.toBe(documentClient);

      for (const client of [documentClient, queryClient]) {
        const error = Object.assign(new Error("429 Too Many Requests"), {
          status: 429,
          headers: { "retry-after": "1" },
        });
        let attempts = 0;

        const result = await client.caller
          .call(async () => {
            attempts++;
            throw error;
          })
          .catch((thrown: unknown) => thrown);

        expect(result).toBe(error);
        expect(attempts).toBe(1);
      }
    });
  });

  describe("providers that ignore encoding_format", () => {
    /**
     * Stands in for Mistral / LM Studio / Ollama: accepts `encoding_format` and
     * then ignores it, always replying with JSON float arrays. Reproduces #469
     * without needing an API key or a paid provider.
     */
    function startProvider(nativeDimension: number) {
      const received: Array<string | undefined> = [];
      const server = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          received.push(JSON.parse(body || "{}").encoding_format);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              object: "list",
              model: "mistral-embed",
              data: [
                {
                  object: "embedding",
                  index: 0,
                  embedding: Array.from(
                    { length: nativeDimension },
                    (_, i) => Math.sin(i + 1) * 0.05,
                  ),
                },
              ],
              usage: { prompt_tokens: 1, total_tokens: 1 },
            }),
          );
        });
      });
      return { server, received };
    }

    test("should store full-length non-zero vectors from a float-only provider", async () => {
      const nativeDimension = 1024;
      const { server, received } = startProvider(nativeDimension);
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve()),
      );
      const { port } = server.address() as AddressInfo;

      try {
        vi.stubGlobal("process", {
          env: {
            OPENAI_API_KEY: "test-openai-key",
            OPENAI_API_BASE: `http://127.0.0.1:${port}/v1`,
          },
        });

        const model = createEmbeddingModel("openai:mistral-embed", {
          vectorDimension: nativeDimension,
        });
        const vector = await model.embedQuery("test");

        // Pre-fix, the OpenAI SDK sent `encoding_format: "base64"` and then
        // base64-decoded the JSON floats, yielding 256 zeros instead of 1024
        // values — silently, with no error raised.
        expect(received).toEqual(["float"]);
        expect(vector).toHaveLength(nativeDimension);
        expect(vector.every((value) => value === 0)).toBe(false);
        expect(vector.filter((value) => value !== 0)).toHaveLength(nativeDimension);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe("request params warnings", () => {
    test("warns when request params are set for non-openai providers", async () => {
      const { logger } = await import("../../utils/logger");
      const warnSpy = vi.spyOn(logger, "warn");

      const configWithParams = {
        ...appConfig.embeddings,
        documentRequestParams: { input_type: "search_document" },
        queryRequestParams: { input_type: "search_query" },
      };
      const runtimeWithParams = {
        vectorDimension: appConfig.embeddings.vectorDimension,
        config: configWithParams,
      };

      createEmbeddingModel("aws:amazon.titan-embed-text-v1", runtimeWithParams);
      expect(warnSpy).toHaveBeenCalledOnce();
      expect(warnSpy.mock.calls[0][0]).toMatch(
        /documentRequestParams.*queryRequestParams/,
      );

      warnSpy.mockClear();
      createEmbeddingModel("gemini:gemini-embedding-001", runtimeWithParams);
      expect(warnSpy).toHaveBeenCalledOnce();
      expect(warnSpy.mock.calls[0][0]).toMatch(
        /documentRequestParams.*queryRequestParams/,
      );

      warnSpy.mockRestore();
    });

    test("does not warn when request params are defaults", async () => {
      const { logger } = await import("../../utils/logger");
      const warnSpy = vi.spyOn(logger, "warn");

      createEmbeddingModel("aws:amazon.titan-embed-text-v1", runtimeConfig);
      expect(warnSpy).not.toHaveBeenCalled();

      createEmbeddingModel("gemini:gemini-embedding-001", runtimeConfig);
      expect(warnSpy).not.toHaveBeenCalled();

      warnSpy.mockRestore();
    });
  });
});
