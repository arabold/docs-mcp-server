## ADDED Requirements

### Requirement: Public Source-Code Suite

The benchmark SHALL include a suite over the source code of public Java and Go projects, pinned to exact revisions like the documentation suite, with a golden set marked draft until a person has reviewed it. A corpus source SHALL be able to take the whole repository, so that the source code and the documentation of one project are one library, and a golden passage names its page by the file's path in the repository.

#### Scenario: Whole repository as a source
- **GIVEN** a corpus source whose root is the repository itself
- **WHEN** the corpus is fetched
- **THEN** the files the source selects from the whole repository are indexed under that source's library

#### Scenario: Golden passages are found
- **GIVEN** the source-code suite
- **WHEN** it runs
- **THEN** every golden passage is found in one chunk of its page
