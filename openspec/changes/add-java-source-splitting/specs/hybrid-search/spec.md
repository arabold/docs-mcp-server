## MODIFIED Requirements

### Requirement: Structural Chunk Exclusion
The system SHALL exclude chunks whose `metadata.types` array contains `'structural'` from all search results, in both hybrid and FTS-only modes. Structural chunks only open a scope for result assembly (e.g., a chunk that holds only the opening line of a scope). They provide hierarchical context but are not meaningful as standalone search results. Which chunks are structural depends on the content type, and text in a chunk that is not structural stays searchable.

**Code reference:** `src/store/DocumentStore.ts:1579-1581`

#### Scenario: Structural chunk filtered from hybrid search
- **WHEN** a hybrid search returns a chunk with `metadata.types` containing `'structural'`
- **THEN** the chunk SHALL be excluded from the final results

#### Scenario: Structural chunk filtered from FTS-only search
- **WHEN** an FTS-only search returns a chunk with `metadata.types` containing `'structural'`
- **THEN** the chunk SHALL be excluded from the final results

#### Scenario: Non-structural chunk preserved
- **WHEN** a search returns a chunk with `metadata.types` not containing `'structural'`
- **THEN** the chunk SHALL be included in the results
