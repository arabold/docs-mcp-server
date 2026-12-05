# embedding-resolution Specification

## Purpose
Defines how the embedding model is resolved from configuration sources, how provider credentials are validated, and how vector dimensions are determined.

## Requirements

### Requirement: Model Specification Parsing
The system SHALL resolve a model specification's provider by matching the segment before the first colon against the supported providers. The match SHALL be case-insensitive.

When that segment names a supported provider, the system SHALL split on the first colon only, using the segment as the provider and the remainder as the model name.

Otherwise — no colon, or an unsupported leading segment — the system SHALL use the `openai` provider and the entire specification as the model name.

#### Scenario: Model string without provider prefix
- **WHEN** the model specification is `text-embedding-3-small` (no colon)
- **THEN** the system SHALL use `openai` as the provider and `text-embedding-3-small` as the model name

#### Scenario: Model string with provider prefix
- **WHEN** the model specification is `gemini:embedding-001`
- **THEN** the system SHALL use `gemini` as the provider and `embedding-001` as the model name

#### Scenario: Model string with multiple colons
- **WHEN** the model specification is `aws:amazon.titan-embed-text-v2:0`
- **THEN** the system SHALL split on the first colon only, using `aws` as the provider and `amazon.titan-embed-text-v2:0` as the model name
- **AND** the colon inside the provider's model identifier SHALL be preserved

#### Scenario: Model name with a tag or quantization suffix
- **WHEN** the model specification is `nomic-embed-text:latest`
- **AND** `nomic-embed-text` does not name a supported provider
- **THEN** the system SHALL use `openai` as the provider and `nomic-embed-text:latest` as the model name
- **AND** credential validation SHALL apply the `openai` requirements rather than reporting an unsupported provider
- **AND** the model name SHALL reach the OpenAI-compatible endpoint intact rather than the system silently degrading to FTS-only mode

#### Scenario: Provider prefix in non-canonical case
- **WHEN** the model specification is `OpenAI:text-embedding-3-small`
- **THEN** the system SHALL use `openai` as the provider and `text-embedding-3-small` as the model name
- **AND** the resolved provider SHALL be in its canonical lowercase form

#### Scenario: Namespaced model name with a quantization suffix
- **WHEN** the model specification is `second-state/jina-embeddings-v3-GGUF:Q4_K_M`
- **THEN** the system SHALL use `openai` as the provider and `second-state/jina-embeddings-v3-GGUF:Q4_K_M` as the model name

#### Scenario: Namespaced model name under an explicit provider prefix
- **WHEN** the model specification is `openai:jeffh/intfloat-multilingual-e5-large-instruct:f16`
- **THEN** the system SHALL use `openai` as the provider and `jeffh/intfloat-multilingual-e5-large-instruct:f16` as the model name

#### Scenario: Unrecognized leading segment
- **WHEN** the model specification is `unknown:model`
- **THEN** the system SHALL use `openai` as the provider and `unknown:model` as the model name
- **AND** the system SHALL NOT raise `UnsupportedProviderError`

#### Scenario: Mistyped provider prefix with OpenAI credentials present
- **WHEN** the model specification is `vertx:text-embedding-004`, mistyping `vertex`
- **AND** `OPENAI_API_KEY` is set
- **THEN** the system SHALL resolve the specification to the `openai` provider with model name `vertx:text-embedding-004`
- **AND** the mistake SHALL surface as an error from the configured OpenAI-compatible endpoint rather than at startup

#### Scenario: Withdrawn provider name
- **WHEN** the model specification is `sagemaker:my-endpoint`
- **AND** `sagemaker` is no longer a supported provider
- **THEN** the system SHALL use `openai` as the provider and `sagemaker:my-endpoint` as the model name
- **AND** the system SHALL NOT raise `UnsupportedProviderError`

### Requirement: Supported Providers
The supported providers SHALL be `openai`, `vertex`, `gemini`, `aws` and `microsoft`. Every supported provider SHALL have a model-creation branch, and the system SHALL NOT offer a provider prefix it cannot construct a client for.

This list is normative: it determines which prefixes claim the provider slot, so editing it changes how existing configuration strings parse. Adding or removing a provider SHALL be treated as potentially breaking and SHALL be called out in release notes.

#### Scenario: Every supported provider constructs a client
- **WHEN** a model specification names any provider in the supported-provider list
- **AND** that provider's credential requirements are satisfied
- **THEN** the system SHALL construct an embedding client for it
- **AND** the system SHALL NOT raise `UnsupportedProviderError`

#### Scenario: Adding a provider claims an existing model name
- **GIVEN** an OpenAI-compatible endpoint serves a model literally named `<new-provider>:<tag>`
- **WHEN** `<new-provider>` is added to the supported providers
- **THEN** that specification SHALL resolve to the new provider instead of `openai`
- **AND** the release notes SHALL call the addition out as potentially breaking

#### Scenario: Removing a provider releases its prefix
- **GIVEN** a configuration uses `<old-provider>:<model>`
- **WHEN** `<old-provider>` is removed from the supported providers
- **THEN** that specification SHALL resolve to the `openai` provider with the entire specification as the model name
- **AND** the release notes SHALL call the removal out as potentially breaking

### Requirement: Configuration Precedence
The system SHALL resolve the embedding model from multiple configuration sources, merged in the following priority order (later sources override earlier ones):

1. Built-in defaults (lowest priority)
2. Configuration file (`config.yaml`, key `app.embeddingModel`)
3. Environment variable (`DOCS_MCP_EMBEDDING_MODEL`)
4. CLI flag (`--embedding-model`) (highest priority)

**Code reference:** `src/utils/config.ts:396-410`

#### Scenario: CLI flag overrides environment variable
- **WHEN** `DOCS_MCP_EMBEDDING_MODEL` is set to `text-embedding-3-small`
- **AND** the CLI flag `--embedding-model gemini:embedding-001` is provided
- **THEN** the system SHALL use `gemini:embedding-001` as the embedding model

#### Scenario: Environment variable overrides config file
- **WHEN** `config.yaml` sets `app.embeddingModel` to `text-embedding-3-small`
- **AND** `DOCS_MCP_EMBEDDING_MODEL` is set to `vertex:text-embedding-004`
- **THEN** the system SHALL use `vertex:text-embedding-004` as the embedding model

#### Scenario: Config file overrides defaults
- **WHEN** no environment variable or CLI flag is set
- **AND** `config.yaml` sets `app.embeddingModel` to `gemini:embedding-001`
- **THEN** the system SHALL use `gemini:embedding-001` as the embedding model

### Requirement: Default Model Fallback
The system SHALL default to `text-embedding-3-small` via the built-in default configuration. This default applies unconditionally unless overridden by a higher-precedence source.

When the embedding model has been explicitly cleared to a falsy value AND `OPENAI_API_KEY` is set, the system SHALL restore `text-embedding-3-small` as the model.

When the resolved model's credentials are missing, the system SHALL fall back to FTS-only mode via credential validation, not by clearing the model.

#### Scenario: Default model with OpenAI API key present
- **WHEN** no embedding model override is specified in any configuration source
- **AND** `OPENAI_API_KEY` is set
- **THEN** the system SHALL use the built-in default `text-embedding-3-small` with the `openai` provider

#### Scenario: Default model without API key
- **WHEN** no embedding model override is specified in any configuration source
- **AND** `OPENAI_API_KEY` is not set
- **THEN** the system SHALL resolve the model to `text-embedding-3-small` (built-in default)
- **AND** credential validation SHALL fail for the `openai` provider
- **AND** the system SHALL fall back to FTS-only mode without clearing the model

#### Scenario: Model explicitly cleared with API key present
- **WHEN** the embedding model is explicitly set to an empty string (e.g., via env var or config)
- **AND** `OPENAI_API_KEY` is set
- **THEN** the system SHALL restore `text-embedding-3-small` as the model

### Requirement: Credential Validation
The system SHALL validate that the required provider-specific credentials are available before attempting to create the embedding model.

When credentials are missing, the system SHALL log a warning and fall back to FTS-only mode rather than raising a hard error.

#### Scenario: Valid credentials for selected provider
- **WHEN** the embedding model is `gemini:embedding-001`
- **AND** `GOOGLE_API_KEY` is set
- **THEN** the system SHALL proceed with embedding model initialization

#### Scenario: Missing credentials for selected provider
- **WHEN** the embedding model is `gemini:embedding-001`
- **AND** `GOOGLE_API_KEY` is not set
- **THEN** the system SHALL log a warning indicating missing credentials
- **AND** the system SHALL fall back to FTS-only mode

#### Scenario: OpenAI with custom endpoint
- **WHEN** the embedding model uses the `openai` provider
- **AND** `OPENAI_API_KEY` is set
- **AND** `OPENAI_API_BASE` is set to a custom URL (e.g., Ollama or LM Studio)
- **THEN** the system SHALL use the custom endpoint for embedding requests

### Requirement: Provider Credential Requirements
Each provider SHALL require these environment variables:

| Provider | Required Variables |
|----------|-------------------|
| `openai` | `OPENAI_API_KEY` |
| `vertex` | `GOOGLE_APPLICATION_CREDENTIALS` |
| `gemini` | `GOOGLE_API_KEY` |
| `aws` | (`BEDROCK_AWS_REGION` or `AWS_REGION`) and (`AWS_PROFILE` or `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`) |
| `microsoft` | `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_API_INSTANCE_NAME`, `AZURE_OPENAI_API_DEPLOYMENT_NAME`, `AZURE_OPENAI_API_VERSION` |

#### Scenario: AWS credentials from a profile
- **WHEN** the embedding model is `aws:amazon.titan-embed-text-v2:0`
- **AND** `AWS_REGION` and `AWS_PROFILE` are set
- **THEN** credential validation SHALL pass for the `aws` provider

#### Scenario: Incomplete Azure credentials
- **WHEN** the embedding model uses the `microsoft` provider
- **AND** `AZURE_OPENAI_API_VERSION` is not set
- **THEN** credential validation SHALL fail for the `microsoft` provider

### Requirement: Environment Value Normalization
The system SHALL normalize environment variable values by stripping surrounding quotes (both single and double) and trimming leading/trailing whitespace. This prevents common configuration errors where shell quoting artifacts leak into the value.

**Code reference:** `src/utils/env.ts:5-14`

#### Scenario: Double-quoted environment value
- **WHEN** `DOCS_MCP_EMBEDDING_MODEL` is set to `"text-embedding-3-small"` (with literal quotes)
- **THEN** the system SHALL normalize the value to `text-embedding-3-small`

#### Scenario: Single-quoted environment value
- **WHEN** `DOCS_MCP_EMBEDDING_MODEL` is set to `'gemini:embedding-001'` (with literal single quotes)
- **THEN** the system SHALL normalize the value to `gemini:embedding-001`

#### Scenario: Value with surrounding whitespace
- **WHEN** `DOCS_MCP_EMBEDDING_MODEL` is set to `  text-embedding-3-small  ` (with spaces)
- **THEN** the system SHALL trim the value to `text-embedding-3-small`

### Requirement: Known Dimensions Lookup
The system SHALL maintain a lookup table mapping well-known fixed-output embedding model names to their vector dimensions, and SHALL use the known dimensions of a model found there and not marked as runtime-detected directly, without making an API call. The lookup SHALL support common provider aliases when they unambiguously identify the same fixed-output model.

Known variable-dimension models SHALL be treated as runtime-detected rather than forced to a single table value.

#### Scenario: Well-known fixed-output model dimensions
- **WHEN** the embedding model is `text-embedding-3-small`
- **THEN** the system SHALL resolve the dimensions to 1536 without making any API call

#### Scenario: Lookup is case-insensitive
- **WHEN** the embedding model is `Text-Embedding-3-Small`
- **THEN** the system SHALL resolve the dimensions to 1536 without making any API call

#### Scenario: Known variable-dimension model triggers runtime detection
- **WHEN** the embedding model is `openai:NovaSearch/stella_en_400M_v5`
- **AND** no stored embedding metadata exists for that model
- **AND** the provider returns a 6144-dimensional vector for the test input
- **THEN** the system SHALL detect 6144 as the model's effective dimension
- **AND** the system SHALL NOT use a hardcoded known-dimension table value for that model

#### Scenario: Model with multiple valid output dimensions is variable-dimension
- **WHEN** the embedding model advertises multiple valid output dimensions, such as a Matryoshka/resizable model with selectable projection heads
- **THEN** the system SHALL treat it as a variable-dimension, runtime-detected model

### Requirement: Runtime Dimension Detection
When a model is not in the lookup table or is marked as variable-dimension, the system SHALL first check persisted metadata: if the stored `embedding_model` exactly matches the configured model and a stored `embedding_dimension` is present, it SHALL use that dimension without a provider probe request. Otherwise the system SHALL generate a test embedding of the string `"test"` to detect its output dimensions, within a configurable timeout (default 30 seconds, `embeddings.initTimeoutMs`).

#### Scenario: Known variable-dimension model reuses stored dimension
- **WHEN** the embedding model is `openai:NovaSearch/stella_en_400M_v5`
- **AND** stored metadata contains `embedding_model = "openai:NovaSearch/stella_en_400M_v5"`
- **AND** stored metadata contains `embedding_dimension = "6144"`
- **THEN** the system SHALL resolve the effective dimension to 6144
- **AND** the system SHALL NOT generate a test embedding during startup

#### Scenario: Unknown model dimension detection
- **WHEN** the embedding model is not in the known dimensions lookup table
- **AND** no stored embedding metadata exists for that model
- **THEN** the system SHALL generate a test embedding of `"test"` to detect the output dimensions
- **AND** the system SHALL cache the detected dimensions for the duration of the session
- **AND** the system SHALL persist the detected dimensions after successful initialization

#### Scenario: Unknown model reuses stored dimension
- **WHEN** the embedding model is `openai:custom-embedding-v1`
- **AND** stored metadata contains `embedding_model = "openai:custom-embedding-v1"`
- **AND** stored metadata contains `embedding_dimension = "1024"`
- **THEN** the system SHALL resolve the effective dimension to 1024
- **AND** the system SHALL NOT generate a test embedding during startup

#### Scenario: Dimension detection timeout
- **WHEN** the embedding model is not in the known dimensions lookup table
- **AND** no stored embedding metadata exists for that model
- **AND** the test embedding request exceeds the initialization timeout
- **THEN** the system SHALL fail embedding initialization
- **AND** the system SHALL fall back to FTS-only mode

### Requirement: Embedding Identity Persistence
After successful embedding initialization, the system SHALL persist the resolved embedding model identity to the `metadata` table, enabling model-change detection on later startups. It SHALL store the model specification string as provided in configuration and the resolved effective vector dimension.

Persistence SHALL be the final step of embedding initialization, after dimension detection and validation succeed. No metadata SHALL be written when initialization fails or is skipped.

#### Scenario: Model identity persisted after successful init
- **WHEN** the embedding model `gemini:embedding-001` initializes successfully with resolved dimension 768
- **THEN** the system SHALL store `embedding_model = "gemini:embedding-001"`, the specification string as provided in configuration, in the `metadata` table
- **AND** the system SHALL store `embedding_dimension = "768"` in the `metadata` table

#### Scenario: Auto-detected dimension persisted after successful init
- **WHEN** the embedding model `openai:custom-embedding-v1` returns a 1024-dimensional test embedding
- **THEN** the system SHALL store `embedding_model = "openai:custom-embedding-v1"` in the `metadata` table
- **AND** the system SHALL store `embedding_dimension = "1024"` in the `metadata` table

#### Scenario: Model identity not persisted on init failure
- **WHEN** the embedding model fails to initialize (e.g., network timeout)
- **THEN** no embedding metadata SHALL be written to the `metadata` table
- **AND** any previously stored metadata SHALL remain unchanged

#### Scenario: Model identity not persisted in FTS-only mode
- **WHEN** embedding initialization is skipped because the system runs in FTS-only mode
- **THEN** no embedding metadata SHALL be written to the `metadata` table

### Requirement: Startup Model Mismatch Detection
During initialization, after migrations, the system SHALL read the stored `embedding_model` and `embedding_dimension` from the `metadata` table. If the current model specification or explicitly configured dimension differs from stored metadata, the system SHALL throw a structured `EmbeddingModelChangedError` before vector table creation or prepared statement initialization.

This check SHALL be skipped on first run (no stored `embedding_model` key) and in FTS-only mode.

#### Scenario: Mismatch detected before vec table creation
- **WHEN** the stored model is `openai:text-embedding-3-small` (1536d)
- **AND** the configured model is `gemini:embedding-001` (resolved 768d)
- **THEN** the system SHALL throw `EmbeddingModelChangedError` before creating/modifying the `documents_vec` table
- **AND** the vector table SHALL remain in its previous state until the change is confirmed or rejected

#### Scenario: Auto-detected dimension matches metadata
- **WHEN** the stored model is `openai:custom-embedding-v1`
- **AND** the stored dimension is `"1024"`
- **AND** the current configured model is `openai:custom-embedding-v1`
- **AND** no explicit vector dimension override changed
- **THEN** startup SHALL proceed normally without any prompt or error
- **AND** the system SHALL treat the stored dimension 1024 as the current resolved effective dimension
- **AND** the system SHALL NOT generate a test embedding during startup

#### Scenario: FTS-only mode skips mismatch check
- **WHEN** the configured embedding model is empty or credentials are missing
- **AND** the stored model is `openai:text-embedding-3-small`
- **THEN** the system SHALL NOT throw an error
- **AND** the system SHALL proceed in FTS-only mode
- **AND** the stored metadata SHALL remain unchanged

#### Scenario: First run skips mismatch check
- **WHEN** the `metadata` table contains no `embedding_model` key
- **AND** the configuration specifies an embedding model
- **THEN** the system SHALL NOT throw `EmbeddingModelChangedError`
