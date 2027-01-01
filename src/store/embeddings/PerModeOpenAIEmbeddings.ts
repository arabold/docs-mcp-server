import { type OpenAIClient, OpenAIEmbeddings } from "@langchain/openai";

/** The body of an embeddings request. */
type EmbeddingCreateParams = OpenAIClient.EmbeddingCreateParams;

/** Constructor fields of {@link OpenAIEmbeddings}. */
type OpenAIEmbeddingsFields = ConstructorParameters<typeof OpenAIEmbeddings>[0];

/**
 * An OpenAI embeddings client that adds fixed fields to the body of every
 * request it sends, e.g. Cohere's `input_type` behind an OpenAI-compatible
 * gateway. The fields the client sets itself (`model`, `input`, ...) win.
 */
export class RequestParamsOpenAIEmbeddings extends OpenAIEmbeddings {
  /**
   * @param fields - The client's settings, as for {@link OpenAIEmbeddings}.
   * @param requestParams - Body fields added to every request.
   */
  constructor(
    fields: OpenAIEmbeddingsFields,
    private readonly requestParams: Record<string, unknown>,
  ) {
    super(fields);
  }

  protected override embeddingWithRetry(request: EmbeddingCreateParams) {
    return super.embeddingWithRetry({
      ...this.requestParams,
      ...request,
    } as EmbeddingCreateParams);
  }
}

/**
 * An OpenAI embeddings client that sends different extra body fields for
 * documents and for search queries.
 *
 * It holds two clients with fixed fields: the instance itself embeds
 * documents, and a second client embeds queries. Which fields a request
 * carries follows from the method that makes it, and no state changes between
 * calls, so an indexing job and a search that run at the same time never see
 * each other's fields.
 */
export class PerModeOpenAIEmbeddings extends RequestParamsOpenAIEmbeddings {
  private readonly queryClient: RequestParamsOpenAIEmbeddings;

  /**
   * @param fields - The client's settings, as for {@link OpenAIEmbeddings}.
   * @param documentRequestParams - Body fields of document requests.
   * @param queryRequestParams - Body fields of query requests.
   */
  constructor(
    fields: OpenAIEmbeddingsFields,
    documentRequestParams: Record<string, unknown>,
    queryRequestParams: Record<string, unknown>,
  ) {
    // Freeze the params objects to prevent external mutation
    const frozenDocParams = Object.freeze({ ...documentRequestParams });
    const frozenQueryParams = Object.freeze({ ...queryRequestParams });

    super(fields, frozenDocParams);
    this.queryClient = new RequestParamsOpenAIEmbeddings(fields, frozenQueryParams);
  }

  /** Embeds a search query with the query request fields. */
  override async embedQuery(text: string): Promise<number[]> {
    return this.queryClient.embedQuery(text);
  }
}
