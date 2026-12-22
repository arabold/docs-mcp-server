## MODIFIED Requirements

### Requirement: Embedding Cache

The benchmark SHALL cache every vector it obtains, keyed by the embedding identity (model, vector dimension and document request options, as the server records them with its index), the request options of the kind of text, and the exact text, and reuse it. A run whose vectors are all cached SHALL make no embedding request. Vectors SHALL never be used for another identity or for other request options of their kind of text, and an index SHALL only be reused by a run with the same identity.

#### Scenario: Second run is offline
- **GIVEN** a completed run with embeddings
- **WHEN** the benchmark runs again with the same corpus, golden set, splitter and embedding model
- **THEN** it makes no embedding request

#### Scenario: New model does not reuse vectors
- **GIVEN** a cache filled with one embedding model
- **WHEN** the benchmark runs with a different embedding model
- **THEN** every vector is requested from the new model

#### Scenario: Other document request options do not reuse vectors or the index
- **GIVEN** a completed run with a model and no request options
- **WHEN** the benchmark runs with the same model and document request options
- **THEN** every document vector is requested again and the corpus is indexed into an index of its own
- **AND** the first run's vectors and index are untouched

#### Scenario: Other query request options re-embed only the queries
- **GIVEN** a completed run with a model
- **WHEN** the benchmark runs again with only the query request options changed
- **THEN** only the queries are requested from the provider
