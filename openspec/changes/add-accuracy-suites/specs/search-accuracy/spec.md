## ADDED Requirements

### Requirement: Selectable Suites

The benchmark SHALL run the suite the caller selects by name. A suite is a corpus manifest, a golden set, a baseline and a results location; the documentation suite is the default. A run SHALL read and write only its own suite's baseline, and the caller SHALL be able to direct a run's results elsewhere.

#### Scenario: Another suite is selected
- **WHEN** the caller selects a suite other than the default
- **THEN** the run indexes that suite's corpus and scores its golden set
- **AND** compares with that suite's baseline, never the default suite's

#### Scenario: Results are directed elsewhere
- **WHEN** the caller names a results location
- **THEN** the report and the per-query results are written there and not to the suite's own results location

#### Scenario: Suites share a repository
- **GIVEN** two suites that select different files of one repository
- **WHEN** both run, one after the other
- **THEN** neither run disturbs the corpus of the other

#### Scenario: Unknown suite
- **WHEN** the caller selects a suite that does not exist
- **THEN** the run stops before any download and names the available suites

### Requirement: Index per Embedding Model

The benchmark SHALL keep a separate index for every embedding model and vector dimension, so that indexing for one never replaces the index or vectors of another. A run that reuses an index SHALL reuse it only when it holds a vector for every chunk, made by the model being run; otherwise it SHALL index again. A run that scores only the full-text mode SHALL index without an embedding model and SHALL NOT contact an embedding provider, whatever the environment configures.

#### Scenario: A/B/A reuses the first model's index
- **GIVEN** runs with model A, then model B, then model A again
- **WHEN** the second run with model A reuses its index
- **THEN** it makes no embedding request
- **AND** model B's index and vectors are untouched

#### Scenario: An index without vectors is not reused
- **GIVEN** an index built by a run that had no embedding credentials
- **WHEN** a run with the same model and credentials asks to reuse the index
- **THEN** the corpus is indexed again with vectors before any vector or hybrid mode is scored

#### Scenario: Full-text run with a model configured
- **GIVEN** an embedding model and credentials in the environment
- **WHEN** the run is limited to the full-text mode
- **THEN** no embedding request is made

### Requirement: Comparison of Two Runs

The benchmark SHALL compare the results of two runs of one suite. For every mode both runs scored it SHALL report MRR, Hit@5 and nDCG@10 of each run and their difference, per level, at chunk and page level, broken down by library and query style, and list the queries whose first rank differs. It SHALL refuse runs that differ in corpus, golden set, search settings, result limit or scored queries, and runs that share no scored mode, and name every difference.

#### Scenario: Rank changes are listed
- **GIVEN** two runs of one suite in which one query's first rank differs
- **WHEN** they are compared
- **THEN** the report lists that query with both ranks, per mode and level
- **AND** reports the difference of each metric as second run minus first

#### Scenario: Different golden sets are not compared
- **GIVEN** two runs recorded with different golden sets
- **WHEN** they are compared
- **THEN** the comparison fails and names the golden set as the difference
