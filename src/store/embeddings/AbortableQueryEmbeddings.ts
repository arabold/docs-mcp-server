import type { Embeddings } from "@langchain/core/embeddings";
import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import { VertexAIEmbeddings } from "@langchain/google-vertexai";

/**
 * An embeddings client that can cancel a single query request with an
 * AbortSignal, so a timeout does not leave the provider request in flight.
 */
export interface AbortableQueryEmbeddings extends Embeddings {
  /**
   * Embeds one query and aborts the provider request when `signal` aborts.
   *
   * @param text - Query text to embed.
   * @param signal - Signal that cancels the provider request.
   * @returns The embedding vector.
   */
  embedQueryWithSignal(text: string, signal: AbortSignal): Promise<number[]>;
}

/**
 * Checks whether an embeddings client supports an abortable query call.
 *
 * @param embeddings - The embeddings client to check.
 * @returns True when the client implements {@link AbortableQueryEmbeddings}.
 */
export function isAbortableQueryEmbeddings(
  embeddings: Embeddings,
): embeddings is AbortableQueryEmbeddings {
  const candidate: unknown = embeddings;
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    "embedQueryWithSignal" in candidate &&
    typeof (candidate as { embedQueryWithSignal?: unknown }).embedQueryWithSignal ===
      "function"
  );
}

interface GoogleGenerativeModelClient {
  embedContent(
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<{ embedding?: { values?: number[] } }>;
}

interface GoogleGenerativeEmbeddingsInternals {
  client: GoogleGenerativeModelClient;
  _convertToContent(text: string): unknown;
}

/**
 * Google Gemini embeddings client whose query request is cancelled by an
 * AbortSignal. The LangChain provider method does not accept request options,
 * so this calls the provider model with the signal directly.
 */
export class AbortableGoogleGenerativeAIEmbeddings extends GoogleGenerativeAIEmbeddings {
  /**
   * @param text - Query text to embed.
   * @param signal - Signal that cancels the provider request.
   * @returns The embedding vector.
   */
  async embedQueryWithSignal(text: string, signal: AbortSignal): Promise<number[]> {
    const internals = this as unknown as GoogleGenerativeEmbeddingsInternals;
    const response = await internals.client.embedContent(
      internals._convertToContent(text),
      { signal },
    );
    return response.embedding?.values ?? [];
  }
}

type VertexEmbeddingsResponse = Parameters<VertexAIEmbeddings["responseToValues"]>[0];

interface VertexConnection {
  request(
    input: Array<{ content: string }>,
    parameters: unknown,
    options: { signal?: AbortSignal },
  ): Promise<VertexEmbeddingsResponse>;
}

interface VertexEmbeddingsInternals {
  connection?: VertexConnection;
}

/**
 * Google Vertex AI embeddings client whose query request is cancelled by an
 * AbortSignal. The LangChain provider method does not accept request options,
 * so this calls the provider connection with the signal directly.
 */
export class AbortableVertexAIEmbeddings extends VertexAIEmbeddings {
  /**
   * @param text - Query text to embed.
   * @param signal - Signal that cancels the provider request.
   * @returns The embedding vector.
   */
  async embedQueryWithSignal(text: string, signal: AbortSignal): Promise<number[]> {
    const connection = (this as unknown as VertexEmbeddingsInternals).connection;
    if (!connection) {
      throw new Error("Vertex AI embeddings connection is not initialized");
    }
    const response = await connection.request(
      [{ content: text }],
      this.buildParameters(),
      { signal },
    );
    return this.responseToValues(response).flat();
  }
}
