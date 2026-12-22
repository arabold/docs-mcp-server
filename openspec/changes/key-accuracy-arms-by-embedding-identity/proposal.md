## Why

Request params (#702) change the vectors of one embedding model. The search accuracy benchmark names its vector cache and its per-model index by model and vector dimension only, so a run with request params reuses vectors and an index made without them, and the other way round.

## What Changes

- The vector cache and the index of an arm are named by the embedding identity the server stores with its index: model, vector dimension and document request params. Cached query vectors are also keyed by the query request params. A configuration without request params keeps the names it had.

## Capabilities

### Modified Capabilities

- `search-accuracy`: the embedding cache and the index of an arm follow the embedding identity.

## Impact

- `tests/search-accuracy/` only; no change to `src/`.
- Existing caches and stores of runs without request params stay valid. A run with request params indexes and embeds once.
