## MODIFIED Requirements

### Requirement: Programming Language Support

The system SHALL recognize common programming language source files and assign appropriate text MIME types for syntax highlighting.

#### Scenario: Python file detection
- **GIVEN** a file with `.py`, `.pyw`, or `.pyi` extension
- **WHEN** MIME type is detected
- **THEN** the result is `text/x-python`

#### Scenario: Java file detection
- **GIVEN** a file with `.java` extension
- **WHEN** MIME type is detected
- **THEN** the result is `text/x-java-source`
- **AND** the file is processed as source code

#### Scenario: Modern TypeScript module detection
- **GIVEN** a file with `.mts` or `.cts` extension
- **WHEN** MIME type is detected
- **THEN** the result is `text/x-typescript`

#### Scenario: Functional language detection
- **GIVEN** a file with `.hs` (Haskell), `.elm`, `.ex` (Elixir), or `.clj` (Clojure) extension
- **WHEN** MIME type is detected
- **THEN** the result is the appropriate `text/x-*` MIME type

#### Scenario: Modern web framework detection
- **GIVEN** a file with `.vue`, `.svelte`, or `.astro` extension
- **WHEN** MIME type is detected
- **THEN** the result is the appropriate `text/x-*` MIME type

### Requirement: Language Identifier Extraction

The system SHALL extract programming language identifiers from MIME types for syntax highlighting in code blocks.

#### Scenario: RST language extraction
- **GIVEN** a MIME type of `text/x-rst`
- **WHEN** language is extracted
- **THEN** the result is `rst`

#### Scenario: Java language extraction
- **GIVEN** a MIME type of `text/x-java-source` or `text/x-java`
- **WHEN** language is extracted
- **THEN** the result is `java`

#### Scenario: New language extraction
- **GIVEN** a MIME type for a newly supported language (e.g., `text/x-julia`)
- **WHEN** language is extracted
- **THEN** the result is the appropriate language identifier (e.g., `julia`)
