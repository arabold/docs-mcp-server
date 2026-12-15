# Tasks

## 1. Implementation

- [x] 1.1 Add the four `embeddings` settings with defaults, environment names and range checks
- [x] 1.2 Classify rate limit errors across providers and read `Retry-After` from headers
- [x] 1.3 Implement the limiter: bounded texts in flight, query reserve, token window, pause with backoff, probe after a pause, retry budget
- [x] 1.4 Wrap every provider in the factory and pass the settings from `VectorIndex`
- [x] 1.5 Make the provider clients rethrow rate limit errors so the limiter owns the retries
- [x] 1.6 Keep the legacy-defaults check in `config.ts` on its five original keys

## 2. Tests

- [x] 2.1 Limiter: bounds, oversized batch, query reserve, token window, pause, backoff, `Retry-After`, retry budget, probe after a pause, timers
- [x] 2.2 Error classification and `Retry-After` extraction, including `Headers` objects and quota errors
- [x] 2.3 Factory wraps every provider with and without settings, and `VectorIndex` passes its settings
- [x] 2.4 Configuration: defaults, environment names, range check, config file written before the settings existed

## 3. Documentation

- [x] 3.1 Document the four settings in `docs/setup/configuration.md`
- [x] 3.2 Document rate limit behaviour in `docs/guides/embedding-models.md`

## 4. Specification

- [x] 4.1 Write the `embedding-generation` spec delta
- [x] 4.2 Validate the change and the specs with openspec
