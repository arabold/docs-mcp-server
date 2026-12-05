# search Specification

## Purpose
Controls how search hits from the same document are grouped into result chunks and ranked, so
that nearby matches are presented as a single coherent result while distant matches are split
into separate, distinctly ranked results.
## Requirements
### Requirement: Configurable Chunk Distance
The system MUST allow configuring the maximum distance between chunks to consider them part of the same result group.

#### Scenario: Default Configuration
- **GIVEN** the default configuration
- **WHEN** the application starts
- **THEN** `assembly.maxChunkDistance` should be 3.

### Requirement: Distance-Based Result Splitting
Search hits from the same document MUST be split into separate results if they are separated by more than the configured distance.

#### Scenario: Splitting Distant Chunks
- **GIVEN** a search query matches Chunk A (order 1) and Chunk B (order 10) in the same document
- **AND** `maxChunkDistance` is 3
- **WHEN** the search is executed
- **THEN** the result set should contain two separate entries: one for Chunk A and one for Chunk B.

#### Scenario: Merging Close Chunks
- **GIVEN** a search query matches Chunk A (order 1) and Chunk B (order 3) in the same document
- **AND** `maxChunkDistance` is 3
- **WHEN** the search is executed
- **THEN** the result set should contain a single entry merging Chunk A and Chunk B (and potentially the gap between them).

### Requirement: Relevance Sorting
The final list of search results MUST be sorted by relevance score, regardless of which document they originated from.

#### Scenario: Re-sorting After Split
- **GIVEN** a document yields two result clusters: Cluster A (score 0.9) and Cluster B (score 0.5)
- **AND** another document yields Cluster C (score 0.8)
- **WHEN** the search returns
- **THEN** the order should be Cluster A, Cluster C, Cluster B.

