import { BedrockEmbeddings } from "@langchain/aws";
import type { Embeddings } from "@langchain/core/embeddings";
import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import { VertexAIEmbeddings } from "@langchain/google-vertexai";
import {
  AzureOpenAIEmbeddings,
  type ClientOptions,
  OpenAIEmbeddings,
  type OpenAIEmbeddingsParams,
} from "@langchain/openai";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { type AppConfig, DEFAULT_CONFIG } from "../../utils/config";
import { logger } from "../../utils/logger";
import { MissingCredentialsError } from "../errors";
import {
  AbortableGoogleGenerativeAIEmbeddings,
  AbortableVertexAIEmbeddings,
} from "./AbortableQueryEmbeddings";
import {
  type EmbeddingProvider,
  SUPPORTED_PROVIDERS,
  splitModelSpec,
} from "./EmbeddingConfig";
import {
  configuredRequestOptions,
  resolveEmbeddingRequestOptions,
} from "./EmbeddingRequestOptions";
import { FixedDimensionEmbeddings } from "./FixedDimensionEmbeddings";
import {
  PerModeOpenAIEmbeddings,
  RequestParamsOpenAIEmbeddings,
} from "./PerModeOpenAIEmbeddings";
import { RateLimitedEmbeddings } from "./RateLimitedEmbeddings";
import { rethrowRateLimitErrors } from "./rateLimitErrors";

/**
 * Error thrown when an invalid or unsupported embedding provider is specified.
 */
export class UnsupportedProviderError extends Error {
  constructor(provider: string) {
    super(
      `❌ Unsupported embedding provider: ${provider}\n` +
        `   Supported providers: ${SUPPORTED_PROVIDERS.join(", ")}\n` +
        "   See README.md for configuration options or run with --help for more details.",
    );
    this.name = "UnsupportedProviderError";
  }
}

/**
 * Error thrown when there's an issue with the model configuration or missing environment variables.
 */
export class ModelConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelConfigurationError";
  }
}

/**
 * Checks if credentials are available for a specific embedding provider.
 * Returns true if any credentials are found, false if no credentials are provided.
 * Does not validate if the credentials are correct, only if they are present.
 *
 * @param provider The embedding provider to check
 * @returns true if credentials are available, false if no credentials found
 */
export function areCredentialsAvailable(provider: EmbeddingProvider): boolean {
  switch (provider) {
    case "openai":
      return !!process.env.OPENAI_API_KEY;

    case "vertex":
      return !!process.env.GOOGLE_APPLICATION_CREDENTIALS;

    case "gemini":
      return !!process.env.GOOGLE_API_KEY;

    case "aws": {
      const region = process.env.BEDROCK_AWS_REGION || process.env.AWS_REGION;
      return (
        !!region &&
        (!!process.env.AWS_PROFILE ||
          (!!process.env.AWS_ACCESS_KEY_ID && !!process.env.AWS_SECRET_ACCESS_KEY))
      );
    }

    case "microsoft":
      return !!(
        process.env.AZURE_OPENAI_API_KEY &&
        process.env.AZURE_OPENAI_API_INSTANCE_NAME &&
        process.env.AZURE_OPENAI_API_DEPLOYMENT_NAME &&
        process.env.AZURE_OPENAI_API_VERSION
      );

    // Same exhaustiveness guard as createEmbeddingModel below: a provider added
    // without a credential branch would otherwise read as "no credentials" and
    // silently degrade to full-text-only search. The assertion fails the build;
    // the return is the runtime fallback, and it must stay false so that an
    // unrecognized provider is never reported as having credentials.
    default: {
      const _unhandled: never = provider;
      return false;
    }
  }
}

/** Settings for one provider client built by the factory. */
interface ProviderClientSettings {
  /** Request timeout handed to providers whose client accepts one. */
  timeoutMs?: number;
  /** Retries of the LangChain caller; omitted keeps the client default. */
  maxRetries?: number;
  /** True for the client that embeds search queries only. */
  forQuery: boolean;
}

/**
 * Builds one provider client. Document clients keep the provider defaults and
 * retries; the query client gets no retries and is bounded by the query timeout.
 */
function createProviderClient(
  provider: EmbeddingProvider,
  model: string,
  providerAndModel: string,
  vectorDimension: number,
  config: AppConfig["embeddings"] | undefined,
  settings: ProviderClientSettings,
): Embeddings {
  // The limiter owns rate-limit retries for document calls: the client
  // rethrows a 429 at once. The query client disables retries completely.
  const baseConfig = {
    stripNewLines: true,
    onFailedAttempt: rethrowRateLimitErrors,
    ...(settings.maxRetries === undefined ? {} : { maxRetries: settings.maxRetries }),
  };
  const requestOptions = resolveEmbeddingRequestOptions(providerAndModel, config);

  switch (provider) {
    case "openai": {
      if (!process.env.OPENAI_API_KEY) {
        throw new MissingCredentialsError("openai", ["OPENAI_API_KEY"]);
      }
      const apiKey = process.env.OPENAI_API_KEY;
      const baseURL = process.env.OPENAI_API_BASE;
      const openaiConfig: Partial<OpenAIEmbeddingsParams> & {
        apiKey?: string;
        configuration?: ClientOptions;
      } = {
        ...baseConfig,
        apiKey,
        modelName: model,
        batchSize: 512, // OpenAI supports large batches
        timeout: settings.timeoutMs,
        // Request plain float arrays instead of letting the OpenAI SDK pick its
        // default. Without this the SDK sends `encoding_format: "base64"` and then
        // unconditionally base64-decodes the response. OpenAI-compatible providers
        // that ignore the parameter (Mistral, LM Studio, Ollama, ...) return JSON
        // floats, which the decoder mangles into a silently corrupted vector of a
        // quarter the length and every element zero.
        encodingFormat: "float",
        configuration: {
          ...(baseURL ? { baseURL } : {}),
          timeout: settings.timeoutMs,
        },
      };

      if (settings.forQuery) {
        return Object.keys(requestOptions.queryRequestParams).length === 0
          ? new OpenAIEmbeddings(openaiConfig)
          : new RequestParamsOpenAIEmbeddings(
              openaiConfig,
              requestOptions.queryRequestParams,
            );
      }

      // Both clients of PerModeOpenAIEmbeddings are built from openaiConfig, so
      // the rate limit rethrow in baseConfig reaches the document and the query
      // client. When both param sets are empty the client is a plain
      // OpenAIEmbeddings.
      if (
        Object.keys(requestOptions.documentRequestParams).length === 0 &&
        Object.keys(requestOptions.queryRequestParams).length === 0
      ) {
        return new OpenAIEmbeddings(openaiConfig);
      }
      return new PerModeOpenAIEmbeddings(
        openaiConfig,
        requestOptions.documentRequestParams,
        requestOptions.queryRequestParams,
      );
    }

    case "vertex": {
      if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
        throw new MissingCredentialsError("vertex", ["GOOGLE_APPLICATION_CREDENTIALS"]);
      }
      const fields = {
        ...baseConfig,
        model: model, // e.g., "text-embedding-004"
      };
      return settings.forQuery
        ? new AbortableVertexAIEmbeddings(fields)
        : new VertexAIEmbeddings(fields);
    }

    case "gemini": {
      if (!process.env.GOOGLE_API_KEY) {
        throw new MissingCredentialsError("gemini", ["GOOGLE_API_KEY"]);
      }
      // Create base embeddings and wrap with FixedDimensionEmbeddings since Gemini
      // supports MRL (Matryoshka Representation Learning) for safe truncation
      const fields = {
        ...baseConfig,
        apiKey: process.env.GOOGLE_API_KEY,
        model: model, // e.g., "gemini-embedding-exp-03-07"
      };
      const baseEmbeddings = settings.forQuery
        ? new AbortableGoogleGenerativeAIEmbeddings(fields)
        : new GoogleGenerativeAIEmbeddings(fields);
      return new FixedDimensionEmbeddings(
        baseEmbeddings,
        vectorDimension,
        providerAndModel,
        true,
      );
    }

    case "aws": {
      // For AWS, model should be the full Bedrock model ID
      const region = process.env.BEDROCK_AWS_REGION || process.env.AWS_REGION;
      const missingCredentials: string[] = [];

      if (!region) {
        missingCredentials.push("BEDROCK_AWS_REGION or AWS_REGION");
      }

      // Allow using AWS_PROFILE for credentials if set
      if (
        !process.env.AWS_PROFILE &&
        !process.env.AWS_ACCESS_KEY_ID &&
        !process.env.AWS_SECRET_ACCESS_KEY
      ) {
        missingCredentials.push(
          "AWS_PROFILE or (AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY)",
        );
      }

      if (missingCredentials.length > 0) {
        throw new MissingCredentialsError("aws", missingCredentials);
      }

      // Only pass explicit credentials if present, otherwise let SDK resolve via profile/other means
      const credentials =
        process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
          ? {
              accessKeyId: process.env.AWS_ACCESS_KEY_ID,
              secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
              sessionToken: process.env.AWS_SESSION_TOKEN,
            }
          : undefined;

      return new BedrockEmbeddings({
        ...baseConfig,
        model: model, // e.g., "amazon.titan-embed-text-v1"
        region,
        ...(credentials ? { credentials } : {}),
        // The AWS SDK retries on its own unless the query client caps it at one
        // attempt, and its Node handler aborts an unanswered request at the query timeout.
        ...(settings.forQuery
          ? {
              clientOptions: {
                maxAttempts: 1,
                requestHandler: new NodeHttpHandler({
                  connectionTimeout: settings.timeoutMs,
                  requestTimeout: settings.timeoutMs,
                  socketTimeout: settings.timeoutMs,
                  throwOnRequestTimeout: true,
                }),
              },
            }
          : {}),
      });
    }

    case "microsoft": {
      // For Azure, model name corresponds to the deployment name
      const missingCredentials: string[] = [];

      if (!process.env.AZURE_OPENAI_API_KEY) {
        missingCredentials.push("AZURE_OPENAI_API_KEY");
      }
      if (!process.env.AZURE_OPENAI_API_INSTANCE_NAME) {
        missingCredentials.push("AZURE_OPENAI_API_INSTANCE_NAME");
      }
      if (!process.env.AZURE_OPENAI_API_DEPLOYMENT_NAME) {
        missingCredentials.push("AZURE_OPENAI_API_DEPLOYMENT_NAME");
      }
      if (!process.env.AZURE_OPENAI_API_VERSION) {
        missingCredentials.push("AZURE_OPENAI_API_VERSION");
      }

      if (missingCredentials.length > 0) {
        throw new MissingCredentialsError("microsoft", missingCredentials);
      }

      return new AzureOpenAIEmbeddings({
        ...baseConfig,
        azureOpenAIApiKey: process.env.AZURE_OPENAI_API_KEY,
        azureOpenAIApiInstanceName: process.env.AZURE_OPENAI_API_INSTANCE_NAME,
        azureOpenAIApiDeploymentName: process.env.AZURE_OPENAI_API_DEPLOYMENT_NAME,
        azureOpenAIApiVersion: process.env.AZURE_OPENAI_API_VERSION,
        deploymentName: model,
        ...(settings.timeoutMs === undefined ? {} : { timeout: settings.timeoutMs }),
      });
    }

    // Every supported provider has a branch above, so this is unreachable through
    // splitModelSpec. Assigning to `never` makes adding a provider without a branch
    // fail typecheck rather than a user's startup; the throw is the runtime backstop.
    default: {
      const unhandled: never = provider;
      throw new UnsupportedProviderError(unhandled);
    }
  }
}

/**
 * Creates an embedding model instance based on the specified provider and model name.
 * The provider and model name should be specified in the format "provider:model_name"
 * (e.g., "google:text-embedding-004"). If no provider is specified (i.e., just "model_name"),
 * OpenAI is used as the default provider.
 *
 * Environment variables required per provider:
 * - OpenAI: OPENAI_API_KEY (and optionally OPENAI_API_BASE, OPENAI_ORG_ID)
 * - Google Cloud Vertex AI: GOOGLE_APPLICATION_CREDENTIALS (path to service account JSON)
 * - Google GenAI (Gemini): GOOGLE_API_KEY
 * - AWS: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION (or BEDROCK_AWS_REGION)
 * - Microsoft: AZURE_OPENAI_API_KEY, AZURE_OPENAI_API_INSTANCE_NAME, AZURE_OPENAI_API_DEPLOYMENT_NAME, AZURE_OPENAI_API_VERSION
 *
 * The OpenAI client applies `embeddings.documentRequestParams` to document
 * requests and `embeddings.queryRequestParams` to query requests. Other
 * providers ignore these settings.
 *
 * Document calls keep the provider client's retries. A search query gets a
 * separate client that makes one attempt within `embeddings.queryTimeoutMs`,
 * so an unavailable provider cannot stall a search through client retries.
 *
 * @param providerAndModel - The provider and model name in the format "provider:model_name"
 *                          or just "model_name" for OpenAI models.
 * @param runtime - Optional runtime settings; `config` supplies the limits and timeouts.
 * @returns The provider clients wrapped in the rate limiter and query timeout.
 * @throws {UnsupportedProviderError} Runtime backstop for a supported provider
 *          that has no construction branch. An unrecognized prefix is not an
 *          error — it is treated as an OpenAI-compatible model name.
 * @throws {ModelConfigurationError} If there's an issue with the model configuration.
 */
export function createEmbeddingModel(
  providerAndModel: string,
  runtime?: {
    requestTimeoutMs?: number;
    vectorDimension?: number;
    config?: AppConfig["embeddings"];
  },
): Embeddings {
  const config = runtime?.config;
  const requestTimeoutMs = runtime?.requestTimeoutMs ?? config?.requestTimeoutMs;
  const queryTimeoutMs =
    config?.queryTimeoutMs ?? DEFAULT_CONFIG.embeddings.queryTimeoutMs;
  const vectorDimension = runtime?.vectorDimension ?? config?.vectorDimension;
  if (vectorDimension === undefined) {
    throw new ModelConfigurationError(
      "Embedding vector dimension is required; set DOCS_MCP_EMBEDDINGS_VECTOR_DIMENSION or embeddings.vectorDimension in config.",
    );
  }
  // Parse provider and model name using the shared specification rules
  const { provider, model } = splitModelSpec(providerAndModel);

  if (provider !== "openai" && config) {
    const ignored = configuredRequestOptions(config);
    if (ignored !== "") {
      logger.warn(
        `⚠ The ${provider} embedding provider ignores ${ignored}; only the openai provider applies them`,
      );
    }
  }

  const documentEmbeddings = createProviderClient(
    provider,
    model,
    providerAndModel,
    vectorDimension,
    config,
    {
      timeoutMs: provider === "openai" ? requestTimeoutMs : undefined,
      forQuery: false,
    },
  );
  const queryEmbeddings = createProviderClient(
    provider,
    model,
    providerAndModel,
    vectorDimension,
    config,
    {
      timeoutMs: queryTimeoutMs,
      maxRetries: 0,
      forQuery: true,
    },
  );

  // Every provider goes through the rate limiter, with the defaults when no config is given.
  const limits = config ?? DEFAULT_CONFIG.embeddings;
  return new RateLimitedEmbeddings(
    documentEmbeddings,
    {
      maxTokensPerMinute: limits.maxTokensPerMinute,
      rateLimitRetryBudgetMs: limits.rateLimitRetryBudgetMs,
      queryTimeoutMs,
    },
    queryEmbeddings,
  );
}
