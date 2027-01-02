# Embedding Models

An embedding model turns each chunk of documentation into a vector, so that search finds passages by meaning as well as by their words. Search combines these vector results with full-text results. Without an embedding model, the server runs full-text search only.

## Choosing a Model

Set the model with one of these, listed from highest to lowest precedence:

- the `--embedding-model` flag;
- the `DOCS_MCP_APP_EMBEDDING_MODEL` or `DOCS_MCP_EMBEDDING_MODEL` environment variable;
- `app.embeddingModel` in the config file (see [Configuration](../setup/configuration.md)).

The default is OpenAI's `text-embedding-3-small`, which needs `OPENAI_API_KEY`. When the credentials of the selected provider are missing, the server starts anyway, logs a warning and runs full-text search only.

A model is written as `provider:model`:

| Prefix | Provider | Example |
|:-------|:---------|:--------|
| none or `openai` | OpenAI or an OpenAI-compatible server (Ollama, LM Studio, llama.cpp and others) | `text-embedding-3-small`, `nomic-embed-text:latest` |
| `vertex` | Google Vertex AI | `vertex:text-embedding-004` |
| `gemini` | Google Gemini API | `gemini:gemini-embedding-001` |
| `aws` | AWS Bedrock | `aws:amazon.titan-embed-text-v1` |
| `microsoft` | Azure OpenAI | `microsoft:text-embedding-ada-002` |

A prefix counts as a provider only when it is one of these names, in any letter case. Any other name goes to the OpenAI-compatible endpoint unchanged. Names with a namespace, tag or quantization suffix, as Ollama, LM Studio and llama.cpp write them, work as written and need no `openai:` prefix: `nomic-embed-text:latest`, `second-state/jina-embeddings-v3-GGUF:Q4_K_M`.

## Provider Credentials

Each provider reads its credentials from environment variables:

| Provider | Required | Optional |
|:---------|:---------|:---------|
| OpenAI and compatible | `OPENAI_API_KEY` | `OPENAI_API_BASE`: base URL of an OpenAI-compatible API |
| Vertex AI | `GOOGLE_APPLICATION_CREDENTIALS`: path to a service account JSON key | |
| Gemini | `GOOGLE_API_KEY` | |
| AWS Bedrock | `BEDROCK_AWS_REGION` or `AWS_REGION` (the first wins), and either `AWS_PROFILE` or both `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` | `AWS_SESSION_TOKEN` |
| Azure OpenAI | `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_API_INSTANCE_NAME`, `AZURE_OPENAI_API_DEPLOYMENT_NAME`, `AZURE_OPENAI_API_VERSION` | |

An OpenAI-compatible server that needs no key still needs `OPENAI_API_KEY` set, to any value.

Where the variables go depends on how you run the server: prefix the command, pass `-e` to `docker run`, write them to `.env` for Docker Compose, or list them under `env` in an MCP client's settings. [Installation](../setup/installation.md) shows each.

## Examples

### OpenAI

```bash
OPENAI_API_KEY="sk-proj-your-openai-api-key" \
DOCS_MCP_EMBEDDING_MODEL="text-embedding-3-small" \
npx @arabold/docs-mcp-server@latest
```

### Ollama

Pull the model in Ollama first (`ollama pull nomic-embed-text`).

```bash
OPENAI_API_KEY="ollama" \
OPENAI_API_BASE="http://localhost:11434/v1" \
DOCS_MCP_EMBEDDING_MODEL="nomic-embed-text:latest" \
npx @arabold/docs-mcp-server@latest
```

### LM Studio

Start LM Studio's local server with an embedding model loaded.

```bash
OPENAI_API_KEY="lmstudio" \
OPENAI_API_BASE="http://localhost:1234/v1" \
DOCS_MCP_EMBEDDING_MODEL="text-embedding-qwen3-embedding-4b" \
npx @arabold/docs-mcp-server@latest
```

### Google Gemini

```bash
GOOGLE_API_KEY="your-google-api-key" \
DOCS_MCP_EMBEDDING_MODEL="gemini:gemini-embedding-001" \
npx @arabold/docs-mcp-server@latest
```

Gemini models produce vectors that can be shortened. With an explicit [vector dimension](#vector-dimension) below the model's own, the server keeps the first part of each vector.

### Google Vertex AI

```bash
GOOGLE_APPLICATION_CREDENTIALS="/path/to/your/gcp-service-account.json" \
DOCS_MCP_EMBEDDING_MODEL="vertex:text-embedding-004" \
npx @arabold/docs-mcp-server@latest
```

### AWS Bedrock

```bash
AWS_ACCESS_KEY_ID="your-aws-access-key-id" \
AWS_SECRET_ACCESS_KEY="your-aws-secret-access-key" \
AWS_REGION="us-east-1" \
DOCS_MCP_EMBEDDING_MODEL="aws:amazon.titan-embed-text-v1" \
npx @arabold/docs-mcp-server@latest
```

With a named AWS profile, set `AWS_PROFILE` instead of the two keys. The model name is the full Bedrock model ID, colons included, such as `aws:amazon.titan-embed-text-v2:0`.

### Azure OpenAI

```bash
AZURE_OPENAI_API_KEY="your-azure-openai-api-key" \
AZURE_OPENAI_API_INSTANCE_NAME="your-instance-name" \
AZURE_OPENAI_API_DEPLOYMENT_NAME="your-deployment-name" \
AZURE_OPENAI_API_VERSION="2024-02-01" \
DOCS_MCP_EMBEDDING_MODEL="microsoft:text-embedding-ada-002" \
npx @arabold/docs-mcp-server@latest
```

The deployment named in `AZURE_OPENAI_API_DEPLOYMENT_NAME` answers the requests. After `microsoft:`, give the model that deployment runs: the server uses the name to look up the vector dimension and to detect a model change.

## Request Parameters

An OpenAI-compatible endpoint can take fields that OpenAI's own API does not define. The server adds the fields you configure to the body of each embedding request, separately for documents and for search queries:

- `embeddings.documentRequestParams` applies to the requests that embed chunks while indexing;
- `embeddings.queryRequestParams` applies to the request that embeds a search query.

Document and query params belong together: for example Cohere's `search_document` with `search_query`. Both default to nothing, so a request carries only the model, the input and the encoding format. Only the OpenAI provider and OpenAI-compatible servers apply them; the other providers ignore them, and the server logs a warning at startup when you set them for one of those. A setting must not name `model`, `input`, `encoding_format` or `dimensions`: the server sets those itself, and it refuses to start when a setting does.

Set only fields your endpoint accepts: a server may reject a request with a field it does not know.

Changing `documentRequestParams` changes the vectors of the same model, so the server treats it as a [model change](#changing-the-model) and asks for confirmation. Changing `queryRequestParams` takes effect on the next start without re-embedding.

### Cohere Embed v4 through an OpenAI-compatible gateway

Cohere's embedding models expect `input_type`: `search_document` for indexed text and `search_query` for queries. Some OpenAI-compatible gateways pass the field through, and others fill in a default or reject requests without it.

```bash
OPENAI_API_KEY="your-gateway-token" \
OPENAI_API_BASE="https://gateway.example.com/v1" \
DOCS_MCP_EMBEDDING_MODEL="openai:cohere-embed-v4" \
DOCS_MCP_EMBEDDINGS_DOCUMENT_REQUEST_PARAMS='{"input_type":"search_document"}' \
DOCS_MCP_EMBEDDINGS_QUERY_REQUEST_PARAMS='{"input_type":"search_query"}' \
npx @arabold/docs-mcp-server@latest
```

The same in the config file:

```yaml
app:
  embeddingModel: openai:cohere-embed-v4
embeddings:
  documentRequestParams:
    input_type: search_document
  queryRequestParams:
    input_type: search_query
```

## Vector Dimension

Every vector in the database has the same length, the vector dimension. By default the server uses the model's own dimension. It knows the dimension of common models, such as 1536 for `text-embedding-3-small`. For any other model, it sends one test embedding at startup, within `embeddings.initTimeoutMs` and `embeddings.queryTimeoutMs`, and stores the result in the database so later starts skip the test.

To fix the dimension instead, set `embeddings.vectorDimension` in the config file or `DOCS_MCP_EMBEDDINGS_VECTOR_DIMENSION` in the environment. The value must be a positive integer. Shorter vectors are padded with zeros to that length. A model whose vectors are longer fails to start, except Gemini, whose vectors are shortened.

## Rate Limits

When a provider answers an indexing call with a rate limit error (HTTP 429 or a throttling error), the server pauses all document embedding requests of the process and retries the call. The wait grows exponentially with jitter, up to 60 seconds. A `Retry-After` header sets a lower bound on the wait, so a wait can be longer, up to 10 minutes. After a pause, the server sends a single request and admits the others when it completes, so a provider that still throttles sees one request instead of all queued ones. A call retries until its next wait would end later than `embeddings.rateLimitRetryBudgetMs` after its first rate limit error, then fails with that error.

Searches do not wait. A query embedding goes straight to the provider, also while indexing is paused, and makes one attempt within `embeddings.queryTimeoutMs` (10 seconds by default). The provider request is aborted when that timeout expires. When the query embedding fails for any reason, including a rate limit, a timeout, an unreachable endpoint or a rejected request, search returns full-text results with a notice that they are keyword-only and why. If full-text search finds nothing either, search returns an error with the same reason so the agent does not mistake it for missing documentation. The provider's own error message is kept in the server log, not in the notice. The check that detects the dimension of an unknown model at startup works the same way, so a throttled provider shows its rate limit error instead of a connection timeout.

The limiter owns the retries of document calls: the provider client does not retry rate limit errors itself. Billing and quota errors, such as `insufficient_quota`, fail at once. Gemini reports its per-minute limits with a quota and billing message, so those fail at once as well and are not retried. Other errors, size errors included, pass through unchanged, and so does any error with an HTTP status other than 429.

The limiter does not bound the number of document calls in flight. Calls run at once unless a pause or the token budget holds them, and waiting calls run in the order they arrived.

Set `embeddings.maxTokensPerMinute` when the provider enforces a tokens-per-minute quota and several jobs run at the same time. Document calls that would exceed the budget in a sliding 60-second window wait until older calls leave the window. A batch larger than the whole budget runs once no document call is left in the window, so searches cannot keep it waiting. Queries count against the budget but never wait for it. The token count is an estimate from the text length. When the provider counts fewer tokens than the estimate, the budget leaves quota unused; when it counts more, set the budget below the quota.

Each server process applies its own limits. Two processes that share a quota should each get part of it.

With the default settings, a run that the provider never throttles makes the same calls as before, without added delay.

## Changing the Model

Vectors from different models, or of different dimensions, cannot be compared. The database records the model and dimension in use, and the server checks them at every start. The same holds when you change `embeddings.documentRequestParams` of the OpenAI provider: the vectors of the model change, so the database records those settings with the model name, and a start with different settings asks for confirmation like a new model. The prompt then lists the settings after the model name, for example `openai:cohere-embed-v4 [documentRequestParams={"input_type":"search_document"}]`. A database written with the default settings keeps its record, so upgrading changes nothing. Changing `embeddings.queryRequestParams` takes effect on the next start without re-embedding.

When they changed, a server started in a terminal (the default command, `mcp` or `worker`) asks for confirmation:

```
⚠️  Embedding model change detected:
   Previous: text-embedding-3-small (1536 dimensions)
   Current:  text-embedding-3-large (3072 dimensions)

   All existing embedding vectors will be invalidated.
   Libraries must be re-scraped to restore vector search.
   Full-text search will continue working for all existing documents.

   Proceed with model change? (y/N)
```

Answering anything but `y` stops startup and changes nothing. The prompt leaves out the dimension of a new model the server does not know yet; it detects that dimension after you confirm.

A server without a terminal, as under an MCP client or in a container, fails to start with an error that describes the change, and so does every other command, such as `web` or `scrape`. To confirm the change without a terminal, start the server (the default command, `mcp` or `worker`) once with `--accept-model-change` or `DOCS_MCP_ACCEPT_MODEL_CHANGE=true`, for example `-e DOCS_MCP_ACCEPT_MODEL_CHANGE=true` with Docker. Remove it afterwards: while it is set, every later model change also deletes the stored vectors without asking.

After you confirm:

- the server deletes all stored vectors and recreates the vector index with the new dimension;
- full-text search keeps working for all documents;
- vector search returns results for a library again once you scrape it again, for example with `scrape --replace`. A `refresh` skips unchanged pages and leaves them without vectors.
