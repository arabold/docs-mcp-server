# embedding-generation Specification

## Purpose
Defines how embeddings are produced for document chunks, including metadata enrichment, batch processing, error recovery, dimension normalization, and fallback behavior when embeddings are disabled.

## Requirements

### Requirement: Chunk Metadata Header
The system SHALL prepend a metadata header to each chunk's content before generating its embedding. The header SHALL include the page title, URL, and hierarchical section path in the following format:

```
<title>{title}</title>
<url>{url}</url>
<path>{section path joined by " / "}</path>
```

This enriches the embedding vector with document context to improve semantic search relevance. The header is prepended only for the embedding input; it is not stored as part of the chunk content in the database.

**Code reference:** `src/store/DocumentStore.ts:1170-1173`

#### Scenario: Chunk with section path
- **WHEN** a chunk has title `React Docs`, URL `https://react.dev/learn`, and section path `["Learn", "Installation", "Setup"]`
- **THEN** the embedding input SHALL be prefixed with `<title>React Docs</title>\n<url>https://react.dev/learn</url>\n<path>Learn / Installation / Setup</path>\n`
- **AND** the chunk content in the database SHALL remain unchanged (without the header)

#### Scenario: Chunk with empty section path
- **WHEN** a chunk has an empty section path `[]`
- **THEN** the embedding input SHALL still include the metadata header with an empty path element

### Requirement: Batch Processing
The system SHALL batch chunks for embedding generation using two concurrent limits:

- **Character limit** (`embeddings.batchChars`, default 50,000): total characters of all texts in the batch
- **Count limit** (`embeddings.batchSize`, default 100): maximum number of items in a single batch

When adding a chunk to the current batch would exceed either limit, the system SHALL send the current batch for embedding and start a new one.

**Code reference:** `src/store/DocumentStore.ts:1188-1236`

#### Scenario: Batch splits on item count
- **WHEN** 120 chunks are queued for embedding
- **AND** `batchSize` is 100
- **THEN** the system SHALL process the chunks in at least 2 batches

#### Scenario: Batch splits on character count
- **WHEN** chunks totaling 60,000 characters are queued for embedding
- **AND** `batchChars` is 50,000
- **THEN** the system SHALL split into multiple batches so no batch exceeds 50,000 total characters

#### Scenario: Both limits respected simultaneously
- **WHEN** a batch has 50 items totaling 49,000 characters
- **AND** the next chunk would push the total to 51,000 characters
- **THEN** the system SHALL send the current batch and start a new one with the remaining chunk

### Requirement: Input Size Error Recovery
The system SHALL detect embedding API errors caused by input exceeding the model's context window and apply automatic recovery:

1. **Multi-text batch too large**: The system SHALL split the batch at the midpoint and retry each half recursively in parallel.
2. **Single text too large**: The system SHALL truncate the text to its first half and retry recursively, preserving the beginning of the content. The stored chunk keeps its full text; only its vector is computed from the beginning.

#### Scenario: Size errors recognized by message
- **WHEN** an embedding API error message matches a size-error keyword, including `"maximum context length"`, `"too long"`, `"token limit"`, `"input is too large"`, `"exceeds"`, or combined `"max"` + `"token"` patterns
- **THEN** the system SHALL treat the error as an input size error and apply automatic recovery

#### Scenario: Batch exceeds model context window
- **WHEN** a batch of 10 texts causes an input size error from the embedding API
- **THEN** the system SHALL split the batch into two halves of 5 texts each
- **AND** retry each half independently in parallel

#### Scenario: Single text exceeds model context window
- **WHEN** a single text of 20,000 characters causes an input size error
- **THEN** the system SHALL truncate the text to 10,000 characters (first half)
- **AND** retry the embedding with the truncated text
- **AND** the retained text SHALL be the beginning of the content, which typically holds the most important context (metadata header, title, introductory text)
- **AND** the stored chunk SHALL keep its full 20,000-character text

#### Scenario: Recursive single-text truncation
- **WHEN** the truncated first half of a single text still exceeds the model context window
- **THEN** the system SHALL recursively truncate again to a quarter of the original length, then an eighth, and so on
- **AND** continue until the embedding succeeds or the operation fails entirely

#### Scenario: Truncation stops below 256 characters
- **WHEN** a single text has already been halved at least once
- **AND** the next half would be shorter than 256 characters
- **THEN** the system SHALL stop and report the size error, since a provider that rejects that little is misconfigured

#### Scenario: Recursive batch splitting
- **WHEN** a half-batch still exceeds the model context window after splitting
- **THEN** the system SHALL continue splitting recursively until the batch succeeds or contains a single text

### Requirement: Vector Dimension Normalization
The system SHALL normalize every embedding vector to the resolved effective database dimension before insertion into the vector table.

A vector shorter than the resolved effective dimension SHALL be padded with zeros. A longer vector SHALL only be truncated when the embedding provider explicitly allows Matryoshka/resizable truncation; otherwise, the system SHALL reject the vector with a dimension error.

#### Scenario: Padding smaller vectors
- **WHEN** the resolved effective dimension is 1536
- **AND** an embedding API returns a 1024-dimensional vector
- **THEN** the system SHALL pad the vector with 512 zeros
- **AND** insert a 1536-dimensional vector into `documents_vec`

#### Scenario: Rejecting oversized non-MRL vectors
- **WHEN** the resolved effective dimension is 768
- **AND** an embedding API returns a 1536-dimensional vector
- **AND** the embedding wrapper does not allow Matryoshka/resizable truncation
- **THEN** the system SHALL reject the vector with `DimensionError`
- **AND** the system SHALL NOT silently truncate the vector

#### Scenario: Gemini model with MRL truncation
- **WHEN** a Gemini embedding model returns 768-dimensional vectors
- **AND** the resolved effective dimension is 1536
- **THEN** the system SHALL zero-pad the vector to 1536 dimensions

#### Scenario: Model returns oversized vector without MRL support
- **WHEN** an embedding model returns 2048-dimensional vectors
- **AND** MRL truncation is not enabled for the model
- **AND** the resolved effective dimension is 1536
- **THEN** the system SHALL raise a `DimensionError`

#### Scenario: Model returns exact target dimensions
- **WHEN** an embedding model returns 1536-dimensional vectors
- **AND** the resolved effective dimension is 1536
- **THEN** the system SHALL store the vector as-is without modification

#### Scenario: Custom vector dimension configuration
- **WHEN** `embeddings.vectorDimension` is set to 768
- **AND** the embedding model returns 768-dimensional vectors
- **THEN** the system SHALL store the vector as-is without modification
- **AND** the `documents_vec` table SHALL use `embedding FLOAT[768]`

#### Scenario: Default dimension
- **WHEN** no embedding model is configured, or an explicit default-only configuration is needed for FTS-only operation
- **THEN** the dimension SHALL default to 1536

### Requirement: Effective Dimension Priority
The resolved effective dimension SHALL be determined before vector table creation from, in priority order:
1. An explicit `embeddings.vectorDimension` value supplied by user configuration, environment variables, or CLI arguments.
2. A stored `embedding_dimension` when stored `embedding_model` matches the current configured model.
3. A known fixed-output model dimension.
4. Runtime detection from a test embedding for unknown or variable-dimension models that do not have matching stored metadata.

#### Scenario: Runtime-detected unknown model dimension
- **WHEN** the configured model is unknown
- **AND** no explicit `embeddings.vectorDimension` is configured
- **AND** the provider returns a 1024-dimensional vector for the startup probe
- **THEN** the system SHALL create `documents_vec` for 1024-dimensional vectors
- **AND** generated embeddings SHALL be normalized to 1024 dimensions

#### Scenario: Explicit override remains authoritative
- **WHEN** the configured model is unknown
- **AND** `embeddings.vectorDimension` is explicitly configured as 768
- **THEN** the system SHALL create `documents_vec` for 768-dimensional vectors
- **AND** generated embeddings SHALL be validated and normalized against 768 dimensions

### Requirement: Dimension Detection
The system SHALL determine the effective embedding dimension during initialization when embeddings are enabled. The system SHALL skip runtime probing for known fixed-output models, and for unknown and variable-dimension models whose stored metadata has the same `embedding_model` and a stored `embedding_dimension`.

Otherwise, the system SHALL probe by embedding the string `"test"` with the configured provider and measuring the returned vector length.

#### Scenario: Known fixed-output model avoids probing
- **WHEN** the configured model is `openai:text-embedding-3-small`
- **AND** `embeddings.vectorDimension` is not explicitly configured
- **THEN** the effective dimension SHALL be 1536
- **AND** the system SHALL NOT make a startup probe request

#### Scenario: Variable-dimension model is probed
- **WHEN** the configured model is `openai:NovaSearch/stella_en_400M_v5`
- **AND** `embeddings.vectorDimension` is not explicitly configured
- **AND** no stored metadata exists for that model
- **AND** the provider returns a 4096-dimensional vector for `"test"`
- **THEN** the effective dimension SHALL be 4096
- **AND** the vector table SHALL be created for 4096-dimensional vectors

#### Scenario: Variable-dimension model reuses locked dimension
- **WHEN** the configured model is `openai:NovaSearch/stella_en_400M_v5`
- **AND** `embeddings.vectorDimension` is not explicitly configured
- **AND** stored metadata contains `embedding_model = "openai:NovaSearch/stella_en_400M_v5"`
- **AND** stored metadata contains `embedding_dimension = "4096"`
- **THEN** the effective dimension SHALL be 4096
- **AND** the system SHALL NOT make a startup probe request

#### Scenario: Unknown model reuses locked dimension
- **WHEN** the configured model is `openai:custom-embedding-v1`
- **AND** `embeddings.vectorDimension` is not explicitly configured
- **AND** stored metadata contains `embedding_model = "openai:custom-embedding-v1"`
- **AND** stored metadata contains `embedding_dimension = "1024"`
- **THEN** the effective dimension SHALL be 1024
- **AND** the system SHALL NOT make a startup probe request

#### Scenario: Explicit override skips auto dimension selection
- **WHEN** the configured model is `openai:NovaSearch/stella_en_400M_v5`
- **AND** `embeddings.vectorDimension` is explicitly configured as 1024
- **THEN** the effective dimension SHALL be 1024
- **AND** generated embeddings SHALL be validated against 1024 dimensions

#### Scenario: Known model skips test embedding
- **WHEN** the model is `text-embedding-3-small` (in the known dimensions table)
- **THEN** the system SHALL resolve dimensions to 1536 without making an API call

#### Scenario: Unknown model triggers test embedding
- **WHEN** the model is `openai:custom-embedding-v1` (not in the known dimensions table)
- **AND** the model returns a 384-dimensional vector for the test input
- **THEN** the system SHALL detect 384 as the model's dimension and cache it

#### Scenario: Test embedding timeout
- **WHEN** the test embedding request does not complete within `initTimeoutMs`
- **THEN** the system SHALL fail embedding initialization and fall back to FTS-only mode

#### Scenario: Known model with an override is not probed
- **WHEN** the configured model is `openai:text-embedding-3-small`
- **AND** `embeddings.vectorDimension` is explicitly configured as 3072
- **THEN** the system SHALL NOT make a startup probe request

#### Scenario: Matching stored metadata with an override is not probed
- **WHEN** stored metadata contains `embedding_model = "openai:custom-embedding-v1"` and `embedding_dimension = "1024"`
- **AND** the configured model is `openai:custom-embedding-v1`
- **AND** `embeddings.vectorDimension` is explicitly configured as 1536
- **THEN** the system SHALL NOT make a startup probe request

### Requirement: Session Dimension Consistency
The system SHALL use the detected or stored length consistently for vector table sizing, normalization, metadata persistence, and model-change checks during that session. When an explicit override determines the stored database dimension, the native dimension from runtime probing SHALL still be used for validation.

#### Scenario: Unknown model with an override is still probed
- **WHEN** the configured model is `openai:custom-embedding-v1`
- **AND** no stored metadata exists for that model
- **AND** `embeddings.vectorDimension` is explicitly configured as 1536
- **AND** the provider returns a 1024-dimensional vector for `"test"`
- **THEN** the system SHALL make the startup probe request
- **AND** the stored database dimension SHALL be 1536
- **AND** the native dimension 1024 SHALL be used for validation

#### Scenario: Detected dimension used throughout the session
- **WHEN** runtime probing detects a 4096-dimensional model with no explicit override
- **THEN** the vector table SHALL be sized for 4096 dimensions
- **AND** embeddings SHALL be normalized to 4096 dimensions
- **AND** 4096 SHALL be persisted in metadata and used for model-change checks

### Requirement: Embedding Skip When Disabled
When embeddings are disabled (no model configured, missing credentials, or initialization failure), the system SHALL skip all embedding generation without raising errors:

- No embedding API calls SHALL be made
- Document chunks SHALL be stored with `NULL` embedding values
- The FTS5 full-text search index SHALL still be populated

When the embedding model changes and vectors are invalidated, existing documents SHALL have their embeddings set to `NULL`.

#### Scenario: No embedding model configured
- **WHEN** no embedding model is configured and no `OPENAI_API_KEY` is set
- **THEN** the system SHALL log that embedding initialization was skipped (FTS-only mode)
- **AND** documents SHALL be stored without embeddings
- **AND** documents SHALL remain fully searchable via full-text search

#### Scenario: Embedding initialization failure
- **WHEN** the embedding model is configured but initialization fails (e.g., invalid API key, network error)
- **THEN** the system SHALL log the error
- **AND** the system SHALL continue operating in FTS-only mode
- **AND** documents SHALL be stored without embeddings

#### Scenario: Vectors invalidated after model change
- **WHEN** a model change has been confirmed and vectors have been invalidated
- **THEN** all existing documents SHALL have `NULL` embeddings
- **AND** FTS search SHALL continue working for all documents
- **AND** vector search SHALL return no results until libraries are re-scraped
- **AND** the system SHALL continue operating in FTS-only mode for those documents until they are re-scraped with the new model

### Requirement: OpenAI Provider Request Parameters
For the `openai` provider, the system SHALL merge `embeddings.documentRequestParams` into the body of document embedding requests and `embeddings.queryRequestParams` into the body of query embedding requests. Both settings SHALL be JSON objects that do not set a reserved field; other providers SHALL ignore them.

#### Scenario: Document request carries document params
- **WHEN** `embeddings.documentRequestParams` is `{"input_type":"search_document"}`
- **AND** a document chunk is embedded
- **THEN** the request body SHALL include `input_type: "search_document"`

#### Scenario: Query request carries query params
- **WHEN** `embeddings.queryRequestParams` is `{"input_type":"search_query"}`
- **AND** a search query is embedded
- **THEN** the request body SHALL include `input_type: "search_query"`

#### Scenario: Default settings send no extra fields
- **WHEN** both `documentRequestParams` and `queryRequestParams` are empty objects (or unset)
- **THEN** document and query requests SHALL contain only `model`, `input`, and `encoding_format`

#### Scenario: Reserved field rejected at startup
- **WHEN** `embeddings.documentRequestParams` is `{"model":"override"}`
- **THEN** the system SHALL fail startup with an error that names `embeddings.documentRequestParams` and states that `model`, `input`, `encoding_format`, and `dimensions` are reserved

#### Scenario: Non-object value rejected
- **WHEN** `embeddings.documentRequestParams` is `"not an object"`
- **THEN** the system SHALL fail startup with an error that `embeddings.documentRequestParams` must be a JSON object

#### Scenario: Non-openai provider ignores params with warning
- **WHEN** `embeddings.documentRequestParams` is `{"input_type":"search_document"}`
- **AND** the embedding model is `aws:amazon.titan-embed-text-v1`
- **THEN** the system SHALL log a warning that the `aws` provider ignores `documentRequestParams`
- **AND** startup SHALL proceed normally
