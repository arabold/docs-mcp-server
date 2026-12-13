## Why

`.java` files are indexed as plain text. The detected type, `text/x-java-source`, has no language mapping, so the text pipeline cuts a Java file at blank lines and line breaks into chunks of about 1,800 characters. On two public Java libraries, 573 of 858 chunks begin more than one method, and 135 start inside a method body. A search result is then a slice of a file with no class or method name, and the chunk around a match is arbitrary.

TypeScript, JavaScript and Python files are already split at declaration boundaries, so each chunk carries the path of the class and method it belongs to and a match can be rebuilt as that method inside its class. Java should get the same treatment.

## What Changes

- Java source files (`.java`) are processed as source code, so they are split at the boundaries of types, methods and constructors. Each chunk carries the names of the enclosing types and the method as its path.
- A Javadoc or comment block directly above a declaration stays with it. Package and import declarations, fields and initializer blocks belong to the declaration around them.
- The Javadoc, annotations, signature, fields and constants of a type stay searchable. Types are structural boundaries like classes in the other languages; the splitter keeps their text in content chunks and opens a nested type with an empty structural chunk (see `searchable-structural-headers`), so that a match inside it returns the nested type inside its outer types rather than the whole outermost type.
- The language identifier for `text/x-java-source` and `text/x-java` is `java`.
- The statement that structural chunks are "class declarations" no longer holds for every language and is reworded.

## Capabilities

### New Capabilities

<!-- None. No capability spec describes source code splitting or the languages it supports. -->

### Modified Capabilities

- `mime-type-detection`: Java files are recognized as source code, and their language identifier is `java`.
- `hybrid-search`: The explanation of structural chunks no longer promises that class declarations are structural.

## Impact

- Affected code:
  - `src/splitter/treesitter/parsers/JavaParser.ts` for the boundaries, registered in `src/splitter/treesitter/LanguageParserRegistry.ts`.
  - `src/utils/mimeTypeUtils.ts` for the language identifier.
  - `docs/concepts/source-code-splitter.md`, `splitter-hierarchy.md` and `supported-formats.md`.
- Adds the `tree-sitter-java` dependency, pinned to an exact version.
- No database schema changes and no new configuration.
- Libraries indexed before the upgrade keep their text chunks, whose path is empty. The content type now selects the hierarchical assembly strategy for them, which returns a match at the page root alone instead of with its neighbors, so their results get smaller. Scraping the library again produces the new chunks.
- This change does not touch TypeScript and Python. Their class doc comments and fields are made searchable by `searchable-structural-headers`.
