import type { AppConfig } from "../../utils/config";
import { splitModelSpec } from "./EmbeddingConfig";

/**
 * How the openai embedding provider shapes its requests, beyond the model and
 * the text: extra body fields per kind of text.
 */
export interface EmbeddingRequestOptions {
  /** Body fields added to the requests that embed documents. */
  documentRequestParams: Record<string, unknown>;
  /** Body fields added to the requests that embed search queries. */
  queryRequestParams: Record<string, unknown>;
}

/** The options of a server that configures none of them. */
export const DEFAULT_EMBEDDING_REQUEST_OPTIONS: EmbeddingRequestOptions = {
  documentRequestParams: {},
  queryRequestParams: {},
};

/**
 * Serializes a value as JSON with the keys of every object sorted, so equal
 * values always give the same text.
 *
 * @param value - A JSON value.
 * @returns The canonical JSON text.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, child) =>
    child !== null && typeof child === "object" && !Array.isArray(child)
      ? Object.fromEntries(
          Object.entries(child as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : child,
  );
}

/**
 * The request options that apply to a model: the configured ones for the
 * openai provider, the defaults for every other provider, which ignores them.
 *
 * @param modelSpec - The model specification, e.g. `openai:cohere-embed-v4`.
 * @param config - The `embeddings` settings; missing options take their defaults.
 * @returns The options the provider's requests use.
 */
export function resolveEmbeddingRequestOptions(
  modelSpec: string,
  config?: Partial<AppConfig["embeddings"]>,
): EmbeddingRequestOptions {
  if (splitModelSpec(modelSpec).provider !== "openai") {
    return DEFAULT_EMBEDDING_REQUEST_OPTIONS;
  }
  return {
    documentRequestParams: config?.documentRequestParams ?? {},
    queryRequestParams: config?.queryRequestParams ?? {},
  };
}

/**
 * Describes the options that differ from the defaults, in a stable text that
 * names each of them. Only options that change the stored vectors are included.
 *
 * @param options - The request options.
 * @returns The description; empty when every option has its default.
 */
export function describeEmbeddingRequestOptions(
  options: EmbeddingRequestOptions,
): string {
  const parts: string[] = [];
  if (Object.keys(options.documentRequestParams).length > 0) {
    parts.push(`documentRequestParams=${canonicalJson(options.documentRequestParams)}`);
  }
  return parts.join(" ");
}

/**
 * Returns the description of configured request options without gating on a
 * provider, for warning non-openai providers about ignored settings.
 *
 * @param config - The `embeddings` settings.
 * @returns The description; empty when every option has its default.
 */
export function configuredRequestOptions(
  config?: Partial<AppConfig["embeddings"]>,
): string {
  const parts: string[] = [];
  if (
    config?.documentRequestParams &&
    Object.keys(config.documentRequestParams).length > 0
  ) {
    parts.push(`documentRequestParams=${canonicalJson(config.documentRequestParams)}`);
  }
  if (config?.queryRequestParams && Object.keys(config.queryRequestParams).length > 0) {
    parts.push(`queryRequestParams=${canonicalJson(config.queryRequestParams)}`);
  }
  return parts.join(" ");
}

/**
 * The identity of the vectors a model produces: the model specification, plus
 * the request options that change its vectors. A model with default options is
 * identified by its specification alone, so databases written before these
 * options existed keep their identity.
 *
 * @param modelSpec - The model specification.
 * @param config - The `embeddings` settings.
 * @returns The text stored in the database and compared at startup.
 */
export function embeddingIdentity(
  modelSpec: string,
  config?: Partial<AppConfig["embeddings"]>,
): string {
  const description = describeEmbeddingRequestOptions(
    resolveEmbeddingRequestOptions(modelSpec, config),
  );
  return description === "" ? modelSpec : `${modelSpec} [${description}]`;
}
