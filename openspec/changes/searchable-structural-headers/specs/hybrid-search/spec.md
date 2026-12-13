## MODIFIED Requirements

### Requirement: Structural Chunk Exclusion
The system SHALL exclude chunks whose `metadata.types` array contains `'structural'` from all search results, in both hybrid and FTS-only modes. A structural chunk holds no text: it only marks where a nested scope of source code opens for result assembly, and provides hierarchical context but is not meaningful as a standalone search result. The text of a source code declaration, including its doc comment, decorators or annotations, signature, and the fields and constants before its first member, SHALL be in chunks that are not structural, so it can be found.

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

#### Scenario: Doc comment of a class is searchable
- **WHEN** a source code file declares a class with a doc comment and a field before its first method
- **AND** a search matches the text of the doc comment or the field
- **THEN** the chunk holding that text SHALL be included in the results
